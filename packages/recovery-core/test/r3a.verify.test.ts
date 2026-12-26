// R3a section 2: fresh verification also re-validates the genesis/chain identity and the canonical EntryPoint runtime identity, and re-checks the canonicality of the fresh block AFTER the grouped state reads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyPlan } from '../src/plan/verify.ts';
import { ENTRYPOINT_V09 } from '../src/hash.ts';
import { K, makeWorld, planOk, SKIP } from './planworld.ts';

const codes = (o: Awaited<ReturnType<typeof verifyPlan>>) => o.failures.map((f) => f.code);
const hexn = (n: bigint) => `0x${n.toString(16)}`;

test('a healthy chain passes and the checks name genesis, EntryPoint runtime and fresh-block canonicality', SKIP, async () => {
  const w = makeWorld(); const plan = await planOk(w); const v = await verifyPlan(plan, w.reader, { requireFresh: true });
  assert.equal(v.ok, true, JSON.stringify(v.failures)); for (const id of ['chain-id', 'genesis-hash', 'entrypoint-runtime', 'fresh-block-canonical']) assert.ok(v.checks.some((c) => c.id === id && c.ok), id);
});
test('a different GENESIS hash, a missing or non-canonical EntryPoint runtime, another chain id: each aborts', SKIP, async () => {
  const w = makeWorld(); const plan = await planOk(w);
  const prev = w.chain.override!;
  w.chain.override = (m, p) => (m === 'eth_getBlockByNumber' && p[0] === '0x0' ? { number: '0x0', hash: `0x${'0d'.repeat(32)}`, parentHash: `0x${'00'.repeat(32)}`, timestamp: '0x0' } : prev(m, p));
  assert.deepEqual(codes(await verifyPlan(plan, w.reader)), ['genesis-mismatch']);
  w.chain.override = prev; w.chain.code.delete(ENTRYPOINT_V09.toLowerCase()); assert.deepEqual(codes(await verifyPlan(plan, w.reader)), ['entrypoint-identity']);
  w.chain.code.set(ENTRYPOINT_V09.toLowerCase(), '0x6080604052'); assert.deepEqual(codes(await verifyPlan(plan, w.reader)), ['entrypoint-identity']);
  const w2 = makeWorld(); const p2 = await planOk(w2); w2.chain.chainId = 1n; assert.deepEqual(codes(await verifyPlan(p2, w2.reader)), ['chain-mismatch']);
});
test('a REORGANIZATION while the grouped reads run (the fresh block changes its hash) is detected', SKIP, async () => {
  const w = makeWorld(); const plan = await planOk(w); const prev = w.chain.override!; let afterReads = false;
  w.chain.override = (m, p) => {
    if (m === 'eth_call' && String((p[0] as { data: string }).data).startsWith('0x')) afterReads = true;                      // the grouped state reads have started
    if (m === 'eth_getBlockByNumber' && afterReads && p[0] === hexn(w.chain.head)) return { number: hexn(w.chain.head), hash: `0x${'ee'.repeat(32)}`, parentHash: `0x${'00'.repeat(32)}`, timestamp: '0x1' };
    return prev(m, p);
  };
  const v = await verifyPlan(plan, w.reader, { requireFresh: true }); assert.equal(v.ok, false); assert.ok(codes(v).includes('fresh-block-reorged'), JSON.stringify(v.failures));
  void K;
});
