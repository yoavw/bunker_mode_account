// Account signature format (PROJECT_SPEC section 4): exactly 65 bytes r || s || v; v 27/28 = ECDSA over the userOpHash itself, v 31/32 = ECDSA over the EIP-191
// wrapping of the 32 raw hash bytes (recovered with v-4); low-s only; r, s non-zero. Recovery only: this module never signs.
import { hashMessage, hexToBigInt, hexToBytes, recoverAddress, size, slice, toHex, concat, pad, numberToHex } from 'viem';
import type { Address, Hex } from 'viem';
import { RecoveryError } from './errors.ts';
import { isHexBytes, sameAddress } from './hex.ts';

export const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
export const SECP256K1_HALF_N = SECP256K1_N >> 1n;
export type SignatureKind = 'typed' | 'personal';
export type SignatureProblem = 'not-hex' | 'length' | 'v' | 'zero-component' | 'high-s';
export interface ParsedSignature { kind: SignatureKind; r: Hex; s: Hex; v: number; recoveryV: 27 | 28 }

export function digestToRecover(userOpHash: Hex, kind: SignatureKind): Hex {
  if (!isHexBytes(userOpHash) || size(userOpHash) !== 32) throw new RecoveryError('bad-hash', 'userOpHash must be 32 bytes');
  return kind === 'typed' ? userOpHash : hashMessage({ raw: hexToBytes(userOpHash) });
}
/** Strict parse. Never throws on untrusted input. */
export function parseSignature(signature: unknown): { ok: true; value: ParsedSignature } | { ok: false; problem: SignatureProblem } {
  if (!isHexBytes(signature)) return { ok: false, problem: 'not-hex' };
  if (size(signature) !== 65) return { ok: false, problem: 'length' };
  const r = slice(signature, 0, 32), s = slice(signature, 32, 64), v = Number(hexToBigInt(slice(signature, 64, 65)));
  if (v !== 27 && v !== 28 && v !== 31 && v !== 32) return { ok: false, problem: 'v' };
  const rn = hexToBigInt(r), sn = hexToBigInt(s);
  if (rn === 0n || sn === 0n || rn >= SECP256K1_N) return { ok: false, problem: 'zero-component' };
  if (sn > SECP256K1_HALF_N) return { ok: false, problem: 'high-s' };
  return { ok: true, value: { kind: v > 30 ? 'personal' : 'typed', r, s, v, recoveryV: (v > 30 ? v - 4 : v) as 27 | 28 } };
}
/** The signer of a userOpHash as the account recovers it; null if the signature is not accepted by the account's format rules or does not recover. */
export async function recoverSigner(userOpHash: Hex, signature: Hex): Promise<Address | null> {
  const p = parseSignature(signature);
  if (!p.ok) return null;
  try { return await recoverAddress({ hash: digestToRecover(userOpHash, p.value.kind), signature: { r: p.value.r, s: p.value.s, yParity: p.value.recoveryV - 27 } }); } catch { return null; }
}

export class SignatureConversionError extends RecoveryError {}
export interface ConvertedSignature { signature: Hex; recovered: Address; normalizedHighS: boolean; providerV: number }
/**
 * Converts the result of a provider's EIP-191 message-signing call over the 32 raw bytes of `userOpHash` into the account format: v 27/28 or 0/1 becomes 31/32,
 * a high s is normalised (s' = n - s, parity flipped: the same key), and the recovered signer MUST equal `expected`. Anything that is not exactly 65 bytes
 * (an ERC-1271 / contract-account blob, an EIP-2098 compact signature) is refused. The caller still decides whether `expected` is active on chain.
 */
export async function fromPersonalSign(sig: unknown, userOpHash: Hex, expected: Address): Promise<ConvertedSignature> {
  if (!isHexBytes(sig)) throw new SignatureConversionError('not-hex', 'the provider result is not hex');
  if (size(sig) !== 65) throw new SignatureConversionError('not-65-bytes', `the provider returned ${size(sig)} bytes; only a plain 65-byte ECDSA signature is accepted (contract-account / ERC-1271 signatures are refused)`);
  const r = hexToBigInt(slice(sig, 0, 32)); let s = hexToBigInt(slice(sig, 32, 64)); const v = Number(hexToBigInt(slice(sig, 64, 65)));
  if (v !== 0 && v !== 1 && v !== 27 && v !== 28) throw new SignatureConversionError('bad-v', `unsupported v ${v} (expected 0, 1, 27 or 28)`);
  if (r === 0n || s === 0n || r >= SECP256K1_N || s >= SECP256K1_N) throw new SignatureConversionError('zero-component', 'r or s is zero or out of range');
  let parity = v >= 27 ? v - 27 : v;
  let normalizedHighS = false;
  if (s > SECP256K1_HALF_N) { s = SECP256K1_N - s; parity ^= 1; normalizedHighS = true; }
  const digest = digestToRecover(userOpHash, 'personal');
  let recovered: Address;
  try { recovered = await recoverAddress({ hash: digest, signature: { r: toHex(r, { size: 32 }), s: toHex(s, { size: 32 }), yParity: parity } }); }
  catch { throw new SignatureConversionError('unrecoverable', 'the signature does not recover to any address'); }
  if (!sameAddress(recovered, expected)) throw new SignatureConversionError('wrong-signer', `the signature recovers to ${recovered}, not to the expected authority ${expected}`);
  const signature = concat([pad(toHex(r), { size: 32 }), pad(toHex(s), { size: 32 }), numberToHex(31 + parity, { size: 1 })]);
  const back = await recoverSigner(userOpHash, signature);
  if (back === null || !sameAddress(back, expected)) throw new SignatureConversionError('self-check', 'internal check failed: the converted signature does not recover to the expected authority');
  return { signature, recovered, normalizedHighS, providerV: v };
}
