#!/usr/bin/env node
// Micro-benchmark of the unit operations VERIFY is made of, on the pinned client (EIP-8141 revision f1bcca1b): one helper operation reached by DELEGATECALL
// from a Solidity loop (TXPARAM, FRAMEPARAM, FRAMEDATACOPY of L bytes). The probe contract is a MEASUREMENT build (contracts copy with loopOps).
// Needs BUNKER_OUT=<forge out dir of the measurement build>. Writes ../reports/unit-costs-<time>.json. Software keys only.
import { writeFileSync, mkdirSync } from 'node:fs';
import * as C from '../lib/chain.mjs';
import { encodeFrameTx, MODE, FLAG } from '../lib/frametx.mjs';
import { encodeFunctionData, parseAbi } from 'viem';
const abi = parseAbi(['function verifyProbeReturns(uint256)', 'function loopOps(uint8,uint256,uint256,uint256,uint256,uint256)']);
const helper = await C.deployRaw(C.helperInit());
const impl = await C.deployArt(C.art('NativeProbe.sol', 'NativeProbe'), [{ type: 'address' }], [helper]);
const proxy = await C.deployArt(C.art('ERC1967Proxy.sol', 'ERC1967Proxy'), [{ type: 'address' }, { type: 'bytes' }], [impl, '0x']);
await C.pub.waitForTransactionReceipt({ hash: await C.wallet.sendTransaction({ to: proxy, value: 10n ** 18n }) });
const SINK = '0x000000000000000000000000000000000000cafe';
await C.pub.waitForTransactionReceipt({ hash: await C.wallet.sendTransaction({ to: SINK, value: 1n }) });
const bf = (await C.pub.getBlock()).baseFeePerGas ?? 1_000_000_000n;
async function run(op, a, b, c, d, count, extraBytes = 0) {
  const nonce = await C.pub.getTransactionCount({ address: proxy });
  const frames = [
    { mode: MODE.VERIFY, flags: FLAG.EXECUTION_AND_PAYMENT, target: null, execution: 90_000n, state: 0n, data: encodeFunctionData({ abi, functionName: 'verifyProbeReturns', args: [3n] }) },
    { mode: MODE.SENDER, flags: 0, target: proxy, execution: 12_000_000n, state: 0n, data: encodeFunctionData({ abi, functionName: 'loopOps', args: [op, BigInt(a), BigInt(b), BigInt(c), BigInt(d), BigInt(count)] }) },
    { mode: MODE.SENDER, flags: 0, target: SINK, execution: 100_000n, state: 0n, data: '0x' + '11'.repeat(extraBytes) },
  ];
  const raw = encodeFrameTx({ chainId: 1337, nonce, sender: proxy, frames, maxFee: 20_000_000n * bf * 4n, maxPriorityFee: 1_000_000_000n });
  const hash = await C.rpc('eth_sendRawTransaction', [raw]); const r = await C.waitReceipt(hash, 30_000);
  return parseInt(r.frameReceipts[1].executionGasUsed, 16);
}
const out = { client: await C.rpc('web3_clientVersion', []), rows: [] };
const bench = async (name, args, extra = 0, few = false) => {
  // `few`: 1 vs 3 operations (memory is never freed by the Solidity allocator, so a long loop of large copies inflates the per-operation price)
  const [n1, n2] = few ? [1, 3] : [10, 110];
  const lo = await run(...args, n1, extra), hi = await run(...args, n2, extra); const per = (hi - lo) / (n2 - n1);
  out.rows.push({ name, perOperationGas: per }); console.log(name.padEnd(46), per.toFixed(1));
};
await bench('TXPARAM (sender)', [1, 2, 0, 0, 0]);
await bench('FRAMEPARAM (mode of frame 1)', [2, 2, 1, 0, 0]);
for (const L of [0, 32, 128, 1024]) await bench(`FRAMEDATACOPY frame 2, ${L} bytes`, [4, 0, 0, L, 2], Math.max(L, 1));
for (const L of [1024, 4096, 16384]) await bench(`FRAMEDATACOPY frame 2, ${L} bytes (1 vs 3 ops)`, [4, 0, 0, L, 2], L, true);
mkdirSync(new URL('../reports', import.meta.url), { recursive: true });
writeFileSync(new URL(`../reports/unit-costs-${new Date().toISOString().replace(/[:.]/g, '-')}.json`, import.meta.url), JSON.stringify(out, null, 1));
