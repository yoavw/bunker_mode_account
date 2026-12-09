// Writes test/vectors/signature-types.json: ERC-4337 userOpHash, rotation callData, both signature kinds (Safe convention) and negative cases.
// Checked by TS (test/signature.test.ts, test/rotation.test.ts), Solidity (contracts/test/SimpleBunkerModeAccountVectors.t.sol, through the REAL
// EntryPoint.getUserOpHash and the REAL account validation) and Python (scripts/check_signature_vectors.py, which re-derives every expected outcome).
// Regenerate: npm run build && node scripts/gen-signature-vectors.mjs
import { writeFileSync } from 'node:fs';
import { keccak256, toHex, concat, hexToBigInt, numberToHex, pad, slice } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { getUserOpHash, packAccountGasLimits, packGasFees, ENTRYPOINT_V09, signUserOpHash, encodeRotateAndExecute, encodeRetireKeysCall, ROTATE_AND_EXECUTE_SELECTOR, RETIRE_KEYS_SELECTOR, SECP256K1_N } from '../dist/src/index.js';

const keyOf = (label) => { const pk = keccak256(toHex(`bunker-signature-vectors/${label}/v1`)); return { privateKey: pk, address: privateKeyToAccount(pk).address }; };
const KEYS = { rot: keyOf('rot'), emg: keyOf('emg') };
const SENDER = '0x000000000000000000000000000000000000b1de';
const CHAIN = 1;
const a = (n) => '0x' + n.toString(16).padStart(40, '0');
const NEXT = a(0x1001);
const base = { sender: SENDER, nonce: 5n, initCode: '0x', accountGasLimits: packAccountGasLimits(200_000n, 150_000n), preVerificationGas: 60_000n, gasFees: packGasFees(1_000_000_000n, 30_000_000_000n), paymasterAndData: '0x' };
const ser = (op) => Object.fromEntries(Object.entries(op).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v]));
const hashOf = (op) => getUserOpHash({ userOp: op, chainId: CHAIN, entryPoint: ENTRYPOINT_V09 });
const call = (t, value = 0n, data = '0x') => ({ target: a(t), value, data });

// ---------------- positive operations: both kinds must validate and rotate ----------------
const SENDER_ACCOUNT = SENDER;
const positives = [
  ['normal rotation, one call', 'rot', NEXT, [call(0xcafe, 1n)]],
  ['emergency key rotates, one call', 'emg', NEXT, [call(0xcafe, 1n)]],
  ['recovery: rotation plus a retireKeys self-call (execution-time retirement)', 'emg', NEXT, [encodeRetireKeysCall(SENDER_ACCOUNT, [a(0xdead), a(0xbeef)])]],
  ['rotating key retires the emergency key in execution (any active key may retire any)', 'rot', NEXT, [encodeRetireKeysCall(SENDER_ACCOUNT, [KEYS.emg.address])]],
  ['batch of three calls', 'rot', NEXT, [call(0xf001, 1n), call(0xf002, 2n, '0x095ea7b3' + '00'.repeat(64)), call(0xf003, 0n, '0x1234')]],
  ['empty batch (rotation only)', 'rot', NEXT, []],
  ['first operation with initCode', 'rot', NEXT, [call(0xcafe, 1n)], { initCode: '0x' + '33'.repeat(20) + 'deadbeef' }],
  ['large application calldata (1 KiB)', 'rot', NEXT, [call(0xcafe, 0n, '0x' + 'ab'.repeat(1024))]],
];
const ops = [];
for (const [name, who, next, calls, extra] of positives) {
  const callData = encodeRotateAndExecute(next, calls);
  const userOp = { ...base, ...extra, callData };
  const h = hashOf(userOp);
  ops.push({ name, signer: who, next: next.toLowerCase(), calls: calls.map((c) => ({ ...c, value: c.value.toString() })), userOp: ser({ ...userOp, signature: '0x' }), userOpHash: h,
    signatureTyped: await signUserOpHash(KEYS[who].privateKey, h, 'typed'), signaturePersonal: await signUserOpHash(KEYS[who].privateKey, h, 'personal') });
}

// ---------------- negative signature cases (op 0, valid callData) ----------------
const op0 = ops[0];
const sigParts = (sig) => ({ r: slice(sig, 0, 32), s: slice(sig, 32, 64), v: Number(hexToBigInt(slice(sig, 64, 65))) });
const T = sigParts(op0.signatureTyped), P = sigParts(op0.signaturePersonal);
const vByte = (v) => numberToHex(v, { size: 1 });
const highS = (s) => pad(numberToHex(SECP256K1_N - hexToBigInt(s)), { size: 32 });
const sigCases = [];
const add = (name, signature) => sigCases.push({ name, signature, expect: 'failed' });
for (const v of [0, 1, 2, 26, 29, 30, 33, 35, 255]) add(`unsupported v = ${v}`, concat([T.r, T.s, vByte(v)]));
add('typed signature with flipped parity (recovers a stranger)', concat([T.r, T.s, vByte(T.v === 27 ? 28 : 27)]));
add('personal signature with flipped parity', concat([P.r, P.s, vByte(P.v === 31 ? 32 : 31)]));
add('high-s twin, typed', concat([T.r, highS(T.s), vByte(T.v === 27 ? 28 : 27)]));
add('high-s twin, personal', concat([P.r, highS(P.s), vByte(P.v === 31 ? 32 : 31)]));
add('typed label over a personal_sign signature', concat([P.r, P.s, vByte(P.v - 4)]));
add('personal label over a typed signature', concat([T.r, T.s, vByte(T.v + 4)]));
add('r = 0', concat([pad('0x00', { size: 32 }), T.s, vByte(T.v)]));
add('empty', '0x');
add('64 bytes (EIP-2098 compact form)', concat([T.r, T.s]));
add('66 bytes', concat([T.r, T.s, vByte(T.v), '0x00']));
add('130 bytes (two signatures)', concat([T.r, T.s, vByte(T.v), T.r, T.s, vByte(T.v)]));
add('signature of an unauthorised key', await signUserOpHash(keyOf('stranger').privateKey, op0.userOpHash, 'typed'));
add('signature over another userOpHash', await signUserOpHash(KEYS.rot.privateKey, keccak256('0x01'), 'typed'));

// ---------------- negative callData cases: validly signed over the (bad) calldata, so only the calldata rule rejects ----------------
const good = encodeRotateAndExecute(NEXT, [call(0xcafe, 1n)]);
const withWord = (cd, i, w) => '0x' + cd.slice(2, 2 + 2 * (4 + 32 * i)) + w.slice(2) + cd.slice(2 + 2 * (4 + 32 * i + 32));
const w32 = (n) => pad(numberToHex(n), { size: 32 });
const badCd = [];
const addCd = (name, callData, expect) => badCd.push({ name, callData, expect });
// 'revert' = structurally malformed operation: validation reverts (MalformedOperation, or the ABI decoder's plain revert for dirty address bits); 'failed' = SIG_VALIDATION_FAILED; 'valid' = authenticated
addCd('wrong selector (BaseAccount.execute)', '0xb61d27f6' + good.slice(10), 'revert');
addCd('SimpleAccount-style executeBatch selector', '0x34fcd5be' + good.slice(10), 'revert');
addCd('retireKeys selector called directly as the operation', RETIRE_KEYS_SELECTOR + good.slice(10), 'revert');
addCd('empty callData', '0x', 'revert');
addCd('selector only', ROTATE_AND_EXECUTE_SELECTOR, 'revert');
addCd('selector and next only (63 bytes of arguments)', good.slice(0, 2 + 2 * (4 + 63)), 'revert');
addCd('dirty upper bits in next (first byte)', withWord(good, 0, '0x01' + '00'.repeat(11) + NEXT.slice(2)), 'revert');
addCd('dirty upper bits in next (last upper byte)', withWord(good, 0, '0x' + '00'.repeat(11) + '01' + NEXT.slice(2)), 'revert');
addCd('zero next', withWord(good, 0, w32(0n)), 'failed');
addCd('next is the other active key', encodeRotateAndExecute(KEYS.emg.address, []), 'failed');
addCd('next is the signing key', encodeRotateAndExecute(KEYS.rot.address, []), 'failed');
addCd('calls offset not canonical: validation reads only next, execution would revert after the rotation', withWord(good, 1, w32(0xc0n)), 'valid');
addCd('malformed calls tail passes validation (execution would revert after the rotation)', good.slice(0, 2 + 2 * (4 + 0x40 + 32) + 16), 'valid');
const cdCases = [];
for (const c of badCd) {
  const userOp = { ...base, callData: c.callData };
  const h = hashOf(userOp);
  cdCases.push({ name: c.name, expect: c.expect, userOp: ser({ ...userOp, signature: await signUserOpHash(KEYS.rot.privateKey, h, 'typed') }), userOpHash: h });
}
const out = {
  note: 'ERC-4337 signature-type and rotation-calldata vectors for SimpleBunkerModeAccount; public throw-away keys',
  entryPoint: ENTRYPOINT_V09, chainId: CHAIN, sender: SENDER, keys: { rot: KEYS.rot, emg: KEYS.emg, strangerAddress: keyOf('stranger').address },
  initialActiveKeys: ['rot', 'emg'], rotateAndExecuteSelector: ROTATE_AND_EXECUTE_SELECTOR,
  signatureTypes: { typed: 'v 27/28: ECDSA over userOpHash', personal: 'v 31/32: ECDSA over keccak256("\\x19Ethereum Signed Message:\\n32" || userOpHash), recovered with v - 4' },
  ops, signatureCases: sigCases.map((s) => ({ ...s, userOp: ser({ ...base, callData: encodeRotateAndExecute(NEXT, [call(0xcafe, 1n)]), signature: s.signature }), userOpHash: op0.userOpHash, signer: 'rot' })), callDataCases: cdCases,
};
writeFileSync(new URL('../test/vectors/signature-types.json', import.meta.url), JSON.stringify(out, null, 1) + '\n');
console.log(`${ops.length} ops (x2 kinds), ${sigCases.length} signature cases, ${cdCases.length} callData cases`);
