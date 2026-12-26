// Local signer and the common flow: intent BEFORE the signer, the digest is the recomputed hash, independent verification, refusals record nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hashMessage, hexToBigInt, recoverAddress } from 'viem';
import { fromKeystore } from '../src/local.ts';
import { MnemonicAccess } from '../src/local.ts';
import { LocalSigner } from '../src/sign/local.ts';
import { signPlan, userSelected } from '../src/sign/flow.ts';
import type { SignerPort, SignOutcome } from '../src/sign/flow.ts';
import { recordOf } from '../src/plan/reserve.ts';
import { aggregateExposure, exposureReport } from '../src/session.ts';
import { SECP256K1_N, recoverSigner } from '../src/signature.ts';
import { fixture } from './helpers.ts';
import { K, KEYS, keyAccess, scenario } from './signworld.ts';
import { SKIP, makeWorld } from './planworld.ts';

test('local key: signs, the signature recovers to the authenticator in account format (v 31/32, low s); the intent was recorded BEFORE the signer ran; the digest is the recomputed hash', SKIP, async () => {
  const s = await scenario(); let seenStatus: string | undefined; let seenHash: string | undefined;
  const inner = new LocalSigner({ access: keyAccess() });
  const spy: SignerPort = { kind: 'local', describe: () => 'spy', preflight: (r) => inner.preflight!(r), sign: async (req): Promise<SignOutcome> => { seenStatus = recordOf(s.ref.state, s.plan)?.status; seenHash = req.userOpHash; return inner.sign(req); } };
  const r = await signPlan(s.plan, userSelected(K.A), spy, s.ref, s.opts);
  assert.equal(r.status, 'signed'); if (r.status !== 'signed') return;
  assert.equal(seenStatus, 'intent-recorded'); assert.equal(seenHash, s.plan.userOpHash);
  assert.ok(['1f', '20'].includes(r.signature.slice(-2))); assert.ok(hexToBigInt(`0x${r.signature.slice(66, 130)}`) <= SECP256K1_N >> 1n);
  assert.equal(await recoverSigner(s.plan.userOpHash, r.signature), K.A);
  assert.equal(r.signedOperation.operation.signature, r.signature); assert.equal(r.signedOperation.plan.planHash, s.plan.planHash);
  assert.equal(recordOf(s.ref.state, s.plan)!.status, 'signed'); assert.equal(exposureReport(s.ref.state, K.A).level, 'exposed');
  // standard EIP-191 check by a third path (viem)
  const raw = r.signature; const v = Number(`0x${raw.slice(130)}`) - 31;
  assert.equal(await recoverAddress({ hash: hashMessage({ raw: s.plan.userOpHash }), signature: { r: `0x${raw.slice(2, 66)}`, s: `0x${raw.slice(66, 130)}`, yParity: v } }), K.A);
});
test('a key that does not control the authenticator is refused in the preflight: no intent, no exposure, nothing recorded', SKIP, async () => {
  const s = await scenario(); const before = s.ref.state;
  const r = await signPlan(s.plan, userSelected(K.A), new LocalSigner({ access: keyAccess(KEYS.B) }), s.ref, s.opts);
  assert.equal(r.status, 'refused'); assert.equal(r.status === 'refused' && r.stage, 'preflight'); assert.equal(r.status === 'refused' && r.code, 'local-address-mismatch');
  assert.equal(s.ref.state, before); assert.equal(aggregateExposure(s.ref.state).size, 0);
});
test('the authority must be the USER\'s explicit choice and the plan\'s authenticator: never selected or substituted here', SKIP, async () => {
  const s = await scenario(); const signer = new LocalSigner({ access: keyAccess() });
  const a = await signPlan(s.plan, { address: K.A, selectedBy: 'auto' as never }, signer, s.ref, s.opts); assert.equal(a.status === 'refused' && a.code, 'authority-not-user-selected');
  const b = await signPlan(s.plan, userSelected(K.B), signer, s.ref, s.opts); assert.equal(b.status === 'refused' && b.code, 'authority-not-plan-authenticator');
  assert.equal(s.ref.state.plans.length, 0);
});
test('verification failures abort BEFORE the signer is invoked and before any intent: stale nonce, authenticator retired, altered plan', SKIP, async () => {
  const s = await scenario(); let called = 0; const signer: SignerPort = { kind: 'local', describe: () => 'x', sign: async () => { called++; return { kind: 'uncertain', reason: 'x' }; } };
  s.w.nonce = 9n; const a = await signPlan(s.plan, userSelected(K.A), signer, s.ref, s.opts); assert.equal(a.status === 'refused' && a.stage, 'verify'); assert.ok(a.status === 'refused' && a.failures!.some((f) => f.code === 'stale-nonce')); s.w.nonce = 7n;
  s.w.chain.keys.set(K.A.toLowerCase(), 2); const b = await signPlan(s.plan, userSelected(K.A), signer, s.ref, s.opts); assert.ok(b.status === 'refused' && b.failures!.some((f) => f.code === 'authenticator-not-active')); s.w.chain.keys.set(K.A.toLowerCase(), 1);
  const altered = { ...s.plan, operation: { ...s.plan.operation, callData: `${s.plan.operation.callData}00` } } as typeof s.plan;
  const c = await signPlan(altered, userSelected(K.A), signer, s.ref, s.opts); assert.ok(c.status === 'refused' && c.failures!.some((f) => f.code === 'operation-shape' || f.code === 'plan-hash-mismatch'));
  assert.equal(called, 0); assert.equal(s.ref.state.plans.length, 0);
});
test('a signer that returns a wrong-signer or malformed signature: UNCERTAIN (never signed); the exposure is kept; the identical plan needs an explicit retry', SKIP, async () => {
  const s = await scenario(); const bad: SignerPort = { kind: 'local', describe: () => 'bad', sign: async () => ({ kind: 'signed', signature: `0x${'11'.repeat(65)}` }) };
  const r = await signPlan(s.plan, userSelected(K.A), bad, s.ref, s.opts); assert.equal(r.status, 'uncertain'); assert.match(r.status === 'uncertain' ? r.reason : '', /invalid-signature/);
  assert.equal(recordOf(s.ref.state, s.plan)!.outcome, 'uncertain'); assert.equal(exposureReport(s.ref.state, K.A).level, 'possibly-exposed');
  const again = await signPlan(s.plan, userSelected(K.A), new LocalSigner({ access: keyAccess() }), s.ref, s.opts); assert.equal(again.status === 'refused' && again.code, 'retry-not-authorized');
});
test('a signer that throws is UNCERTAIN (a signature may have been produced)', SKIP, async () => {
  const s = await scenario(); const boom: SignerPort = { kind: 'local', describe: () => 'boom', sign: async () => { throw new Error('device exploded'); } };
  const r = await signPlan(s.plan, userSelected(K.A), boom, s.ref, s.opts); assert.equal(r.status, 'uncertain'); assert.equal(recordOf(s.ref.state, s.plan)!.status, 'intent-recorded');
});
test('overlapping signing of the same plan is refused (in-memory lock) and a signed plan is not signed again', SKIP, async () => {
  const s = await scenario(); let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
  const slow: SignerPort = { kind: 'local', describe: () => 'slow', sign: async (req) => { await gate; return new LocalSigner({ access: keyAccess() }).sign(req); } };
  const first = signPlan(s.plan, userSelected(K.A), slow, s.ref, s.opts); await new Promise((r) => setTimeout(r, 50));
  const second = await signPlan(s.plan, userSelected(K.A), new LocalSigner({ access: keyAccess() }), s.ref, s.opts); assert.equal(second.status === 'refused' && second.code, 'signing-in-progress');
  release(); assert.equal((await first).status, 'signed');
  const third = await signPlan(s.plan, userSelected(K.A), new LocalSigner({ access: keyAccess() }), s.ref, s.opts); assert.equal(third.status === 'refused' && third.code, 'already-signed');
});
test('keystore-derived and mnemonic-derived keys sign too (no network); a disposed key access cannot', SKIP, async () => {
  const w = makeWorld();
  const ks = await fromKeystore(fixture('keystore-pbkdf2.json'), 'test-password-3'); w.chain.keys.set(ks.address.toLowerCase(), 1);
  const s = await scenario({ authenticator: { address: ks.address, control: { kind: 'imported-key' } } }, w);
  const r = await signPlan(s.plan, userSelected(ks.address), new LocalSigner({ access: ks }), s.ref, s.opts); assert.equal(r.status, 'signed'); assert.equal(await recoverSigner(s.plan.userOpHash, r.status === 'signed' ? r.signature : '0x'), ks.address);
  const m = new MnemonicAccess('test test test test test test test test test test test junk'); const path = "m/44'/60'/0'/9999'/1337'/0'/1'/0'"; const addr = m.addressAtPath(path); w.chain.keys.set(addr.toLowerCase(), 1);
  const s2 = await scenario({ authenticator: { address: addr, control: { kind: 'imported-key' } } }, w);
  const r2 = await signPlan(s2.plan, userSelected(addr), new LocalSigner({ mnemonic: m, path }), s2.ref, s2.opts); assert.equal(r2.status, 'signed');
  const k = keyAccess(); k.dispose(); const s3 = await scenario(); const r3 = await signPlan(s3.plan, userSelected(K.A), new LocalSigner({ access: k }), s3.ref, s3.opts); assert.equal(r3.status === 'refused' && r3.code, 'local-key-unavailable');
});
