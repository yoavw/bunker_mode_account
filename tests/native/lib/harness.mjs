// Shared harness for the native-client tests: deploys BOTH implementations (minimal ERC-4337-only, combined ERC-4337 + EIP-8141) and the one factory contract
// (an instance per implementation), builds ERC-4337 operations and native frame transactions, and signs them with the same two signature types
// (typed: v 27/28 over the digest; personal: v 31/32 over the EIP-191 wrapping of the digest). Software dev keys only.
import { keccak256, toHex, encodeFunctionData, encodeAbiParameters, parseAbi, concat } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import * as C from './chain.mjs';
import { encodeFrameTx } from './frametx.mjs';
import { ENTRYPOINT_V09 as EP, getUserOpHash, pack128, signUserOpHash, encodeRotateAndExecute, encodeRetireKeysCall, encodeAddKeysCall } from '@bunker/core';
import { framesDigest, ROTATE_EXEC_BOUND, ROTATE_STATE_BOUND, SLOT_STATE_GAS, VERIFY_NATIVE_SELECTOR } from '@bunker/core/native';

export { EP, ROTATE_EXEC_BOUND, ROTATE_STATE_BOUND, SLOT_STATE_GAS, VERIFY_NATIVE_SELECTOR };
export const SINK = '0x000000000000000000000000000000000000cafe';
export const KINDS = { typed: 'typed', personal: 'personal' };
export const key = (n) => { const privateKey = keccak256(toHex(`bunker-native-account/${n}`)); return { privateKey, ...privateKeyToAccount(privateKey) }; };
export const accAbi = parseAbi(['function keys(address) view returns (uint8)', 'function signed(bytes32) view returns (bool)', 'function isValidSignature(bytes32,bytes) view returns (bytes4)', 'function addSignedHash(bytes32)', 'function upgradeToAndCall(address,bytes)', 'function eip712Domain() view returns (bytes1,string,string,uint256,address,bytes32,uint256[])']);
export const facAbi = parseAbi(['function createAccount(address[],bytes32) returns (address)', 'function getAddress(address[],bytes32) view returns (address)']);
export const reverterAbi = parseAbi(['function boom()']);
export const KEY = (a, k) => C.pub.readContract({ address: a, abi: accAbi, functionName: 'keys', args: [k] }).then(Number);
export const IMPL_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
export const implOf = async (account) => '0x' + (await C.rpc('eth_getStorageAt', [account, IMPL_SLOT, 'latest'])).slice(26);
export const hoAbi = parseAbi(['function handleOps((address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData,bytes signature)[] ops, address beneficiary)']);
const BENEFICIARY = '0x000000000000000000000000000000000000beef';

export async function deploy(data, gas = 60_000_000n) { const h = await C.wallet.sendTransaction({ data, gas }); const r = await C.pub.waitForTransactionReceipt({ hash: h }); if (r.status !== 'success') throw new Error('deploy failed'); return { address: r.contractAddress, gasUsed: r.gasUsed }; }
const withEp = (a) => concat([a.bytecode.object, encodeAbiParameters([{ type: 'address' }], [EP])]);

/** deploys the implementation + factory of one kind ('minimal' | 'native') */
export async function deployKind(kind) {
  const [file, name] = kind === 'native' ? ['NativeBunkerModeAccount.sol', 'NativeBunkerModeAccount'] : ['SimpleBunkerModeAccount.sol', 'SimpleBunkerModeAccount'];
  const impl = await deploy(withEp(C.art(file, name)));
  const factory = await deploy(concat([C.art('BunkerAccountFactory.sol', 'BunkerAccountFactory').bytecode.object, encodeAbiParameters([{ type: 'address' }], [impl.address])]));
  return { kind, impl, factory, runtimeBytes: (await C.pub.getCode({ address: impl.address })).length / 2 - 1 };
}

export async function freshAccount(k, label) {
  const rot = key(`${label}/rot`), emg = key(`${label}/emg`), keys = [rot.address, emg.address], salt = keccak256(toHex(`${k.kind}/${label}`));
  const address = await C.pub.readContract({ address: k.factory.address, abi: facAbi, functionName: 'getAddress', args: [keys, salt] });
  await C.pub.waitForTransactionReceipt({ hash: await C.wallet.writeContract({ address: k.factory.address, abi: facAbi, functionName: 'createAccount', args: [keys, salt], gas: 40_000_000n }) });
  await C.pub.waitForTransactionReceipt({ hash: await C.wallet.sendTransaction({ to: address, value: 5n * 10n ** 18n }) });
  return { address, rot, emg, keys, salt, kind: k.kind };
}
export const deposit = async (addr, v = 10n ** 18n) => C.pub.waitForTransactionReceipt({ hash: await C.wallet.writeContract({ address: EP, abi: parseAbi(['function depositTo(address) payable']), functionName: 'depositTo', args: [addr], value: v }) });

export const baseFee = async () => (await C.pub.getBlock()).baseFeePerGas ?? 1_000_000_000n;

// ---------------------------------------------------------------- ERC-4337: rotation parameter (next) lives in callData; `retire` = a retireKeys self-call in the execution
export async function userOp(account, signer, next, { retire = [], calls, kind = 'typed', verificationGas, callGas = 300_000n, initCode = '0x', nonce } = {}) {
  const bf = await baseFee();
  const op = {
    sender: account.address,
    nonce: nonce ?? await C.pub.readContract({ address: EP, abi: parseAbi(['function getNonce(address,uint192) view returns (uint256)']), functionName: 'getNonce', args: [account.address, 0n] }),
    initCode, callData: encodeRotateAndExecute(next, calls ?? (retire.length ? [encodeRetireKeysCall(account.address, retire)] : [{ target: SINK, value: 1n, data: '0x' }])),
    accountGasLimits: pack128(verificationGas ?? 500_000n, callGas), preVerificationGas: 60_000n, gasFees: pack128(1_000_000_000n, bf * 2n + 1_000_000_000n), paymasterAndData: '0x',
  };
  const hash = getUserOpHash({ userOp: { ...op, signature: '0x' }, chainId: 1337, entryPoint: EP });
  return { ...op, signature: await signUserOpHash(signer.privateKey, hash, kind), hash };
}
const strip = ({ hash, ...op }) => op;
export async function handleOps(op) {
  const h = await C.wallet.writeContract({ address: EP, abi: hoAbi, functionName: 'handleOps', args: [[strip(op)], BENEFICIARY], gas: 8_000_000n });
  return C.pub.waitForTransactionReceipt({ hash: h });
}
export async function simulateHandleOps(op, gas = 20_000_000n) {
  const data = encodeFunctionData({ abi: hoAbi, functionName: 'handleOps', args: [[strip(op)], BENEFICIARY] });
  try { await C.rpc('eth_call', [{ from: C.funder.address, to: EP, data, gas: '0x' + gas.toString(16) }, 'latest']); return { ok: true }; }
  catch (e) { const d = String(e.data ?? ''); const m = Buffer.from(d.replace(/^0x/, ''), 'hex').toString('latin1'); return { ok: false, error: m.match(/AA\d\d[ -~]*/)?.[0] ?? e.message }; }
}

// ---------------------------------------------------------------- native frame transactions
const rotAbi = parseAbi(['function rotateNativeV1(address signer, address next)']);
export const rotData = (signer, next) => encodeFunctionData({ abi: rotAbi, functionName: 'rotateNativeV1', args: [signer, next] });
/** a dedicated application frame (SENDER, not atomic) that calls retireKeys(list) on the account; state gas = one new slot per listed never-used key */
export const retireFrame = (account, list, { flags = 0, exec } = {}) => ({ mode: 2, flags, target: account.address, execGasLimit: exec ?? 150_000n + 40_000n * BigInt(list.length), stateGasLimit: SLOT_STATE_GAS * BigInt(list.length), value: 0n, data: encodeRetireKeysCall(account.address, list).data });
export const addKeysFrame = (account, list, { flags = 0, exec } = {}) => ({ mode: 2, flags, target: account.address, execGasLimit: exec ?? 150_000n + 40_000n * BigInt(list.length), stateGasLimit: SLOT_STATE_GAS * BigInt(list.length), value: 0n, data: encodeAddKeysCall(account.address, list).data });
export const verifyData = (sig) => concat([VERIFY_NATIVE_SELECTOR, encodeAbiParameters([{ type: 'bytes' }], [sig])]);
const PLACEHOLDER = '0x' + 'ab'.repeat(65);
const FEES = async (frames) => { const total = frames.reduce((s, f) => s + BigInt(f.execGasLimit) + BigInt(f.stateGasLimit), 0n) + 300_000n; const bf = await baseFee(); return { maxFee: total * bf * 4n, maxPriorityFee: 1_000_000_000n }; };

/** frames are our frame views {mode, flags, target(resolved), execGasLimit, stateGasLimit, value, data}; nullTarget0 serialises frame 0's target as omitted.
 *  kind: signature type over the EIP-712 FrameTransaction digest. signWith: sign with another key (negative tests); signDigest: sign this digest instead. */
export async function nativeTx({ account, signerAcct, next, retire = [], app = [], verifyExec = 100_000n, rotExec, rotState, rotFlags = 0, mutate, nullTarget0 = true, signWith, kind = 'typed', signDigest }) {
  if (retire.length) app = [retireFrame(account, retire), ...app]; // additional retirement is an ordinary application frame, first in line
  const frames = [
    { mode: 1, flags: 3, target: account.address, execGasLimit: verifyExec, stateGasLimit: 0n, value: 0n, data: verifyData(PLACEHOLDER) },
    { mode: 2, flags: rotFlags, target: account.address, execGasLimit: rotExec ?? ROTATE_EXEC_BOUND, stateGasLimit: rotState ?? ROTATE_STATE_BOUND, value: 0n, data: rotData(signerAcct.address, next) },
    ...app,
  ];
  const nonce = BigInt(await C.pub.getTransactionCount({ address: account.address }));
  const { maxFee, maxPriorityFee } = await FEES(frames);
  const view = { chainId: 1337n, sender: account.address, nonce, maxFee, maxPriorityFee, frames };
  const D = framesDigest(view);
  const sig = await signUserOpHash((signWith ?? signerAcct).privateKey, signDigest ?? D, kind);
  frames[0] = { ...frames[0], data: verifyData(sig) };
  const sent = { ...view, frames: frames.map((f) => ({ ...f })) };
  if (mutate) mutate(sent);
  const raw = encodeFrameTx({ chainId: sent.chainId, nonce: sent.nonce, sender: sent.sender, maxFee: sent.maxFee, maxPriorityFee: sent.maxPriorityFee, frames: sent.frames.map((f, i) => ({ mode: f.mode, flags: f.flags, target: i === 0 && nullTarget0 ? null : f.target, execution: f.execGasLimit, state: f.stateGasLimit, value: f.value, data: f.data })) });
  return { raw, view: sent, D, sig };
}
export async function submit(tx, wait = 25_000) {
  let hash;
  try { hash = await C.rpc('eth_sendRawTransaction', [tx.raw]); } catch (e) { return { accepted: false, error: `${e.code ?? ''} ${e.message}` }; }
  const receipt = await C.waitReceipt(hash, wait);
  return { accepted: true, hash, included: !!receipt, receipt, frames: receipt?.frameReceipts?.map((f) => ({ status: Number(f.status), exec: parseInt(f.executionGasUsed, 16), state: parseInt(f.stateGasUsed, 16) })) };
}
export const app = (target, value = 0n, data = '0x', exec = 100_000n, flags = 0, state = 0n) => ({ mode: 2, flags, target, execGasLimit: exec, stateGasLimit: state, value, data });
export const refused = (r, re) => !r.included && (!re || re.test(r.error ?? ''));
export const callOk = async (args) => { try { await C.pub.call(args); return { ok: true }; } catch (e) { return { ok: false, data: e.walk?.((x) => x.data)?.data ?? e.data ?? '' }; } };
