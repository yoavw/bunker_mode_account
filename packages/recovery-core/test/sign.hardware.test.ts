// Hardware signers over mocks/fakes: Ledger (injected hw-app-eth shape) and Trezor (the packages/signer-trezor FAKE device behind a WebUSB-shaped interface). `[mock]` evidence only:
// no physical device was used. Definite decline only on the explicit cancel codes; disconnects and everything else are UNCERTAIN; the derived address must equal the authenticator.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getAddress, hexToBytes } from 'viem';
import { createFakeTrezor } from '@bunker/signer-trezor/testing';
import { TrezorError } from '@bunker/signer-trezor';
import { TrezorAccess } from '../src/hardware.ts';
import { MnemonicAccess } from '../src/local.ts';
import { LedgerSigner, TrezorSigner, acknowledgeInterruptedSafety, interruptedSafety, isDefiniteCancel } from '../src/sign/hardware.ts';
import type { LedgerSignApp } from '../src/sign/hardware.ts';
import { signPlan, userSelected } from '../src/sign/flow.ts';
import { recordOf } from '../src/plan/reserve.ts';
import { exposureReport, reservations } from '../src/session.ts';
import { recoverSigner } from '../src/signature.ts';
import { harnessSign, K, KEYS, scenario } from './signworld.ts';
import { makeWorld, SKIP } from './planworld.ts';
import type { Hex } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';

const PATH = "m/44'/60'/0'/9999'/1337'/0'/1'/0'";
const strip = (h: string) => h.replace(/^0x/, '');
/** a Ledger mock whose key is the harness key A; `sign` can be replaced */
function ledger(over: Partial<{ address: string; sign: (path: string, msg: string) => Promise<{ r: string; s: string; v: number | string }> }> = {}) {
  const calls: { fn: string; args: unknown[] }[] = [];
  const app: LedgerSignApp = {
    async getAddress(path, display, chainCode) { calls.push({ fn: 'getAddress', args: [path, display, chainCode] }); return { address: over.address ?? K.A }; },
    async signPersonalMessage(path, messageHex) {
      calls.push({ fn: 'signPersonalMessage', args: [path, messageHex] });
      if (over.sign) return over.sign(path, messageHex);
      const sig = await harnessSign(KEYS.A, `0x${messageHex}`); return { r: strip(sig.slice(0, 66)), s: strip(`0x${sig.slice(66, 130)}`), v: parseInt(sig.slice(130), 16) };
    },
  };
  return { app, calls };
}
const statusError = (code: number) => Object.assign(new Error(`Ledger device: Condition of use not satisfied (0x${code.toString(16)})`), { name: 'TransportStatusError', statusCode: code });

test('Ledger: the address is derived first (no display, no chain code) and must equal the authenticator; signPersonalMessage gets the 32 raw bytes at the path without "m/"', SKIP, async () => {
  const s = await scenario(); const l = ledger();
  const r = await signPlan(s.plan, userSelected(K.A), new LedgerSigner(l.app, PATH), s.ref, s.opts);
  assert.equal(r.status, 'signed'); if (r.status !== 'signed') return; assert.equal(await recoverSigner(s.plan.userOpHash, r.signature), K.A);
  assert.deepEqual(l.calls.map((c) => c.fn), ['getAddress', 'signPersonalMessage']); assert.deepEqual(l.calls[0]!.args, ["44'/60'/0'/9999'/1337'/0'/1'/0'", false, false]);
  assert.deepEqual(l.calls[1]!.args, ["44'/60'/0'/9999'/1337'/0'/1'/0'", strip(s.plan.userOpHash)]);
  assert.equal(strip(s.plan.userOpHash).length, 64);
});
test('Ledger: a wrong derived address is refused BEFORE any signature request and before the intent', SKIP, async () => {
  const s = await scenario(); const l = ledger({ address: K.B });
  const r = await signPlan(s.plan, userSelected(K.A), new LedgerSigner(l.app, PATH), s.ref, s.opts);
  assert.equal(r.status === 'refused' && r.code, 'device-address-mismatch'); assert.deepEqual(l.calls.map((c) => c.fn), ['getAddress']); assert.equal(s.ref.state.plans.length, 0);
  const dead = ledger(); dead.app.getAddress = async () => { throw new Error('device unplugged'); };
  assert.equal((await signPlan(s.plan, userSelected(K.A), new LedgerSigner(dead.app, PATH), s.ref, s.opts)).status === 'refused', true);
});
test('Ledger: 0x6985 is the ONLY definite decline (device-cancel); other status words, disconnects and generic errors are UNCERTAIN', SKIP, async () => {
  for (const [name, err, expected] of [['0x6985 user rejected', statusError(0x6985), 'declined'], ['0x6a80 invalid data', statusError(0x6a80), 'uncertain'], ['0x6e00 app not open', statusError(0x6e00), 'uncertain'], ['0x5515 locked', statusError(0x5515), 'uncertain'],
    ['disconnect', Object.assign(new Error('Disconnected device'), { name: 'DisconnectedDevice' }), 'uncertain'], ['timeout', new Error('timeout'), 'uncertain'], ['rejected by text only', new Error('User rejected on device'), 'uncertain']] as const) {
    const s = await scenario(); const l = ledger({ sign: async () => { throw err; } });
    const r = await signPlan(s.plan, userSelected(K.A), new LedgerSigner(l.app, PATH), s.ref, s.opts); assert.equal(r.status, expected, name);
    if (expected === 'declined') { assert.equal(r.status === 'declined' && r.basis, 'device-cancel'); assert.equal(r.status === 'declined' && r.definite, true); assert.equal(recordOf(s.ref.state, s.plan)!.outcome, 'declined-reported'); }
    else assert.equal(recordOf(s.ref.state, s.plan)!.outcome, 'uncertain', name);
    assert.equal(exposureReport(s.ref.state, K.A).level, 'possibly-exposed', name);                 // the session never lowers exposure, whatever the outcome
    assert.ok(reservations(s.ref.state).has(s.plan.replacement.address.toLowerCase()), name);
  }
  assert.equal(isDefiniteCancel({ statusCode: 0x6985 }), true); assert.equal(isDefiniteCancel({ statusCode: 0x6a80 }), false); assert.equal(isDefiniteCancel(new Error('cancel')), false);
});
test('Ledger: v as number 27/28/0/1, as numeric or hex string; a wrong-signer or malformed signature is UNCERTAIN', SKIP, async () => {
  for (const mk of [(v: number) => v, (v: number) => String(v), (v: number) => (v - 27).toString(16), (v: number) => v - 27] as const) {
    const s = await scenario(); const l = ledger({ sign: async (_p, m) => { const sig = await harnessSign(KEYS.A, `0x${m}`); const v = parseInt(sig.slice(130), 16); return { r: strip(sig.slice(0, 66)), s: strip(`0x${sig.slice(66, 130)}`), v: mk(v) as never }; } });
    const r = await signPlan(s.plan, userSelected(K.A), new LedgerSigner(l.app, PATH), s.ref, s.opts);
    assert.equal(r.status, 'signed');
  }
  const s = await scenario(); const wrong = ledger({ sign: async (_p, m) => { const sig = await harnessSign(KEYS.B, `0x${m}`); return { r: strip(sig.slice(0, 66)), s: strip(`0x${sig.slice(66, 130)}`), v: parseInt(sig.slice(130), 16) }; } });
  assert.equal((await signPlan(s.plan, userSelected(K.A), new LedgerSigner(wrong.app, PATH), s.ref, s.opts)).status, 'uncertain');
  const s2 = await scenario(); const junk = ledger({ sign: async () => ({ r: 'zz', s: '11', v: 27 }) }); assert.equal((await signPlan(s2.plan, userSelected(K.A), new LedgerSigner(junk.app, PATH), s2.ref, s2.opts)).status, 'uncertain');
});

// ---- Trezor (fake device) ----------------------------------------------------------------------------------------------------------------------
const MNEMONIC = 'test test test test test test test test test test test junk';
async function trezorWorld(o: { initialSafety?: 'Strict' | 'PromptAlways' | 'PromptTemporarily'; disconnectOn?: string; rejectApplySettings?: ('PromptTemporarily' | 'Strict' | 'PromptAlways')[]; consent?: boolean; safetyUi?: boolean; wrapSession?: (s: any) => any } = {}) {
  const addr = new MnemonicAccess(MNEMONIC).addressAtPath(PATH); const w = makeWorld(); w.chain.keys.set(addr.toLowerCase(), 1);
  const s = await scenario({ authenticator: { address: addr, control: { kind: 'hardware-derived' } } }, w);
  const fake = createFakeTrezor({ ...(o.initialSafety ? { initialSafety: o.initialSafety } : {}), ...(o.disconnectOn ? { disconnectOn: o.disconnectOn } : {}), ...(o.rejectApplySettings ? { rejectApplySettings: o.rejectApplySettings } : {}) });
  const events: string[] = []; const prompts: string[] = [];
  const safetyUi = { requestConsent: async () => o.consent !== false, notify: (e: { kind: string }) => events.push(e.kind) };
  const access = await TrezorAccess.open(fake.usbInterface as never, { ui: { onButtonRequest: (c) => prompts.push(c) } });
  const acc = o.wrapSession ? TrezorAccess.fromSession(o.wrapSession(access.session), {}) : access;
  return { s, addr, fake, events, prompts, access: acc, signer: () => new TrezorSigner(acc, PATH, o.safetyUi === false ? {} : { safetyUi }) };
}
test('Trezor fake: Prompt workflow with consent, the address is derived first, ethereumSignMessage signs; Strict is restored AND read back and reported', SKIP, async () => {
  const t = await trezorWorld(); const signer = t.signer();
  const r = await signPlan(t.s.plan, userSelected(t.addr), signer, t.s.ref, t.s.opts);
  assert.equal(r.status, 'signed'); if (r.status !== 'signed') return; assert.equal(await recoverSigner(t.s.plan.userOpHash, r.signature), t.addr);
  assert.deepEqual(t.fake.log.received.filter((m) => /Ethereum|ApplySettings/.test(m)), ['ApplySettings', 'EthereumGetAddress', 'EthereumSignMessage', 'ApplySettings']);   // relax, derive, sign, restore
  assert.deepEqual(t.fake.log.applySettings, ['PromptTemporarily', 'Strict']); assert.equal(t.fake.device.effective(), 'Strict');
  assert.equal(signer.lastSafety!.changed, true); assert.equal(signer.lastSafety!.restored, true); assert.equal(signer.lastSafety!.finalLevel, 'Strict'); assert.ok(t.events.includes('restored'));
  assert.equal(interruptedSafety(t.access.session), null);
});
test('Trezor fake: a Strict device without the consent callback refuses the Bunker path (forbidden key path): nothing is signed, no intent recorded', SKIP, async () => {
  const t = await trezorWorld({ safetyUi: false }); const r = await signPlan(t.s.plan, userSelected(t.addr), t.signer(), t.s.ref, t.s.opts);
  assert.equal(r.status === 'refused' && r.code, 'device-error'); assert.equal(t.s.ref.state.plans.length, 0); assert.ok(!t.fake.log.received.includes('EthereumSignMessage'));
});
test('Trezor fake: consent declined, or the relaxation rejected on the device: refused BEFORE the intent; the device is unchanged', SKIP, async () => {
  const a = await trezorWorld({ consent: false }); const ra = await signPlan(a.s.plan, userSelected(a.addr), a.signer(), a.s.ref, a.s.opts);
  assert.equal(ra.status === 'refused' && ra.code, 'device-safety-declined'); assert.equal(a.s.ref.state.plans.length, 0); assert.deepEqual(a.fake.log.applySettings, []); assert.equal(a.fake.device.effective(), 'Strict');
  const b = await trezorWorld({ rejectApplySettings: ['PromptTemporarily'] }); const rb = await signPlan(b.s.plan, userSelected(b.addr), b.signer(), b.s.ref, b.s.opts);
  assert.equal(rb.status === 'refused' && rb.code, 'device-safety-declined'); assert.equal(b.s.ref.state.plans.length, 0); assert.equal(b.fake.device.effective(), 'Strict');
});
test('Trezor fake: a wrong derived address is refused before signing, and the device is restored to Strict', SKIP, async () => {
  const t = await trezorWorld(); const w = makeWorld(); w.chain.keys.set(K.A.toLowerCase(), 1); const s = await scenario({}, w);   // authenticator A is NOT the fake's derived address
  const r = await signPlan(s.plan, userSelected(K.A), t.signer(), s.ref, s.opts);
  assert.equal(r.status === 'refused' && r.code, 'device-address-mismatch'); assert.ok(!t.fake.log.received.includes('EthereumSignMessage')); assert.equal(s.ref.state.plans.length, 0); assert.equal(t.fake.device.effective(), 'Strict');
});
test('Trezor fake: an explicit cancel on the device (Failure_ActionCancelled -> user_cancelled) is a definite decline; relaxation is restored', SKIP, async () => {
  const t = await trezorWorld({ wrapSession: (sess) => new Proxy(sess, { get: (target, p, rcv) => (p === 'ethereumSignMessage' ? async () => { throw new TrezorError('user_cancelled', 'cancelled on the device', 'Failure_ActionCancelled'); } : Reflect.get(target, p, target)) }) });
  const signer = t.signer(); const r = await signPlan(t.s.plan, userSelected(t.addr), signer, t.s.ref, t.s.opts);
  assert.equal(r.status, 'declined'); assert.equal(r.status === 'declined' && r.basis, 'device-cancel'); assert.equal(r.status === 'declined' && r.definite, true);
  assert.equal(recordOf(t.s.ref.state, t.s.plan)!.outcome, 'declined-reported'); assert.equal(exposureReport(t.s.ref.state, t.addr).level, 'possibly-exposed'); assert.equal(signer.lastSafety!.restored, true);
  assert.equal(isDefiniteCancel(new TrezorError('user_cancelled', 'x')), true); assert.equal(isDefiniteCancel(new TrezorError('device_failure', 'x')), false); assert.equal(isDefiniteCancel(new TrezorError('no_device', 'x')), false);
});
test('Trezor fake: a disconnect during signing is UNCERTAIN; Strict could not be restored: the device is BLOCKED for further signing use until the user acknowledges the interrupted safety state', SKIP, async () => {
  const t = await trezorWorld({ disconnectOn: 'EthereumSignMessage' }); const signer = t.signer();
  const r = await signPlan(t.s.plan, userSelected(t.addr), signer, t.s.ref, t.s.opts);
  assert.equal(r.status, 'uncertain'); assert.equal(exposureReport(t.s.ref.state, t.addr).level, 'possibly-exposed');
  assert.equal(signer.lastSafety!.changed, true); assert.equal(signer.lastSafety!.restored, false); assert.ok(t.events.includes('restore_failed'));
  const blocked = interruptedSafety(t.access.session); assert.ok(blocked); assert.match(blocked!.advice, /Restart/);
  // a NEW plan / signer on the same device is refused until acknowledged
  const w2 = makeWorld(); w2.chain.keys.set(t.addr.toLowerCase(), 1); const s2 = await scenario({ authenticator: { address: t.addr, control: { kind: 'hardware-derived' } }, replacement: { address: K.F3, method: 'pasted', statedIndependentAccess: true } }, w2);
  const r2 = await signPlan(s2.plan, userSelected(t.addr), t.signer(), s2.ref, s2.opts); assert.equal(r2.status === 'refused' && r2.code, 'device-blocked-interrupted-safety'); assert.equal(s2.ref.state.plans.length, 0);
  assert.equal(acknowledgeInterruptedSafety(t.access.session), true); assert.equal(interruptedSafety(t.access.session), null); assert.equal(acknowledgeInterruptedSafety(t.access.session), false);
});
test('Trezor fake: a device already in Prompt mode is not changed and not "restored"', SKIP, async () => {
  const t = await trezorWorld({ initialSafety: 'PromptAlways' }); const signer = t.signer(); const r = await signPlan(t.s.plan, userSelected(t.addr), signer, t.s.ref, t.s.opts);
  assert.equal(r.status, 'signed'); assert.deepEqual(t.fake.log.applySettings, []); assert.equal(signer.lastSafety!.changed, false); assert.equal(t.fake.device.effective(), 'PromptAlways');
});
void getAddress; void hexToBytes; void privateKeyToAddress; void (null as unknown as Hex);
