import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore } from '../src/journal.ts';
import { ExposureJournal } from '../src/exposure.ts';
import { reconcile } from '../src/monitor.ts';

// Regression found by the CLI end-to-end test: logs read up to block N, but nonce/key state read at the NEXT block N+1, so an operation mined in
// block N+1 looked like "nonce consumed by a different operation". All reads of one reconcile() are pinned to the same block.
const IMPL = '0x00000000000000000000000000000000000000f1';
test('reconcile pins every read to one block: an operation mined after the log query is not reported as a nonce conflict', async () => {
  const j = new ExposureJournal(new MemoryStore());
  const H = `0x${'ab'.repeat(32)}` as const; const SIGNER = '0x00000000000000000000000000000000000000a1'; const ACC = '0x00000000000000000000000000000000000000aa';
  j.append('op.prepared', { userOpHash: H, sender: ACC, nonce: 0n, chainId: 1, signer: SIGNER, next: '0x00000000000000000000000000000000000000b2', entryPoint: '0x433709009B8330FDa32311DF1C2AFA402eD8D009', blockNumber: 5n });
  j.append('sign.intent', { userOpHash: H, signer: SIGNER }); j.append('op.signed', { userOpHash: H, signer: SIGNER, signature: '0x01' });
  let tip = 10n; const seenBlocks: unknown[] = [];
  const client = {
    getBlockNumber: async () => { const t = tip; tip += 1n; return t; }, // the chain advances after every call
    getLogs: async () => [],
    getCode: async () => '0x6000',
    getStorageAt: async () => `0x${'00'.repeat(12)}${IMPL.slice(2)}`,
    getBlock: async () => ({ number: 10n }),
    readContract: async (a: { functionName: string; blockNumber?: bigint }) => { seenBlocks.push(a.blockNumber); return a.functionName === 'getNonce' ? ((a.blockNumber ?? 99n) >= 11n ? 1n : 0n) : 1; },
    getTransactionReceipt: async () => { throw new Error('none'); },
  } as never;
  const o = await reconcile(client, j, H, { kind: 'depth', depth: 1n }, { addresses: [IMPL] });
  assert.equal(o.nonceUsedByOther, false);
  assert.ok(seenBlocks.every((b) => b === 10n || b === 9n), `reads were not pinned: ${seenBlocks}`);
});
