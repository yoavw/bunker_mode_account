// Journal versioning and migration (decision D10): format 1 journals keep working unchanged; format-2 records are additive and written only after a marker; an OLDER implementation (simulated
// with a copy of the format-1 type list) refuses a journal that contains them; newer formats are refused by this version. Memory, file (CLI) and IndexedDB (extension) stores.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IDBFactory } from 'fake-indexeddb';
import { IdbStore } from '../src/journal-idb.ts';
import { FileStore } from '../src/journal-file.ts';
import { MemoryStore, buildEntry, headOf, importJournal, verifyChain, JournalDivergence, type JournalEntry } from '../src/journal.ts';
import { journalInitData, validateJournalContent, JournalInvalid, JOURNAL_V1_TYPES, FORMAT2_TYPES, type WalletBinding } from '../src/identity.ts';
import { deriveLedger, ExposureJournal, JOURNAL_FORMAT, JournalUnsupportedFormat, reservationReport } from '../src/exposure.ts';
import { appendV2, registerAuthority, recordExport } from '../src/authority.ts';
import { opHash } from '../src/userop.ts';

const EP = '0x433709009B8330FDa32311DF1C2AFA402eD8D009';
const ID: WalletBinding = { v: 1, chainId: 1337, genesisHash: `0x${'11'.repeat(32)}`, entryPoint: EP, factory: `0x${'22'.repeat(20)}`, family: 0, index: 7, signer: 'software', implementations: [`0x${'33'.repeat(20)}`] };
const ACCT = `0x${'44'.repeat(20)}` as const; const A = `0x${'01'.repeat(20)}` as const; const B = `0x${'02'.repeat(20)}` as const; const EXT = `0x${'0e'.repeat(20)}` as const;
const fields = { sender: ACCT, nonce: 0n, callData: '0x' as const, callGasLimit: 1n, verificationGasLimit: 1n, preVerificationGas: 1n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n };
const H = opHash(fields, ID.chainId, EP);
/** a format-1 journal that uses (nearly) every pre-existing entry type */
const OLD: Array<[string, unknown]> = [
  ['journal.init', journalInitData(ID, 'j'.repeat(32))], ['account.bound', { account: ACCT }],
  ['op.prepared', { userOpHash: H, sender: ACCT, nonce: 0n, chainId: 1337, signer: A, next: B, fields, entryPoint: EP }],
  ['key.reserved', { address: B, role: 1, family: 0, index: 7, key: 1, chainId: 1337, forOp: H }],
  ['sign.intent', { userOpHash: H, signer: A }], ['op.signed', { userOpHash: H, signer: A, signature: `0x${'00'.repeat(65)}`, fields }],
  ['submit.attempt', { userOpHash: H, channel: 'bundler' }], ['submit.result', { userOpHash: H, channel: 'bundler', ok: true }],
  ['chain.included', { userOpHash: H, block: 5n, success: true }], ['key.retired_observed', { address: A, block: 5n }], ['key.retired_final', { address: A }],
  ['account.implementation', { account: ACCT, recognized: true }],
];
const chainOf = (...items: Array<[string, unknown]>): JournalEntry[] => extend([], ...items);
const extend = (base: readonly JournalEntry[], ...items: Array<[string, unknown]>): JournalEntry[] => { const out: JournalEntry[] = [...base]; for (const [t, d] of items) { const h = headOf(out); out.push(buildEntry(h.length, h.lastHash, t, d)); } return out; };
/** the type list of an implementation from before format 2 (a literal copy, deliberately not derived from the current schema) */
const OLD_IMPL_TYPES: ReadonlySet<string> = new Set(['journal.init', 'account.bound', 'key.reserved', 'key.released', 'op.prepared', 'sign.intent', 'sign.cancelled', 'sign.error', 'sign.unusable', 'op.signed', 'op.abandoned', 'submit.attempt', 'submit.result', 'eoa.tx.attempt', 'eoa.tx.resend', 'eoa.tx.result', 'chain.included', 'chain.bundle_reverted', 'chain.reorged', 'key.retired_observed', 'key.retired_final', 'key.retirement_reverted', 'account.implementation']);
const V = { identity: ID, journalId: 'j'.repeat(32), requireInit: true } as const;

test('the format-1 type list is exactly the pre-existing types; format 2 adds only the three additive types', () => {
  assert.deepEqual([...JOURNAL_V1_TYPES].sort(), [...OLD_IMPL_TYPES].sort()); assert.deepEqual([...FORMAT2_TYPES].sort(), ['authority.registered', 'export.recorded', 'journal.format']); assert.equal(JOURNAL_FORMAT, 2);
});
test('an existing (format 1) journal validates in the new code, derives the same ledger, has format 1, and is not modified by merely reading it', () => {
  const j = chainOf(...OLD); validateJournalContent(j, V); validateJournalContent(j, { ...V, acceptTypes: OLD_IMPL_TYPES });
  const l = deriveLedger(j); assert.equal(l.format, 1); assert.equal(l.authorities.size, 0); assert.equal(l.exports.length, 0); assert.equal(l.ops.size, 1); assert.equal(l.reservations.size, 1);
  assert.equal(reservationReport(l)[0]!.role, 1);
});
test('the first format-2 record is preceded by exactly one journal.format marker; later records add none; a journal that never uses a new feature stays format 1', async () => {
  const s = new MemoryStore(); for (const [t, d] of OLD) await s.append(t, d); const j = new ExposureJournal(s); const n0 = s.readAll().length;
  await registerAuthority(j, { address: EXT, origin: 'external', label: 'cold storage' });
  assert.deepEqual(s.readAll().slice(n0).map((e) => e.type), ['journal.format', 'authority.registered']); assert.equal((s.readAll()[n0]!.data as { v: number }).v, 2);
  await recordExport(j, { kind: 'keystore', source: 'software-derived', address: A, account: ACCT, role: 'emergency', path: "m/44'/60'/0'/9999'/1337'/7'/0'/0'", verified: true });
  assert.equal(s.readAll().filter((e) => e.type === 'journal.format').length, 1);
  const l = deriveLedger(s.readAll()); assert.equal(l.format, 2); assert.equal(l.authorities.get(EXT.toLowerCase())!.label, 'cold storage'); assert.equal(l.exports.length, 1); assert.equal(l.exports[0]!.verified, true);
  assert.ok(!('exposed' in l.exports[0]!) && !JSON.stringify(l.exports).includes('xposed'), 'an export records NO exposure flag');
  assert.equal(l.keys.size, 1 /* only the signer of the old op */, 'exporting does not mark any key exposed');
  validateJournalContent(s.readAll(), V); verifyChain(s.readAll());
});
test('a format-2 record WITHOUT the marker is refused by the validator; so is a marker with a newer version', () => {
  const bad = chainOf(...OLD, ['authority.registered', { address: EXT, origin: 'external' }]);
  assert.throws(() => validateJournalContent(bad, V), /without a preceding journal\.format marker/);
  const ok = chainOf(...OLD, ['journal.format', { v: 2 }], ['authority.registered', { address: EXT, origin: 'external', label: 'x' }]); validateJournalContent(ok, V);
  const future = chainOf(...OLD, ['journal.format', { v: 3 }]);
  assert.throws(() => validateJournalContent(future, V), /newer than this implementation/); assert.throws(() => deriveLedger(future), JournalUnsupportedFormat);
  assert.throws(() => validateJournalContent(chainOf(...OLD, ['journal.format', { v: 1 }]), V), JournalInvalid);
});
test('an OLDER implementation refuses a journal with format-2 records (simulated with the old type list) instead of ignoring them', () => {
  const j2 = chainOf(...OLD, ['journal.format', { v: 2 }], ['authority.registered', { address: EXT, origin: 'external' }], ['export.recorded', { kind: 'raw', source: 'software-derived', address: A, verified: true }]);
  validateJournalContent(j2, V);
  assert.throws(() => validateJournalContent(j2, { ...V, acceptTypes: OLD_IMPL_TYPES }), (e: unknown) => e instanceof JournalInvalid && e.reasons.filter((r) => /unknown entry type/.test(r)).length === 3);
  const idless = chainOf(...OLD, ['journal.format', { v: 2 }], ['key.reserved', { address: EXT, external: true, forOp: H }]); validateJournalContent(idless, V);
  assert.throws(() => validateJournalContent(idless, { ...V, acceptTypes: OLD_IMPL_TYPES }), /unknown entry type|malformed/, 'the marker is refused first');
  // an old implementation also refuses the id-less reservation itself (its schema requires the derivation fields)
  assert.throws(() => validateJournalContent(chainOf(...OLD, ['key.reserved', { address: EXT, external: true }]), V), /format-2 record without/);
});
test('id-less reservations: accepted (format 2), listed without derivation fields, and still reserve the address', () => {
  const j = chainOf(...OLD.slice(0, 3), ['journal.format', { v: 2 }], ['key.reserved', { address: EXT, external: true, forOp: H }]);
  validateJournalContent(j, V); const l = deriveLedger(j); const r = reservationReport(l)[0]!; assert.equal(r.external, true); assert.equal(r.role, undefined); assert.ok(l.reservations.has(EXT.toLowerCase()));
  assert.throws(() => validateJournalContent(chainOf(...OLD.slice(0, 3), ['journal.format', { v: 2 }], ['key.reserved', { address: EXT, forOp: H }]), V), /malformed/, 'without external:true the derivation fields are mandatory');
});
test('export/import across versions: a format-1 export imports into a journal that already has format-2 records only as a prefix; a format-2 export extends a format-1 journal; divergence is refused', async () => {
  const old = chainOf(...OLD); const n = extend(old, ['journal.format', { v: 2 }], ['authority.registered', { address: EXT, origin: 'external' }]);
  const s = new MemoryStore(); const val = (e: readonly JournalEntry[]) => validateJournalContent(e, V);
  assert.deepEqual(await importJournal(s, old, { validate: val }), { kind: 'adopted', appended: OLD.length });
  assert.deepEqual(await importJournal(s, n, { validate: val }), { kind: 'fast_forwarded', appended: 2 });
  assert.deepEqual(await importJournal(s, old, { validate: val }), { kind: 'already_contained', appended: 0 });
  const other = extend(old.slice(0, 4), ['journal.format', { v: 2 }]);
  await assert.rejects(() => importJournal(s, other, { validate: val }), JournalDivergence);
});
test('CLI file store: a format-1 file reopens unchanged in the new code, new records are appended after a marker, the file round-trips and reopens, and a newer marker is refused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bunker-jfmt-')); const p = join(dir, 'journal.jsonl');
  let s = new FileStore(p); for (const [t, d] of OLD) await s.append(t, d); s.close();
  const before = readFileSync(p, 'utf8');
  s = new FileStore(p); const j = new ExposureJournal(s); assert.equal(j.ledger().format, 1); assert.equal(readFileSync(p, 'utf8'), before, 'opening and deriving the ledger writes nothing');
  await registerAuthority(j, { address: EXT, origin: 'recovery-key', label: 'rk', backupVerified: true }); s.close();
  s = new FileStore(p); const l = new ExposureJournal(s).ledger(); assert.equal(l.format, 2); assert.equal(l.authorities.get(EXT.toLowerCase())!.backupVerified, true); validateJournalContent(s.readAll(), V); s.close();
  const prefix = before.split('\n').filter(Boolean).slice(0, OLD.length).join('\n') + '\n'; assert.ok(readFileSync(p, 'utf8').startsWith(prefix), 'the original format-1 lines are untouched byte for byte');
  const s3 = new FileStore(join(dir, 'future.jsonl')); await s3.append('journal.format', { v: 9 }); const jf = new ExposureJournal(s3); assert.throws(() => jf.ledger(), JournalUnsupportedFormat); s3.close();
  writeFileSync(join(dir, 'x'), '');
});
test('extension IndexedDB store: same behaviour; the init identity is untouched; a new record needs no database migration', async () => {
  const f = new IDBFactory(); const w = { v: undefined as { length: number; lastHash: string } | undefined, async load() { return w.v; }, async advance(h: { length: number; lastHash: string }) { if (!w.v || h.length > w.v.length) w.v = h; } };
  let s = await IdbStore.open(f, 'j', { mode: 'create', witness: w }); await s.append('journal.init', journalInitData(ID, s.journalId!)); await s.append('account.bound', { account: ACCT }); const id = s.journalId!; s.close();
  s = await IdbStore.open(f, 'j', { mode: 'open', journalId: id, witness: w, nonEmpty: true }); const j = new ExposureJournal(s, { require: 'strict' });
  assert.equal(j.ledger().format, 1); await appendV2(j, 'authority.registered', { address: EXT, origin: 'external', label: 'ext' }); s.close();
  s = await IdbStore.open(f, 'j', { mode: 'open', journalId: id, witness: w, nonEmpty: true });
  assert.equal(new ExposureJournal(s).ledger().authorities.size, 1); validateJournalContent(s.readAll(), { identity: ID, journalId: id, requireInit: true }); s.close();
});
