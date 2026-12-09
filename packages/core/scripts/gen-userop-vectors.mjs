// Writes test/vectors/userop-hash.json: inputs are defined here, expected hashes come from the TS implementation.
// They are then CONFIRMED against the real EntryPoint v0.9.0 by contracts/test/UserOpHashVectors.t.sol
// (run `forge test --match-contract UserOpHashVectors`). Regenerate: npm run build && node scripts/gen-userop-vectors.mjs
import { writeFileSync } from 'node:fs';
import { getUserOpHash, packAccountGasLimits, packGasFees, ENTRYPOINT_V09, PAYMASTER_SIG_MAGIC } from '../dist/src/index.js';

const bytes = (n, f = (i) => (i * 7 + 3) & 0xff) => '0x' + Array.from({ length: n }, (_, i) => f(i).toString(16).padStart(2, '0')).join('');
const base = { sender: '0x1111111111111111111111111111111111111111', nonce: 5n, initCode: '0x', callData: '0x', accountGasLimits: packAccountGasLimits(100_000n, 200_000n), preVerificationGas: 50_000n, gasFees: packGasFees(1_000_000_000n, 30_000_000_000n), paymasterAndData: '0x' };
const pm = '0x' + '22'.repeat(20) + '00000000000000000000000000000064'.slice(0, 32) + '00000000000000000000000000000032'.slice(0, 32); // paymaster(20) | validationGas(16) | postOpGas(16) = 52 bytes
const pmSig = (n) => bytes(n, (i) => 0xa0 + (i & 0x0f)).slice(2);
const lenHex = (n) => n.toString(16).padStart(4, '0');
const cases = [
  { name: 'minimal, chain 1', chainId: 1, op: { ...base } },
  { name: 'chain 11155111, other nonce', chainId: 11155111, op: { ...base, nonce: 2n ** 64n + 1n } },
  { name: 'chain 31337, callData 100 bytes', chainId: 31337, op: { ...base, callData: bytes(100) } },
  { name: 'initCode (factory + data), callData 1 KiB', chainId: 1, op: { ...base, initCode: '0x' + '33'.repeat(20) + 'deadbeef', callData: bytes(1024) } },
  { name: 'paymaster without signature', chainId: 1, op: { ...base, paymasterAndData: pm + 'cafebabe' } },
  { name: 'paymaster WITH signature suffix (signature excluded from hash)', chainId: 1, op: { ...base, paymasterAndData: pm + 'cafebabe' + pmSig(65) + lenHex(65) + PAYMASTER_SIG_MAGIC.slice(2) } },
  { name: 'paymaster with empty signature + magic', chainId: 1, op: { ...base, paymasterAndData: pm + lenHex(0) + PAYMASTER_SIG_MAGIC.slice(2) } },
  { name: 'paymasterAndData ends with magic but too short for a suffix (hashed as-is)', chainId: 1, op: { ...base, paymasterAndData: '0x' + '44'.repeat(10) + PAYMASTER_SIG_MAGIC.slice(2) } },
  { name: 'EIP-7702 initCode marker only', chainId: 1, op: { ...base, initCode: '0x7702' }, eip7702Delegate: '0x5555555555555555555555555555555555555555' },
  { name: 'EIP-7702 initCode marker + init data', chainId: 1, op: { ...base, initCode: '0x7702' + '00'.repeat(18) + 'c0ffee00', callData: bytes(10) }, eip7702Delegate: '0x5555555555555555555555555555555555555555' },
  { name: 'max gas fields', chainId: 1, op: { ...base, nonce: 2n ** 256n - 1n, preVerificationGas: 2n ** 256n - 1n, accountGasLimits: packAccountGasLimits(2n ** 128n - 1n, 2n ** 128n - 1n), gasFees: packGasFees(2n ** 128n - 1n, 2n ** 128n - 1n) } },
];
const out = { entryPoint: ENTRYPOINT_V09, note: 'expected hashes computed by packages/core; confirmed against the real EntryPoint v0.9.0 by contracts/test/UserOpHashVectors.t.sol', cases: cases.map((c) => ({
  name: c.name, chainId: c.chainId, eip7702Delegate: c.eip7702Delegate ?? '0x0000000000000000000000000000000000000000',
  userOp: Object.fromEntries(Object.entries(c.op).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v])),
  userOpHash: getUserOpHash({ userOp: c.op, chainId: c.chainId, entryPoint: ENTRYPOINT_V09, eip7702Delegate: c.eip7702Delegate }),
})) };
writeFileSync(new URL('../test/vectors/userop-hash.json', import.meta.url), JSON.stringify(out, null, 1) + '\n');
console.log(`wrote ${out.cases.length} vectors`);
