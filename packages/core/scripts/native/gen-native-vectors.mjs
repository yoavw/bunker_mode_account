// Writes test/vectors/native/native-frames.json: EIP-712 FrameTransaction digest, both signature kinds, layout verdicts, tamper cases.
// Checked by TS (test/native/native.test.ts), Solidity (contracts/test/native/NativeFramesVectors.t.sol) and Python (scripts/native/check_native_vectors.py).
// Regenerate: npm run build && node scripts/native/gen-native-vectors.mjs
import { writeFileSync } from 'node:fs';
import { keccak256, toHex, encodeFunctionData, encodeAbiParameters, parseAbi, hashMessage, hexToBytes } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { signUserOpHash, domainSeparator } from '../../dist/src/index.js';
import { framesDigest, frameTypedData, EIP712_NAME, EIP712_VERSION, checkNativeLayout, ROTATE_STATE_BOUND, ROTATE_EXEC_BOUND, VERIFY_NATIVE_SELECTOR, ROTATE_NATIVE_SELECTOR, MAX_APP_FRAMES, MAX_APP_DATA_BYTES, LAYOUT_ERRORS } from '../../dist/src/native/index.js';

const pk = keccak256(toHex('bunker-native-vectors/test-key/v1'));
const acct = privateKeyToAccount(pk);
const ACCOUNT = '0x00000000000000000000000000000000000a11ce';
const a = (n) => '0x' + n.toString(16).padStart(40, '0');
const rotAbi = parseAbi(['function rotateNativeV1(address signer, address next)']);
const verifyData = (sigLen = 65) => VERIFY_NATIVE_SELECTOR + encodeAbiParameters([{ type: 'bytes' }], ['0x' + 'ab'.repeat(sigLen)]).slice(2);
const rotData = (signer, next) => encodeFunctionData({ abi: rotAbi, functionName: 'rotateNativeV1', args: [signer, next] });
const SIGNER = acct.address, NEXT = a(0xb0b);
const mk = (app = [{ mode: 2, flags: 0, target: a(0xcafe), execGasLimit: 60000n, stateGasLimit: 0n, value: 1n, data: '0x' }]) => ({
  chainId: 1337n, sender: ACCOUNT, nonce: 7n, maxFee: 2_000_000_000_000_000n, maxPriorityFee: 1_000_000_000n,
  frames: [
    { mode: 1, flags: 3, target: ACCOUNT, execGasLimit: 100000n, stateGasLimit: 0n, value: 0n, data: verifyData() },
    { mode: 2, flags: 0, target: ACCOUNT, execGasLimit: ROTATE_EXEC_BOUND, stateGasLimit: ROTATE_STATE_BOUND, value: 0n, data: rotData(SIGNER, NEXT) },
    ...app,
  ],
});
const ser = (tx) => JSON.parse(JSON.stringify(tx, (k, v) => (typeof v === 'bigint' ? v.toString() : v)));
const cases = [];
const retireApp = { mode: 2, flags: 0, target: ACCOUNT, execGasLimit: 120000n, stateGasLimit: 400000n, value: 0n, data: encodeFunctionData({ abi: parseAbi(['function retireKeys(address[] signers)']), functionName: 'retireKeys', args: [[a(0xdead), a(0xbeef)]] }) };
const bases = [
  ['normal rotation, one application call', mk()],
  ['recovery: dedicated application frame calling retireKeys on the account', mk([retireApp])],
  ['normal rotation, atomic batch of two application frames', mk([{ mode: 2, flags: 4, target: a(0xaa01), execGasLimit: 50000n, stateGasLimit: 0n, value: 0n, data: '0x095ea7b3' + '00'.repeat(64) }, { mode: 2, flags: 0, target: a(0xaa02), execGasLimit: 90000n, stateGasLimit: 0n, value: 0n, data: '0x12345678' }])],
  ['normal rotation, no application frame', mk([])],
];
for (const [name, tx] of bases) {
  const D = framesDigest(tx);
  const typedData = JSON.parse(JSON.stringify(frameTypedData(tx), (k, v) => (typeof v === 'bigint' ? v.toString() : v)));
  cases.push({
    name, tx: ser(tx), nextSigner: NEXT, typedData, framesDigest: D,
    personalDigest: hashMessage({ raw: hexToBytes(D) }),
    signatureTyped: await signUserOpHash(pk, D, 'typed'), signaturePersonal: await signUserOpHash(pk, D, 'personal'),
    layout: checkNativeLayout(tx, ACCOUNT),
  });
}
// tamper cases: each changes ONE committed aspect of the first base transaction; D must differ from the base D
const base = mk();
const baseD = framesDigest(base);
const withFrames = (fn) => { const t = { ...base, frames: base.frames.map((f) => ({ ...f })) }; fn(t); return t; };
const tamper = [
  ['chain id', (t) => { t.chainId = 1n; }],
  ['sender (EIP-712 verifyingContract)', (t) => { t.sender = a(0xbeef); }],
  ['nonce', (t) => { t.nonce = 8n; }],
  ['max fee', (t) => { t.maxFee += 1n; }],
  ['max priority fee', (t) => { t.maxPriorityFee += 1n; }],
  ['frame 0 flags', (t) => { t.frames[0].flags = 2; }],
  ['frame 0 execution gas limit', (t) => { t.frames[0].execGasLimit += 1n; }],
  ['frame 0 data length (a longer signature field, one more ABI word)', (t) => { t.frames[0].data = verifyData(97); }],
  ['frame 1 mode', (t) => { t.frames[1].mode = 0; }],
  ['frame 1 flags (atomic batch bit)', (t) => { t.frames[1].flags = 4; }],
  ['frame 1 target', (t) => { t.frames[1].target = a(0xbeef); }],
  ['frame 1 execution gas limit', (t) => { t.frames[1].execGasLimit += 1n; }],
  ['frame 1 state gas limit', (t) => { t.frames[1].stateGasLimit += 1n; }],
  ['frame 1 value', (t) => { t.frames[1].value = 1n; }],
  ['frame 1 data: replacement signer', (t) => { t.frames[1].data = rotData(SIGNER, a(0xb0c)); }],
  ['frame 1 data: signer', (t) => { t.frames[1].data = rotData(a(0xb0d), NEXT); }],
  ['application frame appended: retireKeys call', (t) => { t.frames.push({ ...retireApp }); }],
  ['application frame calldata', (t) => { t.frames[2].data = '0x01'; }],
  ['application frame value', (t) => { t.frames[2].value = 2n; }],
  ['application frame target', (t) => { t.frames[2].target = a(0xcaff); }],
  ['application frame execution gas limit', (t) => { t.frames[2].execGasLimit += 1n; }],
  ['application frame state gas limit', (t) => { t.frames[2].stateGasLimit = 1n; }],
  ['application frame mode', (t) => { t.frames[2].mode = 0; }],
  ['application frame flags', (t) => { t.frames[2].flags = 4; }],
  ['frame order (swap rotation and application)', (t) => { [t.frames[1], t.frames[2]] = [t.frames[2], t.frames[1]]; }],
  ['frame removed', (t) => { t.frames.pop(); }],
  ['frame added', (t) => { t.frames.push({ ...t.frames[2] }); }],
].map(([name, fn]) => { const t = withFrames(fn); return { name, tx: ser(t), framesDigest: framesDigest(t), differsFromBase: framesDigest(t) !== baseD }; });
if (tamper.some((x) => !x.differsFromBase)) throw new Error('a tamper case did not change D: ' + tamper.filter((x) => !x.differsFromBase).map((x) => x.name));
// equivalence (intended): the digest commits to the RESOLVED target, so null-target and explicit-sender-target serialisations are the same transaction
const EP = '0x433709009B8330FDa32311DF1C2AFA402eD8D009';
const domainSeparation = {
  note: 'the native EIP-712 domain (name, verifyingContract = the account) differs from the ERC-4337 domain (ERC4337, verifyingContract = EntryPoint) for the same chain id, so no digest can be valid in both',
  chainId: '1337', native: { name: EIP712_NAME, version: EIP712_VERSION, verifyingContract: ACCOUNT }, erc4337: { name: 'ERC4337', version: '1', verifyingContract: EP },
  erc4337DomainSeparator: domainSeparator(1337, EP),
};
const equivalence = { note: 'an omitted (null) target and an explicit target equal to the sender resolve identically; the digest commits to the resolved target', framesDigest: baseD };
// layout rejections: one rule at a time
const rej = [
  ['sender is not the account', (t) => { t.sender = a(0xbeef); }, 1],
  ['only one frame', (t) => { t.frames.length = 1; }, 2],
  ['more than 2 + MAX_APP_FRAMES frames', (t) => { while (t.frames.length < 2 + MAX_APP_FRAMES + 1) t.frames.push({ ...t.frames[2] }); }, 3],
  ['a frame precedes VERIFY (e.g. a deploy frame)', (t) => { t.frames.unshift({ mode: 0, flags: 0, target: a(0x4e59), execGasLimit: 100000n, stateGasLimit: 0n, value: 0n, data: '0x' }); }, 4],
  ['frame 0 flags 2 (execution only, sponsored layout)', (t) => { t.frames[0].flags = 2; }, 5],
  ['frame 0 targets another account', (t) => { t.frames[0].target = a(0xbeef); }, 6],
  ['frame 0 carries value', (t) => { t.frames[0].value = 1n; }, 7],
  ['frame 0 has a state gas limit', (t) => { t.frames[0].stateGasLimit = 1n; }, 20],
  ['frame 0 is not verifyNativeV1', (t) => { t.frames[0].data = '0x12345678' + '00'.repeat(32); }, 8],
  ['frame 1 is DEFAULT mode', (t) => { t.frames[1].mode = 0; }, 9],
  ['frame 1 has the atomic-batch flag', (t) => { t.frames[1].flags = 4; }, 10],
  ['frame 1 targets another account', (t) => { t.frames[1].target = a(0xbeef); }, 11],
  ['frame 1 carries value', (t) => { t.frames[1].value = 1n; }, 12],
  ['frame 1 data is not rotateNativeV1', (t) => { t.frames[1].data = '0x12345678' + '00'.repeat(128); }, 13],
  ['frame 1 data truncated', (t) => { t.frames[1].data = t.frames[1].data.slice(0, -2); }, 13],
  ['frame 1 data in the withdrawn retire-list encoding', (t) => { t.frames[1].data = ROTATE_NATIVE_SELECTOR + '00'.repeat(32 * 5); }, 13],
  ['rotation execution gas one below the bound', (t) => { t.frames[1].execGasLimit = ROTATE_EXEC_BOUND - 1n; }, 15],
  ['rotation state gas one below the bound', (t) => { t.frames[1].stateGasLimit = ROTATE_STATE_BOUND - 1n; }, 16],
  ['application frame is VERIFY mode', (t) => { t.frames[2].mode = 1; }, 17],
  ['application frame carries approval scope flags', (t) => { t.frames[2].flags = 3; }, 18],
  ['application data above the maximum', (t) => { t.frames[2].data = '0x' + '11'.repeat(MAX_APP_DATA_BYTES + 1); }, 19],
].map(([name, fn, code]) => { const t = withFrames(fn); const got = checkNativeLayout(t, ACCOUNT); if (got !== code) throw new Error(`layout case "${name}": expected ${code} (${LAYOUT_ERRORS[code]}), got ${got}`); return { name, tx: ser(t), code, reason: LAYOUT_ERRORS[code] }; });
const out = { note: 'EIP-8141 native extension vectors (pinned revision f1bcca1b; EIP-712 FrameTransaction); generated by packages/core, checked by TypeScript, Solidity and Python', domainSeparation, signatureKinds: { typed: 'v 27/28 over framesDigest', personal: 'v 31/32 over EIP-191 personal_sign wrapping of framesDigest' }, testKey: { privateKey: pk, address: acct.address, warning: 'public throw-away test key' }, account: ACCOUNT, limits: { maxAppFrames: MAX_APP_FRAMES, maxAppDataBytes: MAX_APP_DATA_BYTES, slotStateGas: '97920', rotateExecBound: Number(ROTATE_EXEC_BOUND), rotateStateBound: ROTATE_STATE_BOUND.toString() }, selectors: { verifyNativeV1: VERIFY_NATIVE_SELECTOR, rotateNativeV1: ROTATE_NATIVE_SELECTOR }, layoutErrors: LAYOUT_ERRORS, baseFramesDigest: baseD, cases, tamper, equivalence, layoutRejections: rej };
writeFileSync(new URL('../../test/vectors/native/native-frames.json', import.meta.url), JSON.stringify(out, null, 1) + '\n');
console.log(`${cases.length} cases, ${tamper.length} tamper cases, ${rej.length} layout rejections`);
