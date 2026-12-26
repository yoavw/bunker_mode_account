// EIP-1193 signer: personal_sign [hash, address] only; account change/disconnect/timeout/wrong account/malformed blobs are UNCERTAIN; 4001 is a PROVIDER-REPORTED decline (not proof);
// the identical plan is retried only through an explicit retryIdentical; nothing else (no transaction, no chain switch, no test signature) is ever requested.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getAddress } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';
import { Eip1193Signer } from '../src/sign/eip1193.ts';
import { signPlan, userSelected } from '../src/sign/flow.ts';
import { recordOf, retryIdentical } from '../src/plan/reserve.ts';
import { aggregateExposure, exposureReport, reservations as reservationsOf } from '../src/session.ts';
import { recoverSigner } from '../src/signature.ts';
import { harnessSign, K, KEYS, scenario } from './signworld.ts';
import { SKIP } from './planworld.ts';
import type { Eip1193Provider } from '../src/eip1193.ts';

type Handler = (method: string, params: unknown[], ctl: { emit(ev: string, ...a: unknown[]): void; setAccounts(a: string[]): void }) => Promise<unknown> | unknown;
/** a provider mock: records EVERY request; only eth_accounts and personal_sign are legal, anything else fails the test */
function mock(handler: Handler, accounts: string[] = [K.A]) {
  const log: { method: string; params: unknown[] }[] = []; const listeners = new Map<string, Set<(...a: unknown[]) => void>>(); let accs = [...accounts];
  const ctl = { emit: (ev: string, ...a: unknown[]) => { for (const l of listeners.get(ev) ?? []) l(...a); }, setAccounts: (a: string[]) => { accs = a; } };
  const provider: Eip1193Provider = {
    async request({ method, params = [] }) { log.push({ method, params: [...params] }); if (!['eth_accounts', 'personal_sign'].includes(method)) throw new Error(`MUST NOT CALL ${method}`); if (method === 'eth_accounts') return accs; return handler(method, [...params], ctl); },
    on(ev, l) { (listeners.get(ev) ?? listeners.set(ev, new Set()).get(ev)!).add(l); return provider; }, removeListener(ev, l) { listeners.get(ev)?.delete(l); return provider; },
  };
  return { provider, log, ctl, listenerCount: () => [...listeners.values()].reduce((n, s) => n + s.size, 0) };
}
const signWith = (pk = KEYS.A, shape: Parameters<typeof harnessSign>[2] = 'raw'): Handler => async (_m, params) => harnessSign(pk, params[0] as `0x${string}`, shape);

test('happy path: personal_sign is called with [the 32-byte hash as hex, the authenticator]; eth_accounts before and after; nothing else', SKIP, async () => {
  const s = await scenario(); const m = mock(signWith());
  const r = await signPlan(s.plan, userSelected(K.A), new Eip1193Signer(m.provider), s.ref, s.opts);
  assert.equal(r.status, 'signed'); if (r.status !== 'signed') return; assert.equal(await recoverSigner(s.plan.userOpHash, r.signature), K.A);
  const ps = m.log.filter((x) => x.method === 'personal_sign'); assert.equal(ps.length, 1); assert.deepEqual(ps[0]!.params, [s.plan.userOpHash, K.A]); assert.match(String(ps[0]!.params[0]), /^0x[0-9a-f]{64}$/);
  const methods = m.log.map((x) => x.method); assert.ok(methods.every((x) => x === 'eth_accounts' || x === 'personal_sign')); assert.equal(methods[methods.length - 1], 'eth_accounts');   // read again after the request
  assert.equal(methods.filter((x) => x === 'eth_accounts').length, 3);         // preflight, before and after the request
  assert.equal(m.listenerCount(), 0);                                          // listeners are detached
});
test('provider shapes of a valid signature are converted: v 0/1, v 27/28, high s', SKIP, async () => {
  for (const shape of ['raw', 'zero-one', 'high-s', 'high-s-zero-one'] as const) {
    const s = await scenario(); const r = await signPlan(s.plan, userSelected(K.A), new Eip1193Signer(mock(signWith(KEYS.A, shape)).provider), s.ref, s.opts);
    assert.equal(r.status, 'signed', shape); if (r.status === 'signed') { assert.ok(['1f', '20'].includes(r.signature.slice(-2))); assert.equal(r.normalizedHighS, shape.startsWith('high')); assert.equal(await recoverSigner(s.plan.userOpHash, r.signature), K.A); }
  }
});
test('wrong account, short blob, ERC-1271-style blob, non-hex, non-string, bad v: UNCERTAIN, never signed', SKIP, async () => {
  const cases: [string, Handler][] = [
    ['signature by another account', signWith(KEYS.B)], ['short blob', () => `0x${'11'.repeat(64)}`], ['contract-account (ERC-1271 style) blob', () => `0x${'11'.repeat(97)}`], ['non-hex string', () => 'signature'], ['not a string', () => ({ sig: 1 })],
    ['bad v', () => `0x${'11'.repeat(64)}05`], ['empty', () => '0x'], ['compact EIP-2098', () => `0x${'11'.repeat(64)}`],
  ];
  for (const [name, h] of cases) {
    const s = await scenario(); const r = await signPlan(s.plan, userSelected(K.A), new Eip1193Signer(mock(h).provider), s.ref, s.opts);
    assert.equal(r.status, 'uncertain', name); assert.equal(recordOf(s.ref.state, s.plan)!.outcome, 'uncertain', name); assert.equal(exposureReport(s.ref.state, K.A).level, 'possibly-exposed', name);
  }
});
test('account change, disconnect, account list without the address after the request, timeout: UNCERTAIN (the returned value is not used)', SKIP, async () => {
  const cases: [string, Handler, number?][] = [
    ['accountsChanged during the request', async (m, p, ctl) => { ctl.emit('accountsChanged', [privateKeyToAddress(KEYS.B)]); return harnessSign(KEYS.A, p[0] as `0x${string}`); }],
    ['accountsChanged to a list that still has the address', async (m, p, ctl) => { ctl.emit('accountsChanged', [K.A]); return harnessSign(KEYS.A, p[0] as `0x${string}`); }],
    ['disconnect during the request', async (m, p, ctl) => { ctl.emit('disconnect'); return harnessSign(KEYS.A, p[0] as `0x${string}`); }],
    ['the wallet switched accounts silently', async (m, p, ctl) => { ctl.setAccounts([privateKeyToAddress(KEYS.B)]); return harnessSign(KEYS.A, p[0] as `0x${string}`); }],
    ['the request never answers', () => new Promise(() => {}), 60],
  ];
  for (const [name, h, timeout] of cases) {
    const s = await scenario(); const r = await signPlan(s.plan, userSelected(K.A), new Eip1193Signer(mock(h).provider, timeout ? { timeoutMs: timeout } : {}), s.ref, s.opts);
    assert.equal(r.status, 'uncertain', name); assert.equal(exposureReport(s.ref.state, K.A).level, 'possibly-exposed', name);
  }
});
test('4001 is a provider-reported decline, NOT proof that no signature exists: possibly exposed, reservation in force, no automatic retry; the identical plan only via explicit retryIdentical', SKIP, async () => {
  const s = await scenario(); let n = 0; const m = mock(async (_m, p) => { if (n++ === 0) throw Object.assign(new Error('User rejected the request.'), { code: 4001 }); return harnessSign(KEYS.A, p[0] as `0x${string}`); });
  const signer = new Eip1193Signer(m.provider);
  const r = await signPlan(s.plan, userSelected(K.A), signer, s.ref, s.opts); assert.equal(r.status, 'declined'); assert.equal(r.status === 'declined' && r.basis, 'provider-reported'); assert.equal(r.status === 'declined' && r.definite, false);
  assert.equal(recordOf(s.ref.state, s.plan)!.outcome, 'declined-reported'); assert.equal(exposureReport(s.ref.state, K.A).level, 'possibly-exposed'); assert.equal(exposureReport(s.ref.state, K.A).onThisAccount[0]!.kind, 'uncertain');
  assert.ok(reservationsOf(s.ref.state).has(s.plan.replacement.address.toLowerCase())); assert.ok(reservationsOf(s.ref.state).has(s.plan.replacement.address.toLowerCase()));
  const again = await signPlan(s.plan, userSelected(K.A), signer, s.ref, s.opts); assert.equal(again.status === 'refused' && again.code, 'retry-not-authorized'); assert.equal(m.log.filter((x) => x.method === 'personal_sign').length, 1);   // nothing was re-sent
  assert.deepEqual(retryIdentical(s.ref, '0x1234'), { ok: false, reason: 'unknown-plan' });
  assert.deepEqual(retryIdentical(s.ref, s.plan.planHash), { ok: true });
  const third = await signPlan(s.plan, userSelected(K.A), signer, s.ref, s.opts); assert.equal(third.status, 'signed');
  assert.equal(s.ref.retryAuthorized.size, 0); assert.deepEqual(retryIdentical(s.ref, s.plan.planHash), { ok: false, reason: 'already-signed' });
});
test('a generic provider error (-32603, 4100, 4900, no code) is UNCERTAIN, not declined', SKIP, async () => {
  for (const code of [-32603, 4100, 4900, 4200, undefined]) {
    const s = await scenario(); const r = await signPlan(s.plan, userSelected(K.A), new Eip1193Signer(mock(() => { throw Object.assign(new Error('boom'), code === undefined ? {} : { code }); }).provider), s.ref, s.opts);
    assert.equal(r.status, 'uncertain', String(code)); assert.equal(r.status === 'uncertain' && /boom/.test(r.reason), false);   // provider text is not echoed
  }
});
test('the account must be exposed by the wallet BEFORE anything is requested: otherwise refused with no intent and no personal_sign', SKIP, async () => {
  const s = await scenario(); const m = mock(signWith(), [privateKeyToAddress(KEYS.B)]);
  const r = await signPlan(s.plan, userSelected(K.A), new Eip1193Signer(m.provider), s.ref, s.opts); assert.equal(r.status === 'refused' && r.code, 'provider-account-not-listed');
  assert.equal(m.log.some((x) => x.method === 'personal_sign'), false); assert.equal(s.ref.state.plans.length, 0); assert.equal(aggregateExposure(s.ref.state).size, 0);
  const dead: Eip1193Provider = { request: async () => { throw new Error('provider gone'); } }; const r2 = await signPlan(s.plan, userSelected(K.A), new Eip1193Signer(dead), s.ref, s.opts); assert.equal(r2.status === 'refused' && r2.code, 'provider-unavailable');
});
test('addresses compare case-insensitively; an EIP-7702-delegated or contract-code authenticator is not disqualified (only plain ECDSA output is accepted)', SKIP, async () => {
  const s = await scenario(); const lower = mock(signWith(), [K.A.toLowerCase()]);
  assert.equal((await signPlan(s.plan, userSelected(K.A), new Eip1193Signer(lower.provider), s.ref, s.opts)).status, 'signed');
  assert.equal(getAddress(lower.log.find((x) => x.method === 'personal_sign')!.params[1] as string), K.A);
});

