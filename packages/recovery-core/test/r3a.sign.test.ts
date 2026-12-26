// R3a section 2: a PREPARED plan must not bypass exposure imported afterwards (replacement and addition authorities are revalidated against the CURRENT session before any signer is invoked, the plan's own
// reservation accounted for); explicit informed overrides; signing coordination keyed by account AND authenticating address across plans, independent of any UI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LocalSigner } from '../src/sign/local.ts';
import { signingInFlight, signPlan, userSelected } from '../src/sign/flow.ts';
import type { SignerPort } from '../src/sign/flow.ts';
import { exportForExternalSigning } from '../src/sign/offline.ts';
import { BackupLedger } from '../src/replacement/ledger.ts';
import { createSessionRef, planIdOf, reservePlan } from '../src/plan/reserve.ts';
import { recordExposure } from '../src/session.ts';
import { revalidateAuthorities } from '../src/plan/eligibility.ts';
import { buildPlan } from '../src/plan/planner.ts';
import { baseInput, freshSession, K, KEYS, makeWorld, pasted, planOk, SKIP } from './planworld.ts';
import { keyAccess, scenario } from './signworld.ts';

const ev = (address: string, source: string, kind: 'recoverable-unknown-provenance' | 'alternative-digest' | 'signed' = 'recoverable-unknown-provenance') => ({ address: address as `0x${string}`, account: freshSession().account, chainId: 1337, planHash: `0x${'77'.repeat(32)}` as `0x${string}`, kind, source });
const local = (pk = KEYS.A) => new LocalSigner({ access: keyAccess(pk) });

test('REGRESSION: prepare a plan with replacement R, THEN import evidence that R\'s public key is recoverable: signing the existing plan is refused (no intent, no signer call); a NEW explicit informed override signs', SKIP, async () => {
  const s = await scenario(); assert.equal(reservePlan(s.ref, s.plan).ok, true);
  s.ref.state = recordExposure(s.ref.state, ev(K.F1, 'imported:later'));
  let called = 0; const spy: SignerPort = { kind: 'local', describe: () => 'spy', preflight: async () => { called++; return { ok: true }; }, sign: async () => { called++; throw new Error('must not be called'); } };
  const r = await signPlan(s.plan, userSelected(K.A), spy, s.ref, s.opts); assert.equal(r.status, 'refused'); assert.equal(r.status === 'refused' && r.stage, 'exposure'); assert.equal(r.status === 'refused' && r.code, 'address-exposed'); assert.equal(called, 0);
  assert.equal(s.ref.state.plans[0]!.status, 'reserved');                                                                  // no intent was recorded
  const ex = await exportForExternalSigning(s.plan, userSelected(K.A), s.ref, s.opts); assert.equal(ex.status, 'refused');   // the offline path is gated too
  const bad = await signPlan(s.plan, userSelected(K.A), local(), s.ref, { ...s.opts, exposureOverrides: [{ address: K.F1, reason: '' }] }); assert.equal(bad.status === 'refused' && bad.code, 'override-invalid');
  const ok = await signPlan(s.plan, userSelected(K.A), local(), s.ref, { ...s.opts, exposureOverrides: [{ address: K.F1, reason: 'a hardware address of mine; the evidence is a test file' }] }); assert.equal(ok.status, 'signed');
});
test('the same applies to an ADDITION, and to a plan that was never reserved; an exposure of ANOTHER address does not matter', SKIP, async () => {
  const s = await scenario({ additions: [pasted(K.F2)] });
  s.ref.state = recordExposure(s.ref.state, ev(K.F3, 'imported:unrelated')); assert.equal((await signPlan(s.plan, userSelected(K.A), local(), s.ref, s.opts)).status, 'signed');
  const t = await scenario({ additions: [pasted(K.F2)] }); t.ref.state = recordExposure(t.ref.state, ev(K.F2, 'imported:later', 'alternative-digest'));
  const r = await signPlan(t.plan, userSelected(K.A), local(), t.ref, t.opts); assert.equal(r.status === 'refused' && r.code, 'address-exposed'); assert.match(r.status === 'refused' ? r.detail : '', new RegExp(K.F2));
});
test('an override RECORDED in the plan covers only the evidence it saw: evidence added afterwards needs a new override; the plan\'s own reservation is not a conflict, another plan\'s is', SKIP, async () => {
  const w = makeWorld(); const base = createSessionRef(freshSession()); base.state = recordExposure(base.state, ev(K.F1, 'imported:before'));
  const plan = await planOk(w, { session: base.state, overrideExposure: { address: K.F1, reason: 'I know about the earlier evidence' } }); assert.equal(plan.overrides.exposure.length, 1);
  const ref = createSessionRef(base.state); const opts = { reader: w.reader, backups: new BackupLedger() };
  assert.deepEqual(revalidateAuthorities(plan, ref.state), []);                                                                              // covered at preparation
  assert.equal(reservePlan(ref, plan).ok, true); assert.deepEqual(revalidateAuthorities(plan, ref.state), []);                              // own reservation accounted for
  ref.state = recordExposure(ref.state, ev(K.F1, 'imported:after', 'alternative-digest'));
  const r = await signPlan(plan, userSelected(K.A), local(), ref, opts); assert.equal(r.status === 'refused' && r.code, 'address-exposed'); assert.match(r.status === 'refused' ? r.detail : '', /AFTER the earlier override/);
  assert.equal((await signPlan(plan, userSelected(K.A), local(), ref, { ...opts, exposureOverrides: [{ address: K.F1, reason: 'seen both' }] })).status, 'signed');
  // another plan holds the reservation of F1
  const w2 = makeWorld(); const other = await planOk(w2, { replacement: pasted(K.F2) }); const ref2 = createSessionRef(freshSession()); reservePlan(ref2, other);
  const mine = await planOk(w2, { replacement: pasted(K.F1) }); const fake = { ...mine, replacement: { ...mine.replacement, address: K.F2 } };
  const conflicts = revalidateAuthorities(fake, ref2.state); assert.equal(conflicts[0]!.code, 'address-reserved'); assert.equal(planIdOf(other) === planIdOf(fake), false);
});
test('core signing COORDINATION: while one signing action is in flight, another plan for the same account or the same authenticating address is refused; the same plan too; released afterwards; nothing recorded for refused attempts', SKIP, async () => {
  const w = makeWorld(); const ref = createSessionRef(freshSession()); const opts = { reader: w.reader, backups: new BackupLedger() };
  const p1 = await planOk(w, { session: ref.state }); const p2 = await planOk(w, { session: ref.state, authenticator: { address: K.B, control: { kind: 'imported-key' } }, replacement: pasted(K.F2), controls: [{ address: K.A, kind: 'provider-listed' }] });
  const p3 = await planOk(w, { session: ref.state, replacement: pasted(K.F3) });     // same authenticator A, another plan
  let release!: () => void; const gate = new Promise<void>((r) => (release = r)); let entered!: () => void; const inside = new Promise<void>((r) => (entered = r));
  const inner = local(); const slow: SignerPort = { kind: 'local', describe: () => 'slow', preflight: async () => ({ ok: true }), sign: async (req) => { entered(); await gate; return inner.sign(req); } };
  const first = signPlan(p1, userSelected(K.A), slow, ref, opts); await inside;
  const sameAccount = await signPlan(p2, userSelected(K.B), local(KEYS.B), ref, opts); assert.equal(sameAccount.status === 'refused' && sameAccount.code, 'signing-coordination-conflict'); assert.equal(sameAccount.status === 'refused' && sameAccount.stage, 'busy');
  const sameAuth = await signPlan(p3, userSelected(K.A), local(), ref, opts); assert.equal(sameAuth.status === 'refused' && sameAuth.stage, 'busy');
  const samePlan = await signPlan(p1, userSelected(K.A), local(), ref, opts); assert.equal(samePlan.status === 'refused' && samePlan.code, 'signing-in-progress');
  assert.equal(signingInFlight().length, 3); release(); assert.equal((await first).status, 'signed'); assert.deepEqual(signingInFlight(), []);
  assert.deepEqual(ref.state.plans.map((p) => p.planId), [planIdOf(p1)]);
  assert.equal((await signPlan(p2, userSelected(K.B), local(KEYS.B), ref, opts)).status, 'signed');      // released: the next plan may proceed (its exposure consequences are the session's, not this lock's)
  // released also when the signer throws or the gate refuses
  const throwing: SignerPort = { kind: 'local', describe: () => 'x', sign: async () => { throw new Error('boom'); } }; const w3 = makeWorld(); const s3 = await scenario({}, w3); assert.equal((await signPlan(s3.plan, userSelected(K.A), throwing, s3.ref, s3.opts)).status, 'uncertain'); assert.deepEqual(signingInFlight(), []);
  void buildPlan; void baseInput;
});
