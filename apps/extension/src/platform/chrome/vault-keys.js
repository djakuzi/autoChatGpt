'use strict';

// Trusted extension context only. The caller must authorize creation after checking consent and
// proving that no encrypted data exists outside this repository. A normal load never creates keys.
function createVaultKeyRepository(vaultCrypto, databaseApi = indexedDB) {
  const database = 'auto-continue-vault-keys';
  const storeName = 'keys';
  const version = 1;

  function openDatabase() {
    return new Promise((resolve, reject) => {
      const request = databaseApi.open(database, version);
      let blocked = false;
      request.onupgradeneeded = () => request.result.createObjectStore(storeName);
      request.onerror = () => reject(request.error);
      request.onblocked = () => {
        blocked = true;
        reject(Error('Vault key database blocked'));
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => db.close();
        if (blocked) db.close();
        else resolve(db);
      };
    });
  }

  async function readOrInstall(candidate) {
    const db = await openDatabase();
    try {
      return await new Promise((resolve, reject) => {
        // Both reads and any initial writes share one transaction across all connections.
        const tx = db.transaction(storeName, 'readwrite', { durability: 'strict' });
        const store = tx.objectStore(storeName);
        let result;
        let failure;
        tx.oncomplete = () => resolve(result);
        tx.onabort = () => reject(failure || tx.error || Error('Vault key transaction aborted'));
        const markerRequest = store.get('identity');
        const keyRequest = store.get('active');
        keyRequest.onsuccess = () => {
          try {
            const marker = markerRequest.result;
            const keyset = keyRequest.result;
            if (marker === undefined && keyset === undefined) {
              if (candidate) {
                store.add({ version, vaultId: candidate.vaultId }, 'identity');
                store.add(candidate, 'active');
              }
              result = candidate || null;
            } else {
              if (
                marker?.version !== version ||
                typeof marker.vaultId !== 'string' ||
                marker.vaultId !== keyset?.vaultId
              ) {
                throw Error('Vault key identity missing or inconsistent');
              }
              result = keyset;
            }
          } catch (error) {
            failure = error;
            tx.abort();
          }
        };
      });
    } finally {
      db.close();
    }
  }

  return Object.freeze({
    async status() {
      const keyset = await readOrInstall();
      if (!keyset) return 'empty';
      await vaultCrypto.restore(keyset);
      return 'present';
    },
    async load({ allowCreate = false } = {}) {
      let keyset = await readOrInstall();
      if (!keyset) {
        if (allowCreate !== true) throw Error('Vault keys missing');
        // Web Crypto promises must not run inside an IndexedDB transaction.
        const candidate = (await vaultCrypto.create()).keyset;
        await readOrInstall(candidate);
        // Validate the persisted structured clone, not just the generated object.
        keyset = await readOrInstall();
        if (!keyset) throw Error('Vault keys missing after initialization');
      }
      return vaultCrypto.restore(keyset);
    },
  });
}
