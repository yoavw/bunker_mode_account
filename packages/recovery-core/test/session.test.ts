import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addPlan, abandonPlan, aggregateExposure, detectConflicts, mergeSessions, newSession, parseSession, recordObservedRetired, reservations, serializeSession, SessionConflictError, SESSION_LIMITS, updatePlan, withLock } from '../src/session.ts';
import type { PlanDraft, SessionState } from '../src/session.ts';
import { ParseError } from '../src/errors.ts';
import { getAddress } from 'viem';
import { addr } from './helpers.ts';

const A = getAddress(addr(0xacc)); const k = (n: number) => getAddress(addr(0x1000 + n));
const plan = (id: string, auth: number, repl: number, extra: Partial<PlanDraft> = {}): PlanDraft => ({ planId: id, authenticator: k(auth), replacement: k(repl), additions: [], retirements: [], ...extra });
const fresh = () => newSession(A, 1337);

test('two plans choosing the same replacement: the second is refused, whatever the first plan\'s state', () => {
  let s = addPlan(fresh(), plan('p1', 1, 10));
  assert.throws(() => addPlan(s, plan('p2', 2, 10)), (e: SessionConflictError) => e instanceof SessionConflictError && e.conflicts[0]!.kind === 'reserved-by-other-plan' && e.conflicts[0]!.otherPlanId === 'p1');
  s = updatePlan(s, 'p1', { status: 'signed', outcome: 'signed' });
  assert.throws(() => addPlan(s, plan('p2', 2, 10)), SessionConflictError);
  assert.throws(() => addPlan(s, plan('p3', 3, 11, { additions: [k(10)] })), SessionConflictError);   // also as an additional authority
  assert.equal(addPlan(s, plan('p4', 2, 12)).plans.length, 2);
});
test('an abandoned plan does not lower exposure; its reservation survives once an intent was recorded, and is released only if nothing happened', () => {
  let s = addPlan(fresh(), plan('p1', 1, 10)); s = updatePlan(s, 'p1', { status: 'intent-recorded' });
  s = abandonPlan(s, 'p1');
  assert.equal(aggregateExposure(s).get(k(1).toLowerCase())!.level, 'possibly-exposed');                 // the abandoned plan still counts
  assert.ok(reservations(s).has(k(10).toLowerCase()));                                                   // so does its replacement reservation
  assert.throws(() => addPlan(s, plan('p2', 2, 10)), SessionConflictError);
  const p3 = plan('p3', 2, 12); assert.throws(() => addPlan(s, { ...p3, replacement: k(1) }), (e: SessionConflictError) => e.conflicts.some((c) => c.kind === 'exposed-authority'));   // an exposed authority is not a fresh replacement
  const t = abandonPlan(addPlan(fresh(), plan('q1', 1, 20)), 'q1');                                      // abandoned before any intent: nothing to protect
  assert.equal(aggregateExposure(t).size, 0); assert.equal(reservations(t).size, 0); assert.equal(addPlan(t, plan('q2', 2, 20)).plans.length, 2);
  const n = addPlan(s, plan('p5', 5, 15));                                                               // a NEW plan after the abandoned one
  assert.equal(aggregateExposure(n).size, 1); assert.equal(n.plans.length, 2);
});
test('exposure levels: reserved < intent < uncertain/declined < signed; monotone updates; plan hash immutable', () => {
  let s = addPlan(fresh(), plan('p', 1, 10)); const lvl = () => aggregateExposure(s).get(k(1).toLowerCase())?.level;
  assert.equal(lvl(), undefined); s = updatePlan(s, 'p', { status: 'intent-recorded' }); assert.equal(lvl(), 'possibly-exposed');
  s = updatePlan(s, 'p', { outcome: 'declined-reported' }); assert.equal(lvl(), 'possibly-exposed');                 // a provider-reported decline is NOT evidence of no signature
  s = updatePlan(s, 'p', { outcome: 'uncertain' }); assert.equal(lvl(), 'possibly-exposed');
  s = updatePlan(s, 'p', { outcome: 'declined-reported', status: 'reserved' }); assert.equal(s.plans[0]!.outcome, 'uncertain'); assert.equal(s.plans[0]!.status, 'intent-recorded');   // never backwards
  s = updatePlan(s, 'p', { outcome: 'signed' }); assert.equal(lvl(), 'exposed');
  s = recordObservedRetired(s, k(1), { block: 5, blockHash: `0x${'aa'.repeat(32)}` }); assert.equal(aggregateExposure(s).get(k(1).toLowerCase())!.retiredObserved, true); assert.equal(lvl(), 'exposed');   // retirement confirmed, exposure still recorded
  s = updatePlan(s, 'p', { userOpHash: `0x${'11'.repeat(32)}` }); assert.throws(() => updatePlan(s, 'p', { userOpHash: `0x${'22'.repeat(32)}` }), /cannot change/); assert.throws(() => updatePlan(s, 'nope', {}), /no plan/);
});
test('internal conflicts of a candidate plan are reported', () => {
  const s = fresh();
  const kinds = (c: PlanDraft) => detectConflicts(s, c).map((x) => x.kind);
  assert.deepEqual(kinds(plan('p', 1, 1)), ['self-conflict']); assert.ok(kinds({ ...plan('p', 1, 10), additions: [k(10)] }).includes('self-conflict')); assert.ok(kinds({ ...plan('p', 1, 10), retirements: [k(10)] }).includes('self-conflict'));
  assert.deepEqual(detectConflicts(addPlan(s, plan('p', 1, 10)), plan('p', 2, 11)).map((x) => x.kind), ['duplicate-plan']);
});
const diverged = (): [SessionState, SessionState] => {
  let a = addPlan(fresh(), plan('p1', 1, 10)); a = updatePlan(a, 'p1', { status: 'intent-recorded' });
  let b = addPlan(fresh(), plan('p1', 1, 10)); b = updatePlan(b, 'p1', { status: 'signed', outcome: 'signed' });
  let c = addPlan(fresh(), plan('p1', 1, 11)); c = updatePlan(c, 'p1', { status: 'intent-recorded' });   // same id, DIFFERENT replacement: divergent history
  return [a, b].concat([c]) as never;
};
test('merging divergent imported histories: union, maximum status, never a lower exposure; identical content merges; divergent content is kept side by side', () => {
  const [a, b, c] = diverged() as unknown as SessionState[];
  const ab = mergeSessions(a!, b!); assert.equal(ab.plans.length, 1); assert.equal(ab.plans[0]!.status, 'signed'); assert.equal(aggregateExposure(ab).get(k(1).toLowerCase())!.level, 'exposed');
  const ac = mergeSessions(a!, c!); assert.equal(ac.plans.length, 2); assert.equal(ac.divergences.length, 1); assert.ok(ac.plans.every((p) => p.planId.startsWith('p1~')));
  assert.ok(reservations(ac).has(k(10).toLowerCase()) && reservations(ac).has(k(11).toLowerCase()));                      // BOTH replacements stay reserved
  // the merge is commutative, idempotent and never lowers exposure
  assert.deepEqual(mergeSessions(a!, c!), mergeSessions(c!, a!)); assert.deepEqual(mergeSessions(ab, ab), ab); assert.deepEqual(mergeSessions(ab, a!), ab);
  for (const [x, y] of [[a!, b!], [b!, c!], [a!, c!]] as const) {
    const m = aggregateExposure(mergeSessions(x, y));
    for (const part of [aggregateExposure(x), aggregateExposure(y)]) for (const [key, e] of part) { const got = m.get(key)!; assert.ok(got, 'authority lost'); assert.ok(e.level === 'possibly-exposed' || got.level === 'exposed', 'exposure lowered'); }
    for (const key of [...reservations(x).keys(), ...reservations(y).keys()]) assert.ok(reservations(mergeSessions(x, y)).has(key), 'reservation lost');
  }
  const abandoned = abandonPlan(a!, 'p1'); assert.equal(mergeSessions(a!, abandoned).plans[0]!.abandoned, true);
  assert.throws(() => mergeSessions(a!, newSession(addr(5), 1337)), /different accounts, chains/); assert.throws(() => mergeSessions(a!, newSession(A, 1)), /different accounts, chains/);
  const r = recordObservedRetired(a!, k(1), { block: 5, blockHash: `0x${'aa'.repeat(32)}` }); assert.equal(mergeSessions(r, a!).observedRetired.length, 1);
});
test('a merged session blocks a new plan that reuses a replacement known only from the imported history', () => {
  const [a] = diverged() as unknown as SessionState[]; const live = fresh();
  const merged = mergeSessions(live, a!);
  assert.throws(() => addPlan(merged, plan('new', 2, 10)), SessionConflictError); assert.throws(() => addPlan(merged, plan('new', 2, 1)), (e: SessionConflictError) => e.conflicts.some((c) => c.kind === 'exposed-authority'));   // an exposed authority known only from the import is not a fresh replacement
});
test('JSON: round trip, strict parse with limits (a session import is never trusted as complete history)', () => {
  let s = addPlan(fresh(), plan('p1', 1, 10, { additions: [k(11)], retirements: [k(2)], userOpHash: `0x${'11'.repeat(32)}` })); s = updatePlan(s, 'p1', { status: 'intent-recorded' });
  assert.deepEqual(parseSession(serializeSession(s)), s);
  const j = JSON.parse(serializeSession(s)); const bad = (f: (x: any) => void) => { const c = structuredClone(j); f(c); return JSON.stringify(c); };
  const refuse = (t: string | Uint8Array) => assert.throws(() => parseSession(t), (e: Error) => e instanceof ParseError);
  refuse(bad((x) => { x.extra = 1; })); refuse(bad((x) => { x.plans[0].extra = 1; })); refuse(bad((x) => { x.format = 'y'; })); refuse(bad((x) => { x.chainId = 0; })); refuse(bad((x) => { x.plans[0].status = 'done'; })); refuse(bad((x) => { x.plans[0].outcome = 'ok'; }));
  refuse(bad((x) => { x.plans[0].abandoned = 'no'; })); refuse(bad((x) => { x.plans[1] = x.plans[0]; })); refuse(bad((x) => { x.plans[0].replacement = '0x12'; })); refuse(bad((x) => { x.plans[0].additions = Array(33).fill(k(1)); })); refuse(bad((x) => { x.plans[0].planId = 'a b'; }));
  refuse(bad((x) => { x.plans = Array.from({ length: SESSION_LIMITS.maxPlans + 1 }, (_, i) => ({ ...x.plans[0], planId: `p${i}` })); })); refuse(bad((x) => { x.plans[0].note = 'x'.repeat(257); })); refuse(bad((x) => { x.plans[0].userOpHash = '0x12'; }));
  refuse('x'.repeat(SESSION_LIMITS.maxBytes + 1)); refuse('{'); refuse('[]'); refuse('['.repeat(50) + ']'.repeat(50)); refuse(new Uint8Array([0xff]));
});
test('withLock serializes per key with or without Web Locks', async () => {
  const order: string[] = [];
  const run = (id: string, ms: number) => withLock('acct', async () => { order.push(`${id}+`); await new Promise((r) => setTimeout(r, ms)); order.push(`${id}-`); }, undefined);
  await Promise.all([run('a', 20), run('b', 1), run('c', 1)]); assert.deepEqual(order, ['a+', 'a-', 'b+', 'b-', 'c+', 'c-']);
  const used: string[] = []; const locks = { request: async (name: string, o: { mode: string }, cb: () => Promise<number>) => { used.push(`${name}/${o.mode}`); return cb(); } };
  assert.equal(await withLock('k', async () => 7, locks as never), 7); assert.deepEqual(used, ['bunker-recovery:k/exclusive']);
  await assert.rejects(() => withLock('e', async () => { throw new Error('x'); }, undefined), /x/); assert.equal(await withLock('e', async () => 1, undefined), 1);
});

// ---- review follow-ups F1/F2: claims vs observations, chain binding, cross-account exposure ----------------------------------------------------
import { ChainReader, RpcClient } from '../src/rpc.ts';
import { exposureByAddress, exposureReport, importSession, observeFromDiscovery, recordExposure, revalidateClaims, bindingMismatches } from '../src/session.ts';
import type { ExposureEvidence } from '../src/session.ts';
import { FakeChain } from './helpers.ts';

const GEN = `0x${'11'.repeat(32)}` as `0x${string}`, EP = getAddress(addr(0xe9)), FAC = getAddress(addr(0xfac));
const bound = (account = A, chainId = 1337, o: { genesisHash?: `0x${string}`; entryPoint?: `0x${string}`; factory?: `0x${string}` } = {}) => newSession(account, chainId, { genesisHash: GEN, entryPoint: EP, factory: FAC, ...o });
const rd = (c: FakeChain) => new ChainReader(new RpcClient({ endpoint: 'http://a.test', fetch: c.fetch, retries: 0 }));
const signed = (s: SessionState, id: string, auth: number, repl: number) => updatePlan(addPlan(s, plan(id, auth, repl)), id, { status: 'signed', outcome: 'signed' });

test('F1: an imported artifact never establishes retirement: its statements are claims; claimed/observed are separate and neither lowers exposure', () => {
  const live = bound();
  let art = bound(); art = { ...art, claimedRetired: [{ address: k(1), source: 'exporter' }], observedRetired: [{ address: k(2), block: 9, blockHash: `0x${'bb'.repeat(32)}` }] };
  const r = importSession(live, parseSession(serializeSession(art)), { source: 'file.json', time: '2026-12-10T00:00:00Z' });
  assert.equal(r.applied, true); assert.deepEqual(r.session.observedRetired, []);                       // nothing observed by THIS session
  assert.deepEqual(r.session.claimedRetired.map((c) => c.address).sort(), [k(1), k(2)].sort());       // both statements are claims, with source/time
  assert.ok(r.session.claimedRetired.every((c) => c.source.includes('file.json') && c.time === '2026-12-10T00:00:00Z'));
  // even a SessionState object that carries observedRetired is demoted by importSession
  const direct = importSession(live, art, { source: 'obj' }); assert.deepEqual(direct.session.observedRetired, []);
  // exposure of a retired key stays; a claim never changes the label
  let s = signed(r.session, 'p', 1, 10); const e = aggregateExposure(s).get(k(1).toLowerCase())!;
  assert.equal(e.retiredObserved, false); assert.equal(e.retiredClaimed, true); assert.equal(e.level, 'exposed');
  s = recordObservedRetired(s, k(1), { block: 3, blockHash: `0x${'cc'.repeat(32)}` }); const e2 = aggregateExposure(s).get(k(1).toLowerCase())!; assert.equal(e2.retiredObserved, true); assert.equal(e2.retiredClaimed, false);
  // legacy confirmedRetired of an old artifact parses as claims
  const legacy = JSON.parse(serializeSession(bound())); legacy.confirmedRetired = [k(3)];
  const lp = parseSession(JSON.stringify(legacy)); assert.deepEqual(lp.claimedRetired.map((c) => c.address), [k(3)]); assert.deepEqual(lp.observedRetired, []);
  assert.throws(() => parseSession(JSON.stringify({ ...legacy, observedRetired: [] })), ParseError);
});
test('F1: revalidateClaims promotes only what the chain says is retired; contradicted and unreadable claims are reported and kept', async () => {
  const c = new FakeChain(); c.keys.set(k(1).toLowerCase(), 2); c.keys.set(k(2).toLowerCase(), 1); c.keys.set(k(3).toLowerCase(), 0);
  const imp = bound(); const claimed = { ...imp, claimedRetired: [1, 2, 3, 4].map((n) => ({ address: k(n), source: 'artifact' })) };
  const live = importSession(bound(), claimed, { source: 'a' }).session;
  c.override = (m, p) => { if (m === 'eth_call' && String(p[0].data).toLowerCase().endsWith(k(4).slice(2).toLowerCase())) throw { code: -32000, message: 'boom' }; return undefined; };
  const { session, report } = await revalidateClaims(rd(c), live, 1000n);
  assert.deepEqual(report.promoted.map((x) => x.address), [k(1)]); assert.deepEqual(report.contradicted.map((x) => [x.address, (x as { state: number }).state]).sort(), [[k(2), 1], [k(3), 0]].sort()); assert.deepEqual(report.unreadable.map((x) => x.address), [k(4)]);
  assert.deepEqual(session.observedRetired.map((o) => [o.address, o.block, o.blockHash]), [[k(1), 1000, c.blockHash(1000n)]]);
  assert.equal(session.claimedRetired.length, 4);                                                       // nothing dropped silently
  const agg = aggregateExposure(signed(session, 'p', 2, 20)).get(k(2).toLowerCase())!; assert.equal(agg.retiredObserved, false);   // contradicted claim: not retired
  c.chainId = 1n; await assert.rejects(() => revalidateClaims(rd(c), live, 1000n), /another chain/);
});
test('F1: observeFromDiscovery records only this session\'s own pinned reads and refuses reorged or foreign discoveries', () => {
  const d = { account: A, pinnedBlock: { number: 77n, hash: GEN }, canonicality: 'verified-at-time', authorities: [{ address: k(1), state: 2 as const }, { address: k(2), state: 1 as const }, { address: k(3), state: null }] };
  const s = observeFromDiscovery(bound(), d); assert.deepEqual(s.observedRetired, [{ address: k(1), block: 77, blockHash: GEN }]);
  assert.throws(() => observeFromDiscovery(bound(), { ...d, canonicality: 'reorged' }), /replaced/); assert.throws(() => observeFromDiscovery(bound(), { ...d, account: k(9) }), /another account/);
});
test('F1: artifacts bound to another chain identity are kept as foreign evidence, never applied, and never lower exposure', () => {
  const live = signed(bound(), 'mine', 1, 10);
  const cases: [string, SessionState][] = [['chainId', bound(A, 1)], ['genesisHash', bound(A, 1337, { genesisHash: `0x${'22'.repeat(32)}` })], ['entryPoint', bound(A, 1337, { entryPoint: getAddress(addr(0xe8)) })],
    ['account', bound(getAddress(addr(0xbbb)))], ['factory', bound(A, 1337, { factory: getAddress(addr(0xfad)) })], ['unbound', newSession(A, 1337)]];
  for (const [what, base] of cases) {
    let art = signed({ ...base, claimedRetired: [{ address: k(1), source: 'x' }] }, 'other', 5, 15);
    const r = importSession(live, art, { source: `art-${what}` });
    assert.equal(r.applied, false, what); assert.ok(r.mismatches.length > 0, what);
    assert.deepEqual(r.session.plans, live.plans, what); assert.deepEqual(r.session.claimedRetired, [], what); assert.deepEqual(r.session.observedRetired, [], what);   // account-specific state untouched
    assert.equal(r.session.foreign.length, 1, what); assert.equal(r.session.foreignClaims.length, 1, what); assert.equal(r.session.foreign[0]!.source, `art-${what}`);
    assert.ok(reservations(r.session).has(k(10).toLowerCase()) && !reservations(r.session).has(k(15).toLowerCase()), what);   // foreign reservations are not applied
    assert.equal(aggregateExposure(r.session).get(k(1).toLowerCase())!.level, 'exposed', what);                                // exposure of the live plan is unchanged
    assert.equal(exposureReport(r.session, k(5)).level, 'exposed', what);                                                       // the foreign signature still ADDS exposure for its address
    assert.deepEqual(parseSession(serializeSession(r.session)), r.session, what);                                               // kept visibly: survives export/import
  }
  const ctx = { chainId: 1337, genesisHash: GEN, entryPoint: EP, account: A, factory: FAC };
  assert.deepEqual(bindingMismatches({ chainId: 1337, account: A, genesisHash: GEN, entryPoint: EP, factory: FAC }, ctx), []);
  assert.deepEqual(bindingMismatches({ chainId: 1337, account: A, genesisHash: GEN, entryPoint: EP }, ctx), ['factory']);
  // an unbound live session applies nothing
  const u = importSession(newSession(A, 1337), bound(), { source: 'x' }); assert.equal(u.applied, false);
});
test('F2: the same signing address on two accounts and chains aggregates by address; exposure elsewhere is reported', () => {
  const B = getAddress(addr(0xbbb));
  let s = signed(bound(), 'a1', 1, 10);
  const other = signed(bound(B, 10), 'b1', 1, 11);                                              // same ECDSA authority (k1) used on ANOTHER account on ANOTHER chain
  const r = importSession(s, other, { source: 'other-account.json' }); s = r.session;
  const ev = exposureByAddress(s).get(k(1).toLowerCase())!;
  assert.equal(ev.length, 2); assert.deepEqual(new Set(ev.map((e) => `${e.account}@${e.chainId}`)), new Set([`${A}@1337`, `${B}@10`]));
  assert.ok(ev.every((e) => e.kind === 'signed' && /^0x[0-9a-f]{64}$/i.test(e.planHash)));
  const rep = exposureReport(s, k(1)); assert.equal(rep.hasExposureElsewhere, true); assert.equal(rep.elsewhere.length, 1); assert.equal(rep.onThisAccount.length, 1); assert.match(rep.statement, /other account\/chain/); assert.match(rep.statement, /not a claim about every historical use/);
  const none = exposureReport(s, k(30)); assert.equal(none.level, null); assert.match(none.statement, /does NOT mean the key was never exposed/);
  // an address exposed only elsewhere cannot become a fresh replacement here; a replacement reserved only on the other account is not reserved here
  const onlyForeign = importSession(bound(), other, { source: 'o' }).session;
  assert.throws(() => addPlan(onlyForeign, plan('n', 2, 1)), (e: SessionConflictError) => e.conflicts.some((c) => c.kind === 'exposed-authority' && /other accounts/.test(c.detail)));
  assert.equal(addPlan(onlyForeign, plan('n', 2, 11)).plans.length, 1);
});
test('F2: an imported artifact from another account adds exposure for the address; imported evidence only ever adds (nothing lowers it)', () => {
  const B = getAddress(addr(0xbbb)); const live = bound();
  assert.equal(exposureReport(live, k(1)).level, null);
  // an uncertain outcome elsewhere makes the address possibly exposed here; the explicit export record adds too
  let other = updatePlan(addPlan(bound(B, 1), plan('x', 1, 10)), 'x', { status: 'intent-recorded', outcome: 'declined-reported' });
  const ev: ExposureEvidence = { address: k(1), account: B, chainId: 1, planHash: `0x${'99'.repeat(32)}`, kind: 'exported-for-external-signing', source: 'user export' };
  other = recordExposure(other, ev);
  const r = importSession(live, parseSession(serializeSession(other)), { source: 'b.json' }).session;
  const rep = exposureReport(r, k(1)); assert.equal(rep.level, 'possibly-exposed'); assert.equal(rep.hasExposureElsewhere, true);
  assert.deepEqual(new Set(rep.elsewhere.map((e) => e.kind)), new Set(['uncertain', 'exported-for-external-signing']));
  // a later artifact claiming "nothing happened" (an empty one, an abandoned plan, even a different history) cannot lower it
  const empty = bound(B, 1); const abandoned = abandonPlan(addPlan(bound(B, 1), plan('x', 1, 10)), 'x');
  let after = importSession(r, empty, { source: 'e' }).session; after = importSession(after, abandoned, { source: 'ab' }).session;
  assert.equal(exposureReport(after, k(1)).level, 'possibly-exposed'); assert.ok(exposureReport(after, k(1)).elsewhere.length >= rep.elsewhere.length);
  // evidence shape: all four kinds are representable and 'signed' dominates
  const withSigned = recordExposure(after, { ...ev, kind: 'signed', planHash: `0x${'98'.repeat(32)}`, source: 's' }); assert.equal(exposureReport(withSigned, k(1)).level, 'exposed');
  assert.throws(() => parseSession(JSON.stringify({ ...JSON.parse(serializeSession(live)), exposure: [{ ...ev, kind: 'nothing-happened' }] })), ParseError);
});
test('F2: divergent histories of the same address on different artifacts union conservatively; import is commutative and idempotent', () => {
  const B = getAddress(addr(0xbbb)), C = getAddress(addr(0xccc));
  const x = updatePlan(addPlan(bound(B, 1), plan('p', 1, 10)), 'p', { status: 'intent-recorded' });
  const y = signed(bound(B, 1), 'p', 1, 11);                                                   // same plan id, different content, different outcome
  const z = signed(bound(C, 5), 'q', 1, 12);
  const base = bound(); const imp = (s: SessionState, a: SessionState, n: string) => importSession(s, a, { source: n }).session;
  const ab = imp(imp(base, x, 'x'), y, 'y'), ba = imp(imp(base, y, 'y'), x, 'x');
  assert.deepEqual(ab, ba); assert.deepEqual(imp(ab, x, 'x'), ab);
  const e = exposureReport(imp(ab, z, 'z'), k(1)); assert.equal(e.level, 'exposed'); assert.equal(new Set(e.elsewhere.map((v) => `${v.account}@${v.chainId}`)).size, 2); assert.equal(e.elsewhere.length, 3);
  assert.equal(ab.foreign.length, 2);                                                           // both divergent histories kept
});
