// Raw private key import: `0x` + 64 hex, or 64 hex, one value, surrounding whitespace ignored; anything else is refused (FORMATS.md section 1).
// The secret is returned as a Uint8Array the caller must `wipe`. Error messages never include the input.
import { hexToBytes } from 'viem';
import type { Address } from 'viem';
import { RecoveryError } from './errors.ts';
import { addressOfPrivateKey, isValidScalar, wipe } from './keystore.ts';

export class RawKeyError extends RecoveryError {}
export function importRawKey(text: string): { privateKey: Uint8Array; address: Address } {
  if (typeof text !== 'string' || text.length > 4096) throw new RawKeyError('bad-key', 'not a raw private key');
  const t = text.trim();
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(t)) throw new RawKeyError('bad-key', 'a raw private key is 64 hex digits, optionally prefixed with 0x');
  const bytes = hexToBytes(`0x${t.replace(/^0x/, '')}`);
  if (!isValidScalar(bytes)) { wipe(bytes); throw new RawKeyError('bad-key', 'not a valid secp256k1 private key'); }
  return { privateKey: bytes, address: addressOfPrivateKey(bytes) };
}
