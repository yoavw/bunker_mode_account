// Operation types. The type system makes the disclosure rule hard to break by accident (it is NOT an isolation boundary against malicious code
// in the same process, see docs/OFFCHAIN_ARCHITECTURE.md §8):
//   UnsignedUserOp   no signature field at all
//   EstimationUserOp carries a DUMMY signature from an ephemeral key; the only kind the remote estimation transport accepts
//   SignedUserOp     carries a real signature, produced only by signing.ts after the signer's result was verified
import type { Address, Hex } from 'viem';

export interface OpFields {
  sender: Address;
  nonce: bigint;
  /** present only for the operation that deploys the account */
  factory?: Address;
  factoryData?: Hex;
  callData: Hex;
  callGasLimit: bigint;
  verificationGasLimit: bigint;
  preVerificationGas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

declare const unsignedBrand: unique symbol;
declare const estimationBrand: unique symbol;
declare const signedBrand: unique symbol;

export type UnsignedUserOp = Readonly<OpFields> & { readonly [unsignedBrand]: true };
export type EstimationUserOp = Readonly<OpFields> & { readonly signature: Hex; readonly [estimationBrand]: true };
export type SignedUserOp = Readonly<OpFields> & { readonly signature: Hex; readonly [signedBrand]: true };

/** The only constructors; each is called from exactly one module. */
export const asUnsigned = (f: OpFields): UnsignedUserOp => Object.freeze({ ...f }) as unknown as UnsignedUserOp;
export const asEstimation = (f: OpFields, signature: Hex): EstimationUserOp => Object.freeze({ ...f, signature }) as unknown as EstimationUserOp;
export const asSigned = (f: OpFields, signature: Hex): SignedUserOp => Object.freeze({ ...f, signature }) as unknown as SignedUserOp;

export function fieldsOf(op: Readonly<OpFields>): OpFields {
  const { sender, nonce, factory, factoryData, callData, callGasLimit, verificationGasLimit, preVerificationGas, maxFeePerGas, maxPriorityFeePerGas } = op;
  return { sender, nonce, ...(factory ? { factory, factoryData } : {}), callData, callGasLimit, verificationGasLimit, preVerificationGas, maxFeePerGas, maxPriorityFeePerGas } as OpFields;
}
