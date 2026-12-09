#!/usr/bin/env node
// Fail-closed before activation: the same helper/probe/proxy on a chain WITHOUT EIP-8141. Run after env/up-prefork.sh.
import * as C from '../lib/chain.mjs';
import { encodeFunctionData, parseAbi } from 'viem';
const abi = parseAbi(['function probeTx(uint256) returns (uint256)', 'function probeFrame(uint256,uint256) returns (uint256)', 'function probeApprove(uint256)', 'function verifyProbeReturns(uint256)']);
const helper = await C.deployRaw(C.helperInit());
const impl = await C.deployArt(C.art('NativeProbe.sol', 'NativeProbe'), [{ type: 'address' }], [helper]);
const proxy = await C.deployArt(C.art('ERC1967Proxy.sol', 'ERC1967Proxy'), [{ type: 'address' }, { type: 'bytes' }], [impl, '0x']);
let bad = 0;
for (const [name, data] of [['TXPARAM (0xb0)', encodeFunctionData({ abi, functionName: 'probeTx', args: [2n] })], ['FRAMEPARAM (0xb3)', encodeFunctionData({ abi, functionName: 'probeFrame', args: [2n, 0n] })], ['APPROVE (0xaa)', encodeFunctionData({ abi, functionName: 'probeApprove', args: [3n] })], ['verifyProbeReturns from a non-0xaa caller', encodeFunctionData({ abi, functionName: 'verifyProbeReturns', args: [3n] })]]) {
  let call = 'did NOT revert'; try { await C.pub.call({ account: C.funder.address, to: proxy, data }); } catch (e) { call = 'reverted'; }
  const h = await C.wallet.sendTransaction({ to: proxy, data, gas: 500_000n }); const r = await C.pub.waitForTransactionReceipt({ hash: h });
  const ok = call === 'reverted' && r.status === 'reverted'; if (!ok) bad++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: eth_call ${call}; mined legacy tx ${r.status} (gas used ${r.gasUsed})`);
}
console.log(`client: ${await C.rpc('web3_clientVersion', [])}`);
process.exit(bad ? 1 : 0);
