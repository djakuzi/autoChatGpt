"""Audit an extension ZIP without extracting or executing its contents."""
import argparse
import hashlib
import json
import os
import re
import stat
import subprocess
import tempfile
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MAX_ZIP = 360 * 1024
MAX_DIST = 1500 * 1024
PATTERNS = {
    "remote_script_tag": r"<script\b[^>]*\bsrc\s*=\s*['\"](?:https?:)?//",
    "remote_import": r"\b(?:importScripts|import)\s*\(\s*['\"]https?://",
    "remote_module_import": r"\bfrom\s*['\"]https?://",
    "dynamic_eval": r"\beval\s*\(|\bnew\s+Function\s*\(",
    "private_key": r"-----BEGIN (?:RSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY-----",
    "github_token": r"\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b",
    "openai_key": r"\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{30,}\b",
    "aws_access_key": r"\b(?:AKIA|ASIA)[A-Z0-9]{16}\b",
    "test_policy": r"privacy-fixture\.invalid|fixture-cutover-1",
}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def expected_files(folder):
    files = {}
    for item in folder.rglob("*"):
        require(not item.is_symlink(), "Symlink in dist")
        if item.is_file():
            files[item.relative_to(folder).as_posix()] = item.read_bytes()
    require("manifest.json" in files, "Missing root manifest")
    require(sum(map(len, files.values())) <= MAX_DIST, "Unpacked size exceeds budget")
    return files


def audit(archive, folder, revision):
    require(archive.stat().st_size <= MAX_ZIP, "ZIP exceeds budget")
    expected = expected_files(folder)
    records = []
    findings = []
    with zipfile.ZipFile(archive) as package:
        entries = package.infolist()
        names = [entry.filename for entry in entries]
        require(len(names) == len(set(names)), "Duplicate ZIP entries")
        require(set(names) == set(expected), "ZIP file set differs from dist")
        require(sum(entry.file_size for entry in entries) <= MAX_DIST, "ZIP expansion exceeds budget")
        for entry in sorted(entries, key=lambda item: item.filename):
            name = entry.filename
            require(not entry.is_dir(), "Unexpected directory entry")
            require(not entry.flag_bits & 1, "Encrypted ZIP entry")
            require(entry.compress_type in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED), "Unsupported compression")
            kind = stat.S_IFMT(entry.external_attr >> 16)
            require(kind in (0, stat.S_IFREG), "Non-regular ZIP entry")
            require(entry.file_size == len(expected[name]), "ZIP entry size differs: " + name)
            data = package.read(entry)
            require(data == expected[name], "ZIP content differs: " + name)
            records.append({"path": name, "bytes": len(data), "sha256": digest(data)})
            if name.endswith((".js", ".html", ".css", ".json")):
                content = data.decode("utf-8")
                for rule, pattern in PATTERNS.items():
                    if re.search(pattern, content, re.IGNORECASE if rule == "remote_script_tag" else 0):
                        findings.append({"path": name, "rule": rule})
    manifest = json.loads(expected["manifest.json"])
    require(manifest.get("manifest_version") == 3, "Expected MV3")
    require(manifest.get("name") == "ChatForge AI", "Unexpected public name")
    require("host_permissions" not in manifest, "Unexpected required host permissions")
    require(sorted(manifest.get("permissions", [])) == ["activeTab", "alarms", "scripting", "storage"], "Permission set changed")
    require(manifest.get("optional_host_permissions") == ["https://chatgpt.com/*"], "Optional host scope changed")
    return {
        "revision": revision,
        "version": manifest["version"],
        "archive": archive.name,
        "sha256": digest(archive.read_bytes()),
        "bytes": archive.stat().st_size,
        "files": records,
        "static_findings": findings,
        "submission_approved": False,
        "limitations": "Static ZIP and pattern checks only; legal, runtime, network and owner approval remain separate.",
    }


def check_revision(revision, clean=False):
    actual = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    require(actual == revision, "Revision differs from HEAD")
    if clean:
        require(not subprocess.check_output(["git", "status", "--porcelain"], cwd=ROOT, text=True).strip(), "Release package requires clean working tree")


def publish_package(candidate, destination, report, result):
    # Publish the report before the ZIP. Never overwrite existing outputs.
    report.parent.mkdir(parents=True, exist_ok=True)
    created = False
    try:
        with report.open("x", encoding="utf-8") as output:
            created = True
            output.write(json.dumps(result, indent=2) + "\n")
        os.link(candidate, destination)
    except BaseException:
        if created:
            report.unlink()
        raise


def create_package(destination, report, revision):
    # Rebuild from source; an ignored dist may be stale.
    require(not destination.exists() and not report.exists(), "Refusing to overwrite an existing package or report")
    check_revision(revision, clean=True)
    subprocess.run(["npm", "run", "verify"], cwd=ROOT, check=True, shell=(os.name == "nt"))
    check_revision(revision, clean=True)
    subprocess.run(["node", str(ROOT / "scripts/release-privacy-check.cjs")], cwd=ROOT, check=True)
    subprocess.run(["node", str(ROOT / "scripts/size-budget.cjs")], cwd=ROOT, check=True)
    folder = ROOT / "dist"
    destination.parent.mkdir(parents=True, exist_ok=True)
    require(not destination.exists() and not report.exists(), "Refusing to overwrite an existing package or report")
    with tempfile.TemporaryDirectory(dir=destination.parent) as temp:
        candidate = Path(temp) / destination.name
        with zipfile.ZipFile(candidate, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as package:
            for name, data in sorted(expected_files(folder).items()):
                info = zipfile.ZipInfo(name, (1980, 1, 1, 0, 0, 0))
                info.compress_type = zipfile.ZIP_DEFLATED
                info.create_system = 3
                info.external_attr = (stat.S_IFREG | 0o644) << 16
                package.writestr(info, data, compresslevel=9)
        result = audit(candidate, folder, revision)
        require(not result["static_findings"], "Static findings require review")
        check_revision(revision, clean=True)
        publish_package(candidate, destination, report, result)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("--report", required=True, type=Path)
    parser.add_argument("--revision", required=True)
    parser.add_argument("--create", action="store_true")
    args = parser.parse_args()
    require(re.fullmatch(r"[a-f0-9]{40}", args.revision), "Expected full commit SHA")
    archive, report = args.archive.resolve(), args.report.resolve()
    require(archive != report, "Report must be separate from ZIP")
    require(not archive.is_relative_to(ROOT / "dist") and not report.is_relative_to(ROOT / "dist"), "Output must remain outside dist")
    if args.create:
        create_package(archive, report, args.revision)
    else:
        check_revision(args.revision)
        subprocess.run(["node", str(ROOT / "scripts/size-budget.cjs"), str(archive)], cwd=ROOT, check=True)
        result = audit(archive, ROOT / "dist", args.revision)
        report.parent.mkdir(parents=True, exist_ok=True)
        report.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
        require(not result["static_findings"], "Static findings require review; see report")
    print("CWS_ZIP_AUDIT " + str(report))


if __name__ == "__main__":
    main()
