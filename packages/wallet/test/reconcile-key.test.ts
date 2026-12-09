import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore } from '../src/journal.ts';
import { ExposureJournal, exposureReport, pendingExposure } from '../src/exposure.ts';
import { reconcileKey, reconcileAllKeys } from '../src/monitor.ts';
import { checkDirectReadiness } from '../src/submit.ts';
import { readImplementation } from '../src/implementation.ts';
import { SCHEDULE_EIP8037, SCHEDULE_PRAGUE } from '@bunker/core';

const IMPL = '0x00000000000000000000000000000000000000f1'; const OTHER = '0x00000000000000000000000000000000000000f2';
const ACC = '0x00000000000000000000000000000000000000aa'; const KEY = '0x00000000000000000000000000000000000000a1'; const H = `0x${'cd'.repeat(32)}` as const;
// a mutable fake chain: key state per block, implementation per block, tip and finalized heights
function chain(o: { tip: bigint; finalized: bigint; state: (b: bigint) => number; impl: (b: bigint) => string; hasCode?: boolean }) {
  return {
    getBlockNumber: async () => o.tip,
    getBlock: async (a: { blockTag?: string }) => ({ number: a.blockTag === 'finalized' ? o.finalized : o.tip }),
    getCode: async () => '0x6001',
    getStorageAt: async (a: { blockNumber?: bigint }) => `0x${'00'.repeat(12)}${o.impl(a.blockNumber ?? o.tip).slice(2)}`,
    readContract: async (a: { blockNumber?: bigint }) => o.state(a.blockNumber ?? o.tip),
  } as never;
}
const journalWithSigned = () => {
  const j = new ExposureJournal(new MemoryStore());
  j.append('op.prepared', { userOpHash: H, sender: ACC, nonce: 0n, chainId: 1, signer: KEY, next: '0x00000000000000000000000000000000000000b2', entryPoint: '0x433709009B8330FDa32311DF1C2AFA402eD8D009', blockNumber: 1n });
  j.append('sign.intent', { userOpHash: H, signer: KEY }); j.append('op.signed', { userOpHash: H, signer: KEY, signature: '0x01' });
  return j;
};
const pol = { addresses: [IMPL] as `0x${string}`[] };

test('retirement by ANOTHER operation (emergency recovery) is observed, then a reorg removes it: exposure is restored although no inclusion event ever existed for the reconciled operation', async () => {
  const j = journalWithSigned();
  await reconcileKey(chain({ tip: 20n, finalized: 10n, state: (b) => (b >= 18n ? 2 : 1), impl: () => IMPL }), j, ACC, KEY, pol, { kind: 'tag' });
  let l = j.ledger();
  assert.equal(l.keys.get(KEY)!.status, 'retired_observed', 'state 2 at the tip, finalized block still shows 1');
  assert.equal(exposureReport(l).retirementObserved.length, 1);
  assert.equal(pendingExposure(l).length, 1, 'an observed retirement is NOT a resolved exposure');
  // reorg: the retiring block disappears, state at the tip is 1 again
  const notes: string[] = [];
  await reconcileKey(chain({ tip: 21n, finalized: 10n, state: () => 1, impl: () => IMPL }), j, ACC, KEY, pol, { kind: 'tag' }, notes);
  l = j.ledger();
  assert.equal(l.keys.get(KEY)!.status, 'exposed_pending');
  assert.ok(notes.some((n) => /NOT in the current state/.test(n)));
  assert.equal(exposureReport(l).exposedActive.length, 1);
});

test('finalized (tag) retirement resolves the exposure; a depth heuristic is labelled and can be revoked', async () => {
  const j = journalWithSigned();
  await reconcileKey(chain({ tip: 30n, finalized: 25n, state: (b) => (b >= 18n ? 2 : 1), impl: () => IMPL }), j, ACC, KEY, pol, { kind: 'tag' });
  let k = j.ledger().keys.get(KEY)!;
  assert.equal(k.status, 'retired_final'); assert.equal(k.finalBasis, 'tag');
  assert.equal(pendingExposure(j.ledger()).length, 0);
  const d = journalWithSigned();
  await reconcileKey(chain({ tip: 30n, finalized: 0n, state: (b) => (b >= 18n ? 2 : 1), impl: () => IMPL }), d, ACC, KEY, pol, { kind: 'depth', depth: 3n });
  k = d.ledger().keys.get(KEY)!;
  assert.equal(k.status, 'retired_final'); assert.equal(k.finalBasis, 'depth', 'a depth heuristic is recorded as such, never as protocol finality');
  await reconcileKey(chain({ tip: 31n, finalized: 0n, state: () => 1, impl: () => IMPL }), d, ACC, KEY, pol, { kind: 'depth', depth: 3n });
  assert.equal(d.ledger().keys.get(KEY)!.status, 'exposed_pending', 'a heuristic "final" retirement that vanished is revoked');
});

test('an unrecognized implementation (migration) draws NO conclusion: state 2 is not recorded as retirement, and it is reported distinctly', async () => {
  const j = journalWithSigned();
  const notes: string[] = [];
  const r = await reconcileKey(chain({ tip: 20n, finalized: 20n, state: () => 2, impl: () => OTHER }), j, ACC, KEY, pol, { kind: 'tag' }, notes);
  assert.equal(r.state, null); assert.equal(r.implementation.recognized, false);
  assert.equal(j.ledger().keys.get(KEY)!.status, 'exposed_pending');
  assert.ok(notes.some((n) => /intentional migration .* not a bunker retirement/.test(n)));
  assert.ok(j.ledger().keys.get(KEY)!.implementationUnrecognized);
});

test('implementation and key state are read at the same block: the implementation at the FINALIZED block counts for finality', async () => {
  const j = journalWithSigned();
  // tip: bunker implementation with state 2; finalized block: a different implementation (migration happened later? or earlier) -> no finality claim
  const notes: string[] = [];
  await reconcileKey(chain({ tip: 30n, finalized: 25n, state: () => 2, impl: (b) => (b <= 25n ? OTHER : IMPL) }), j, ACC, KEY, pol, { kind: 'tag' }, notes);
  assert.equal(j.ledger().keys.get(KEY)!.status, 'retired_observed');
  assert.ok(notes.some((n) => /finalized block the implementation was not/.test(n)));
});

test('both supported implementations can be allowed, by address or by code hash; an empty policy refuses to interpret anything', async () => {
  const c = chain({ tip: 5n, finalized: 5n, state: () => 1, impl: () => OTHER });
  assert.equal((await readImplementation(c, ACC, { addresses: [IMPL, OTHER] })).recognized, true);
  assert.equal((await readImplementation(c, ACC, { addresses: [IMPL] })).recognized, false);
  await assert.rejects(() => readImplementation(c, ACC, {}));
});

test('reconcileAllKeys reconciles keys that have no operation inclusion at all', async () => {
  const j = journalWithSigned();
  const notes = await reconcileAllKeys(chain({ tip: 20n, finalized: 20n, state: () => 2, impl: () => IMPL }), j, pol, { kind: 'tag' });
  assert.equal(j.ledger().keys.get(KEY)!.status, 'retired_final'); assert.ok(Array.isArray(notes));
});

const op = { sender: ACC, nonce: 0n, callData: '0x1234', callGasLimit: 100_000n, verificationGasLimit: 120_000n, preVerificationGas: 60_000n, maxFeePerGas: 3_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n } as const;
const fe = (bal: bigint) => ({ getBlock: async () => ({ baseFeePerGas: 1_000_000_000n }), estimateMaxPriorityFeePerGas: async () => 1_000_000_000n, getBalance: async () => bal }) as never;
test('direct readiness before signing: unsupported schedule, missing EOA and insufficient balance are all reported; explicit gas satisfies the schedule check', async () => {
  const eoa = '0x00000000000000000000000000000000000000e0';
  const ok = await checkDirectReadiness({ client: fe(10n ** 18n), op, eoaAddress: eoa, schedule: SCHEDULE_PRAGUE });
  assert.ok(ok.ready, ok.problems.join(';')); assert.ok(ok.outerGasLimit! > 0n && ok.worstCaseCost! > 0n);
  const sched = await checkDirectReadiness({ client: fe(10n ** 18n), op, eoaAddress: eoa, schedule: SCHEDULE_EIP8037 });
  assert.ok(!sched.ready && sched.problems.some((p) => /not for|validated only/.test(p) || /explicit/.test(p)));
  assert.ok((await checkDirectReadiness({ client: fe(10n ** 18n), op, eoaAddress: eoa, schedule: SCHEDULE_EIP8037, explicitOuterGas: 900_000n })).ready);
  assert.ok((await checkDirectReadiness({ client: fe(10n ** 18n), op, eoaAddress: null, schedule: SCHEDULE_PRAGUE })).problems.some((p) => /no usable submission EOA/.test(p)));
  const poor = await checkDirectReadiness({ client: fe(1000n), op, eoaAddress: eoa, schedule: SCHEDULE_PRAGUE });
  assert.ok(!poor.ready && poor.problems.some((p) => /fund it first/.test(p)));
});
