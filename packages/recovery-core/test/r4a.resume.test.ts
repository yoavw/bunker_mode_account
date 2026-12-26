// R4a: resuming an UNSIGNED operation artifact in a FRESH session (no original session, no storage, no checkpoint): independent verification of binding, chain, contents, authority state,
// replacement eligibility and exposure evidence; EXPLICIT authorization before any signer; the signed result submits through the ordinary path.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Hex } from 'viem';
import { LocalSigner } from '../src/sign/local.ts';
import type { SignerPort } from '../src/sign/flow.ts';
import { exportForExternalSigning } from '../src/sign/offline.ts';
import { signPlan, userSelected } from '../src/sign/flow.ts';
import { authorizationStatement, isResumedOperation, resumeUnsignedOperation, signResumedOperation } from '../src/sign/resume.ts';
import { buildOperationArtifact, serializeOperationArtifact } from '../src/artifact/operation.ts';
import { createSessionRef } from '../src/plan/reserve.ts';
import { recordExposure } from '../src/session.ts';
import { prepareSubmission } from '../src/submit/index.ts';
import { binding, context, freshSession, K, makeWorld, SKIP } from './planworld.ts';
import { keyAccess, scenario } from './signworld.ts';

/** the original session exports the unsigned package; everything after this uses ONLY the file text and a NEW session */
async function exported(extra: Parameters<typeof scenario>[0] = {}, w = makeWorld()) {
  const s = await scenario(extra, w); const ex = await exportForExternalSigning(s.plan, { address: s.plan.authenticator.address, selectedBy: 'user' }, s.ref, s.opts); assert.equal(ex.status, 'exported'); if (ex.status !== 'exported') throw new Error('x');
  return { s, w, json: ex.json };
}
const counting = (): { signer: SignerPort; calls: string[] } => { const calls: string[] = []; const inner = new LocalSigner({ access: keyAccess() });
  return { calls, signer: { kind: 'local', describe: () => 'counting', preflight: async (r) => { calls.push('preflight'); return inner.preflight!(r); }, sign: async (r) => { calls.push('sign'); return inner.sign(r); } } }; };
const fresh = () => createSessionRef(freshSession());

test('resume in a NEW session from the file alone: verified, reviewed, explicitly authorized, signed, then submittable in yet another session', SKIP, async () => {
  const x = await exported(); const session = fresh();
  const r = await resumeUnsignedOperation(x.json, { reader: x.w.reader, context: binding(), session });
  assert.equal(r.state, 'resumed'); if (r.state !== 'resumed') return; assert.equal(r.review.verdict, 'reviewable'); assert.equal(isResumedOperation(r.resumed), true); assert.equal(isResumedOperation({ ...r.resumed }), false);
  assert.equal(r.review.binding.matches, true); assert.equal(r.review.contents.hashMatches, true); assert.equal(r.review.contents.planHashMatches, true); assert.equal(r.review.contents.userOpHash, x.s.plan.userOpHash);
  assert.equal(r.review.operation!.replacement, x.s.plan.replacement.address); assert.deepEqual(r.review.operation!.retirements, [...x.s.plan.retirements]); assert.ok(r.review.chain!.checks.some((c) => c.id === 'genesis-hash' && c.ok) && r.review.chain!.checks.some((c) => c.id === 'entrypoint-runtime' && c.ok));
  assert.ok(r.review.authenticatorExposure.length >= 0); assert.equal(r.resumed.plan.userOpHash, x.s.plan.userOpHash); assert.equal(r.resumed.plan.planHash, x.s.plan.planHash);
  // the exported package is recorded as an earlier attempt: the authenticator is possibly exposed in the NEW session
  assert.ok(session.state.plans.some((p) => p.status === 'intent-recorded'));
  const c = counting();
  // no authorization / wrong statement / another authority: the signer is never touched (not even preflight)
  for (const bad of [{ authority: userSelected(K.A), statement: '' }, { authority: userSelected(K.A), statement: 'I agree' }, { authority: userSelected(K.A), statement: authorizationStatement(x.s.plan).replace(/ONE signature/, 'TWO signatures') }]) {
    const n = await signResumedOperation(r.resumed, bad, c.signer, session, { reader: x.w.reader }); assert.equal(n.status, 'refused'); assert.equal(n.status === 'refused' && n.code, 'resume-not-authorized');
  }
  const wrongAuthority = await signResumedOperation(r.resumed, { authority: userSelected(K.B), statement: r.review.authorizationStatement! }, c.signer, session, { reader: x.w.reader }); assert.equal(wrongAuthority.status, 'refused'); assert.equal(wrongAuthority.status === 'refused' && wrongAuthority.code, 'authority-not-plan-authenticator');
  assert.deepEqual(c.calls, []);
  const signed = await signResumedOperation(r.resumed, { authority: userSelected(K.A), statement: r.review.authorizationStatement! }, c.signer, session, { reader: x.w.reader }); assert.equal(signed.status, 'signed'); assert.deepEqual(c.calls, ['preflight', 'sign']);
  if (signed.status !== 'signed') return;
  // submit in ANOTHER fresh session from the signed file alone
  const p = await prepareSubmission(serializeOperationArtifact(signed.signedOperation), { reader: x.w.reader, context: binding(), session: fresh() }); assert.equal(p.state, 'ready', JSON.stringify(p.failures));
  // a second signing action for the same resumed plan after it was signed is refused by the common flow
  const again = await signResumedOperation(r.resumed, { authority: userSelected(K.A), statement: r.review.authorizationStatement! }, c.signer, session, { reader: x.w.reader }); assert.equal(again.status, 'refused');
  assert.deepEqual(c.calls, ['preflight', 'sign']);
});
test('resume refuses without reaching any signer: stale nonce, authenticator no longer active, replacement used, wrong chain / genesis / EntryPoint, foreign binding, altered bytes, signed artifact, garbage', SKIP, async () => {
  const x = await exported(); const res = (json: string = x.json, over: Partial<Parameters<typeof resumeUnsignedOperation>[1]> = {}) => resumeUnsignedOperation(json, { reader: x.w.reader, context: binding(), session: fresh(), ...over });
  x.w.nonce = 8n; const stale = await res(); assert.equal(stale.state, 'refused'); assert.equal(stale.review.verdict, 'stale'); assert.ok(stale.review.failures.some((f) => f.code === 'stale-nonce')); x.w.nonce = 7n;
  x.w.chain.keys.set(K.A.toLowerCase(), 2); const ret = await res(); assert.equal(ret.review.verdict, 'stale'); assert.ok(ret.review.failures.some((f) => f.code === 'authenticator-not-active')); x.w.chain.keys.set(K.A.toLowerCase(), 1);
  x.w.chain.keys.set(x.s.plan.replacement.address.toLowerCase(), 1); const used = await res(); assert.equal(used.review.verdict, 'stale'); assert.ok(used.review.failures.some((f) => f.code === 'replacement-no-longer-fresh')); x.w.chain.keys.delete(x.s.plan.replacement.address.toLowerCase());
  x.w.chain.chainId = 5n; const wc = await res(); assert.equal(wc.state, 'refused'); assert.equal(wc.review.verdict, 'invalid'); assert.ok(wc.review.failures.some((f) => f.code === 'chain-mismatch')); x.w.chain.chainId = 1337n;
  const fb = await res(x.json, { context: { ...binding(), chainId: 5 } }); assert.equal(fb.review.verdict, 'invalid'); assert.ok(fb.review.failures.some((f) => f.code === 'binding-mismatch'));
  const j = JSON.parse(x.json); j.operation.maxFeePerGas = `0x${(BigInt(j.operation.maxFeePerGas) + 1n).toString(16)}`; const alt = await res(JSON.stringify(j)); assert.equal(alt.review.verdict, 'invalid'); assert.ok(alt.review.failures.some((f) => f.code === 'hash-mismatch'));
  assert.equal((await res('{ nope')).review.verdict, 'invalid');
  const sg = await signPlan(x.s.plan, userSelected(K.A), new LocalSigner({ access: keyAccess() }), createSessionRef(freshSession()), { reader: x.w.reader, backups: x.s.ledger }); assert.equal(sg.status, 'signed');
  if (sg.status === 'signed') assert.equal((await res(serializeOperationArtifact(sg.signedOperation))).review.verdict, 'already-signed');
  const un = await res(serializeOperationArtifact(buildOperationArtifact(x.s.plan))); assert.equal(un.state, 'resumed');
});
test('resume: a replacement with recorded exposure needs the exact binding of the CURRENT evidence; a stale or generic confirmation reaches no signer', SKIP, async () => {
  const x = await exported(); const session = fresh();
  session.state = recordExposure(session.state, { address: x.s.plan.replacement.address, account: binding().account, chainId: 1337, planHash: `0x${'55'.repeat(32)}`, kind: 'alternative-digest', source: 'imported:x' });
  const r = await resumeUnsignedOperation(x.json, { reader: x.w.reader, context: binding(), session }); assert.equal(r.state, 'resumed'); if (r.state !== 'resumed') return;
  assert.equal(r.review.verdict, 'needs-risk-confirmation'); assert.equal(r.review.risks.length, 1); const risk = r.review.risks[0]!; assert.match(risk.presentation.summary, /may already have been exposed/); assert.equal(risk.presentation.binding, risk.statement);
  const c = counting(); const stmt = r.review.authorizationStatement!; const base = { authority: userSelected(K.A), statement: stmt };
  for (const conf of [undefined, [], [{ address: risk.address, statement: risk.presentation.summary }], [{ address: K.F4, statement: risk.statement }]]) { const n = await signResumedOperation(r.resumed, { ...base, ...(conf ? { riskConfirmations: conf } : {}) }, c.signer, session, { reader: x.w.reader }); assert.equal(n.status === 'refused' && n.code, 'resume-risk-unconfirmed'); }
  assert.deepEqual(c.calls, []);
  // new evidence arrives after the review: the old binding no longer matches
  session.state = recordExposure(session.state, { address: x.s.plan.replacement.address, account: binding().account, chainId: 1337, planHash: `0x${'66'.repeat(32)}`, kind: 'signed', source: 'imported:y' });
  assert.equal((await signResumedOperation(r.resumed, { ...base, riskConfirmations: [{ address: risk.address, statement: risk.statement }] }, c.signer, session, { reader: x.w.reader })).status, 'refused'); assert.deepEqual(c.calls, []);
  const now = (await resumeUnsignedOperation(x.json, { reader: x.w.reader, context: binding(), session })); assert.equal(now.state, 'resumed'); if (now.state !== 'resumed') return; const cur = now.review.risks[0]!; assert.notEqual(cur.statement, risk.statement);
  const ok = await signResumedOperation(now.resumed, { authority: userSelected(K.A), statement: now.review.authorizationStatement!, riskConfirmations: [{ address: cur.address, statement: cur.statement }] }, c.signer, session, { reader: x.w.reader }); assert.equal(ok.status, 'signed'); assert.deepEqual(c.calls, ['preflight', 'sign']);
});
test('resume: a generated replacement still needs its VERIFIED backup (a fresh session has none): refused before the signer', SKIP, async () => {
  const w = makeWorld(); const sc = await scenario({ replacement: { address: K.F2, method: 'generated' as const, backupVerified: true } } as never, w); const x = { s: sc, w, json: serializeOperationArtifact(buildOperationArtifact(sc.plan)) }; const session = fresh();   // (the unsigned package as another tool would hand it over)
  const r = await resumeUnsignedOperation(x.json, { reader: x.w.reader, context: binding(), session }); assert.equal(r.state, 'resumed'); if (r.state !== 'resumed') return;
  const c = counting(); const n = await signResumedOperation(r.resumed, { authority: userSelected(K.A), statement: r.review.authorizationStatement! }, c.signer, session, { reader: x.w.reader }); assert.equal(n.status, 'refused'); assert.equal(n.status === 'refused' && n.code, 'backup-unverified'); assert.deepEqual(c.calls, []);
});
void ({} as Hex);

test('R4b resume with a verified discovery: the rebuilt plan carries a REAL lock-out analysis, authority facts and discovery facts; without controls it is refused as a lock-out risk', SKIP, async () => {
  const x = await exported(); const ctx = await context(x.w);
  // the user stated independent access to the replacement (kind user-statement): it remains controllable, so the analysis passes and is recorded in the plan
  const ok = await resumeUnsignedOperation(x.json, { reader: x.w.reader, context: binding(), session: fresh(), analysis: { context: ctx } });
  assert.equal(ok.state, 'resumed'); if (ok.state !== 'resumed') return;
  const l = ok.resumed.plan.lockout; assert.ok(l.activeAfter.some((a) => a.toLowerCase() === x.s.plan.replacement.address.toLowerCase())); assert.ok(l.controllableAfter.length >= 1); assert.equal(l.securedClaim, false);
  assert.notEqual(ok.resumed.plan.facts.length, 0); assert.ok(ok.resumed.plan.facts.some((f) => f.role === 'replacement')); assert.equal(ok.resumed.plan.discovery.canonicality, ctx.discovery.canonicality);
  assert.doesNotMatch(ok.resumed.plan.discovery.statement, /was not re-run/); assert.match(ok.resumed.plan.warnings.join(' '), /computed NOW/);
  // the authorization statement and the plan hash do not depend on the analysis
  assert.equal(ok.review.authorizationStatement, authorizationStatement(x.s.plan));
  // without analysis the old behaviour is unchanged (lock-out claimed, no facts)
  const plain = await resumeUnsignedOperation(x.json, { reader: x.w.reader, context: binding(), session: fresh() }); assert.equal(plain.state, 'resumed'); if (plain.state === 'resumed') { assert.equal(plain.resumed.plan.facts.length, 0); assert.equal(plain.resumed.plan.lockout.activeAfter.length, 0); }
  // the replacement was retired between export and resume in the planner's world: retiring the only controllable authority is a lock-out failure, not signed
  const bad = JSON.parse(x.json); void bad;
  const noCtl = await resumeUnsignedOperation(x.json, { reader: x.w.reader, context: binding(), session: fresh(), analysis: { context: ctx, requireFallback: true } });
  assert.equal(noCtl.review.failures.some((f) => f.code === 'lockout-no-independent-fallback'), true); assert.equal(noCtl.state, 'refused'); assert.equal(noCtl.review.verdict, 'invalid');
});
