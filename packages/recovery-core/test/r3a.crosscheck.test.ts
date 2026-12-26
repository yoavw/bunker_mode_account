// R3a section 1: a configured second endpoint that fails a cross-check leaves discovery `unresolved`; UNAVAILABLE and DISAGREEMENT are distinct; only unavailability can be acknowledged
// (continue with the primary alone); conflicting observations are never silently overridden; no second endpoint is mandatory.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChainReader, RpcClient } from '../src/rpc.ts';
import { discoverAuthorities } from '../src/discovery.ts';
import { TOPICS } from '../src/abi.ts';
import { buildPlan } from '../src/plan/planner.ts';
import { pad } from 'viem';
import { ACCOUNT, baseInput, binding, FACTORY, K, makeWorld, SKIP } from './planworld.ts';

const t = (a: string) => pad(a as `0x${string}`, { size: 32 });
const withSecond = (w: ReturnType<typeof makeWorld>, w2: ReturnType<typeof makeWorld> | 'down') => new ChainReader(w.reader.primary, new RpcClient({ endpoint: 'http://second.test', fetch: w2 === 'down' ? async () => { throw new Error('x'); } : w2.chain.fetch, retries: 0 }));
const ack = (kind: 'primary-alone' | 'unresolved-canonicality') => ({ kind, text: 'I understand the independent cross-check was not completed' });
async function planWith(w: ReturnType<typeof makeWorld>, reader: ChainReader, acknowledgements: ReturnType<typeof ack>[] = []) {
  const discovery = await discoverAuthorities(reader, { account: ACCOUNT, factory: FACTORY });
  const input = await baseInput(w, { context: { binding: binding(), identity: { ok: true, checks: [], block: discovery.pinnedBlock.number }, discovery }, acknowledgements });
  return { discovery, res: await buildPlan(input) };
}

test('no second endpoint: outcome not-configured, nothing is required; both endpoints agreeing: agreed', SKIP, async () => {
  const w = makeWorld(); const a = await planWith(w, w.reader); assert.equal(a.discovery.crossCheck.outcome, 'not-configured'); assert.equal(a.res.ok, true);
  const w2 = makeWorld(); const b = await planWith(w, withSecond(w, w2)); assert.equal(b.discovery.crossCheck.outcome, 'agreed'); assert.equal(b.discovery.canonicality, 'verified-at-time'); assert.equal(b.res.ok, true); if (b.res.ok) assert.equal(b.res.plan.discovery.crossCheck, 'agreed');
});
test('second endpoint UNAVAILABLE: unresolved (not success), refused until the user explicitly continues with the primary alone; the old canonicality acknowledgement is not enough; the plan states what was not completed', SKIP, async () => {
  const w = makeWorld(); const { discovery, res } = await planWith(w, withSecond(w, 'down'));
  assert.equal(discovery.crossCheck.outcome, 'unavailable'); assert.equal(discovery.canonicality, 'unresolved'); assert.equal(discovery.usableForDecisions, false); assert.match(discovery.incompleteReasons.join(' '), /unavailable, not a disagreement/);
  assert.equal(res.ok, false); if (res.ok) return; assert.deepEqual(res.refusals.map((r) => r.code), ['discovery-unresolved']); assert.match(res.refusals[0]!.detail, /primary endpoint alone/);
  const wrongAck = await planWith(w, withSecond(w, 'down'), [ack('unresolved-canonicality')]); assert.equal(wrongAck.res.ok, false);
  const ok = await planWith(w, withSecond(w, 'down'), [ack('primary-alone')]); assert.equal(ok.res.ok, true); if (!ok.res.ok) return;
  assert.equal(ok.res.plan.discovery.crossCheck, 'unavailable'); assert.ok(ok.res.warnings.some((x) => /independent cross-check was NOT completed/.test(x))); assert.ok(ok.res.plan.acknowledgements.some((a) => a.kind === 'primary-alone'));
});
test('second endpoint DISAGREES (a different answer, a forgotten log, a different pinned-block hash): unresolved/reorged, refused with NO acknowledgement path', SKIP, async () => {
  const w = makeWorld(), w2 = makeWorld(); w2.chain.logs = w2.chain.logs.filter((l) => !(l.topics[0] === TOPICS.KeyAuthorized && l.topics[1] === t(K.B)));
  const { discovery, res } = await planWith(w, withSecond(w, w2), [ack('primary-alone'), ack('unresolved-canonicality')]);
  assert.equal(discovery.crossCheck.outcome, 'disagreement'); assert.equal(discovery.canonicality, 'unresolved'); assert.match(discovery.incompleteReasons.join(' '), /ANSWERED DIFFERENTLY/);
  assert.equal(res.ok, false); if (!res.ok) assert.deepEqual(res.refusals.map((r) => r.code), ['discovery-cross-check-disagreement']);
  const w3 = makeWorld(), w4 = makeWorld(); w4.chain.blockHash = (n) => `0x${n.toString(16).padStart(64, 'e')}`;     // the second endpoint reports other block hashes
  const h = await planWith(w3, withSecond(w3, w4), [ack('primary-alone')]); assert.equal(h.discovery.crossCheck.outcome, 'disagreement'); assert.notEqual(h.discovery.canonicality, 'verified-at-time'); assert.equal(h.res.ok, false);
});
