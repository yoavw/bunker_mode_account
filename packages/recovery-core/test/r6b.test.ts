// R6b unit tests: (1) unfinished plans and their safe discarding (session restoration), (2) the bounded wallet connection (eth_accounts first, timeouts, cancel, late answers dropped, never window.ethereum),
// (3) watch(): chainChanged. The send request (eth_sendTransaction) is NOT bounded by the connection layer: see the explicit test at the end.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getAddress } from 'viem';
import { addPlan, newSession, parseSession, serializeSession, importSession, updatePlan, recordExposure, reservations } from '../src/session.ts';
import type { PlanDraft, SessionState } from '../src/session.ts';
import { createSessionRef, discardUnfinished, unfinishedPlans, reservePlan } from '../src/plan/index.ts';
import { boundedRead, startConnection, watch, WALLET_PROMPT_TIMEOUT_MS, WALLET_READ_TIMEOUT_MS } from '../src/eip1193.ts';
import type { Eip1193Provider } from '../src/eip1193.ts';
import { addr } from './helpers.ts';

const A = getAddress(addr(0xacc)); const k = (n: number) => getAddress(addr(0x1000 + n));
const GEN = `0x${'11'.repeat(32)}` as `0x${string}`, EP = getAddress(addr(0xe9));
const fresh = () => newSession(A, 1337, { genesisHash: GEN, entryPoint: EP });
const plan = (id: string, auth: number, repl: number, extra: Partial<PlanDraft> = {}): PlanDraft => ({ planId: id, authenticator: k(auth), replacement: k(repl), additions: [], retirements: [k(3)], userOpHash: `0x${'ab'.repeat(32)}` as `0x${string}`, ...extra });

test('unfinished plans: a prepared plan is listed with its keys and can be discarded, which releases the reservation', () => {
  const s = addPlan(fresh(), plan('p-1', 1, 10, { additions: [k(11)] }));
  const u = unfinishedPlans(s); assert.equal(u.length, 1);
  assert.deepEqual([u[0]!.state, u[0]!.canDiscard, u[0]!.exposure, u[0]!.replacement, u[0]!.additions, u[0]!.retirements], ['prepared', true, null, k(10), [k(11)], [k(3)]]);
  const ref = createSessionRef(s); assert.equal(discardUnfinished(ref, 'p-1'), 'released');
  assert.equal(reservations(ref.state).size, 0); assert.equal(unfinishedPlans(ref.state).length, 0);
  assert.equal(addPlan(ref.state, plan('p-2', 2, 10)).plans.length, 2, 'the same replacement can be used again');
});
test('unfinished plans: an attempted or signed plan is NEVER released by a discard; reservation and exposure stay', () => {
  for (const [patch, state, level] of [[{ status: 'intent-recorded' as const }, 'attempted', 'possibly-exposed'], [{ status: 'intent-recorded' as const, outcome: 'uncertain' as const }, 'attempted', 'possibly-exposed'], [{ status: 'signed' as const, outcome: 'signed' as const }, 'signed', 'exposed'], [{ status: 'submitted' as const, outcome: 'signed' as const }, 'submitted', 'exposed']] as const) {
    const s = updatePlan(addPlan(fresh(), plan('p-1', 1, 10)), 'p-1', patch); const u = unfinishedPlans(s)[0]!;
    assert.deepEqual([u.state, u.exposure, u.canDiscard], [state, level, false]);
    const ref = createSessionRef(s); assert.equal(discardUnfinished(ref, 'p-1'), 'kept-after-attempt'); assert.deepEqual(ref.state, s, 'nothing changed');
    assert.ok(reservations(ref.state).has(k(10).toLowerCase())); assert.throws(() => addPlan(ref.state, plan('p-2', 2, 10)));
  }
  assert.equal(discardUnfinished(createSessionRef(fresh()), 'nope'), 'unknown');
});
test('unfinished plans: an export-for-external-signing record makes a "reserved" plan attempted (not discardable); an included plan is finished', () => {
  let s = addPlan(fresh(), plan('p-1', 1, 10)); const h = s.plans[0]!.userOpHash!;
  s = recordExposure(s, { address: k(1), account: A, chainId: 1337, planHash: h, kind: 'exported-for-external-signing', source: 'x' });
  assert.deepEqual([unfinishedPlans(s)[0]!.state, unfinishedPlans(s)[0]!.canDiscard], ['attempted', false]);
  const ref = createSessionRef(s); assert.equal(discardUnfinished(ref, 'p-1'), 'kept-after-attempt'); assert.ok(reservations(ref.state).has(k(10).toLowerCase()));
  assert.equal(unfinishedPlans(updatePlan(addPlan(fresh(), plan('p-9', 1, 12)), 'p-9', { status: 'included', outcome: 'signed' })).length, 0);
});
test('THE REPRODUCTION: export -> import into a fresh session -> the reservation is there, listed, and (when prepared) releasable', () => {
  const live = createSessionRef(fresh()); const rp = reservePlan(live, { planHash: `0x${'cd'.repeat(32)}`, authenticator: { address: k(1) }, replacement: { address: k(10) }, additions: [], retirements: [k(3)], userOpHash: `0x${'ab'.repeat(32)}`, overrides: { exposure: [] } } as never);
  assert.equal(rp.ok, true);
  const file = serializeSession(live.state);
  const next = importSession(fresh(), parseSession(file), { source: 'session.json' }); assert.equal(next.applied, true);
  assert.ok(reservations(next.session).has(k(10).toLowerCase()), 'the reservation came back');
  assert.throws(() => addPlan(next.session, plan('other', 2, 10)), /reserved/);
  const u = unfinishedPlans(next.session); assert.equal(u.length, 1, 'and it is visible as an unfinished plan, although the page holds no plan object');
  const ref = createSessionRef(next.session); assert.equal(discardUnfinished(ref, u[0]!.planId), 'released'); assert.equal(addPlan(ref.state, plan('other', 2, 10)).plans.length, 2);
  // an attempted plan comes back attempted: still no release
  const s2 = updatePlan(live.state, live.state.plans[0]!.planId, { status: 'intent-recorded' });
  const back = createSessionRef(importSession(fresh(), parseSession(serializeSession(s2)), { source: 'f' }).session); assert.equal(discardUnfinished(back, back.state.plans[0]!.planId), 'kept-after-attempt');
  // a session of ANOTHER chain binding is foreign: no reservation, no unfinished plan on this account, exposure still counts
  const foreign = importSession(newSession(A, 1337, { genesisHash: `0x${'22'.repeat(32)}` as `0x${string}`, entryPoint: EP }), parseSession(file), { source: 'f' }); assert.equal(foreign.applied, false); assert.equal(unfinishedPlans(foreign.session).length, 0);
});

// ---- bounded connection --------------------------------------------------------------------------------------------------------------------
const ADDR = getAddress(addr(0xa11ce));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function mock(handler: (m: string) => Promise<unknown> | unknown): Eip1193Provider & { calls: string[] } { const calls: string[] = []; return { calls, request: async ({ method }) => { calls.push(method); return handler(method); } }; }
test('connection: eth_accounts first; an existing authorisation is used and NO connection prompt is requested', async () => {
  const p = mock((m) => (m === 'eth_accounts' ? [ADDR] : Promise.reject(new Error('unexpected'))));
  const r = await startConnection(p).outcome; assert.deepEqual(r, { state: 'connected', selected: ADDR, accounts: [ADDR], prompted: false }); assert.deepEqual(p.calls, ['eth_accounts']);
});
test('connection: no authorisation yet -> eth_requestAccounts; a rejection (4001) and an empty answer are reported plainly', async () => {
  const ok = mock((m) => (m === 'eth_accounts' ? [] : [ADDR])); assert.deepEqual(await startConnection(ok).outcome, { state: 'connected', selected: ADDR, accounts: [ADDR], prompted: true }); assert.deepEqual(ok.calls, ['eth_accounts', 'eth_requestAccounts']);
  const rej = mock((m) => (m === 'eth_accounts' ? [] : Promise.reject(Object.assign(new Error('User rejected'), { code: 4001 })))); assert.equal((await startConnection(rej).outcome).state, 'rejected');
  assert.equal((await startConnection(mock((m) => (m === 'eth_accounts' ? [] : []))).outcome).state, 'no-accounts');
  // eth_accounts failing (for example 4100) still lets the explicit prompt try
  const unauthorised = mock((m) => (m === 'eth_accounts' ? Promise.reject(Object.assign(new Error('unauthorized'), { code: 4100 })) : [ADDR])); assert.equal((await startConnection(unauthorised).outcome).state, 'connected');
  assert.equal((await startConnection(mock(() => ['not an address'])).outcome).state === 'connected', false);
});
test('connection: a HANGING provider times out (eth_accounts and eth_requestAccounts), the plain state names the method, and a retry works', async () => {
  const hang = mock(() => new Promise(() => undefined)); const t0 = Date.now();
  const r = await startConnection(hang, { readTimeoutMs: 30, promptTimeoutMs: 30 }).outcome; assert.deepEqual([r.state, (r as { method: string }).method], ['timeout', 'eth_accounts']); assert.ok(Date.now() - t0 < 2000);
  const prompt = mock((m) => (m === 'eth_accounts' ? [] : new Promise(() => undefined))); const r2 = await startConnection(prompt, { readTimeoutMs: 30, promptTimeoutMs: 30 }).outcome; assert.deepEqual([r2.state, (r2 as { method: string }).method], ['timeout', 'eth_requestAccounts']);
  let busy = true; const later = mock((m) => (busy ? new Promise(() => undefined) : m === 'eth_accounts' ? [ADDR] : []));
  assert.equal((await startConnection(later, { readTimeoutMs: 20 }).outcome).state, 'timeout'); busy = false; assert.equal((await startConnection(later, { readTimeoutMs: 20 }).outcome).state, 'connected', 'retry works');
  assert.ok(WALLET_READ_TIMEOUT_MS >= 20_000 && WALLET_READ_TIMEOUT_MS <= 30_000 && WALLET_PROMPT_TIMEOUT_MS <= 60_000);
});
test('connection: cancel ends the wait; a LATE answer after cancel or after timeout is dropped (never applied, no follow-up request)', async () => {
  let release: (v: unknown) => void = () => undefined; const slow = mock(() => new Promise((res) => { release = res; }));
  const a = startConnection(slow, { readTimeoutMs: 1000 }); await sleep(10); a.cancel(); assert.equal((await a.outcome).state, 'cancelled');
  release([ADDR]); await sleep(20); assert.deepEqual(slow.calls, ['eth_accounts'], 'the late answer started nothing (no eth_requestAccounts, no connection)'); assert.equal((await a.outcome).state, 'cancelled', 'and did not change the outcome');
  const slow2 = mock(() => new Promise((res) => { release = res; })); const b = startConnection(slow2, { readTimeoutMs: 20 }); assert.equal((await b.outcome).state, 'timeout'); release([ADDR]); await sleep(20);
  assert.equal((await b.outcome).state, 'timeout'); assert.deepEqual(slow2.calls, ['eth_accounts']);
  // a late answer of the FIRST attempt cannot touch the second one: independent attempts
  const seq: ((v: unknown) => void)[] = []; const p = mock(() => new Promise((res) => { seq.push(res); })); const first = startConnection(p, { readTimeoutMs: 10 }); await first.outcome;
  const second = startConnection(p, { readTimeoutMs: 1000 }); await sleep(5); seq[0]!([getAddress(addr(0xbad))]); seq[1]!([ADDR]); const r = await second.outcome; assert.equal(r.state, 'connected'); assert.equal((r as { selected: string }).selected, ADDR, 'the stale account of the first attempt is not used');
});
test('boundedRead: answers, errors and hangs are all reported without hanging', async () => {
  assert.deepEqual(await boundedRead(mock(() => '0x539'), 'eth_chainId', 50), { ok: true, value: '0x539' });
  assert.deepEqual(await boundedRead(mock(() => new Promise(() => undefined)), 'eth_chainId', 20), { ok: false, timeout: true });
  const e = await boundedRead(mock(() => Promise.reject(new Error('boom'))), 'eth_chainId', 50); assert.equal(e.ok, false); assert.equal((e as { timeout: boolean }).timeout, false);
});
test('watch: accountsChanged, chainChanged and disconnect are forwarded; malformed values are reported as "changed"; unsubscribe removes all three', () => {
  const l: Record<string, ((v?: unknown) => void)[]> = {}; const p: Eip1193Provider = { request: async () => null, on: (ev, f) => { (l[ev] ??= []).push(f as never); }, removeListener: (ev, f) => { l[ev] = (l[ev] ?? []).filter((x) => x !== f); } };
  const got: unknown[] = []; const off = watch(p, { onAccountsChanged: (a) => got.push(['acc', a]), onChainChanged: (c) => got.push(['chain', c]), onDisconnect: () => got.push('dis') });
  l.accountsChanged![0]!([ADDR]); l.chainChanged![0]!('0x539'); l.chainChanged![0]!(1337); l.accountsChanged![0]!('junk'); l.disconnect![0]!();
  assert.deepEqual(got, [['acc', [ADDR]], ['chain', '0x539'], ['chain', null], ['acc', []], 'dis']); off(); assert.deepEqual([l.accountsChanged, l.chainChanged, l.disconnect].map((x) => x!.length), [0, 0, 0]);
});
test('DISTINCTION: the connection layer never issues eth_sendTransaction; the send keeps its own 10-minute wait in submit/external.ts', async () => {
  const p = mock(() => []); await startConnection(p, { readTimeoutMs: 10, promptTimeoutMs: 10 }).outcome; assert.ok(p.calls.every((m) => m === 'eth_accounts' || m === 'eth_requestAccounts'));
  const { readFileSync } = await import('node:fs'); const src = readFileSync(new URL('../../src/submit/external.ts', import.meta.url), 'utf8');
  assert.match(src, /o\.requestTimeoutMs \?\? 600_000/, 'the pending send request keeps its 10-minute default'); assert.doesNotMatch(src, /startConnection|boundedRead/, 'the send path does not use the connection layer');
});
export type { SessionState };
