// Extension-local key/value storage in IndexedDB (configuration, vault records, signing requests, head witness, hardware-session marker). NOT the journal (that is @bunker/wallet's IdbStore,
// its own database, so that losing or replacing one of them is detectable from the other).
// Nothing secret is stored in clear here: vault records are ciphertext (PBKDF2 + AES-GCM). Decrypted secrets never touch any storage.
const DB = 'bunker-ext';
const open = (): Promise<IDBDatabase> => new Promise((res, rej) => {
  const r = indexedDB.open(DB, 1);
  r.onupgradeneeded = () => { r.result.createObjectStore('kv'); };
  r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
});
export async function kvGet<T>(key: string): Promise<T | undefined> {
  const db = await open();
  try { return await new Promise<T | undefined>((res, rej) => { const q = db.transaction('kv', 'readonly').objectStore('kv').get(key); q.onsuccess = () => res(q.result as T | undefined); q.onerror = () => rej(q.error); }); } finally { db.close(); }
}
export async function kvPut(key: string, value: unknown): Promise<void> {
  const db = await open();
  try { await new Promise<void>((res, rej) => { const tx = db.transaction('kv', 'readwrite', { durability: 'strict' } as IDBTransactionOptions); tx.objectStore('kv').put(value, key); tx.oncomplete = () => res(); tx.onabort = tx.onerror = () => rej(tx.error); }); } finally { db.close(); }
}
/**
 * Atomic read-modify-write of ONE key inside a single readwrite transaction: `fn` sees the latest stored value, whatever other contexts wrote, and returns the new one (or throws to abort
 * with nothing written). Every configuration change goes through this, so a stale window can never overwrite a newer configuration with its old snapshot.
 */
export async function kvUpdate<T>(key: string, fn: (current: T | undefined) => T): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((res, rej) => {
      const tx = db.transaction('kv', 'readwrite', { durability: 'strict' } as IDBTransactionOptions); const os = tx.objectStore('kv'); let out: T; let failed = false;
      const g = os.get(key);
      g.onsuccess = () => { try { out = fn(g.result as T | undefined); os.put(out, key); } catch (e) { failed = true; rej(e); try { tx.abort(); } catch { /* finished */ } } };
      g.onerror = () => { failed = true; rej(g.error); };
      tx.oncomplete = () => { if (!failed) res(out); };
      tx.onabort = () => { if (!failed) rej(tx.error ?? new Error('the storage transaction was aborted')); };
    });
  } finally { db.close(); }
}
export async function kvDelete(key: string): Promise<void> {
  const db = await open();
  try { await new Promise<void>((res, rej) => { const tx = db.transaction('kv', 'readwrite', { durability: 'strict' } as IDBTransactionOptions); tx.objectStore('kv').delete(key); tx.oncomplete = () => res(); tx.onabort = tx.onerror = () => rej(tx.error); }); } finally { db.close(); }
}
export async function kvKeys(prefix: string): Promise<string[]> {
  const db = await open();
  try { return await new Promise<string[]>((res, rej) => { const q = db.transaction('kv', 'readonly').objectStore('kv').getAllKeys(); q.onsuccess = () => res((q.result as string[]).filter((k) => k.startsWith(prefix))); q.onerror = () => rej(q.error); }); } finally { db.close(); }
}
