// Estimation can never carry a real signature. Enforcement, in layers (docs/OFFCHAIN_ARCHITECTURE.md §2; guards against ordinary
// implementation mistakes, NOT against malicious code in the same process):
//   1. no estimation function takes a Signer, a signature or a private key;
//   2. the only signing object in this module is an EPHEMERAL random key created per call, whose address is registered in a process-local set;
//   3. the remote estimation transport accepts only EstimationUserOp and re-checks that its signature recovers to a REGISTERED dummy address
//      (an allow-list: an unknown, imported or real signer cannot pass);
//   4. an import-graph test forbids this directory from importing signer.ts, journal.ts or signing.ts.
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import type { Address, Hex } from 'viem';
import { recoverSigner, signUserOpHash } from '@bunker/core';
import { asEstimation, fieldsOf, type EstimationUserOp, type OpFields } from '../types.ts';
import { opHash } from '../userop.ts';

const DUMMY_ADDRESSES = new Set<string>();
export class RealSignatureDisclosureError extends Error { constructor(m: string) { super(m); this.name = 'RealSignatureDisclosureError'; } }

export interface Dummy { address: Address }
/** A fresh throw-away key; returns the estimation op signed with it over the REAL digest (shape and size of a real signature, no authority). */
export async function buildEstimationOp(fields: Readonly<OpFields>, chainId: bigint | number, entryPoint?: Address): Promise<{ op: EstimationUserOp; dummy: Dummy }> {
  const pk: Hex = generatePrivateKey();
  const address = privateKeyToAddress(pk);
  DUMMY_ADDRESSES.add(address.toLowerCase());
  const f = fieldsOf(fields);
  const signature = await signUserOpHash(pk, opHash(f, chainId, entryPoint), 'personal');
  return { op: asEstimation(f, signature), dummy: { address } };
}

/** Throws unless the op's signature recovers to a dummy address created by buildEstimationOp in this process. */
export async function assertDummySignature(op: EstimationUserOp, chainId: bigint | number, entryPoint?: Address): Promise<void> {
  const who = await recoverSigner(opHash(op, chainId, entryPoint), op.signature);
  if (!who || !DUMMY_ADDRESSES.has(who.toLowerCase())) throw new RealSignatureDisclosureError('refusing to send an operation whose signature is not from an ephemeral estimation key');
}
export const isRegisteredDummy = (a: string): boolean => DUMMY_ADDRESSES.has(a.toLowerCase());
