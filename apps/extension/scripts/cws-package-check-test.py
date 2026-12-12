"""Negative archive tests use synthetic files only."""
import importlib.util
import json
import sys
import tempfile
import unittest
import warnings
import zipfile
from pathlib import Path
from unittest.mock import patch

sys.dont_write_bytecode = True

SPEC = importlib.util.spec_from_file_location("cws", Path(__file__).with_name("cws-package-check.py"))
CWS = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(CWS)


class PackageAuditTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.dist = self.root / "dist"
        self.dist.mkdir()
        (self.dist / "manifest.json").write_text(json.dumps({
            "manifest_version": 3,
            "name": "ChatForge AI",
            "version": "4.4.0",
            "permissions": ["activeTab", "alarms", "scripting", "storage"],
            "optional_host_permissions": ["https://chatgpt.com/*"],
        }))
        (self.dist / "background.js").write_text("console.log('fixture');")
        self.archive = self.root / "extension.zip"

    def write_zip(self, extras=(), omit=(), change=None):
        with zipfile.ZipFile(self.archive, "w") as archive:
            for name, data in CWS.expected_files(self.dist).items():
                if name not in omit:
                    archive.writestr(name, change if name == "background.js" and change is not None else data)
            for name, data in extras:
                archive.writestr(name, data)

    def audit(self):
        return CWS.audit(self.archive, self.dist, "a" * 40)

    def test_exact_package_and_digest(self):
        self.write_zip()
        result = self.audit()
        self.assertEqual(len(result["files"]), 2)
        self.assertEqual(result["sha256"], CWS.digest(self.archive.read_bytes()))
        self.assertFalse(result["submission_approved"])
        self.assertEqual(result["static_findings"], [])

    def test_unexpected_and_missing_entries(self):
        for name in ("../secret.txt", "/absolute.txt", "nested/manifest.json", ".env"):
            self.write_zip(extras=[(name, b"unexpected")])
            with self.assertRaises(ValueError):
                self.audit()
        self.write_zip(omit=["manifest.json"])
        with self.assertRaises(ValueError):
            self.audit()

    def test_duplicate_and_modified_entries(self):
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", UserWarning)
            self.write_zip(extras=[("background.js", b"duplicate")])
        with self.assertRaises(ValueError):
            self.audit()
        self.write_zip(change=b"changed")
        with self.assertRaises(ValueError):
            self.audit()

    def test_remote_code_finding(self):
        (self.dist / "background.js").write_text('importScripts("https://example.invalid/code.js");')
        self.write_zip()
        self.assertIn({"path": "background.js", "rule": "remote_import"}, self.audit()["static_findings"])


    def test_revision_mismatch_rejected(self):
        with patch.object(CWS.subprocess, "check_output", return_value="b" * 40):
            with self.assertRaisesRegex(ValueError, "Revision differs"):
                CWS.check_revision("a" * 40)

    def test_create_verifies_before_packaging(self):
        report = self.root / "audit.json"
        with patch.object(CWS, "check_revision"), patch.object(
            CWS.subprocess, "run", side_effect=CWS.subprocess.CalledProcessError(1, "npm")
        ) as run:
            with self.assertRaises(CWS.subprocess.CalledProcessError):
                CWS.create_package(self.archive, report, "a" * 40)
        self.assertEqual(run.call_args.args[0], ["npm", "run", "verify"])
        self.assertFalse(self.archive.exists())
        self.assertFalse(report.exists())

    def test_report_failure_cannot_publish_archive(self):
        candidate = self.root / "candidate.zip"
        candidate.write_bytes(b"fixture")
        report = self.root / "audit.json"
        report.write_text("existing")
        with self.assertRaises(FileExistsError):
            CWS.publish_package(candidate, self.archive, report, {})
        self.assertEqual(report.read_text(), "existing")
        self.assertFalse(self.archive.exists())

    def test_archive_collision_preserves_existing_output(self):
        candidate = self.root / "candidate.zip"
        candidate.write_bytes(b"fixture")
        self.archive.write_bytes(b"existing")
        report = self.root / "audit.json"
        with self.assertRaises(FileExistsError):
            CWS.publish_package(candidate, self.archive, report, {})
        self.assertEqual(self.archive.read_bytes(), b"existing")
        self.assertFalse(report.exists())

    def test_publish_with_report(self):
        candidate = self.root / "candidate.zip"
        candidate.write_bytes(b"fixture")
        report = self.root / "audit.json"
        CWS.publish_package(candidate, self.archive, report, {"submission_approved": False})
        self.assertEqual(self.archive.read_bytes(), b"fixture")
        self.assertFalse(json.loads(report.read_text())["submission_approved"])


if __name__ == "__main__":
    unittest.main()
