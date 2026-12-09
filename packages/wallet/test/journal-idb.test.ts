// The IndexedDB journal backend against fake-indexeddb (Node): chain, compare-and-append, two contexts, write failures, import. Real-Chromium behaviour is
// tested separately (tests/extension). fake-indexeddb does not implement `transaction.durability`, so it reports 'default' here: exactly the case the
// durability requirement must refuse.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IDBFactory } from 'fake-indexeddb';
import { IdbStore } from '../src/journal-idb.ts';
import { MemoryStore, JournalConflict, JournalCorrupt, JournalDivergence, JournalWriteError, importJournal, verifyChain } from '../src/journal.ts';
import { ExposureJournal, JournalNotDurable } from '../src/exposure.ts';
import { memoryLocks, LockBusy } from '../src/locks.ts';

const open = (f = new IDBFactory(), name = 'j') => IdbStore.open(f, name).then((s) => ({ s, f }));

test('append builds a verifiable chain, survives reopening, and keeps bigint data', async () => {
  const { s, f } = await open();
  await s.append('a', { n: 1n }); await s.append('b', { x: [1, 2] });
  verifyChain(s.readAll()); assert.equal(s.readAll().length, 2); assert.equal((s.readAll()[0]!.data as { n: bigint }).n, 1n);
  s.close();
  const again = await IdbStore.open(f, 'j'); assert.equal(again.readAll().length, 2); verifyChain(again.readAll());
});

test('two contexts: each append chains onto the TRUE head; a stale mirror is refreshed; interleaved appends never fork', async () => {
  const f = new IDBFactory(); const a = await IdbStore.open(f, 'j'); const b = await IdbStore.open(f, 'j');
  await Promise.all([a.append('from-a', 1), b.append('from-b', 2), a.append('from-a', 3), b.append('from-b', 4)]);
  await a.refresh(); await b.refresh();
  assert.equal(a.readAll().length, 4); assert.deepEqual(a.readAll().map((e) => e.hash), b.readAll().map((e) => e.hash)); verifyChain(a.readAll());
});

test('compare-and-append: a decision based on a stale view fails atomically and writes nothing', async () => {
  const f = new IDBFactory(); const a = await IdbStore.open(f, 'j'); const b = await IdbStore.open(f, 'j');
  await a.append('x', 1); await b.refresh();
  const based = b.readAll().length;               // b decides on 1 entry
  await a.append('y', 2);                          // another context writes
  await assert.rejects(() => b.append('z', 3, { expectedLength: based }), JournalConflict);
  await b.refresh(); assert.deepEqual(b.readAll().map((e) => e.type), ['x', 'y']);
  await b.append('z', 3, { expectedLength: b.readAll().length }); assert.equal(b.readAll().length, 3);
});

const patchAdd = (s: IdbStore, onAdd: (tx: IDBTransaction, real: () => IDBRequest) => IDBRequest) => {
  const db = (s as unknown as { db: IDBDatabase }).db; const real = db.transaction.bind(db);
  (db as unknown as { transaction: unknown }).transaction = (...args: Parameters<IDBDatabase['transaction']>) => {
    const tx = real(...args);
    if (args[1] === 'readwrite') { const os = tx.objectStore('entries'); const add = os.add.bind(os); (tx as unknown as { objectStore: unknown }).objectStore = () => new Proxy(os, { get: (t, k) => (k === 'add' ? (v: unknown) => onAdd(tx, () => add(v)) : typeof (t as never)[k as never] === 'function' ? ((t as never)[k as never] as (...a: unknown[]) => unknown).bind(t) : (t as never)[k as never]) }); }
    return tx;
  };
  return () => { (db as unknown as { transaction: unknown }).transaction = real; };
};

test('a failed or aborted transaction rejects with JournalWriteError and the mirror is unchanged', async () => {
  const f = new IDBFactory(); const s = await IdbStore.open(f, 'j'); await s.append('ok', 1);
  const undo = patchAdd(s, (tx, real) => { const r = real(); tx.abort(); return r; });
  await assert.rejects(() => s.append('lost', 2), (e: unknown) => e instanceof JournalWriteError);
  undo();
  assert.equal(s.readAll().length, 1, 'nothing may be assumed written'); await s.refresh(); assert.equal(s.readAll().length, 1);
  await s.append('after', 3); assert.equal(s.readAll().length, 2, 'the store keeps working after a failed write');
});

test('quota exhaustion is reported as kind "quota"; missing storage as "unavailable"; nothing is written', async () => {
  const f = new IDBFactory(); const s = await IdbStore.open(f, 'j');
  const undo = patchAdd(s, () => { throw new DOMException('storage is full', 'QuotaExceededError'); });
  await assert.rejects(() => s.append('big', 'x'), (e: unknown) => e instanceof JournalWriteError && e.kind === 'quota');
  undo(); await s.refresh(); assert.equal(s.readAll().length, 0);
  await assert.rejects(() => IdbStore.open(undefined), (e: unknown) => e instanceof JournalWriteError && e.kind === 'unavailable');
});

test('a changed history is detected on refresh (JournalCorrupt), never silently adopted', async () => {
  const f = new IDBFactory(); const a = await IdbStore.open(f, 'j'); const b = await IdbStore.open(f, 'j');
  await a.append('x', 1); await b.refresh();
  // tamper: rewrite entry 1 in the backing store as if another party replaced history
  const db = (a as unknown as { db: IDBDatabase }).db;
  await a.append('y', 2);
  const tx = db.transaction('entries', 'readwrite'); const os = tx.objectStore('entries');
  const rec = await new Promise<{ seq: number; json: string }>((r) => { const g = os.get(1); g.onsuccess = () => r(g.result); });
  const j = JSON.parse(rec.json); j.data = 999; os.put({ seq: 1, json: JSON.stringify(j) }); await new Promise((r) => { tx.oncomplete = r; });
  await assert.rejects(() => b.refresh(), JournalCorrupt);
});

test('durability requirement: a backend that does not confirm strict durability never gets a device request; memory is refused too', async () => {
  const { s } = await open(); assert.equal(s.durability, 'default');
  assert.throws(() => new ExposureJournal(s, { require: 'strict' }).assertDurable(), JournalNotDurable);
  assert.throws(() => new ExposureJournal(new MemoryStore(), { require: 'strict' }).assertDurable(), JournalNotDurable);
  assert.doesNotThrow(() => new ExposureJournal(s).assertDurable());
  const fake = { durability: 'strict', readAll: () => [], append: async () => undefined, appendEntries: async () => undefined, refresh: async () => undefined, close: () => undefined } as never;
  assert.doesNotThrow(() => new ExposureJournal(fake, { require: 'strict' }).assertDurable());
});

const sample = async () => { const m = new MemoryStore(); for (const t of ['a', 'b', 'c', 'd']) await m.append(t, { t }); return m.readAll(); };
test('import: adopt into empty, already contained, fast-forward; divergence and a broken chain change NOTHING', async () => {
  const all = await sample();
  for (const make of [() => new MemoryStore(), async () => (await open()).s]) {
    const s = await make();
    assert.deepEqual(await importJournal(s, all.slice(0, 2)), { kind: 'adopted', appended: 2 });
    assert.deepEqual(await importJournal(s, all.slice(0, 1)), { kind: 'already_contained', appended: 0 });
    assert.deepEqual(await importJournal(s, all), { kind: 'fast_forwarded', appended: 2 });
    assert.equal(s.readAll().length, 4); verifyChain(s.readAll());
    // a different history of the same length or longer: divergence
    const other = new MemoryStore(); for (const t of ['a', 'x', 'c', 'd', 'e']) await other.append(t, { t });
    await assert.rejects(() => importJournal(s, other.readAll()), JournalDivergence);
    const broken = all.map((e) => ({ ...e })); broken[2]!.data = { t: 'tampered' };
    await assert.rejects(() => importJournal(s, broken), JournalCorrupt);
    assert.equal(s.readAll().length, 4, 'nothing changed');
  }
});

test('import never discards NEWER local history: an older export is "already contained", the local entries stay', async () => {
  const all = await sample(); const s = new MemoryStore(); await importJournal(s, all);
  await s.append('newer-local', { signed: true });
  assert.deepEqual(await importJournal(s, all), { kind: 'already_contained', appended: 0 });
  assert.equal(s.readAll().at(-1)!.type, 'newer-local');
});

test('locks: a second holder is refused at once (never queued), and the lock is released after failure', async () => {
  const l = memoryLocks(); let inside = 0;
  const first = l.runExclusive('sign', async () => { inside++; await new Promise((r) => setTimeout(r, 20)); return 1; });
  await assert.rejects(() => l.runExclusive('sign', async () => 2), LockBusy);
  assert.equal(await first, 1); assert.equal(inside, 1);
  await assert.rejects(() => l.runExclusive('sign', async () => { throw new Error('boom'); }), /boom/);
  assert.equal(await l.runExclusive('sign', async () => 3), 3);
});
