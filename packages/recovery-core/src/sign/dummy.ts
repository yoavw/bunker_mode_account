// The DUMMY signature helper: the ONLY code in this package that signs without a user-selected authority (R2_SPEC section 5, R0 section 9).
// A gas/fee estimate by a bundler needs an operation whose signature has the SHAPE of a real one. This module creates a fresh EPHEMERAL key per call, keeps it only inside the call,
// registers its ADDRESS in a process-local allow-list and signs the real digest with it: the signature recovers to an address that is not (and cannot be) an authority of any account.
// The estimation transport (plan/bundler.ts) re-checks that every signature it is about to send recovers to a REGISTERED dummy address, so a real signature cannot be sent for estimation
// even by a coding mistake. (Defense in depth against mistakes, not against malicious code in the same process.)
import { hashMessage, hexToBytes, concat, numberToHex, pad } from 'viem';
import { generatePrivateKey, privateKeyToAddress, sign } from 'viem/accounts';
import type { Address, Hex } from 'viem';
import { RecoveryError } from '../errors.ts';
import { recoverSigner } from '../signature.ts';

const DUMMY_ADDRESSES = new Set<string>();
export class RealSignatureDisclosureError extends RecoveryError { constructor(message: string) { super('real-signature-disclosure', message); } }

/** An account-format (v = 31/32) signature of the REAL userOpHash by a throw-away key; returns the address of that key (registered as a dummy). */
export async function dummySignature(userOpHash: Hex): Promise<{ signature: Hex; address: Address }> {
  const pk = generatePrivateKey(); const address = privateKeyToAddress(pk);
  DUMMY_ADDRESSES.add(address.toLowerCase());
  const s = await sign({ hash: hashMessage({ raw: hexToBytes(userOpHash) }), privateKey: pk });
  return { signature: concat([pad(s.r, { size: 32 }), pad(s.s, { size: 32 }), numberToHex(31 + (s.yParity ?? 0), { size: 1 })]), address };
}
export const isRegisteredDummy = (a: string): boolean => DUMMY_ADDRESSES.has(a.toLowerCase());
/** throws unless the signature recovers (over `userOpHash`) to a dummy address created by `dummySignature` in this process */
export async function assertDummySignature(userOpHash: Hex, signature: Hex): Promise<void> {
  const who = await recoverSigner(userOpHash, signature);
  if (!who || !isRegisteredDummy(who)) throw new RealSignatureDisclosureError('refusing to send an operation whose signature is not from an ephemeral estimation key');
}
