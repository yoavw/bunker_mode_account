// EntryPoint v0.9 `userOpHash` (EIP-712, domain ERC4337/1) re-implemented from PROJECT_SPEC section 4 and the EntryPoint v0.9.0 source, plus a strict parser
// for UserOperation JSON in the packed and unpacked (bundler) forms. Independent of @bunker/core and @bunker/verifier (they are test oracles only).
import { concat, encodeAbiParameters, hexToBigInt, keccak256, pad, size, slice, stringToHex, toHex } from 'viem';
import type { Address, Hex } from 'viem';
import { ParseError, RecoveryError } from './errors.ts';
import { hexBytes, isHexBytes, quantity, strictAddress, U128, U256 } from './hex.ts';

export const ENTRYPOINT_V09: Address = '0x433709009B8330FDa32311DF1C2AFA402eD8D009';
export const PAYMASTER_SIG_MAGIC: Hex = '0x22e325a297439656';
const PACKED_USEROP_TYPE = 'PackedUserOperation(address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData)';
export const PACKED_USEROP_TYPEHASH: Hex = keccak256(stringToHex(PACKED_USEROP_TYPE));
const DOMAIN_TYPEHASH: Hex = keccak256(stringToHex('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'));

export interface PackedUserOperation {
  sender: Address; nonce: bigint; initCode: Hex; callData: Hex;
  accountGasLimits: Hex; preVerificationGas: bigint; gasFees: Hex; paymasterAndData: Hex; signature: Hex;
}

/** Length of a trailing paymaster signature (0 if none). Mirrors the EntryPoint: an invalid declared length is an error, not "no signature". */
export function paymasterSignatureLength(pmd: Hex): number {
  const len = size(pmd);
  if (len < 62 || slice(pmd, len - 8, len).toLowerCase() !== PAYMASTER_SIG_MAGIC) return 0;
  const sigLen = Number(hexToBigInt(slice(pmd, len - 10, len - 8)));
  if (sigLen > len - 62) throw new RecoveryError('bad-paymaster-signature', `invalid paymaster signature length ${sigLen} for ${len} bytes of paymasterAndData`);
  return sigLen;
}
/** The user signs paymasterAndData WITHOUT a trailing paymaster signature (its 8-byte magic stays); an empty signature is hashed as the whole field. */
export function paymasterSignedPart(pmd: Hex): Hex {
  const sigLen = paymasterSignatureLength(pmd);
  if (sigLen === 0) return pmd;
  return concat([slice(pmd, 0, size(pmd) - (sigLen + 10)), PAYMASTER_SIG_MAGIC]);
}
/** EIP-7702 initCode marker: the first 20 bytes are 0x7702 followed by zeros (a shorter initCode is right-padded). */
export function isEip7702InitCode(initCode: Hex): boolean {
  if (size(initCode) < 2) return false;
  return pad(size(initCode) >= 20 ? slice(initCode, 0, 20) : initCode, { size: 20, dir: 'right' }).toLowerCase() === `0x7702${'00'.repeat(18)}`;
}
/** The delegate address of an EIP-7702 delegated account from its code (`0xef0100 || address`), else undefined. */
export function eip7702DelegateOfCode(code: Hex): Address | undefined {
  return size(code) === 23 && code.toLowerCase().startsWith('0xef0100') ? (`0x${code.slice(8)}` as Address) : undefined;
}
/** `eip7702Delegate` (from the sender's code on chain) is required when initCode is the 0x7702 marker, as the EntryPoint reads it from state. */
export function initCodeHash(initCode: Hex, eip7702Delegate?: Address): Hex {
  if (!isEip7702InitCode(initCode)) return keccak256(initCode);
  if (!eip7702Delegate) throw new RecoveryError('eip7702-delegate-required', 'initCode is the EIP-7702 marker: the delegate address from the sender code is required to hash it');
  return size(initCode) <= 20 ? keccak256(eip7702Delegate) : keccak256(concat([eip7702Delegate, slice(initCode, 20)]));
}
export function domainSeparator(chainId: bigint | number, entryPoint: Address = ENTRYPOINT_V09): Hex {
  return keccak256(encodeAbiParameters(
    [{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }],
    [DOMAIN_TYPEHASH, keccak256(stringToHex('ERC4337')), keccak256(stringToHex('1')), BigInt(chainId), entryPoint]));
}
type HashInput = Omit<PackedUserOperation, 'signature'> & { signature?: Hex };
export function structHash(op: HashInput, eip7702Delegate?: Address): Hex {
  return keccak256(encodeAbiParameters(
    [{ type: 'bytes32' }, { type: 'address' }, { type: 'uint256' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'bytes32' }, { type: 'bytes32' }],
    [PACKED_USEROP_TYPEHASH, op.sender, op.nonce, initCodeHash(op.initCode, eip7702Delegate), keccak256(op.callData), op.accountGasLimits, op.preVerificationGas, op.gasFees, keccak256(paymasterSignedPart(op.paymasterAndData))]));
}
/** EntryPoint v0.9 `getUserOpHash`. The signature field is not part of it. */
export function userOpHash(p: { userOp: HashInput; chainId: bigint | number; entryPoint?: Address; eip7702Delegate?: Address }): Hex {
  return keccak256(concat(['0x1901', domainSeparator(p.chainId, p.entryPoint ?? ENTRYPOINT_V09), structHash(p.userOp, p.eip7702Delegate)]));
}

// ---- strict JSON parsing --------------------------------------------------------------------------------------------------------
export const USEROP_LIMITS = { maxJsonChars: 512 * 1024, maxCallDataBytes: 128 * 1024, maxInitCodeBytes: 64 * 1024, maxPaymasterBytes: 16 * 1024, maxSignatureBytes: 4 * 1024 } as const;
const pack128 = (hi: bigint, lo: bigint): Hex => pad(toHex((hi << 128n) | lo), { size: 32 });
const PACKED_KEYS = ['sender', 'nonce', 'initCode', 'callData', 'accountGasLimits', 'preVerificationGas', 'gasFees', 'paymasterAndData', 'signature'];
const UNPACKED_KEYS = ['sender', 'nonce', 'factory', 'factoryData', 'callData', 'callGasLimit', 'verificationGasLimit', 'preVerificationGas', 'maxFeePerGas', 'maxPriorityFeePerGas',
  'paymaster', 'paymasterVerificationGasLimit', 'paymasterPostOpGasLimit', 'paymasterData', 'paymasterSignature', 'signature'];
/** fields of bundler responses that are not part of the hash and are ignored (never used for any decision) */
const IGNORED = new Set(['eip7702Auth', 'eip7702auth']);

/**
 * Parses a UserOperation JSON (string or already-parsed object) in the packed form (accountGasLimits/gasFees/paymasterAndData) or the unpacked bundler form
 * (callGasLimit, ..., factory/factoryData, paymaster*). Unknown fields, a mix of both forms, malformed hex and oversize fields are refused.
 * Unpacked paymaster fields are re-packed as paymaster || pmVerificationGas(16) || pmPostOpGas(16) || paymasterData [|| paymasterSignature || len(2) || magic].
 */
export function parseUserOperation(input: unknown): PackedUserOperation {
  let j: unknown = input;
  if (typeof j === 'string') {
    if (j.length > USEROP_LIMITS.maxJsonChars) throw new ParseError('too-large', 'user operation JSON is too large');
    try { j = JSON.parse(j); } catch { throw new ParseError('bad-json', 'not valid JSON'); }
  }
  if (typeof j !== 'object' || j === null || Array.isArray(j)) throw new ParseError('bad-shape', 'a user operation must be a JSON object');
  const o = j as Record<string, unknown>;
  const has = (k: string) => Object.hasOwn(o, k) && o[k] !== undefined && o[k] !== null;
  const packed = has('accountGasLimits');
  if (packed && (has('callGasLimit') || has('verificationGasLimit') || has('maxFeePerGas') || has('factory') || has('paymaster'))) throw new ParseError('mixed-forms', 'packed and unpacked fields are mixed');
  const allowed = new Set([...(packed ? PACKED_KEYS : UNPACKED_KEYS), ...IGNORED]);
  for (const k of Object.keys(o)) if (!allowed.has(k)) throw new ParseError('unknown-field', `unknown user operation field "${k.slice(0, 40)}"`);
  const req = (k: string) => { if (!has(k)) throw new ParseError('missing-field', `missing field ${k}`); return o[k]; };
  const L = USEROP_LIMITS;
  const common = {
    sender: strictAddress(req('sender'), 'sender'), nonce: quantity(req('nonce'), 'nonce', U256),
    callData: hexBytes(req('callData'), 'callData', L.maxCallDataBytes), preVerificationGas: quantity(req('preVerificationGas'), 'preVerificationGas', U256),
    signature: has('signature') ? hexBytes(o.signature, 'signature', L.maxSignatureBytes) : ('0x' as Hex),
  };
  if (packed) {
    return { ...common, initCode: has('initCode') ? hexBytes(o.initCode, 'initCode', L.maxInitCodeBytes) : '0x',
      accountGasLimits: hexBytes(o.accountGasLimits, 'accountGasLimits', 32, 32), gasFees: hexBytes(req('gasFees'), 'gasFees', 32, 32),
      paymasterAndData: has('paymasterAndData') ? hexBytes(o.paymasterAndData, 'paymasterAndData', L.maxPaymasterBytes) : '0x' };
  }
  // unpacked
  let initCode: Hex = '0x';
  if (has('factory')) {
    const f = o.factory;
    // the EIP-7702 marker may be given as the 2-byte value 0x7702 (bundler convention); otherwise a normal 20-byte factory address
    const factory: Hex = f === '0x7702' ? '0x7702' : strictAddress(f, 'factory');
    initCode = concat([factory.toLowerCase() as Hex, has('factoryData') ? hexBytes(o.factoryData, 'factoryData', L.maxInitCodeBytes) : '0x']);
  } else if (has('factoryData')) throw new ParseError('bad-shape', 'factoryData without factory');
  let paymasterAndData: Hex = '0x';
  if (has('paymaster')) {
    const pm = strictAddress(o.paymaster, 'paymaster');
    const sigPart = has('paymasterSignature') ? hexBytes(o.paymasterSignature, 'paymasterSignature', L.maxPaymasterBytes) : null;
    const data = has('paymasterData') ? hexBytes(o.paymasterData, 'paymasterData', L.maxPaymasterBytes) : '0x';
    paymasterAndData = concat([pm.toLowerCase() as Hex, pad(toHex(quantity(has('paymasterVerificationGasLimit') ? o.paymasterVerificationGasLimit : 0, 'paymasterVerificationGasLimit', U128)), { size: 16 }),
      pad(toHex(quantity(has('paymasterPostOpGasLimit') ? o.paymasterPostOpGasLimit : 0, 'paymasterPostOpGasLimit', U128)), { size: 16 }), data,
      ...(sigPart === null ? [] : [sigPart, pad(toHex(size(sigPart)), { size: 2 }), PAYMASTER_SIG_MAGIC])]);
    if (size(paymasterAndData) > L.maxPaymasterBytes) throw new ParseError('too-large', 'paymasterAndData is too large');
  } else if (has('paymasterData') || has('paymasterSignature') || has('paymasterVerificationGasLimit') || has('paymasterPostOpGasLimit')) throw new ParseError('bad-shape', 'paymaster fields without paymaster');
  return { ...common, initCode,
    accountGasLimits: pack128(quantity(req('verificationGasLimit'), 'verificationGasLimit', U128), quantity(req('callGasLimit'), 'callGasLimit', U128)),
    gasFees: pack128(quantity(req('maxPriorityFeePerGas'), 'maxPriorityFeePerGas', U128), quantity(req('maxFeePerGas'), 'maxFeePerGas', U128)), paymasterAndData };
}
export { isHexBytes };
