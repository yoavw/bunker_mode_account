// Strict, allocation-bounded validators for untrusted hex / number / address input. Used by every parser.
import { getAddress, isHex } from 'viem';
import type { Address, Hex } from 'viem';
import { ParseError } from './errors.ts';

const HEX_RE = /^0x([0-9a-fA-F]{2})*$/;
/** `0x`-prefixed even-length hex (any length up to `maxBytes`). */
export function isHexBytes(v: unknown, maxBytes = Infinity): v is Hex {
  return typeof v === 'string' && v.length <= 2 + maxBytes * 2 && HEX_RE.test(v);
}
export function hexBytes(v: unknown, what: string, maxBytes: number, exactBytes?: number): Hex {
  if (!isHexBytes(v, maxBytes)) throw new ParseError('bad-hex', `${what} is not 0x-prefixed even-length hex of at most ${maxBytes} bytes`);
  if (exactBytes !== undefined && (v.length - 2) / 2 !== exactBytes) throw new ParseError('bad-length', `${what} must be exactly ${exactBytes} bytes`);
  return v;
}
/** An address: 40 hex digits; if it mixes upper and lower case letters it MUST carry a valid EIP-55 checksum. Returns the checksummed form. */
export function strictAddress(v: unknown, what: string): Address {
  if (typeof v !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(v)) throw new ParseError('bad-address', `${what} is not a 40-hex-digit 0x address`);
  const body = v.slice(2);
  const mixed = body !== body.toLowerCase() && body !== body.toUpperCase();
  const checksummed = getAddress(v);
  if (mixed && checksummed !== v) throw new ParseError('bad-checksum', `${what} has an invalid EIP-55 checksum`);
  return checksummed;
}
export const sameAddress = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
export const ZERO_ADDRESS: Address = '0x0000000000000000000000000000000000000000';
/** Decimal string, 0x-quantity, or a non-negative safe integer -> bigint in [0, max]. */
export function quantity(v: unknown, what: string, max: bigint): bigint {
  let n: bigint;
  if (typeof v === 'number') { if (!Number.isSafeInteger(v) || v < 0) throw new ParseError('bad-number', `${what} is not a non-negative safe integer`); n = BigInt(v); }
  else if (typeof v === 'string' && /^0x[0-9a-fA-F]{1,64}$/.test(v)) n = BigInt(v);
  else if (typeof v === 'string' && /^(0|[1-9][0-9]{0,77})$/.test(v)) n = BigInt(v);
  else throw new ParseError('bad-number', `${what} is not a decimal or 0x quantity`);
  if (n > max) throw new ParseError('bad-number', `${what} exceeds its maximum`);
  return n;
}
export const U128 = (1n << 128n) - 1n;
export const U256 = (1n << 256n) - 1n;
export { isHex };
