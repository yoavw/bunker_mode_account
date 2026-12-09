#!/usr/bin/env node
// Measures the true minimum verificationGasLimit of an ERC-4337 rotation on the EIP-8141/EIP-8037 client (state gas for new storage slots) for BOTH implementations
// (minimal ERC-4337-only and combined), one rotation (verification does not depend on how many keys the execution retires), typed and personal_sign signatures, deployed account and counterfactual (first operation deploys the
// account through the factory). eth_call does not change state: one account per case, re-signed per probe; the minimum is bisected to 1,000 gas.
// Software test keys only. Writes ../reports/gas-eip8037-<time>.json
import { writeFileSync, mkdirSync } from 'node:fs';
import { keccak256, toHex, encodeFunctionData, concat } from 'viem';
import * as C from '../lib/harness.mjs';
import * as CH from '../lib/chain.mjs';
const { key, userOp, simulateHandleOps, deposit, facAbi, SINK } = C;
await CH.pub.waitForTransactionReceipt({ hash: await CH.wallet.sendTransaction({ to: SINK, value: 1n }) });
const out = { client: await CH.rpc('web3_clientVersion', []), note: 'true minimum verificationGasLimit (to 1000 gas): ERC-4337 rotation through EntryPoint.handleOps via eth_call, EIP-8037 state-gas schedule (reth bogota-devnet-2); deployment gas = gasUsed of the creation transaction on this client (includes code-deposit state gas)', implementations: {}, results: [] };
const retireOf = (tag, n) => Array.from({ length: n }, (_, i) => `0x${(0x100 + i).toString(16).padStart(40, '0')}`);
async function bisect(pass) {
  let lo = 20_000n, hi = 6_000_000n;
  if (!(await pass(hi))) return null;
  while (hi - lo > 1000n) { const mid = (lo + hi) / 2n; if (await pass(mid)) hi = mid; else lo = mid; }
  return Number(hi);
}
for (const kind of ['minimal', 'native']) {
  const K = await C.deployKind(kind);
  out.implementations[kind] = { implementation: K.impl.address, factory: K.factory.address, runtimeBytes: K.runtimeBytes, deployGasUsed: { implementation: K.impl.gasUsed.toString(), factory: K.factory.gasUsed.toString() } };
  console.log(kind, JSON.stringify(out.implementations[kind]));
  for (const counterfactual of [false, true]) for (const sig of ['typed', 'personal']) for (const recovery of [false, true]) {
    if (recovery && sig === 'personal') continue;
    const n = recovery ? 4 : 0; // recovery: the EXECUTION retires 4 never-used keys (retireKeys); verification must not depend on it
    const label = `g/${kind}/${counterfactual}/${sig}/${n}`;
    const rot = key(`${label}/rot`), emg = key(`${label}/emg`), keys = [rot.address, emg.address], salt = keccak256(toHex(label));
    const address = await CH.pub.readContract({ address: K.factory.address, abi: facAbi, functionName: 'getAddress', args: [keys, salt] });
    if (!counterfactual) await CH.pub.waitForTransactionReceipt({ hash: await CH.wallet.writeContract({ address: K.factory.address, abi: facAbi, functionName: 'createAccount', args: [keys, salt], gas: 40_000_000n }) });
    await CH.pub.waitForTransactionReceipt({ hash: await CH.wallet.sendTransaction({ to: address, value: 10n ** 18n }) });
    await deposit(address);
    const acct = { address };
    const initCode = counterfactual ? concat([K.factory.address, encodeFunctionData({ abi: facAbi, functionName: 'createAccount', args: [keys, salt] })]) : '0x';
    const next = key(`${label}/next`).address;
    const pass = async (vgl) => (await simulateHandleOps(await userOp(acct, n > 0 ? emg : rot, next, { retire: retireOf(label, n), kind: sig, verificationGas: vgl, initCode, nonce: 0n, callGas: 200_000n }), 30_000_000n)).ok;
    const min = await bisect(pass);
    out.results.push({ implementation: kind, counterfactual, signature: sig, retiredInExecution: n, trueMinimum: min });
    console.log(`${kind} cf=${counterfactual} ${sig} n=${n}: minimal verificationGasLimit ~ ${min}`);
  }
}
mkdirSync(new URL('../reports', import.meta.url), { recursive: true });
writeFileSync(new URL(`../reports/gas-eip8037-${new Date().toISOString().replace(/[:.]/g, '-')}.json`, import.meta.url), JSON.stringify(out, null, 1));
