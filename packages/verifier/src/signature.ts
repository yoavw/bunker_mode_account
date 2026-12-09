// Signature analysis kept separate for the four values users must not conflate: the canonical userOpHash, the message handed to personal_sign,
// the resulting EIP-191 digest, and the recovered signer.
import { concat, hashMessage, hexToBigInt, hexToBytes, recoverAddress, size, slice, toHex } from 'viem';
import type { Address, Hex } from 'viem';

const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
export interface SignatureAnalysis {
  wellFormed: boolean;
  problem?: string;
  type?: 'typed (v 27/28: ECDSA over the userOpHash itself)' | 'personal (v 31/32: ECDSA over the EIP-191 wrapping of the 32 hash bytes)';
  /** what a device is handed for personal_sign: the 32 raw bytes of the userOpHash (NOT the operation) */
  personalSignMessage: Hex;
  /** keccak256("\x19Ethereum Signed Message:\n32" || userOpHash) */
  eip191Digest: Hex;
  digestSigned?: Hex;
  recovered?: Address;
}
export async function analyseSignature(userOpHash: Hex, signature: Hex | undefined): Promise<SignatureAnalysis> {
  const eip191Digest = hashMessage({ raw: hexToBytes(userOpHash) });
  const base = { personalSignMessage: userOpHash, eip191Digest };
  if (!signature || signature === '0x') return { ...base, wellFormed: false, problem: 'no signature present' };
  if (size(signature) !== 65) return { ...base, wellFormed: false, problem: `signature is ${size(signature)} bytes; the account accepts exactly 65` };
  const r = hexToBigInt(slice(signature, 0, 32)), s = hexToBigInt(slice(signature, 32, 64)), v = Number(hexToBigInt(slice(signature, 64, 65)));
  if (![27, 28, 31, 32].includes(v)) return { ...base, wellFormed: false, problem: `v = ${v}; the account accepts 27, 28, 31 or 32` };
  if (r === 0n || s === 0n || r >= N) return { ...base, wellFormed: false, problem: 'r or s is zero or out of range' };
  if (s > N >> 1n) return { ...base, wellFormed: false, problem: 's is in the upper half of the curve order (the account only accepts low-s)' };
  const personal = v > 30;
  const digest = personal ? eip191Digest : userOpHash;
  let recovered: Address | undefined;
  try { recovered = await recoverAddress({ hash: digest, signature: { r: toHex(r, { size: 32 }), s: toHex(s, { size: 32 }), yParity: (personal ? v - 4 : v) - 27 } }); } catch { /* unrecoverable */ }
  return { ...base, wellFormed: true, type: personal ? 'personal (v 31/32: ECDSA over the EIP-191 wrapping of the 32 hash bytes)' : 'typed (v 27/28: ECDSA over the userOpHash itself)', digestSigned: digest, recovered };
}
export { concat };
