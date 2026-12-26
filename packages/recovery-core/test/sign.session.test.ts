// Backup-verification gate, offline export/import, and the session behaviour around signing (R2_SPEC section 10): plans, reservations, exposure, divergent imported histories.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LocalSigner } from '../src/sign/local.ts';
import { signPlan, userSelected } from '../src/sign/flow.ts';
import { attachSignature, exportForExternalSigning, importSignedOperation } from '../src/sign/offline.ts';
import { parseOperationArtifact } from '../src/artifact/operation.ts';
import { GeneratedReplacement, verifyBackup } from '../src/replacement/index.ts';
import { recordOf } from '../src/plan/reserve.ts';
import { review } from '../src/plan/review.ts';
import { verifyPlan } from '../src/plan/verify.ts';
import { aggregateExposure, exposureReport, importSession, mergeSessions, parseSession, reservations, serializeSession } from '../src/session.ts';
import { buildPlan } from '../src/plan/planner.ts';
import { binding, baseInput, K, KEYS, makeWorld, SKIP, pasted, freshSession } from './planworld.ts';
import { harnessSign, keyAccess, scenario } from './signworld.ts';

const PW = 'a good backup password';
test('generated replacement: the plan CANNOT be signed until the saved backup is verified (also when the planner input claimed it was); then it signs and the secret is dropped', SKIP, async () => {
  const g = GeneratedReplacement.create(); const s = await scenario({ replacement: g.choice() });
  const signer = new LocalSigner({ access: keyAccess() }); const sign = () => signPlan(s.plan, userSelected(K.A), signer, s.ref, s.opts);
  const a = await sign(); assert.equal(a.status === 'refused' && a.code, 'backup-unverified'); assert.equal(s.ref.state.plans.length, 0);             // nothing recorded
  const claimed = await scenario({ replacement: { ...g.choice(), backupVerified: true } }); const b = await signPlan(claimed.plan, userSelected(K.A), signer, claimed.ref, claimed.opts); assert.equal(b.status === 'refused' && b.code, 'backup-unverified');   // a claim is not the ledger
  const saved = g.exportKeystore(PW, {}, { unsafeKdfN: 16384 }).json;
  assert.equal((await verifyBackup(saved, 'not the password', g.address, { ledger: s.ledger, generated: g })).ok, false); assert.equal((await sign()).status === 'refused', true);
  assert.equal((await verifyBackup(saved, PW, g.address, { ledger: s.ledger, generated: g })).ok, true); assert.equal(g.released, true);
  assert.equal((await sign()).status, 'signed');
});
test('a generated ADDITION needs its verified backup too', SKIP, async () => {
  const g = GeneratedReplacement.create(); const s = await scenario({ additions: [g.choice()] });
  const signer = new LocalSigner({ access: keyAccess() }); const a = await signPlan(s.plan, userSelected(K.A), signer, s.ref, s.opts); assert.equal(a.status === 'refused' && a.code, 'backup-unverified');
  await verifyBackup(g.exportKeystore(PW, {}, { unsafeKdfN: 16384 }).json, PW, g.address, { ledger: s.ledger, generated: g }); assert.equal((await signPlan(s.plan, userSelected(K.A), signer, s.ref, s.opts)).status, 'signed');
  assert.match(review(s.plan).warnings.find((x) => x.id.startsWith('generated-addition'))!.text, /not been verified/);
});
test('offline: the INTENT and an exported-for-external-signing exposure are recorded BEFORE the unsigned package is returned; the signature comes back as a bare signature or a signed artifact', SKIP, async () => {
  const s = await scenario({ additions: [pasted(K.F2)] });
  const ex = await exportForExternalSigning(s.plan, userSelected(K.A), s.ref, s.opts); assert.equal(ex.status, 'exported'); if (ex.status !== 'exported') return;
  assert.equal(recordOf(s.ref.state, s.plan)!.status, 'intent-recorded'); assert.equal(exposureReport(s.ref.state, K.A).level, 'possibly-exposed'); assert.ok(s.ref.state.exposure.some((e) => e.kind === 'exported-for-external-signing' && e.address === K.A));
  const art = parseOperationArtifact(ex.json); assert.equal(art.operation.signature, undefined); assert.equal(art.plan.planHash, s.plan.planHash); assert.equal(ex.userOpHash, s.plan.userOpHash);
  // the user signs elsewhere (the harness stands in for the external signer): a bare 65-byte signature
  const sig = await harnessSign(KEYS.A, ex.userOpHash, 'high-s-zero-one'); const att = await attachSignature(s.plan, sig, s.ref, 'ledger-live'); assert.equal(att.status, 'signed');
  assert.equal(recordOf(s.ref.state, s.plan)!.status, 'signed'); if (att.status === 'signed') assert.ok(['1f', '20'].includes(att.signature.slice(-2)));
  // or a signed artifact file produced elsewhere
  const s2 = await scenario({ additions: [pasted(K.F2)] }); const ex2 = await exportForExternalSigning(s2.plan, userSelected(K.A), s2.ref, s2.opts); assert.equal(ex2.status, 'exported');
  const signed = JSON.stringify({ ...JSON.parse((ex2 as { json: string }).json), operation: { ...JSON.parse((ex2 as { json: string }).json).operation, signature: await harnessSign(KEYS.A, s2.plan.userOpHash) } });
  const imp = await importSignedOperation(s2.ref, signed, { context: binding(), source: 'signed.json' }); assert.equal(imp.signatureValid, true); assert.equal(s2.ref.state.plans.find((p) => p.planId.startsWith('p-'))!.status, 'signed');
});
test('offline: a wrong or malformed external signature is recorded as an attempt (uncertain), never accepted; exports are refused when verification fails (no intent)', SKIP, async () => {
  const s = await scenario(); await exportForExternalSigning(s.plan, userSelected(K.A), s.ref, s.opts);
  const bad = await attachSignature(s.plan, await harnessSign(KEYS.B, s.plan.userOpHash), s.ref, 'x'); assert.equal(bad.status, 'invalid'); assert.equal(recordOf(s.ref.state, s.plan)!.outcome, 'uncertain'); assert.notEqual(recordOf(s.ref.state, s.plan)!.status, 'signed');
  assert.equal((await attachSignature(s.plan, '0x1234', s.ref, 'x')).status, 'invalid');
  const t = await scenario(); t.w.nonce = 99n; const r = await exportForExternalSigning(t.plan, userSelected(K.A), t.ref, t.opts); assert.equal(r.status === 'refused' && r.stage, 'verify'); assert.equal(t.ref.state.plans.length, 0); assert.equal(t.ref.state.exposure.length, 0);
});
test('a second plan with the same authenticator after an exported/uncertain attempt: the planner refuses it unless acknowledged; the first plan keeps its reservation', SKIP, async () => {
  const s = await scenario(); await exportForExternalSigning(s.plan, userSelected(K.A), s.ref, s.opts);
  const r = await buildPlan(await baseInput(s.w, { session: s.ref.state, replacement: pasted(K.F5) })); assert.equal(r.ok, false); assert.ok(!r.ok && r.refusals.some((x) => x.code === 'authenticator-uncertain-outcome'));
  const acked = await buildPlan(await baseInput(s.w, { session: s.ref.state, replacement: pasted(K.F5), acknowledgements: [{ kind: 'uncertain-authenticator', text: 'I may have signed the first package elsewhere' }] })); assert.equal(acked.ok, true);
  assert.ok(reservations(s.ref.state).has(s.plan.replacement.address.toLowerCase()));
});
test('divergent imported histories: the same plan id signed in one artifact and merely attempted in another merges conservatively; exposure never drops; exports round trip', SKIP, async () => {
  const a = await scenario(); const b = await scenario(); const signer = new LocalSigner({ access: keyAccess() });
  await exportForExternalSigning(a.plan, userSelected(K.A), a.ref, a.opts);                                          // history 1: only exported
  assert.equal((await signPlan(b.plan, userSelected(K.A), signer, b.ref, b.opts)).status, 'signed');                  // history 2: signed
  assert.equal(a.plan.planHash, b.plan.planHash);
  const merged = mergeSessions(a.ref.state, b.ref.state); assert.equal(merged.plans.length, 1); assert.equal(merged.plans[0]!.status, 'signed'); assert.equal(exposureReport(merged, K.A).level, 'exposed');
  const reimport = importSession(freshSession(), parseSession(serializeSession(a.ref.state)), { source: 'history1.json' }).session; assert.equal(exposureReport(reimport, K.A).level, 'possibly-exposed');
  const both = importSession(reimport, parseSession(serializeSession(b.ref.state)), { source: 'history2.json' }).session; assert.equal(exposureReport(both, K.A).level, 'exposed');
  const back = importSession(both, parseSession(serializeSession(a.ref.state)), { source: 'history1-again.json' }).session; assert.equal(exposureReport(back, K.A).level, 'exposed');   // an older history never lowers it
});
test('restart without a saved session: nothing is classified as unexposed or fresh because history is missing (the review says so)', SKIP, async () => {
  const s = await scenario(); const rv = review(s.plan);
  assert.match(rv.facts.find((f) => f.id === 'authenticator-exposure')!.value, /does NOT mean the key was never exposed/); assert.match(rv.facts.find((f) => f.id === 'replacement-exposure')!.value, /does NOT mean/);
  assert.ok(rv.uncertainties.some((u) => /not evidence of absence/.test(u))); assert.equal(aggregateExposure(freshSession()).size, 0);
});
test('the verification before signing uses a FRESH block: a plan that went stale between review and signing is refused (nonce), and the refusal leaves the session untouched', SKIP, async () => {
  const s = await scenario(); const v = await verifyPlan(s.plan, s.w.reader); assert.equal(v.ok, true);
  s.w.nonce = 8n; const r = await signPlan(s.plan, userSelected(K.A), new LocalSigner({ access: keyAccess() }), s.ref, s.opts);
  assert.equal(r.status === 'refused' && r.stage, 'verify'); assert.equal(s.ref.state.plans.length, 0); assert.equal(makeWorld !== undefined, true);
});
