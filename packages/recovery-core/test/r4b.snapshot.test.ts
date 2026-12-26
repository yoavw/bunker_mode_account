// R4b: the snapshot manager and every path that used to carry a pinned block across a user-interaction stage. A mock node with a SHORT state-retention window (-32000 "state not available:
// historical state ... is not available" for state reads older than N blocks from the head, like a non-archive geth) is the fixture; "user delay" is the head moving on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { discoverAuthorities, HistoricalStateUnavailable, isStateUnavailable, SnapshotRetry, withSnapshot } from '../src/index.ts';
import { buildPlan, checkEligibility, readKeyStatesFresh } from '../src/plan/index.ts';
import { resumeUnsignedOperation } from '../src/sign/resume.ts';
import { exportForExternalSigning } from '../src/sign/offline.ts';
import { createSessionRef } from '../src/plan/reserve.ts';
import { baseInput, binding, context, freshSession, K, makeWorld, planOk, SKIP, ACCOUNT, FACTORY } from './planworld.ts';
import { scenario } from './signworld.ts';
import type { World } from './planworld.ts';

const MSG = (n: bigint) => `state not available: historical state ${n.toString(16)} is not available`;
/** state reads (eth_call, eth_getCode, eth_getStorageAt, eth_getBalance) at a block older than `window` behind the head fail like a non-archive geth; headers and logs stay readable */
function retention(w: World, window: bigint): { reads: bigint[]; failures: () => number } {
  const prev = w.chain.override!; const reads: bigint[] = []; let fails = 0;
  w.chain.override = (m, p) => {
    const idx = m === 'eth_call' || m === 'eth_getCode' ? 1 : m === 'eth_getStorageAt' ? 2 : m === 'eth_getBalance' ? 1 : -1;
    if (idx >= 0 && typeof p[idx] === 'string' && /^0x[0-9a-f]+$/i.test(p[idx])) { const n = BigInt(p[idx]); reads.push(n); if (n < w.chain.head - window) { fails++; throw { code: -32000, message: MSG(n) }; } }
    return prev(m, p);
  };
  return { reads, failures: () => fails };
}

test('withSnapshot: a state-unavailable answer discards the snapshot and retries on a FRESH block; other errors are not retried; the final failure carries the raw node text', SKIP, async () => {
  const w = makeWorld({ head: 1000n }); let tries = 0; const seen: bigint[] = [];
  const r = await withSnapshot(w.reader, async (s) => { seen.push(s.number); tries++; if (tries < 3) { w.chain.head += 10n; throw { message: MSG(s.number) }; } return 'ok'; });
  assert.equal(r.value, 'ok'); assert.equal(r.attempts, 3); assert.deepEqual(seen, [1000n, 1010n, 1020n]); assert.equal(r.discarded.length, 2); assert.match(r.discarded[0]!.raw, /historical state/);
  await assert.rejects(() => withSnapshot(w.reader, async () => { throw new Error('boom'); }), /boom/);
  await assert.rejects(() => withSnapshot(w.reader, async (s) => { throw new SnapshotRetry('x', MSG(s.number)); }, { attempts: 2 }), (e: unknown) => e instanceof HistoricalStateUnavailable && e.code === 'historical-state-unavailable' && /historical state/.test(e.raw) && /NOT an unknown or incompatible/.test(e.message));
  assert.equal(isStateUnavailable({ message: 'missing trie node abc' }), true); assert.equal(isStateUnavailable(new Error('execution reverted')), false);
  // a reorganization of the snapshot block discards it too
  let flip = 0; const orig = w.chain.override; w.chain.override = (m, p) => { if (m === 'eth_getBlockByNumber' && typeof p[0] === 'string' && p[0] !== 'latest' && flip++ === 0) return { number: p[0], hash: `0x${'ee'.repeat(32)}`, parentHash: `0x${'00'.repeat(32)}`, timestamp: '0x1' }; return orig!(m, p); };
  const rr = await withSnapshot(w.reader, async () => 'v'); assert.equal(rr.attempts, 2);
});
test('discovery: the log scan is separate from the state verification: the head moves on during a long scan, the states are read at a FRESH block (window 20) and the result is complete', SKIP, async () => {
  const w = makeWorld({ head: 1000n }); const ret = retention(w, 20n);
  let bumps = 3; w.chain.getLogsHook = () => { if (bumps-- > 0) w.chain.head += 60n; };   // the first log requests take "minutes": 60 blocks pass each
  const d = await discoverAuthorities(w.reader, { account: ACCOUNT, factory: FACTORY, chunk: { initial: 400n } });
  assert.ok(d.pinnedBlock.number >= 1180n, `verified at a fresh block (${d.pinnedBlock.number})`); assert.equal(d.authorities.find((a) => a.address === K.A)!.state, 1); assert.equal(d.authorities.find((a) => a.address === K.C)!.state, 2);
  assert.equal(d.implementation.classification, 'trusted-current'); assert.equal(d.canonicality, 'verified-at-time'); assert.equal(d.usableForDecisions, true); assert.equal(d.authorities.some((a) => a.state === null), false);
  assert.ok(d.coveredRanges.length === 1 && d.coveredRanges[0]!.to >= d.pinnedBlock.number, 'the events are covered up to the verification block (incremental scan)');
  assert.ok(ret.reads.every((n) => n >= w.chain.head - 400n)); void ret;
});
test('discovery: state expiring DURING the historical discovery (every first snapshot expires): bounded automatic retry on a fresh block, noted as a condition; never a silent latest read', SKIP, async () => {
  const w = makeWorld({ head: 1000n }); const prev = w.chain.override!; let armed = 2;
  w.chain.override = (m, p) => { if (m === 'eth_call' && armed > 0 && String(p[0]?.data).startsWith('0x')) { armed--; w.chain.head += 5n; throw { code: -32000, message: MSG(1000n) }; } return prev(m, p); };
  const d = await discoverAuthorities(w.reader, { account: ACCOUNT, factory: FACTORY });
  assert.equal(d.authorities.some((a) => a.state === null), false); assert.ok(d.conditions.some((c) => /no longer served the state/.test(c.text)));
  // a node that NEVER serves state: the failure is "historical state unavailable" with the raw text, not "unknown implementation"
  const x = makeWorld({ head: 1000n }); const p2 = x.chain.override!; x.chain.override = (m, p) => { if (m === 'eth_getCode' || m === 'eth_getStorageAt' || m === 'eth_call') { if (m !== 'eth_call' || !String(p[0]?.to).toLowerCase().includes('0')) throw { code: -32000, message: MSG(1n) }; } return p2(m, p); };
  await assert.rejects(() => discoverAuthorities(x.reader, { account: ACCOUNT, factory: FACTORY }), (e: unknown) => e instanceof HistoricalStateUnavailable && /historical state/.test(e.raw));
});
test('discovery: repeated and RESUMED (incremental) discovery use fresh snapshots; the resume scans only the new blocks and keeps the earlier history', SKIP, async () => {
  const w = makeWorld({ head: 1000n }); retention(w, 20n);
  const d1 = await discoverAuthorities(w.reader, { account: ACCOUNT, factory: FACTORY });
  w.chain.head += 400n;                                       // a long user delay
  w.chain.logs.push({ address: ACCOUNT, topics: [(await import('../src/abi.ts')).TOPICS.KeyAuthorized, `0x${'00'.repeat(12)}${K.F1.slice(2).toLowerCase()}` as `0x${string}`], blockNumber: 1200n }); w.chain.keys.set(K.F1.toLowerCase(), 1);
  const ranges: [bigint, bigint][] = []; w.chain.getLogsHook = (f) => { if (f.address?.toLowerCase() === ACCOUNT.toLowerCase()) ranges.push([f.fromBlock, f.toBlock]); };
  const d2 = await discoverAuthorities(w.reader, { account: ACCOUNT, factory: FACTORY, resume: d1 });
  assert.ok(d2.pinnedBlock.number >= 1400n); assert.deepEqual(ranges.length, 1); assert.equal(ranges[0]![0], d1.pinnedBlock.number + 1n, 'only the new blocks were scanned');
  assert.equal(d2.authorities.find((a) => a.address === K.F1)!.state, 1, 'the authority that appeared meanwhile is found'); assert.equal(d2.authorities.find((a) => a.address === K.A)!.state, 1); assert.equal(d2.creation.block, d1.creation.block);
  assert.equal(d2.coveredRanges.length, 1); assert.equal(d2.coveredRanges[0]!.from, d1.creation.block);
  // a reorganized earlier pin: the resume is ignored and everything is scanned again
  const w3 = makeWorld({ head: 1000n }); const e1 = await discoverAuthorities(w3.reader, { account: ACCOUNT, factory: FACTORY }); const forged = { ...e1, pinnedBlock: { ...e1.pinnedBlock, hash: `0x${'ab'.repeat(32)}` as `0x${string}` } };
  const r3: [bigint, bigint][] = []; w3.chain.getLogsHook = (f) => { if (f.address?.toLowerCase() === ACCOUNT.toLowerCase()) r3.push([f.fromBlock, f.toBlock]); };
  await discoverAuthorities(w3.reader, { account: ACCOUNT, factory: FACTORY, resume: forged }); assert.equal(r3[0]![0], 10n);
});
test('replacement and additional-authorization eligibility checked LONG after identification: a fresh snapshot is used; an explicit old block reports the raw "historical state" text', SKIP, async () => {
  const w = makeWorld({ head: 1000n }); retention(w, 128n); const ctx = await context(w);
  w.chain.head += 500n;                                       // the user took a long time
  const ok = await checkEligibility({ reader: w.reader, account: ACCOUNT, address: K.F1, session: freshSession(), authenticator: K.A });
  assert.equal(ok.eligible, true, JSON.stringify(ok.refusals)); assert.equal(ok.state, 0);
  const old = await checkEligibility({ reader: w.reader, account: ACCOUNT, block: ctx.discovery.pinnedBlock.number, address: K.F1, session: freshSession() });
  assert.equal(old.eligible, false); assert.match(old.refusals[0]!.detail, /historical state|could not be read/);
  const f = await readKeyStatesFresh(w.reader, ACCOUNT, [K.A, K.B]); assert.equal(f.states.get(K.A.toLowerCase()), 1); assert.ok(f.snapshot.number >= 1500n);
});
test('plan preparation long after discovery: the planner reads at a fresh block, the plan records THAT block, inputs are untouched', SKIP, async () => {
  const w = makeWorld({ head: 1000n }); retention(w, 128n); const input = await baseInput(w); const old = input.context.discovery.pinnedBlock.number;
  w.chain.head += 700n;
  const r = await buildPlan(input); assert.equal(r.ok, true, r.ok ? '' : JSON.stringify(r.refusals));
  if (r.ok) { assert.ok(r.plan.pinnedBlock.number >= old + 700n); assert.equal(r.plan.replacement.address.toLowerCase(), input.replacement.address.toLowerCase()); }
  // a selection that became invalid meanwhile (the replacement was used) is refused with the reason: nothing is dropped silently
  w.chain.keys.set(K.F1.toLowerCase(), 1); const again = await buildPlan(input); assert.equal(again.ok, false); if (!again.ok) assert.ok(again.refusals.some((x) => x.code === 'address-not-fresh'));
  void planOk;
});
test('resume of an unsigned operation, completion-style delay: the lock-out analysis and the verification read at fresh blocks after a long interruption', SKIP, async () => {
  const w = makeWorld({ head: 1000n }); const s = await scenario({}, w); const ex = await exportForExternalSigning(s.plan, { address: s.plan.authenticator.address, selectedBy: 'user' }, s.ref, s.opts); assert.equal(ex.status, 'exported'); if (ex.status !== 'exported') return;
  const ctx = await context(w); retention(w, 128n); w.chain.head += 900n;
  const r = await resumeUnsignedOperation(ex.json, { reader: w.reader, context: binding(), session: createSessionRef(freshSession()), analysis: { context: ctx } });
  assert.equal(r.state, 'resumed', JSON.stringify(r.review.failures)); if (r.state === 'resumed') assert.ok(r.resumed.plan.lockout.activeAfter.length > 0);
});
