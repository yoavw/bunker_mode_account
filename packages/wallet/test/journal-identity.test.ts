// Journal identity, missing/truncated/replaced journals, refresh integrity, post-commit failures, content validation, stale observations (fake-indexeddb).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IDBFactory } from 'fake-indexeddb';
import { IdbStore } from '../src/journal-idb.ts';
import { JournalCorrupt, JournalExists, JournalIdentityMismatch, JournalMissing, JournalRollback, JournalWriteError, importJournal, headOf, buildEntry, type HeadWitness, type JournalEntry } from '../src/journal.ts';
import { journalInitData, validateJournalContent, JournalInvalid, walletIdOf, type WalletBinding } from '../src/identity.ts';
import { deriveLedger, ExposureJournal, JournalNotDurable } from '../src/exposure.ts';

const ID: WalletBinding = { v: 1, chainId: 1337, genesisHash: `0x${'11'.repeat(32)}`, entryPoint: '0x433709009B8330FDa32311DF1C2AFA402eD8D009', factory: `0x${'22'.repeat(20)}`, family: 0, index: 7, signer: 'trezor', implementations: [`0x${'33'.repeat(20)}`] };
const memWitness = (): HeadWitness & { v?: { length: number; lastHash: string } } => { const w: HeadWitness & { v?: { length: number; lastHash: string } } = { async load() { return w.v; }, async advance(h) { if (!w.v || h.length > w.v.length) w.v = h; } }; return w; };
const newWallet = async (f: IDBFactory, w = memWitness()) => { const s = await IdbStore.open(f, 'j', { mode: 'create', witness: w }); await s.append('journal.init', journalInitData(ID, s.journalId!)); return { s, w }; };

test('open mode never creates a database: a missing journal is JournalMissing and no database appears', async () => {
  const f = new IDBFactory();
  await assert.rejects(() => IdbStore.open(f, 'j', { mode: 'open', journalId: 'abc' }), JournalMissing);
  assert.ok((await f.databases()).every((d) => !d.version), 'no usable database was created');
  await assert.rejects(() => IdbStore.open(f, 'j', { mode: 'open', journalId: 'abc' }), JournalMissing); // still missing the second time
});
test('create mode refuses an existing database; the identity is written with the database', async () => {
  const f = new IDBFactory(); const { s } = await newWallet(f); const id = s.journalId; assert.ok(id && id.length === 32); s.close();
  await assert.rejects(() => IdbStore.open(f, 'j', { mode: 'create' }), JournalExists);
  const again = await IdbStore.open(f, 'j', { mode: 'open', journalId: id!, nonEmpty: true }); assert.equal(again.readAll().length, 1);
});
test('a journal with a different identity (replaced database) is refused', async () => {
  const f = new IDBFactory(); const { s } = await newWallet(f); s.close();
  await assert.rejects(() => IdbStore.open(f, 'j', { mode: 'open', journalId: 'a-different-journal-id' }), JournalIdentityMismatch);
});
test('an emptied journal (database present, entries gone) is JournalRollback for an existing wallet', async () => {
  const f = new IDBFactory(); const { s } = await newWallet(f); const id = s.journalId!; s.close();
  const db = await new Promise<IDBDatabase>((res) => { const r = f.open('j', 1); r.onsuccess = () => res(r.result); });
  await new Promise<void>((res) => { const tx = db.transaction('entries', 'readwrite'); tx.objectStore('entries').clear(); tx.oncomplete = () => res(); }); db.close();
  await assert.rejects(() => IdbStore.open(f, 'j', { mode: 'open', journalId: id, nonEmpty: true }), JournalRollback);
});
const dropLast = async (f: IDBFactory, n: number) => { const db = await new Promise<IDBDatabase>((res) => { const r = f.open('j', 1); r.onsuccess = () => res(r.result); }); await new Promise<void>((res) => { const tx = db.transaction('entries', 'readwrite'); const os = tx.objectStore('entries'); os.count().onsuccess = (e) => { const c = (e.target as IDBRequest<number>).result; for (let i = 0; i < n; i++) os.delete(c - 1 - i); }; tx.oncomplete = () => res(); }); db.close(); };
test('a truncated journal is detected at open through the head witness (and without it the truncation is, honestly, undetectable)', async () => {
  const f = new IDBFactory(); const { s, w } = await newWallet(f); const id = s.journalId!; await s.append('x', 1); await s.append('y', 2); assert.equal(w.v!.length, 3); s.close();
  await dropLast(f, 2);
  await assert.rejects(() => IdbStore.open(f, 'j', { mode: 'open', journalId: id, witness: w }), JournalRollback);
  const noWitness = await IdbStore.open(f, 'j', { mode: 'open', journalId: id }); assert.equal(noWitness.readAll().length, 1, 'with no witness a clean truncation to a valid prefix cannot be told from history');
});
test('a replaced journal (same identity and length, different entries) is detected by the witness', async () => {
  const f = new IDBFactory(); const { s, w } = await newWallet(f); const id = s.journalId!; await s.append('x', 1); s.close();
  const w2 = memWitness(); w2.v = { length: 2, lastHash: 'f'.repeat(64) };
  await assert.rejects(() => IdbStore.open(f, 'j', { mode: 'open', journalId: id, witness: w2 }), JournalRollback);
  void w;
});
test('create mode with a witness ahead of it (explicit restoration) opens an empty database; the caller loads and checks the entries', async () => {
  const f = new IDBFactory(); const w = memWitness(); w.v = { length: 6, lastHash: 'a'.repeat(64) };
  const s = await IdbStore.open(f, 'j', { mode: 'create', journalId: 'r'.repeat(32), witness: w }); assert.equal(s.readAll().length, 0); s.close();
});
test('refresh: a context whose journal was truncated or rewritten behind its back faults and refuses everything afterwards', async () => {
  const f = new IDBFactory(); const { s: a } = await newWallet(f); await a.append('x', 1); await a.append('y', 2);
  await dropLast(f, 1);
  await assert.rejects(() => a.refresh(), JournalRollback);
  assert.throws(() => a.readAll(), JournalRollback); await assert.rejects(() => a.append('z', 3), JournalRollback);
});
test('refresh: a rewritten head entry (same position, different content) is detected', async () => {
  const f = new IDBFactory(); const { s: a } = await newWallet(f); await a.append('x', 1);
  const db = await new Promise<IDBDatabase>((res) => { const r = f.open('j', 1); r.onsuccess = () => res(r.result); });
  const fake = buildEntry(1, a.readAll()[0]!.hash, 'x', 999);
  await new Promise<void>((res) => { const tx = db.transaction('entries', 'readwrite'); tx.objectStore('entries').put({ seq: 1, json: JSON.stringify(fake) }); tx.oncomplete = () => res(); }); db.close();
  await assert.rejects(() => a.refresh(), JournalRollback);
});
test('concurrent refresh() calls on one instance never extend the mirror twice', async () => {
  const f = new IDBFactory(); const { s: a } = await newWallet(f); const b = await IdbStore.open(f, 'j', { mode: 'open', journalId: a.journalId! });
  for (let i = 0; i < 5; i++) await a.append('n', i);
  await Promise.all([b.refresh(), b.refresh(), b.refresh(), b.refresh()]);
  assert.equal(b.readAll().length, 6); assert.deepEqual(b.readAll().map((e) => e.seq), [0, 1, 2, 3, 4, 5]);
});
test('a post-commit verification failure is reported as COMMITTED-UNVERIFIED, never as "not written"', async () => {
  const f = new IDBFactory(); const { s } = await newWallet(f);
  (s as unknown as { doRefresh: () => Promise<void> }).doRefresh = async () => { throw new JournalCorrupt('simulated'); };
  const err = await s.append('x', 1).then(() => undefined, (e) => e as JournalWriteError);
  assert.ok(err instanceof JournalWriteError && err.kind === 'committed_unverified', String(err));
  const db = await new Promise<IDBDatabase>((res) => { const r = f.open('j', 1); r.onsuccess = () => res(r.result); });
  const n = await new Promise<number>((res) => { db.transaction('entries').objectStore('entries').count().onsuccess = (e) => res((e.target as IDBRequest<number>).result); });
  assert.equal(n, 2, 'the entry IS in the database'); db.close();
});
test('durability is re-evaluated on every write transaction, not only by the initial probe', async () => {
  const f = new IDBFactory(); const { s } = await newWallet(f);
  const db = (s as unknown as { db: IDBDatabase }).db; const real = db.transaction.bind(db); let strict = true;
  (db as unknown as { transaction: unknown }).transaction = (...a: unknown[]) => { const tx = (real as (...x: unknown[]) => IDBTransaction)(...a); if (a[1] === 'readwrite') Object.defineProperty(tx, 'durability', { value: strict ? 'strict' : 'relaxed' }); return tx; };
  await s.append('a', 1); assert.equal(s.durability, 'strict');
  strict = false; await s.append('b', 2); assert.equal(s.durability, 'default', 'a write the browser did not confirm as strict downgrades the store');
});

test('a concurrent strict write cannot make a degraded write look durable (durability is per write, not mutable store state)', async () => {
  const f = new IDBFactory(); const { s } = await newWallet(f);
  const db = (s as unknown as { db: IDBDatabase }).db; const real = db.transaction.bind(db); let n = 0;
  // the FIRST write after this point is not confirmed strict by the browser; every later one is
  (db as unknown as { transaction: unknown }).transaction = (...a: unknown[]) => { const tx = (real as (...x: unknown[]) => IDBTransaction)(...a); if (a[1] === 'readwrite') Object.defineProperty(tx, 'durability', { value: n++ === 0 ? 'relaxed' : 'strict' }); return tx; };
  const j = new ExposureJournal(s, { require: 'strict' });
  const [weak, strong] = await Promise.allSettled([j.appendDurable('weak', 1), j.appendDurable('strong', 2)]);
  assert.equal(s.durability, 'strict', 'the store-level flag now says strict (the later write overwrote it): exactly the state the old check misjudged');
  assert.equal(weak.status, 'rejected'); assert.ok((weak as PromiseRejectedResult).reason instanceof JournalNotDurable, 'the degraded write is refused by its own recorded outcome');
  assert.equal(strong.status, 'fulfilled', 'the strict write is accepted');
  assert.deepEqual(s.readAll().map((e) => e.type).slice(-2), ['weak', 'strong'], 'both entries are committed: not durable is not the same as not written');
  const e3 = await s.append('x', 3); assert.equal(s.durabilityOf(e3), 'strict'); assert.equal(s.durabilityOf({ ...e3 }), undefined, 'only the entry object this store wrote');
});

// ----- content validation
const chainOf = (...items: Array<[string, unknown]>): JournalEntry[] => { const out: JournalEntry[] = []; for (const [t, d] of items) { const h = headOf(out); out.push(buildEntry(h.length, h.lastHash, t, d)); } return out; };
const init = (id = ID, jid = 'j'.repeat(32)) => ['journal.init', journalInitData(id, jid)] as [string, unknown];
test('validation: a different wallet, a foreign journal id, unknown event types, malformed payloads and a missing init entry are all refused although the hash chain is valid', () => {
  const ok = chainOf(init(), ['account.bound', { account: `0x${'44'.repeat(20)}` }]);
  validateJournalContent(ok, { identity: ID, journalId: 'j'.repeat(32), requireInit: true });
  assert.throws(() => validateJournalContent(chainOf(init({ ...ID, index: 8 })), { identity: ID, requireInit: true }), JournalInvalid);
  assert.throws(() => validateJournalContent(chainOf(init(ID, 'other'.padEnd(32, 'x'))), { identity: ID, journalId: 'j'.repeat(32) }), /not this wallet's journal/);
  assert.throws(() => validateJournalContent(chainOf(init(), ['weird.event', {}]), { identity: ID }), /unknown entry type/);
  assert.throws(() => validateJournalContent(chainOf(init(), ['sign.intent', { userOpHash: '0x12', signer: 'nope' }]), { identity: ID }), /malformed/);
  assert.throws(() => validateJournalContent(chainOf(['account.bound', { account: `0x${'44'.repeat(20)}` }]), { identity: ID, requireInit: true }), /init entry/);
  assert.throws(() => validateJournalContent(chainOf(init(), ['account.bound', { account: `0x${'44'.repeat(20)}` }], ['account.bound', { account: `0x${'55'.repeat(20)}` }]), { identity: ID }), /not this wallet's account/);
});
test('validation: an operation prepared for another chain, or whose hash is not the hash of its fields, is refused', () => {
  const fields = { sender: `0x${'44'.repeat(20)}`, nonce: 0n, callData: '0x', callGasLimit: 1n, verificationGasLimit: 1n, preVerificationGas: 1n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n };
  const prep = (chainId: number) => ['op.prepared', { userOpHash: `0x${'ab'.repeat(32)}`, sender: fields.sender, nonce: 0n, chainId, signer: `0x${'01'.repeat(20)}`, next: `0x${'02'.repeat(20)}`, fields, entryPoint: ID.entryPoint }] as [string, unknown];
  assert.throws(() => validateJournalContent(chainOf(init(), prep(1)), { identity: ID }), /chain 1,/);
  assert.throws(() => validateJournalContent(chainOf(init(), prep(1337)), { identity: ID }), /not the hash of its own fields/);
});
test('import: validation runs before anything is written, and a wrong-wallet journal changes nothing', async () => {
  const f = new IDBFactory(); const { s } = await newWallet(f);
  const foreign = chainOf(init({ ...ID, chainId: 5 }));
  await assert.rejects(() => importJournal(s, foreign, { validate: (e) => validateJournalContent(e, { identity: ID, journalId: s.journalId, requireInit: true }) }), JournalInvalid);
  assert.equal(s.readAll().length, 1);
});
test('wallet id is stable and sensitive to every identity field', () => {
  const base = walletIdOf(ID);
  assert.equal(base, walletIdOf({ ...ID, implementations: [...ID.implementations] }));
  for (const alt of [{ chainId: 1338 }, { genesisHash: `0x${'12'.repeat(32)}` }, { factory: `0x${'23'.repeat(20)}` }, { family: 1 }, { index: 8 }, { signer: 'ledger' }, { entryPoint: `0x${'01'.repeat(20)}` }, { implementations: [`0x${'34'.repeat(20)}`] }]) assert.notEqual(walletIdOf({ ...ID, ...alt } as WalletBinding), base, JSON.stringify(alt));
});

// ----- stale observations
test('ledger: an older chain observation appended AFTER a newer one does not undo it', () => {
  const A = `0x${'aa'.repeat(20)}` as const; const H = `0x${'ab'.repeat(32)}` as const;
  const fields = { sender: `0x${'44'.repeat(20)}`, nonce: 0n, callData: '0x', callGasLimit: 1n, verificationGasLimit: 1n, preVerificationGas: 1n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n };
  const base: Array<[string, unknown]> = [['op.prepared', { userOpHash: H, sender: fields.sender, nonce: 0n, chainId: 1, signer: A, next: `0x${'02'.repeat(20)}`, fields, entryPoint: ID.entryPoint }], ['sign.intent', { userOpHash: H, signer: A }], ['op.signed', { userOpHash: H, signer: A, signature: `0x${'00'.repeat(65)}`, fields }]];
  const led = (extra: Array<[string, unknown]>) => deriveLedger(chainOf(...base, ...extra));
  assert.equal(led([['key.retired_observed', { address: A, block: 10n }], ['key.retirement_reverted', { address: A, block: 12n }], ['key.retired_observed', { address: A, block: 11n }]]).keys.get(A)!.status, 'exposed_pending', 'stale "retired" at block 11 must not override the reversion at 12');
  assert.equal(led([['key.retired_observed', { address: A, block: 10n }], ['key.retirement_reverted', { address: A, block: 12n }], ['key.retired_observed', { address: A, block: 13n }]]).keys.get(A)!.status, 'retired_observed', 'a newer reading does apply');
  assert.equal(led([['chain.included', { userOpHash: H, block: 5n, success: true, observedAt: 20n }], ['chain.reorged', { userOpHash: H, observedAt: 15n }]]).ops.get(H)!.status, 'included', 'a stale reorg observation is ignored');
});

// ----- head witness health
const flakyWitness = () => { const w = memWitness() as HeadWitness & { v?: { length: number; lastHash: string }; failAdvance: boolean; failLoad: boolean };
  const adv = w.advance; w.failAdvance = false; w.failLoad = false; w.advance = async (h) => { if (w.failAdvance) throw new Error('witness storage unavailable'); return adv(h); }; const ld = w.load; w.load = async () => { if (w.failLoad) throw new Error('witness read failed'); return ld(); }; return w; };
test('a witness that cannot be updated is reported as DEGRADED (the committed entry stands), repaired on the next refresh, and an ExposureJournal that requires it refuses further signing meanwhile', async () => {
  const f = new IDBFactory(); const w = flakyWitness(); const s = await IdbStore.open(f, 'j', { mode: 'create', witness: w }); await s.append('journal.init', journalInitData(ID, s.journalId!));
  const { ExposureJournal, WitnessDegraded } = await import('../src/exposure.ts'); const j = new ExposureJournal(s, { requireWitness: true });
  assert.equal(s.witnessHealth().state, 'ok'); await j.assertReady();
  w.failAdvance = true; await s.append('x', 1); // committed although the witness could not follow
  assert.equal(s.readAll().length, 2); assert.equal(s.witnessHealth().state, 'degraded'); assert.match(s.witnessHealth().detail!, /could not be updated/);
  assert.equal(w.v!.length, 1, 'the witness lags the journal (never leads it)');
  await assert.rejects(() => j.assertReady(), WitnessDegraded);
  w.failAdvance = false; await j.assertReady(); // repaired by assertReady
  assert.equal(s.witnessHealth().state, 'ok'); assert.equal(w.v!.length, 2);
  w.failLoad = true; await s.append('y', 2); assert.equal(s.witnessHealth().state, 'degraded'); w.failLoad = false; await s.repairWitness(); assert.equal(s.witnessHealth().state, 'ok');
});
test('the witness is verified against the journal BEFORE it is advanced: a witness that disagrees faults the store (rollback), it is not overwritten', async () => {
  const f = new IDBFactory(); const w = flakyWitness(); const s = await IdbStore.open(f, 'j', { mode: 'create', witness: w }); await s.append('journal.init', journalInitData(ID, s.journalId!)); await s.append('x', 1);
  w.v = { length: 2, lastHash: 'e'.repeat(64) }; // the witness says entry 1 has another hash
  await assert.rejects(() => s.append('y', 2), /committed but the journal could not be re-verified|replaced or rewritten/);
  assert.throws(() => s.readAll(), JournalRollback);
});
test('a store without a witness reports "none" and is never refused for it', async () => {
  const f = new IDBFactory(); const s = await IdbStore.open(f, 'j'); const { ExposureJournal } = await import('../src/exposure.ts');
  assert.equal(s.witnessHealth().state, 'none'); await new ExposureJournal(s, { requireWitness: true }).assertReady();
});
