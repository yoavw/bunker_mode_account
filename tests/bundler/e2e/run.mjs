#!/usr/bin/env node
// End-to-end: the account (IMPL=minimal: SimpleBunkerModeAccount, IMPL=native: NativeBunkerModeAccount, ERC-4337 path) through Rundler (normal/safe mode) on a geth dev chain with the canonical EntryPoint v0.9.0.
// Distinguishes (1) RPC acceptance by the bundler (eth_sendUserOperation / eth_estimateUserOperationGas) from (2) inclusion and execution
// through the real EntryPoint (UserOperationEvent) and (3) on-chain key state. Software test keys only; nothing here touches a hardware device.
import { writeFileSync, mkdirSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { keccak256, toHex, concat, pad, encodeFunctionData, decodeEventLog, hexToBigInt, getAddress } from 'viem';
import * as L from './lib.mjs';
import { effectiveVerificationGasLimit, verificationGasBound as minimalBound, SCHEDULE_PRAGUE } from '@bunker/core';
// the combined implementation's bounds live in the optional native extension: loaded ONLY when IMPL=native, so the ERC-4337-only tree (no native directories) runs this file unchanged
const nativeGas = L.IMPL === 'native' ? await import('@bunker/core/native') : undefined;
const verificationGasBound = (o) => (o.implementation === 'native' ? nativeGas.nativeVerificationGasBound(o) : minimalBound(o));
const effectiveLimit = (o) => (o.implementation === 'native' ? nativeGas.effectiveNativeVerificationGasLimit(o) : effectiveVerificationGasLimit(o));
const SCHEDULE = SCHEDULE_PRAGUE; // this environment is a Prague-schedule chain (geth); the schedule is a required argument

const results = [];
const note = (id, title, rec) => { results.push({ id, title, ...rec }); if (rec.verdict === 'FAIL') console.log(JSON.stringify(rec, (k, v) => (typeof v === 'bigint' ? v.toString() : v)).slice(0, 1500)); console.log(`${(rec.verdict ?? '').padEnd(8)} ${id}  ${title}${rec.rpc?.error ? '  [rpc: ' + rec.rpc.error.slice(0, 110) + ']' : ''}`); };
const errMsg = (e) => `${e.code ?? ''} ${e.message}`.trim();

// ---------------------------------------------------------------------------------------------------------------- environment
const env = { when: new Date().toISOString(), implementation: L.IMPL };
try { env.geth = (await (await fetch(L.GETH, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'web3_clientVersion', params: [] }) })).json()).result; } catch {}
try { env.dockerImages = execSync("docker ps --format '{{.Names}}={{.Image}}'", { encoding: 'utf8' }).trim().split('\n'); } catch {}
env.supportedEntryPoints = await L.bundler('eth_supportedEntryPoints', []);
env.entryPointCodeHash = keccak256(await L.pub.getCode({ address: L.ENTRY_POINT }));
env.chainId = await L.pub.getChainId();
console.log('environment:', JSON.stringify(env));

// ---------------------------------------------------------------------------------------------------------------- deploy contracts (plain transactions)
const implAddr = await L.deploy(L.art(...L.IMPL_ARTIFACT), [L.ENTRY_POINT]);
const factoryAddr = await L.deploy(L.art('BunkerAccountFactory.sol', 'BunkerAccountFactory'), [implAddr]);
const reverterAddr = await L.deploy(L.art('TestAccounts.sol', 'Reverter'));
env.contracts = { implementation: implAddr, factory: factoryAddr, reverter: reverterAddr };
const EOA_SINK = '0x000000000000000000000000000000000000cafe';
await L.wallet.sendTransaction({ to: EOA_SINK, value: 1n }); // sink exists: no op pays the new-account surcharge

const factoryData = (keys, salt) => encodeFunctionData({ abi: L.factoryAbi, functionName: 'createAccount', args: [keys, salt] });
const predict = (keys, salt) => L.pub.readContract({ address: factoryAddr, abi: L.factoryAbi, functionName: 'getAddress', args: [keys, salt] });
const deposit = async (a, eth = 1n * 10n ** 18n) => {
  const h = await L.wallet.writeContract({ address: L.ENTRY_POINT, abi: L.epAbi, functionName: 'depositTo', args: [a], value: eth }); await L.pub.waitForTransactionReceipt({ hash: h });
  const t = await L.wallet.sendTransaction({ to: a, value: 10n ** 16n }); await L.pub.waitForTransactionReceipt({ hash: t }); // ETH for the 1-wei transfers (also before deployment: counterfactual address)
};
async function freshAccount(label) {
  const keys = [L.acct(`${label}/rot`).address, L.acct(`${label}/emg`).address];
  const salt = keccak256(toHex(label));
  const address = await predict(keys, salt);
  const h = await L.wallet.writeContract({ address: factoryAddr, abi: L.factoryAbi, functionName: 'createAccount', args: [keys, salt] });
  await L.pub.waitForTransactionReceipt({ hash: h });
  await deposit(address);
  return { address, rot: L.acct(`${label}/rot`), emg: L.acct(`${label}/emg`), keys, salt };
}

// ---------------------------------------------------------------------------------------------------------------- operations
// ---- gas estimation strategy (docs/GAS_ESTIMATION.md) -------------------------------------------------------------------------------------
// preVerificationGas and callGasLimit: from the bundler's estimate with a STRUCTURED DUMMY signature (these do not depend on the signer).
// verificationGasLimit: the bundler's estimate does NOT capture the success path (its value is identical for valid, invalid and state-overridden
// signatures and misses the rotation's storage writes), so it is computed by LOCAL simulation: binary search over EntryPoint.handleOps via eth_call on
// a node the wallet controls, signing every probe with a THROW-AWAY dummy key that is made "active" by a state override (or, for an account that is
// not deployed yet, by a deployed twin whose initial rotating key is the dummy key). A real signing key never takes part in estimation.
const DUMMY = L.acct('dummy-estimation');
const NEXT_DUMMY = '0x000000000000000000000000000000000000d33d';
async function rundlerEstimate(base) {
  const op = { ...base, signature: '0x', callGasLimit: 0n, verificationGasLimit: 0n, preVerificationGas: 0n };
  op.signature = await L.dummySignature(op, DUMMY);
  const r = await L.bundler('eth_estimateUserOperationGas', [L.rpcForm(op), L.ENTRY_POINT]);
  return { pvg: hexToBigInt(r.preVerificationGas), vgl: hexToBigInt(r.verificationGasLimit), cgl: hexToBigInt(r.callGasLimit), raw: r };
}
/** deployed account: dummy key authorised by an eth_call state override on keys[dummy]; the op's callData (next, calls) is the REAL one */
async function localVglDeployed(base) {
  const ov = [{ address: base.sender, stateDiff: [{ slot: L.keysSlot(DUMMY.address), value: pad('0x01', { size: 32 }) }] }];
  const probe = { ...base, callGasLimit: 500_000n, preVerificationGas: 200_000n, verificationGasLimit: 0n };
  return L.minVerificationGas(probe, ov, (o) => L.bunkerSignature(o, DUMMY));
}
/** undeployed account (initCode): a twin account whose initial rotating key is the dummy key, funded by a balance override (no real key, no extra transaction) */
async function localVglCounterfactual(base, emgAddress, salt) {
  const twinKeys = [DUMMY.address, emgAddress];
  const twinSalt = keccak256(toHex(`twin/${salt}`));
  const twin = await predict(twinKeys, twinSalt);
  const probe = { ...base, sender: twin, factory: factoryAddr, factoryData: factoryData(twinKeys, twinSalt), nonce: 0n, callGasLimit: 500_000n, preVerificationGas: 200_000n, verificationGasLimit: 0n };
  return L.minVerificationGas(probe, [{ address: twin, balance: 10n ** 18n }], (o) => L.bunkerSignature(o, DUMMY));
}
const withBuffer = (v) => v + v / 10n; // 10% for state drift between a simulation and inclusion (optional strategy only)
/**
 * DEFAULT strategy (decision of the maintainer): preVerificationGas and callGasLimit from the bundler estimate with a structured dummy signature;
 * verificationGasLimit = the conservative implementation-specific bound (independent of how many keys the execution retires); the bundler's estimate can raise it, never lower it.
 * The local dummy-key simulation (localVgl*) is OPTIONAL: used here only for comparison/benchmarking (S8).
 */
async function gasFor(base, { counterfactual } = {}) {
  const rd = await rundlerEstimate(base);
  const o = { schedule: SCHEDULE, implementation: L.IMPL, counterfactual: !!counterfactual };
  const vgl = effectiveLimit({ ...o, estimate: rd.vgl });
  return { pvg: rd.pvg + 500n, cgl: rd.cgl, vgl, vglBound: verificationGasBound(o), vglBundlerEstimate: rd.vgl };
}
async function baseOp(account, callData, extra = {}) {
  const f = await L.fees();
  return { sender: account, nonce: await L.pub.readContract({ address: L.ENTRY_POINT, abi: L.epAbi, functionName: 'getNonce', args: [account, 0n] }), callData, ...f, ...extra };
}
/** sign (real signer), send, observe: RPC acceptance, inclusion, execution result, chain state */
async function signSendObserve(op, signer, kind = 'typed') {
  op.signature = await L.bunkerSignature(op, signer, kind);
  const out = { userOpHash: L.opHash(op), gas: { verificationGasLimit: op.verificationGasLimit, callGasLimit: op.callGasLimit, preVerificationGas: op.preVerificationGas }, rpc: { accepted: false } };
  // the bundler must compute the same hash as our library and as the EntryPoint
  const onChainHash = await L.pub.readContract({ address: L.ENTRY_POINT, abi: L.epAbi, functionName: 'getUserOpHash', args: [L.pack(op)] });
  out.hashMatchesEntryPoint = onChainHash === out.userOpHash;
  try { const h = await L.bundler('eth_sendUserOperation', [L.rpcForm(op), L.ENTRY_POINT]); out.rpc = { accepted: true, hashReturned: h, hashMatches: h === out.userOpHash }; }
  catch (e) { out.rpc = { accepted: false, error: errMsg(e) }; return out; }
  const rcpt = await L.waitUserOp(out.userOpHash);
  out.included = !!rcpt;
  if (rcpt) { out.onChain = { success: rcpt.success, actualGasUsed: BigInt(rcpt.actualGasUsed).toString(), txHash: rcpt.receipt?.transactionHash, block: BigInt(rcpt.receipt?.blockNumber ?? 0).toString() }; }
  return out;
}
const pick = (o) => JSON.parse(JSON.stringify(o, (k, v) => (typeof v === 'bigint' ? v.toString() : v)));
const verdict = (o, expectAccepted = true) => (o.rpc.accepted === expectAccepted && (!expectAccepted || (o.included && o.onChain?.success !== undefined)) ? 'PASS' : 'FAIL');

// ---------------------------------------------------------------------------------------------------------------- S0 negative control: the environment enforces ERC-7562
{
  const addr = await L.deploy(L.art('NonCompliantAccount.sol', 'NonCompliantAccount'), [L.ENTRY_POINT]);
  await deposit(addr);
  const op = await baseOp(addr, L.rotCall('0x000000000000000000000000000000000000d33d', EOA_SINK), { callGasLimit: 100_000n, verificationGasLimit: 200_000n, preVerificationGas: 100_000n, signature: '0x' });
  let rpc;
  try { await L.bundler('eth_sendUserOperation', [L.rpcForm(op), L.ENTRY_POINT]); rpc = { accepted: true }; } catch (e) { rpc = { accepted: false, error: errMsg(e) }; }
  note('S0', 'negative control: an account that reads TIMESTAMP in validation is REJECTED (the bundler really enforces ERC-7562 in this configuration)', { rpc, verdict: rpc.accepted ? 'FAIL' : 'PASS' });
}

// ---------------------------------------------------------------------------------------------------------------- S1 counterfactual deployment through initCode
let cf;
{
  const rot = L.acct('cf/rot'), emg = L.acct('cf/emg'), keys = [rot.address, emg.address], salt = keccak256(toHex('cf'));
  const address = await predict(keys, salt);
  await deposit(address);
  const next = L.acct('cf/rot1').address;
  const base = await baseOp(address, L.rotCall(next, EOA_SINK), { factory: factoryAddr, factoryData: factoryData(keys, salt) });
  const g = await gasFor(base, { counterfactual: { emg: emg.address, salt: 'cf' } });
  const o = await signSendObserve({ ...base, callGasLimit: g.cgl, verificationGasLimit: g.vgl, preVerificationGas: g.pvg }, rot);
  const code = await L.pub.getCode({ address });
  const st = await L.keyStates(address, [rot.address, emg.address, next]);
  cf = { address, rot, emg, current: L.acct('cf/rot1') };
  note('S1', 'counterfactual account deployed by the first UserOp (initCode) and rotated in the same operation; conservative default bound', { ...pick(o), gasPlan: pick(g), accountDeployed: !!code && code !== '0x', keyStates: st, verdict: o.included && o.onChain?.success && st[rot.address] === 2 && st[next] === 1 && st[emg.address] === 1 ? 'PASS' : 'FAIL' });
}

// ---------------------------------------------------------------------------------------------------------------- S1b counterfactual deployment, NATIVE BALANCE ONLY (no EntryPoint deposit, no paymaster)
{
  const rot = L.acct('cfn/rot'), emg = L.acct('cfn/emg'), keys = [rot.address, emg.address], salt = keccak256(toHex('cfn'));
  const address = await predict(keys, salt);
  const FUNDED = 10n ** 17n;
  const ft = await L.wallet.sendTransaction({ to: address, value: FUNDED }); await L.pub.waitForTransactionReceipt({ hash: ft }); // ETH at the predicted address, deposit stays 0
  const depositBefore = await L.pub.readContract({ address: L.ENTRY_POINT, abi: L.epAbi, functionName: 'balanceOf', args: [address] });
  const codeBefore = await L.pub.getCode({ address });
  const sinkBefore = await L.pub.getBalance({ address: EOA_SINK });
  const next = L.acct('cfn/rot1').address;
  const base = await baseOp(address, L.rotCall(next, EOA_SINK), { factory: factoryAddr, factoryData: factoryData(keys, salt) });
  const g = await gasFor(base, { counterfactual: { emg: emg.address, salt: 'cfn' } });
  const o = await signSendObserve({ ...base, callGasLimit: g.cgl, verificationGasLimit: g.vgl, preVerificationGas: g.pvg }, rot);
  const code = await L.pub.getCode({ address });
  const st = await L.keyStates(address, [rot.address, emg.address, next]);
  const depositAfter = await L.pub.readContract({ address: L.ENTRY_POINT, abi: L.epAbi, functionName: 'balanceOf', args: [address] });
  const balAfter = await L.pub.getBalance({ address });
  const sinkAfter = await L.pub.getBalance({ address: EOA_SINK });
  const paid = FUNDED - balAfter - depositAfter - (sinkAfter - sinkBefore); // everything that left the account other than the 1 wei the call sent
  const ok = !!o.included && o.onChain?.success && (!codeBefore || codeBefore === '0x') && !!code && code !== '0x' && depositBefore === 0n && st[rot.address] === 2 && st[next] === 1 && st[emg.address] === 1 && sinkAfter - sinkBefore === 1n && paid > 0n && balAfter < FUNDED;
  note('S1b', 'counterfactual account funded with ETH only (EntryPoint deposit 0): the first op deploys, executes, pays gas from the account balance and rotates', { ...pick(o), gasPlan: pick(g), depositBefore: depositBefore.toString(), depositAfter: depositAfter.toString(), nativeBalanceAfter: balAfter.toString(), gasPaidByAccount: paid.toString(), accountDeployed: !!code && code !== '0x', keyStates: st, verdict: ok ? 'PASS' : 'FAIL' });
}

// ---------------------------------------------------------------------------------------------------------------- S2 consecutive rotations (+ early submission is refused)
{
  let cur = cf.current; const rotations = [];
  for (let i = 2; i <= 4; i++) {
    const next = L.acct(`cf/rot${i}`).address;
    const base = await baseOp(cf.address, L.rotCall(next, EOA_SINK));
    const g = await gasFor(base);
    const o = await signSendObserve({ ...base, callGasLimit: g.cgl, verificationGasLimit: g.vgl, preVerificationGas: g.pvg }, cur);
    rotations.push(pick({ i, rpcAccepted: o.rpc.accepted, included: o.included, success: o.onChain?.success, gasUsed: o.onChain?.actualGasUsed, vgl: g.vgl }));
    cur = L.acct(`cf/rot${i}`);
    if (!o.included) break;
  }
  const st = await L.keyStates(cf.address, [cf.rot.address, cf.current.address, L.acct('cf/rot2').address, L.acct('cf/rot3').address, L.acct('cf/rot4').address, cf.emg.address]);
  cf.current = cur;
  note('S2', 'consecutive rotations 2..4 on the same account (each op waits for the previous inclusion; each signed by the then-active key)', { rotations, keyStates: st, verdict: rotations.every((r) => r.included && r.success) && st[L.acct('cf/rot4').address] === 1 ? 'PASS' : 'FAIL' });
  const next = L.acct('cf/rot6').address;
  const base = await baseOp(cf.address, L.rotCall(next, EOA_SINK), { callGasLimit: 60_000n, verificationGasLimit: 250_000n, preVerificationGas: 80_000n });
  base.signature = await L.bunkerSignature(base, L.acct('cf/rot5')); // cf/rot5 would be installed by a rotation that is not sent yet
  let rpc; try { await L.bundler('eth_sendUserOperation', [L.rpcForm(base), L.ENTRY_POINT]); rpc = { accepted: true }; } catch (e) { rpc = { accepted: false, error: errMsg(e) }; }
  note('S2b', 'an op signed by a key that is not active yet (its installing rotation is not included) is refused by the bundler', { rpc, verdict: rpc.accepted ? 'FAIL' : 'PASS' });
}

// ---------------------------------------------------------------------------------------------------------------- S3 execution revert with persistent rotation
{
  const a = await freshAccount('s3');
  const next = L.acct('s3/next').address;
  const revertData = L.rotCall(next, reverterAddr, 0n, '0xc2985578'); // Reverter.boom()
  let estimateError = null;
  try { await rundlerEstimate(await baseOp(a.address, revertData)); } catch (e) { estimateError = errMsg(e); } // estimating a reverting call is refused by the bundler: expected
  const base = await baseOp(a.address, revertData);
  const g = await gasFor(await baseOp(a.address, L.rotCall(next, EOA_SINK, 0n, '0xc2985578'))); // same shape, succeeds
  const o = await signSendObserve({ ...base, callGasLimit: 100_000n, verificationGasLimit: g.vgl, preVerificationGas: g.pvg + 1500n }, a.rot); // pvg depends on the exact calldata bytes
  const st = await L.keyStates(a.address, [a.rot.address, next]);
  note('S3', 'application execution reverts but the key rotation persists (receipt success=false)', { ...pick(o), estimateOfRevertingCalldata: estimateError ?? 'accepted', keyStates: st, verdict: o.included && o.onChain?.success === false && st[a.rot.address] === 2 && st[next] === 1 ? 'PASS' : 'FAIL' });
}

// ---------------------------------------------------------------------------------------------------------------- S4/S5/S6 recovery: rotation in validation, retirement as an ordinary self-call in execution
{
  /** a dedicated recovery operation: rotate to `next`, then retireKeys(retire) on the account; gas from the default strategy unless `cgl` overrides the call gas */
  const op = async (acc, signer, next, retire, { kind = 'typed', cgl } = {}) => {
    const base = await baseOp(acc.address, L.recoveryCall(acc.address, next, retire));
    const g = await gasFor(base);
    const o = await signSendObserve({ ...base, callGasLimit: cgl ?? g.cgl, verificationGasLimit: g.vgl, preVerificationGas: g.pvg }, signer, kind);
    return { ...o, gasPlan: pick(g) };
  };
  const a = await freshAccount('s4');
  const unusedA = L.acct('s4/unusedA').address, unusedB = L.acct('s4/unusedB').address, nextE = L.acct('s4/emgNext').address;
  let o = await op(a, a.emg, nextE, [unusedA, unusedB]);
  let st = await L.keyStates(a.address, [a.emg.address, nextE, unusedA, unusedB, a.rot.address]);
  note('S4', 'recovery op by the emergency key: rotates itself in validation and retires two never-used keys (0->2) in execution; the requested states are verified after inclusion', { ...pick(o), keyStates: st, verdict: o.included && o.onChain?.success && st[unusedA] === 2 && st[unusedB] === 2 && st[a.emg.address] === 2 && st[nextE] === 1 && st[a.rot.address] === 1 ? 'PASS' : 'FAIL' });
  const nextR = L.acct('s4/rotNext').address;
  o = await op(a, a.rot, nextR, [nextE], { kind: 'personal' }); // signature type v = 31/32 (personal_sign of the userOpHash)
  st = await L.keyStates(a.address, [a.rot.address, nextR, nextE]);
  note('S5', 'any active key may retire another active key (1->2): the documented equal-authority property (D3); signed with the personal_sign type (v 31/32)', { ...pick(o), keyStates: st, verdict: o.included && o.onChain?.success && st[nextE] === 2 && st[nextR] === 1 ? 'PASS' : 'FAIL' });
  const b = await freshAccount('s6');
  const n1 = L.acct('s6/n1').address, n2 = L.acct('s6/n2').address, fresh = L.acct('s6/fresh').address, another = L.acct('s6/another').address;
  await op(b, b.rot, n1, [fresh]); // fresh -> 2 (0->2) and b.rot -> 2
  o = await op(b, L.acct('s6/n1'), n2, [fresh, b.rot.address, another]); // fresh and b.rot are ALREADY retired (2->2), another is never-used (0->2)
  st = await L.keyStates(b.address, [fresh, b.rot.address, another, n1, n2]);
  note('S6', 'idempotent retirement: the list contains two already-retired keys (2->2) and one never-used key (0->2)', { ...pick(o), keyStates: st, verdict: o.included && o.onChain?.success && st[fresh] === 2 && st[b.rot.address] === 2 && st[another] === 2 && st[n1] === 2 && st[n2] === 1 ? 'PASS' : 'FAIL' });
  // S6b: the retirement execution fails (call gas far too low for three never-used slots) -> the authenticating key is STILL rotated, nothing is retired; the retry by the replacement signer works
  const c = await freshAccount('s6b');
  const victims = [0, 1, 2].map((i) => L.acct(`s6b/victim${i}`).address), nextC = L.acct('s6b/next').address, nextC2 = L.acct('s6b/next2').address;
  const failed = await op(c, c.emg, nextC, victims, { cgl: 30_000n });
  const st1 = await L.keyStates(c.address, [c.emg.address, nextC, ...victims]);
  const retry = await op(c, L.acct('s6b/next'), nextC2, victims);
  const st2 = await L.keyStates(c.address, [nextC, nextC2, ...victims]);
  note('S6b', 'recovery whose retirement execution fails: the emergency key is still rotated (validation), the requested retirement did NOT happen, and the retry signed by the replacement signer retires the keys (state 2 verified)', { first: pick(failed), keyStatesAfterFirst: st1, retry: pick(retry), keyStatesAfterRetry: st2, verdict: failed.included && failed.onChain?.success === false && st1[c.emg.address] === 2 && st1[nextC] === 1 && victims.every((v) => st1[v] === 0) && retry.included && retry.onChain?.success && victims.every((v) => st2[v] === 2) && st2[nextC] === 2 && st2[nextC2] === 1 ? 'PASS' : 'FAIL' });
}

// ---------------------------------------------------------------------------------------------------------------- S7 invalid signatures and retired authorities are rejected
{
  const a = await freshAccount('s7');
  const next = L.acct('s7/next').address;
  const mk = async (signer, nxt = next, cd) => { const base = await baseOp(a.address, cd ?? L.rotCallRaw(nxt, EOA_SINK), { callGasLimit: 60_000n, verificationGasLimit: 300_000n, preVerificationGas: 90_000n }); base.signature = await L.bunkerSignature(base, signer); return base; };
  const tryOp = async (op) => { try { await L.bundler('eth_sendUserOperation', [L.rpcForm(op), L.ENTRY_POINT]); return { accepted: true }; } catch (e) { return { accepted: false, error: errMsg(e) }; } };
  const cases = [];
  cases.push(['signed by an unknown key', await tryOp(await mk(L.acct('s7/stranger')))]);
  cases.push(['replacement signer is an already active key', await tryOp(await mk(a.rot, a.emg.address))]);
  { const dirty = L.rotCallRaw(next, EOA_SINK); cases.push(['dirty upper bits in the replacement-signer word (malformed structure)', await tryOp(await mk(a.rot, next, dirty.slice(0, 10) + '01' + dirty.slice(12)))]); }
  cases.push(['replacement signer is the zero address', await tryOp(await mk(a.rot, '0x0000000000000000000000000000000000000000'))]);
  const longSig = await mk(a.rot); longSig.signature += '00'; cases.push(['66-byte signature (trailing byte)', await tryOp(longSig)]);
  const badV = await mk(a.rot); badV.signature = badV.signature.slice(0, -2) + '1d'; cases.push(['unsupported v = 29', await tryOp(badV)]);
  const empty = await mk(a.rot); empty.signature = '0x'; cases.push(['empty signature', await tryOp(empty)]);
  cases.push(['callData is BaseAccount.execute (no rotation parameters)', await tryOp(await mk(a.rot, next, L.execCallRaw(EOA_SINK)))]);
  const base = await baseOp(a.address, L.rotCall(next, EOA_SINK)); const g = await gasFor(base);
  const ok = await signSendObserve({ ...base, callGasLimit: g.cgl, verificationGasLimit: g.vgl, preVerificationGas: g.pvg }, a.rot);
  cases.push(['signed by a RETIRED key (its rotation is included)', await tryOp(await mk(a.rot, L.acct('s7/next2').address))]);
  cases.push(['replacement signer is a retired key', await tryOp(await mk(L.acct('s7/next'), a.rot.address))]);
  note('S7', 'invalid signatures, unsupported signature types, malformed rotation parameters and retired authorities are all refused at the bundler RPC', { rotationBeforeRetiredTests: pick({ included: ok.included, success: ok.onChain?.success }), cases: cases.map(([name, r]) => ({ name, ...r })), verdict: ok.included && cases.every(([, r]) => !r.accepted) ? 'PASS' : 'FAIL' });
}

// ---------------------------------------------------------------------------------------------------------------- S9 addKeys (execution-time 0 -> 1), two active keys, two nonce lanes
{
  const a = await freshAccount('s9');
  const kb = L.acct('s9/kb'), n1 = L.acct('s9/n1'), n2 = L.acct('s9/n2'), n3 = L.acct('s9/n3');
  const run = async (signer, next, calls) => {
    const base = await baseOp(a.address, L.encodeRotate(next, calls));
    const g = await gasFor(base);
    return signSendObserve({ ...base, callGasLimit: g.cgl, verificationGasLimit: g.vgl, preVerificationGas: g.pvg }, signer);
  };
  // 1) rot rotates to n1 and authorises kb (state 0 -> 1 in execution)
  const o1 = await run(a.rot, n1.address, [L.addKeysCallItem(a.address, [kb.address])]);
  const st1 = await L.keyStates(a.address, [a.rot.address, n1.address, kb.address]);
  note('S9a', 'addKeys in execution: the replacement n1 and the added key kb are both active afterwards', { ...pick(o1), keyStates: st1, verdict: o1.included && o1.onChain?.success && st1[a.rot.address] === 2 && st1[n1.address] === 1 && st1[kb.address] === 1 ? 'PASS' : 'FAIL' });
  // 2) two operations from two different active keys on two nonce lanes, sent back to back. Acceptance by the bundler's mempool is OBSERVED, not assumed.
  const baseA = await baseOp(a.address, L.rotCall(n2.address, EOA_SINK));
  const gA = await gasFor(baseA);
  const baseB = await baseOp(a.address, L.rotCall(n3.address, EOA_SINK), { nonce: 1n << 64n });
  const gB = await gasFor(baseB);
  const [oa, ob] = [await signSendObserve({ ...baseA, callGasLimit: gA.cgl, verificationGasLimit: gA.vgl, preVerificationGas: gA.pvg }, n1),
    await signSendObserve({ ...baseB, callGasLimit: gB.cgl, verificationGasLimit: gB.vgl, preVerificationGas: gB.pvg }, kb)];
  const st2 = await L.keyStates(a.address, [n1.address, kb.address, n2.address, n3.address]);
  note('S9b', 'two independently authenticated operations (keys n1 and kb, nonce lanes 0 and 1) sent one after the other: bundler acceptance and inclusion are reported as observed', { opA: pick(oa), opB: pick(ob), keyStates: st2, verdict: oa.included && ob.included && oa.onChain?.success && ob.onChain?.success && st2[n1.address] === 2 && st2[kb.address] === 2 && st2[n2.address] === 1 && st2[n3.address] === 1 ? 'PASS' : 'FAIL' });
  // 3) addKeys of a retired key: the execution reverts (the whole call fails), the mandatory rotation persists
  const n4 = L.acct('s9/n4');
  // gas comes from a benign twin: a bundler refuses to ESTIMATE a call that reverts, and the wallet's key-outcome check would refuse to prepare this operation anyway
  const gT = await gasFor(await baseOp(a.address, L.rotCall(n4.address, EOA_SINK)));
  const base3 = await baseOp(a.address, L.encodeRotate(n4.address, [L.addKeysCallItem(a.address, [n1.address])])); // n1 is retired (state 2)
  const o3 = await signSendObserve({ ...base3, callGasLimit: 200_000n, verificationGasLimit: gT.vgl, preVerificationGas: gT.pvg + 10_000n }, L.acct('s9/n2'));
  const st3 = await L.keyStates(a.address, [n2.address, n4.address, n1.address]);
  note('S9c', 'addKeys of a retired key reverts the execution; the authenticating key is still rotated and the retired key stays retired', { ...pick(o3), keyStates: st3, verdict: o3.included && o3.onChain?.success === false && st3[n2.address] === 2 && st3[n4.address] === 1 && st3[n1.address] === 2 ? 'PASS' : 'FAIL' });
}

// ---------------------------------------------------------------------------------------------------------------- S8 gas-estimation strategies (no real signing key is ever involved in an estimate)
// verificationGasLimit does not depend on how many keys the execution retires: ONE measurement series. The retirement cost is callGasLimit (S8d).
{
  const a = await freshAccount('s8');
  const base = await baseOp(a.address, L.rotCall(L.acct('s8/truth/next').address, EOA_SINK));
  const rd = await rundlerEstimate(base);
  const local = await localVglDeployed(base);
  // ground truth: the true minimum with a REAL signature (software test key, local re-signing per probe; never done for real keys)
  const probe = { ...base, callGasLimit: 500_000n, preVerificationGas: 200_000n, verificationGasLimit: 0n };
  const truth = await L.minVerificationGas(probe, undefined, (o) => L.bunkerSignature(o, a.emg));
  const bound = verificationGasBound({ schedule: SCHEDULE, implementation: L.IMPL });
  const rows = [{ conservativeBound: bound.toString(), trueMinimumVerificationGas: truth.toString(), localSimulationDummyKeyStateOverride: local.toString(), bundlerEstimate: rd.vgl.toString(), bundlerUndercount: (truth - rd.vgl).toString(), preVerificationGas: rd.pvg.toString(), callGasLimit: rd.cgl.toString() }];
  const trials = [];
  for (const [name, v] of [['bundler estimate as is', rd.vgl], ['conservative bound (default)', bound], ['local simulation + 10% (optional)', withBuffer(local)]]) {
    const b = await freshAccount(`s8/real/${name}`);
    const next = L.acct(`s8/real/${name}/next`).address;
    const bb = await baseOp(b.address, L.rotCall(next, EOA_SINK));
    const o = await signSendObserve({ ...bb, callGasLimit: rd.cgl, verificationGasLimit: v, preVerificationGas: rd.pvg + 500n }, b.emg);
    trials.push({ strategy: name, verificationGasLimit: v.toString(), rpcAccepted: o.rpc.accepted, rpcError: o.rpc.error, included: o.included ?? false, success: o.onChain?.success });
  }
  note('S8a', 'verificationGasLimit: ground truth (real signature) vs local simulation with a dummy key + state override vs the bundler estimate', { rows, cause: "Rundler's estimator rewrites accountGasLimits/fees for every probe (VerificationGasEstimationHelper._setVerificationGas), which changes the userOpHash, so ANY signature fails and the account always takes the cheap failure path; its estimate therefore equals the failure-path gas for valid, invalid and state-overridden signatures alike. Accounts whose success path costs much more than the failure path (this one, by design: storage writes only on success) are undercounted.", tolerance: 'binary search resolution is 100 gas: local simulation must be within [-100, +300] of the true minimum', verdict: rows.every((r) => { const d = BigInt(r.localSimulationDummyKeyStateOverride) - BigInt(r.trueMinimumVerificationGas); return d >= -100n && d <= 300n; }) ? 'PASS' : 'FAIL' });
  note('S8b', 'real operations with each strategy: RPC acceptance vs inclusion', { trials, verdict: trials.filter((t) => !t.strategy.startsWith('bundler')).every((t) => t.rpcAccepted && t.included && t.success) ? 'PASS' : 'FAIL' });
}

// ---------------------------------------------------------------------------------------------------------------- S8c counterfactual (first op deploys the account): true minimum by twin-account simulation
{
  const rot = L.acct('s8c/rot'), emg = L.acct('s8c/emg'), salt = keccak256(toHex('s8c'));
  const keys = [rot.address, emg.address];
  const address = await predict(keys, salt);
  const next = L.acct('s8c/next').address;
  const base = await baseOp(address, L.rotCall(next, EOA_SINK), { factory: factoryAddr, factoryData: factoryData(keys, salt) });
  const twin = await localVglCounterfactual(base, emg.address, 's8c');
  const rows = [{ localSimulationWithTwin: twin.toString(), conservativeBound: verificationGasBound({ schedule: SCHEDULE, implementation: L.IMPL, counterfactual: true }).toString() }];
  note('S8c', 'counterfactual first operation: smallest verificationGasLimit by twin-account simulation (deployment + rotation); twin simulation proves deployment and validation cost only, not execution by the real account', { rows, verdict: rows.every((r) => BigInt(r.conservativeBound) >= BigInt(r.localSimulationWithTwin)) ? 'PASS' : 'FAIL' });
}

// ---------------------------------------------------------------------------------------------------------------- S8d recovery callGasLimit: the bundler estimates the execution (retireKeys of k never-used keys), the operation succeeds with it
{
  const rows = [];
  for (const k of [1, 2, 4, 8, 16]) {
    const a = await freshAccount(`s8d/${k}`);
    const next = L.acct(`s8d/${k}/next`).address;
    const retire = Array.from({ length: k }, (_, i) => L.acct(`s8d/${k}/r${i}`).address);
    const base = await baseOp(a.address, L.recoveryCall(a.address, next, retire));
    const g = await gasFor(base);
    const o = await signSendObserve({ ...base, callGasLimit: g.cgl, verificationGasLimit: g.vgl, preVerificationGas: g.pvg }, a.emg);
    const st = await L.keyStates(a.address, retire);
    rows.push({ retiredKeys: k, estimatedCallGasLimit: g.cgl.toString(), verificationGasLimit: g.vgl.toString(), included: o.included, success: o.onChain?.success, actualGasUsed: o.onChain?.actualGasUsed, allRetired: retire.every((r) => st[r] === 2) });
  }
  note('S8d', 'recovery operations retiring k never-used keys during execution: callGasLimit from the bundler estimate (the retirement cost lives there, verificationGasLimit is independent of k)', { rows, verdict: rows.every((r) => r.included && r.success && r.allRetired) ? 'PASS' : 'FAIL' });
}

// ---------------------------------------------------------------------------------------------------------------- report
mkdirSync(new URL('../reports', import.meta.url), { recursive: true });
const file = new URL(`../reports/rundler-e2e-${env.when.replace(/[:.]/g, '-')}.json`, import.meta.url);
writeFileSync(file, JSON.stringify(pick({ env, results }), null, 2));
const bad = results.filter((r) => r.verdict === 'FAIL');
console.log(`\n${results.length} scenarios, ${bad.length} FAIL. report: ${file.pathname}`);
process.exit(bad.length ? 1 : 0);
