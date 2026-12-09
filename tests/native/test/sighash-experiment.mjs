#!/usr/bin/env node
// Experiment (pinned client, EIP-8141 revision f1bcca1b): does TXPARAM 0x08 (the canonical signature hash) cover the VERIFY frame's data (= the signature)?
// Two frame transactions from the same probe account differ in the padding bytes after the ABI-encoded argument of the VERIFY frame's data (which the callee ignores). Each
// records TXPARAM(0x08) in a SENDER frame. The recorded value is compared with keccak256(0x06 || rlp(tx)) computed locally for (a) the transaction as sent and (b) the same
// transaction with the VERIFY frame's data elided. Needs BUNKER_OUT = measurement build (NativeProbe.probeSafe exists in the shipped test probe too). Writes ../reports/sighash-<time>.json
import { writeFileSync, mkdirSync } from 'node:fs';
import * as C from '../lib/chain.mjs';
import { encodeFrameTx, MODE, FLAG } from '../lib/frametx.mjs';
import { encodeFunctionData, parseAbi, keccak256, toHex, hexToBigInt } from 'viem';
const abi = parseAbi(['function verifyProbeReturns(uint256)', 'function probeSafe(uint256,uint8,uint256,uint256)', 'function rec(uint256) view returns (uint256)']);
const helper = await C.deployRaw(C.helperInit());
const impl = await C.deployArt(C.art('NativeProbe.sol', 'NativeProbe'), [{ type: 'address' }], [helper]);
const proxy = await C.deployArt(C.art('ERC1967Proxy.sol', 'ERC1967Proxy'), [{ type: 'address' }, { type: 'bytes' }], [impl, '0x']);
await C.pub.waitForTransactionReceipt({ hash: await C.wallet.sendTransaction({ to: proxy, value: 10n ** 18n }) });
const bf = (await C.pub.getBlock()).baseFeePerGas ?? 1_000_000_000n;
const rows = [];
for (const [slot, pad] of [[0, ''], [1, 'ab'.repeat(65)]]) {
  const nonce = await C.pub.getTransactionCount({ address: proxy });
  const verifyData = encodeFunctionData({ abi, functionName: 'verifyProbeReturns', args: [3n] }) + pad;
  const mk = (vd) => encodeFrameTx({ chainId: 1337, nonce, sender: proxy, frames: [
    { mode: MODE.VERIFY, flags: FLAG.EXECUTION_AND_PAYMENT, target: null, execution: 90_000n, state: 0n, data: vd },
    { mode: MODE.SENDER, flags: 0, target: proxy, execution: 300_000n, state: 300_000n, data: encodeFunctionData({ abi, functionName: 'probeSafe', args: [BigInt(slot), 1, 8n, 0n] }) }], maxFee: 2_000_000n * bf * 4n, maxPriorityFee: 1_000_000_000n });
  const raw = mk(verifyData);
  const hash = await C.rpc('eth_sendRawTransaction', [raw]); const r = await C.waitReceipt(hash, 30_000);
  const recorded = '0x' + (await C.pub.readContract({ address: proxy, abi, functionName: 'rec', args: [BigInt(slot)] })).toString(16).padStart(64, '0');
  rows.push({ verifyDataPaddingBytes: pad.length / 2, included: !!r, recorded, hashAsSent: keccak256(raw), hashVerifyDataElided: keccak256(mk('0x')), matchesAsSent: recorded === keccak256(raw), matchesVerifyElided: recorded === keccak256(mk('0x')) });
  console.log(JSON.stringify(rows.at(-1)));
}
mkdirSync(new URL('../reports', import.meta.url), { recursive: true });
writeFileSync(new URL(`../reports/sighash-${new Date().toISOString().replace(/[:.]/g, '-')}.json`, import.meta.url), JSON.stringify({ client: await C.rpc('web3_clientVersion', []), rows }, null, 1));
