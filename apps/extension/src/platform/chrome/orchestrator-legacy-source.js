'use strict';

// Version 3 fences legacy writers and adds a content-free atomic cleanup receipt.
function createOrchestratorLegacySource({
  authorize,
  databaseApi = indexedDB,
  keyRange = IDBKeyRange,
}) {
  const name = 'auto-continue-orchestrator';
  const stores = ['projects', 'tasks', 'summaries'];
  const metadata = 'migration';
  const transactionStores = [...stores, metadata];
  const encoder = new TextEncoder();

  async function check() {
    if ((await authorize()) !== true) throw Error('Orchestrator source access not authorized');
  }

  function open() {
    return new Promise((resolve, reject) => {
      const request = databaseApi.open(name, 3);
      let blocked = false;
      request.onblocked = () => {
        blocked = true;
        reject(Error('Close legacy Orchestrator tabs before migration'));
      };
      request.onerror = () => reject(request.error);
      request.onupgradeneeded = (event) => {
        if (blocked || ![0, 1, 2].includes(event.oldVersion)) {
          request.transaction.abort();
          return;
        }
        if (event.oldVersion === 0) {
          const db = request.result;
          db.createObjectStore('projects', { keyPath: 'id' });
          db.createObjectStore('tasks', { keyPath: 'id' });
          db.createObjectStore('summaries', { keyPath: 'id' }).createIndex(
            'projectId',
            'projectId',
          );
        }
        request.result.createObjectStore(metadata);
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => db.close();
        if (blocked) {
          db.close();
          return;
        }
        if (
          db.objectStoreNames.length !== transactionStores.length ||
          transactionStores.some((key) => !db.objectStoreNames.contains(key))
        ) {
          db.close();
          reject(Error('Unknown legacy Orchestrator schema'));
          return;
        }
        resolve(db);
      };
    });
  }

  async function run(mode, action) {
    await check();
    const db = await open();
    try {
      await check();
      const result = await new Promise((resolve, reject) => {
        const tx = db.transaction(transactionStores, mode, { durability: 'strict' });
        let result;
        let failure;
        tx.oncomplete = () => resolve(result);
        tx.onabort = () => reject(failure || tx.error || Error('Legacy transaction aborted'));
        function abort(error) {
          failure = error;
          tx.abort();
        }
        try {
          for (const key of stores) {
            if (tx.objectStore(key).keyPath !== 'id')
              throw Error('Unknown legacy Orchestrator key path');
          }
          action(tx, (value) => (result = value), abort);
        } catch (error) {
          abort(error);
        }
      });
      await check();
      return result;
    } finally {
      db.close();
    }
  }

  function whileActive(store, action, resume, fail, stopped) {
    let settled = false;
    let value;
    let error;
    Promise.resolve()
      .then(action)
      .then(
        (result) => {
          value = result;
          settled = true;
        },
        (reason) => {
          error = reason || Error('Legacy hash verification failed');
          settled = true;
        },
      );
    function pump() {
      if (stopped()) return;
      try {
        const request = store.getKey('__migration_keepalive__');
        request.onsuccess = () => {
          if (stopped()) return;
          try {
            if (!settled) pump();
            else if (error) fail(error);
            else resume(value);
          } catch (failure) {
            fail(failure);
          }
        };
      } catch (failure) {
        fail(failure);
      }
    }
    pump();
  }

  return Object.freeze({
    cleanupReceipt() {
      return run('readonly', (tx, finish) => {
        const request = tx.objectStore(metadata).get('cleanup');
        request.onsuccess = () => finish(request.result === true);
      });
    },
    // Exclusive lower bound prevents duplicates between pages. Stop at a row count
    // or a byte target; a single large record is still returned to guarantee progress.
    page(kind, after = null, limit = 16, byteTarget = 4 * 1024 * 1024) {
      if (
        !stores.includes(kind) ||
        (after !== null && (typeof after !== 'string' || !after || after.length > 100)) ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 100 ||
        !Number.isSafeInteger(byteTarget) ||
        byteTarget < 1 ||
        byteTarget > 16 * 1024 * 1024
      )
        throw Error('Invalid Orchestrator source page');
      return run('readonly', (tx, finish, abort) => {
        const rows = [];
        let bytes = 0;
        const request = tx
          .objectStore(kind)
          .openCursor(after === null ? null : keyRange.lowerBound(after, true));
        request.onsuccess = () => {
          try {
            const cursor = request.result;
            if (!cursor) {
              finish({ rows, next: null });
              return;
            }
            const value = cursor.value;
            if (
              typeof cursor.primaryKey !== 'string' ||
              !cursor.primaryKey ||
              cursor.primaryKey.length > 100 ||
              value?.id !== cursor.primaryKey
            )
              throw Error('Invalid legacy Orchestrator record key');
            const size = encoder.encode(JSON.stringify(value)).byteLength;
            if (rows.length && bytes + size > byteTarget) {
              finish({ rows, next: rows.at(-1).id });
              return;
            }
            rows.push(value);
            bytes += size;
            if (rows.length >= limit || bytes >= byteTarget) {
              finish({ rows, next: value.id });
              return;
            }
            cursor.continue();
          } catch (error) {
            abort(error);
          }
        };
      });
    },
    // The coordinator supplies a verified, encrypted page proof in generation order.
    // The source retains only a numeric receipt, never IDs, cursors or hashes.
    async clearPage(proof, beforeClear, hashRow) {
      const { generation, kind, hashes, next } = proof;
      if (
        !Number.isSafeInteger(generation) ||
        generation < 1 ||
        generation > 100053 ||
        !stores.includes(kind) ||
        !Array.isArray(hashes) ||
        hashes.length > 16 ||
        (next !== null && (!hashes.length || next !== hashes.at(-1)?.id)) ||
        hashes.some(
          (row, index) =>
            typeof row?.id !== 'string' ||
            !row.id ||
            row.id.length > 100 ||
            !/^[0-9a-f]{64}$/.test(row.hash) ||
            (index > 0 && row.id <= hashes[index - 1].id),
        )
      )
        throw Error('Invalid Orchestrator cleanup page');
      await beforeClear();
      return run('readwrite', (tx, finish, abort) => {
        let failed = false;
        const fail = (error) => {
          if (failed) return;
          failed = true;
          abort(error);
        };
        const meta = tx.objectStore(metadata);
        const store = tx.objectStore(kind);
        const receipt = meta.get('pageCleanup');
        const legacyReceipt = meta.get('cleanup');
        const done = meta.get('pageCleanupDone');
        done.onsuccess = () => {
          try {
            if (legacyReceipt.result !== undefined || done.result !== undefined)
              throw Error('Orchestrator cleanup protocol conflict');
            const previous = receipt.result === undefined ? 0 : receipt.result;
            if (previous !== generation - 1 && previous !== generation)
              throw Error('Orchestrator cleanup receipt conflict');
            const replay = previous === generation;
            let index = 0;
            const request = store.openCursor();
            request.onsuccess = () => {
              if (failed) return;
              try {
                const cursor = request.result;
                if (replay || index === hashes.length) {
                  if (cursor && (next === null || (replay && cursor.primaryKey <= next)))
                    throw Error('Legacy Orchestrator cleanup source mismatch');
                  whileActive(
                    store,
                    beforeClear,
                    () => {
                      if (!replay) meta.put(generation, 'pageCleanup');
                      finish(generation);
                    },
                    fail,
                    () => failed,
                  );
                  return;
                }
                const expected = hashes[index];
                if (
                  !cursor ||
                  cursor.primaryKey !== expected.id ||
                  cursor.value?.id !== expected.id
                )
                  throw Error('Legacy Orchestrator cleanup source mismatch');
                const row = cursor.value;
                whileActive(
                  store,
                  async () => {
                    await beforeClear();
                    return hashRow(row);
                  },
                  (hash) => {
                    if (hash !== expected.hash)
                      throw Error('Legacy Orchestrator cleanup source mismatch');
                    cursor.delete();
                    index++;
                    cursor.continue();
                  },
                  fail,
                  () => failed,
                );
              } catch (error) {
                fail(error);
              }
            };
          } catch (error) {
            fail(error);
          }
        };
      });
    },
    // Final receipt is written only while all source stores are confirmed empty.
    async finishPagedCleanup(generation, beforeClear) {
      if (!Number.isSafeInteger(generation) || generation < 3 || generation > 100053)
        throw Error('Invalid Orchestrator final cleanup generation');
      await beforeClear();
      return run('readwrite', (tx, finish, abort) => {
        let failed = false;
        const fail = (error) => {
          if (failed) return;
          failed = true;
          abort(error);
        };
        const meta = tx.objectStore(metadata);
        const requests = [
          meta.get('pageCleanup'),
          meta.get('pageCleanupDone'),
          meta.get('cleanup'),
          ...stores.map((kind) => tx.objectStore(kind).openKeyCursor()),
        ];
        let remaining = requests.length;
        for (const request of requests) {
          request.onsuccess = () => {
            if (failed || --remaining) return;
            try {
              const [receipt, done, legacy, ...rows] = requests.map((item) => item.result);
              if (
                receipt !== generation ||
                (done !== undefined && done !== generation) ||
                legacy !== undefined ||
                rows.some(Boolean)
              )
                throw Error('Orchestrator final cleanup receipt mismatch');
              whileActive(
                meta,
                beforeClear,
                () => {
                  if (done === undefined) meta.put(generation, 'pageCleanupDone');
                  finish(generation);
                },
                fail,
                () => failed,
              );
            } catch (error) {
              fail(error);
            }
          };
        }
      });
    },
    // A pending IDB request keeps the strict transaction alive while WebCrypto runs.
    // The continuation always executes in an IDB callback, never in the crypto promise.
    async clearHashed(expected, beforeClear, hashRow) {
      await beforeClear();
      return run('readwrite', (tx, finish, abort) => {
        const expectedRows = new Map();
        for (const kind of stores) {
          const rows = expected[kind];
          if (!Array.isArray(rows)) throw Error('Invalid expected legacy hashes');
          const map = new Map();
          for (const row of rows) {
            if (
              typeof row?.id !== 'string' ||
              !row.id ||
              row.id.length > 100 ||
              !/^[0-9a-f]{64}$/.test(row.hash) ||
              map.has(row.id)
            )
              throw Error('Invalid expected legacy hashes');
            map.set(row.id, row.hash);
          }
          expectedRows.set(kind, map);
        }
        let failed = false;
        function fail(error) {
          if (failed) return;
          failed = true;
          abort(error);
        }

        function scan(index) {
          if (index === stores.length) {
            whileActive(
              tx.objectStore(stores[0]),
              beforeClear,
              () => {
                for (const kind of stores) tx.objectStore(kind).clear();
                tx.objectStore(metadata).put(true, 'cleanup');
                finish(true);
              },
              fail,
              () => failed,
            );
            return;
          }
          const kind = stores[index];
          const store = tx.objectStore(kind);
          const hashes = expectedRows.get(kind);
          const request = store.openCursor();
          request.onsuccess = () => {
            if (failed) return;
            try {
              const cursor = request.result;
              if (!cursor) {
                if (hashes.size) throw Error('Legacy Orchestrator source changed during cleanup');
                scan(index + 1);
                return;
              }
              const id = cursor.primaryKey;
              if (!hashes.has(id) || cursor.value?.id !== id)
                throw Error('Legacy Orchestrator source changed during cleanup');
              const row = cursor.value;
              whileActive(
                store,
                async () => {
                  await beforeClear();
                  return hashRow(row);
                },
                (hash) => {
                  if (hash !== hashes.get(id))
                    throw Error('Legacy Orchestrator source changed during cleanup');
                  hashes.delete(id);
                  cursor.continue();
                },
                fail,
                () => failed,
              );
            } catch (error) {
              fail(error);
            }
          };
        }
        const meta = tx.objectStore(metadata);
        const pagedReceipt = meta.get('pageCleanup');
        const pagedDone = meta.get('pageCleanupDone');
        pagedDone.onsuccess = () => {
          try {
            if (pagedReceipt.result !== undefined || pagedDone.result !== undefined)
              throw Error('Orchestrator cleanup protocol conflict');
            scan(0);
          } catch (error) {
            fail(error);
          }
        };
      });
    },
  });
}
