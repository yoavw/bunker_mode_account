// R3a section 1: importer evidence classes (verified authentication / recoverable with unknown provenance / alternative digest / unparseable); exposure is kept conservatively and never reduced by ineligibility.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { concat, numberToHex, pad, toHex } from 'viem';
import type { Hex } from 'viem';
import { buildOperationArtifact, importOperationArtifact, inspectSignature } from '../src/artifact/operation.ts';
import type { SubmissionChecker } from '../src/artifact/operation.ts';
import { exposureByAddress, exposureReport } from '../src/session.ts';
import { attachSignature } from '../src/sign/offline.ts';
import { createSessionRef } from '../src/plan/reserve.ts';
import { binding, freshSession, K, KEYS, makeWorld, planOk, SKIP } from './planworld.ts';
import { harnessSign } from './signworld.ts';

const checker = (o: { nonce?: bigint } = {}): SubmissionChecker => ({ async head() { return { number: 1000n, hash: `0x${'11'.repeat(32)}` }; }, async implementationTrusted() { return true; }, async keyState(a) { return a.toLowerCase() === K.A.toLowerCase() ? 1 : 0; }, async nonce() { return o.nonce ?? 7n; } });
const kindsOf = (s: ReturnType<typeof freshSession>, a: string) => (exposureByAddress(s).get(a.toLowerCase()) ?? []).map((e) => e.kind);
/** structurally valid 65 bytes that nobody signed (r, s arbitrary scalars) */
const garbage = (seed: number): Hex => concat([pad(toHex(0x1234567890abcdefn * BigInt(seed)), { size: 32 }), pad(toHex(0x0fedcba098765432n * BigInt(seed) + 1n), { size: 32 }), numberToHex(31, { size: 1 })]);

test('a signature that verifies against the stated authority over the reviewed operation is `verified-authentication` (kind signed, level exposed)', SKIP, async () => {
  const w = makeWorld(); const plan = await planOk(w); const sig = await harnessSign(KEYS.A, plan.userOpHash);
  const r = await importOperationArtifact(buildOperationArtifact(plan, { signature: sig }), { session: freshSession(), context: binding(), source: 'f', checker: checker() });
  assert.equal(r.signatureValid, true); assert.equal(r.evidenceClass, 'verified-authentication'); assert.equal(r.evidence.find((e) => e.address === K.A)!.class, 'verified-authentication');
  assert.ok(r.evidence.filter((e) => e.address !== K.A).every((e) => e.class === 'alternative-digest'));   // (a v 27/28 signature also has a typed-data reading: another key, kept conservatively as alternative-digest)
  assert.ok(kindsOf(r.session, K.A).includes('signed')); assert.equal(exposureReport(r.session, K.A).level, 'exposed'); assert.match(r.evidence[0]!.statement, /verified authentication signature/);
});
test('arbitrary recoverable material (ECDSA recovery yields SOME key from structurally valid values) is `recoverable-unknown-provenance`: kept conservatively, but NOT labelled as a verified signature', SKIP, async () => {
  const w = makeWorld(); const plan = await planOk(w);
  const r = await importOperationArtifact(buildOperationArtifact(plan, { signature: garbage(3) }), { session: freshSession(), context: binding(), source: 'f', checker: checker() });
  assert.equal(r.signatureValid, false); assert.equal(r.exposureRecorded, true); assert.ok(r.evidence.length >= 1 && r.evidence.every((e) => e.class === 'recoverable-unknown-provenance'));
  const who = r.evidence[0]!.address; assert.ok(kindsOf(r.session, who).every((k) => k === 'recoverable-unknown-provenance')); assert.equal(exposureReport(r.session, who).level, 'possibly-exposed');
  assert.match(r.evidence[0]!.statement, /provenance UNKNOWN/); assert.equal(r.evidenceClass, 'recoverable-unknown-provenance');
});
test('the key a genuine signature recovers to under an ALTERNATIVE digest interpretation only (the artifact\'s claimed hash, an altered operation) is `alternative-digest`', SKIP, async () => {
  const w = makeWorld(); const plan = await planOk(w); const sig = await harnessSign(KEYS.A, plan.userOpHash);
  const art = buildOperationArtifact(plan, { signature: sig }); const altered = { ...art, operation: { ...art.operation, callGasLimit: art.operation.callGasLimit + 1n } };
  const r = await importOperationArtifact(altered, { session: freshSession(), context: binding(), source: 'f', checker: checker() });
  assert.equal(r.signatureValid, false); assert.equal(r.evidence.find((e) => e.address === K.A)!.class, 'alternative-digest'); assert.deepEqual(kindsOf(r.session, K.A), ['alternative-digest']); assert.equal(exposureReport(r.session, K.A).level, 'possibly-exposed');
  const ins = await inspectSignature(sig, plan.userOpHash, K.B); assert.equal(ins.valid, false); assert.equal(ins.evidence.find((e) => e.address === K.A)!.class, 'recoverable-unknown-provenance');   // wrong stated authority: a genuine recoverable key of unknown provenance relative to this claim
});
test('unparseable signature material: NO conclusion and no exposure record (and the importer says so); an unparseable file likewise', SKIP, async () => {
  const w = makeWorld(); const plan = await planOk(w);
  for (const bad of ['0x1234', `0x${'00'.repeat(65)}`, `0x${'ff'.repeat(64)}63`, 'not hex']) {
    const r = await importOperationArtifact({ ...buildOperationArtifact(plan), operation: { ...buildOperationArtifact(plan).operation, signature: bad as Hex } }, { session: freshSession(), context: binding(), source: 'f', checker: checker() });
    assert.equal(r.evidenceClass, 'unparseable', bad); assert.deepEqual(r.evidence, []); assert.equal(r.exposureRecorded, false); assert.equal(r.signatureValid, false);
  }
  const u = await importOperationArtifact('{ not json', { session: freshSession(), context: binding(), source: 'f' }); assert.equal(u.status, 'unparseable'); assert.equal(u.evidenceClass, 'unparseable'); assert.match(u.note, /NOT evidence that no signature exists/);
});
test('exposure is NEVER reduced by ineligibility: stale nonce, retired authenticator, foreign binding, implementation untrusted all keep every recorded class', SKIP, async () => {
  const w = makeWorld(); const plan = await planOk(w); const sig = await harnessSign(KEYS.A, plan.userOpHash); const art = buildOperationArtifact(plan, { signature: sig });
  const stale = await importOperationArtifact(art, { session: freshSession(), context: binding(), source: 'f', checker: checker({ nonce: 9n }) });
  assert.equal(stale.submissionEligibility, 'stale-nonce'); assert.equal(exposureReport(stale.session, K.A).level, 'exposed'); assert.equal(stale.exposureRecorded, true);
  const foreign = await importOperationArtifact(art, { session: freshSession(), context: { ...binding(), chainId: 5 }, source: 'f', checker: checker() }); assert.equal(foreign.submissionEligibility, 'binding-mismatch'); assert.equal(exposureReport(foreign.session, K.A).level, 'exposed');
  const g = await importOperationArtifact(buildOperationArtifact(plan, { signature: garbage(5) }), { session: stale.session, context: binding(), source: 'g', checker: checker({ nonce: 9n }) });
  assert.equal(exposureReport(g.session, K.A).level, 'exposed');   // a later, weaker import never lowers an earlier stronger record
  for (const e of stale.session.exposure) assert.ok(g.session.exposure.some((x) => x.address === e.address && x.kind === e.kind));
});
test('an externally attached bare signature is classified the same way', SKIP, async () => {
  const w = makeWorld(); const plan = await planOk(w); const ref = createSessionRef(freshSession());
  const bad = await attachSignature(plan, garbage(3), ref, 'ledger-live'); assert.equal(bad.status, 'invalid'); assert.equal(bad.status === 'invalid' && bad.exposureRecorded, true);
  assert.ok(ref.state.exposure.length >= 1 && ref.state.exposure.every((e) => e.kind === 'recoverable-unknown-provenance'));
  const good = await attachSignature(plan, await harnessSign(KEYS.A, plan.userOpHash), ref, 'ledger-live'); assert.equal(good.status, 'signed'); assert.ok(ref.state.exposure.some((e) => e.address === K.A && e.kind === 'signed'));
});
test('the session file round-trips the new exposure kinds and keeps them distinct (merge only adds)', SKIP, async () => {
  const { parseSession, serializeSession, mergeSessions } = await import('../src/session.ts');
  const w = makeWorld(); const plan = await planOk(w);
  const r = await importOperationArtifact(buildOperationArtifact(plan, { signature: garbage(3) }), { session: freshSession(), context: binding(), source: 'f', checker: checker() });
  const text = serializeSession(r.session); const back = parseSession(text); assert.deepEqual(back.exposure, r.session.exposure); assert.ok(back.exposure.every((e) => e.kind === 'recoverable-unknown-provenance'));
  const merged = mergeSessions(r.session, freshSession()); assert.ok(merged.exposure.length >= r.session.exposure.length);
  assert.throws(() => parseSession(text.replace('recoverable-unknown-provenance', 'whatever')), /kind/);
});
