// Shared helpers: chain clients, artifacts, JSON-RPC to the bundler, user-operation construction/signing with the REAL shared library.
import { readFileSync } from 'node:fs';
import { createPublicClient, createWalletClient, http, defineChain, parseAbi, encodeFunctionData, keccak256, toHex, concat, pad, stringToBytes, hexToBigInt, decodeEventLog } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { getUserOpHash, signUserOpHash, encodeRotateAndExecute, encodeRetireKeysCall, encodeAddKeysCall, ENTRYPOINT_V09, pack128 } from '@bunker/core';

export const CHAIN_ID = 1337;
export const GETH = process.env.BUNKER_TEST_GETH ?? 'http://127.0.0.1:8545'; // overridable so a second dev chain can run beside the default one
export const BUNDLER = process.env.BUNKER_TEST_BUNDLER ?? 'http://127.0.0.1:3000';
export const chain = defineChain({ id: CHAIN_ID, name: 'dev', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [GETH] } } });
export const pub = createPublicClient({ chain, transport: http(GETH) });
export const funder = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'); // public dev key, genesis-funded
export const wallet = createWalletClient({ account: funder, chain, transport: http(GETH) });
export const ENTRY_POINT = ENTRYPOINT_V09;
export const ZERO = '0x0000000000000000000000000000000000000000';
export const ACCOUNT_STORAGE_LOCATION = '0x0f2bcd2587afdbd855ad533b9b25471ecbec1fcf7a330f019d0cc94645445f00';

export const art = (file, name) => JSON.parse(readFileSync(new URL(`../../../contracts/out/${file}/${name}.json`, import.meta.url), 'utf8'));
export const epAbi = parseAbi([
  'function getNonce(address sender, uint192 key) view returns (uint256)',
  'function depositTo(address account) payable',
  'function balanceOf(address) view returns (uint256)',
  'function getUserOpHash((address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData,bytes signature) userOp) view returns (bytes32)',
  'event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)',
  'event UserOperationRevertReason(bytes32 indexed userOpHash, address indexed sender, uint256 nonce, bytes revertReason)',
]);
export const accAbi = parseAbi(['function keys(address) view returns (uint8)', 'function signed(bytes32) view returns (bool)', 'function execute(address dest, uint256 value, bytes func)']);
export const factoryAbi = parseAbi(['function createAccount(address[] initialKeys, bytes32 salt) returns (address)', 'function getAddress(address[] initialKeys, bytes32 salt) view returns (address)']);

export async function deploy(artifact, args = [], abi) {
  const a = artifact;
  const data = args.length ? concat([a.bytecode.object, encodeArgs(a.abi, args)]) : a.bytecode.object;
  const hash = await wallet.sendTransaction({ data, gas: 8_000_000n });
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error('deploy failed');
  return r.contractAddress;
}
import { encodeAbiParameters } from 'viem';
function encodeArgs(abi, args) { const ctor = abi.find((x) => x.type === 'constructor'); return encodeAbiParameters(ctor.inputs, args); }

export const keyOf = (n) => keccak256(toHex(`bunker-bundler-e2e/key/${n}`));
export const acct = (n) => ({ ...privateKeyToAccount(keyOf(n)), pk: keyOf(n) });

/** which implementation is under test: 'minimal' (SimpleBunkerModeAccount) or 'native' (NativeBunkerModeAccount, 4337 path only here); selected by env IMPL */
export const IMPL = process.env.IMPL ?? 'minimal';
if (!['minimal', 'native'].includes(IMPL)) throw new Error(`IMPL must be minimal or native, got ${IMPL}`);
export const IMPL_ARTIFACT = IMPL === 'native' ? ['NativeBunkerModeAccount.sol', 'NativeBunkerModeAccount'] : ['SimpleBunkerModeAccount.sol', 'SimpleBunkerModeAccount'];

// ---- JSON-RPC to the bundler ------------------------------------------------------------------------------------------------
export async function bundler(method, params) {
  const r = await fetch(BUNDLER, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw Object.assign(new Error(j.error.message), { code: j.error.code, data: j.error.data });
  return j.result;
}

// ---- user operations (packed form for hashing/signing, unpacked JSON form for the bundler RPC) ---------------------------------
export function pack(op) {
  const initCode = op.factory ? concat([op.factory, op.factoryData]) : '0x';
  return { sender: op.sender, nonce: op.nonce, initCode, callData: op.callData, accountGasLimits: pack128(op.verificationGasLimit, op.callGasLimit), preVerificationGas: op.preVerificationGas, gasFees: pack128(op.maxPriorityFeePerGas, op.maxFeePerGas), paymasterAndData: '0x', signature: op.signature ?? '0x' };
}
export const rpcForm = (op) => ({
  sender: op.sender, nonce: toHex(op.nonce), ...(op.factory ? { factory: op.factory, factoryData: op.factoryData } : {}), callData: op.callData,
  callGasLimit: toHex(op.callGasLimit), verificationGasLimit: toHex(op.verificationGasLimit), preVerificationGas: toHex(op.preVerificationGas),
  maxFeePerGas: toHex(op.maxFeePerGas), maxPriorityFeePerGas: toHex(op.maxPriorityFeePerGas), signature: op.signature,
});
export const opHash = (op) => getUserOpHash({ userOp: pack(op), chainId: CHAIN_ID, entryPoint: ENTRY_POINT });

/** Real signature: standard 65-byte ECDSA over the userOpHash ('typed': v 27/28) or its personal_sign wrapping ('personal': v 31/32). The rotation parameters are part of op.callData. */
export async function bunkerSignature(op, signer, kind = 'typed') {
  return signUserOpHash(signer.pk, opHash(op), kind);
}

/** Dummy signature of the right SHAPE and size (65 bytes) from a throw-away key, over the real digest. */
export async function dummySignature(op, dummyKey = acct('dummy-estimation')) {
  return bunkerSignature(op, dummyKey, 'typed');
}
export const keysSlot = (addr) => keccak256(concat([pad(addr, { size: 32 }), ACCOUNT_STORAGE_LOCATION]));

export async function fees() {
  const b = await pub.getBlock();
  const priority = 1_000_000_000n;
  return { maxPriorityFeePerGas: priority, maxFeePerGas: (b.baseFeePerGas ?? 1_000_000_000n) * 2n + priority };
}
/** the standard BaseAccount.execute calldata: must be REFUSED by the account's validation (negative test) */
export const execCallRaw = (to, value = 1n, data = '0x') => encodeFunctionData({ abi: accAbi, functionName: 'execute', args: [to, value, data] });
/** NON-validating encoder (negative tests need malformed rotation parameters that the library encoder refuses) */
const rotAbi = parseAbi(['function rotateAndExecute(address next, (address target, uint256 value, bytes data)[] calls)']);
export const rotCallRaw = (next, to, value = 1n, data = '0x') => encodeFunctionData({ abi: rotAbi, functionName: 'rotateAndExecute', args: [next, [{ target: to, value, data }]] });
/** execution calldata of an authenticated operation: rotateAndExecute(next, [call]) */
export const rotCall = (next, to, value = 1n, data = '0x') => encodeRotateAndExecute(next, [{ target: to, value, data }]);
/** recovery operation: rotate to `next` and, as its only call, retireKeys(retire) on the account itself (execution-time retirement, a dedicated operation) */
export const encodeRotate = encodeRotateAndExecute;
export const addKeysCallItem = encodeAddKeysCall;
export const addKeysCall = (account, next, add) => encodeRotateAndExecute(next, [encodeAddKeysCall(account, add)]);
export const recoveryCall = (account, next, retire) => encodeRotateAndExecute(next, [encodeRetireKeysCall(account, retire)]);

export async function waitUserOp(hash, ms = 45_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { const r = await bundler('eth_getUserOperationReceipt', [hash]); if (r) return r; } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 400));
  }
  return null;
}

export async function keyStates(account, addrs) {
  const out = {};
  for (const a of addrs) { try { out[a] = Number(await pub.readContract({ address: account, abi: accAbi, functionName: 'keys', args: [a] })); } catch { out[a] = 'no-account-code'; } }
  return out;
}

// ---- local simulation (independent of the bundler): binary search for the smallest verificationGasLimit with which EntryPoint.handleOps validates -------
import { encodeFunctionData as _enc, decodeErrorResult } from 'viem';
const failedOpAbi = parseAbi(['error FailedOp(uint256 opIndex, string reason)', 'error FailedOpWithRevert(uint256 opIndex, string reason, bytes inner)']);
export const handleOpsAbi = parseAbi(['function handleOps((address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData,bytes signature)[] ops, address beneficiary)']);
/** 'ok' | 'gas' (AA23/AA26/AA13/AA33 style out-of-gas in validation) | 'sig' (AA24) | other FailedOp reason, for EntryPoint.handleOps via eth_call with optional state overrides. */
/** `sign(op)` re-signs for each probed gas value: the signed digest covers the gas limits, so a signature is only valid for ONE value. */
export async function validationOutcome(op, vgl, stateOverride, sign) {
  const o = { ...op, verificationGasLimit: vgl };
  if (sign) o.signature = await sign(o);
  const packed = pack(o);
  try {
    await pub.call({ account: '0x00000000000000000000000000000000000b00d1', to: ENTRY_POINT, data: _enc({ abi: handleOpsAbi, functionName: 'handleOps', args: [[packed], '0x000000000000000000000000000000000000beef'] }), stateOverride, gas: 30_000_000n });
    return 'ok';
  } catch (e) {
    const raw = e.walk?.((x) => typeof x?.data === 'string')?.data;
    if (!raw || raw === '0x') return 'gas'; // bare revert / out of gas before the EntryPoint can report
    let reason;
    try { const dec = decodeErrorResult({ abi: failedOpAbi, data: raw }); reason = dec.args[1]; } catch { throw e; }
    if (/AA24/.test(reason)) return 'sig';
    if (/AA23|AA26|AA13|AA33|AA36/.test(reason)) return 'gas'; // account/factory/paymaster validation reverted (out of gas) or over verificationGasLimit
    return reason;
  }
}
/** Smallest verificationGasLimit (to 100 gas) for which validation passes; null if validation does not pass at the maximum (e.g. signature rejected). */
export async function minVerificationGas(op, stateOverride, sign, lo = 20_000n, hi = 1_500_000n) {
  if ((await validationOutcome(op, hi, stateOverride, sign)) !== 'ok') return null;
  while (hi - lo > 100n) { const mid = (lo + hi) / 2n; if ((await validationOutcome(op, mid, stateOverride, sign)) === 'ok') hi = mid; else lo = mid; }
  return hi;
}
