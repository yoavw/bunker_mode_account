// EIP-8141 native extension, reference implementation (design: docs/native/EIP8141_DESIGN.md, pinned protocol revision f1bcca1b).
// Optional: imported only through '@bunker/core/native'. Pure functions: the EIP-712 FrameTransaction digest and the layout rules the account enforces in VERIFY.
// The on-chain implementation (contracts/src/native/NativeFrames.sol) must agree byte for byte on test/vectors/native/native-frames.json;
// an independent Python implementation (scripts/native/check_native_vectors.py) checks them too.
import { hashTypedData, keccak256, size, slice, stringToHex, type Hex } from 'viem';

export const FRAME_MODE = { DEFAULT: 0, VERIFY: 1, SENDER: 2 } as const;
export const FLAG_APPROVE_EXECUTION_AND_PAYMENT = 3;
export const FLAG_ATOMIC_BATCH = 4;

// Limits DERIVED in docs/native/NATIVE_FEASIBILITY.md ("Derivation of the limits"): worst-case model
//   V(f, B) = V0 + 9,072 f + 0.7 B + 4e-6 B^2   (execution gas of the VERIFY frame on the pinned client; coefficients = measured marginal costs rounded up)
// re-derived after the rotation frame lost its retire list (no per-entry term); see the derivation section for V0 and the admitted maxima.
export const MAX_APP_FRAMES = 4;
export const MAX_APP_DATA_BYTES = 4096;
export const SLOT_STATE_GAS = 64n * 1530n; // 97,920: PROTOCOL-DERIVED (EIP-8037 draft: 64 state bytes per new slot x 1,530 per byte); one client observed the same figure (NATIVE_FEASIBILITY.md F8), which corroborates but is not the basis
/** The dedicated rotation frame writes exactly one NEW slot (keys[next] 0 -> 1); keys[signer] 1 -> 2 is an overwrite. */
export const ROTATE_STATE_BOUND: bigint = SLOT_STATE_GAS;
export const ROTATE_EXEC_BOUND: bigint = 100_000n; // analytic worst case 55,900 x ~1.8 (docs/native/EIP8141_DESIGN.md §6.2)
/** rotateNativeV1(address signer, address next): selector + two words, exactly */
export const ROTATION_DATA_LENGTH = 4 + 64;

/** A frame's target as the protocol resolves it: null (omitted) means the transaction sender. The digest commits to the RESOLVED target, so both serialisations are the same authenticated transaction. */
export const resolveTarget = (target: Hex | null, sender: Hex): Hex => target ?? sender;

export interface FrameView {
  mode: number; flags: number;
  /** the RESOLVED target (an omitted target and an explicit target equal to the sender are intentionally the same) */
  target: Hex;
  execGasLimit: bigint; stateGasLimit: bigint; value: bigint;
  data: Hex;
}
export interface FrameTxView {
  chainId: bigint; sender: Hex; nonce: bigint; maxFee: bigint; maxPriorityFee: bigint;
  frames: FrameView[];
}

/** EIP-712 typed data of a native frame transaction (mirror of contracts/src/native/NativeFrames.sol + OpenZeppelin EIP712). Distinct from the ERC-4337
 *  domain ('ERC4337', verifyingContract = EntryPoint) in name, type and verifying contract. Chain id and sender (= the account) are in the domain. */
export const EIP712_NAME = 'BunkerModeFrameTransaction';
export const EIP712_VERSION = '1';
export const FRAME_EIP712_TYPES = {
  FrameTransaction: [
    { name: 'nonce', type: 'uint256' }, { name: 'maxFee', type: 'uint256' }, { name: 'maxPriorityFee', type: 'uint256' }, { name: 'frames', type: 'Frame[]' },
  ],
  Frame: [
    { name: 'mode', type: 'uint8' }, { name: 'flags', type: 'uint8' }, { name: 'target', type: 'address' },
    { name: 'execGasLimit', type: 'uint64' }, { name: 'stateGasLimit', type: 'uint64' }, { name: 'value', type: 'uint256' },
    { name: 'dataLength', type: 'uint256' }, { name: 'dataHash', type: 'bytes32' },
  ],
} as const;

/** The typed-data request a wallet is asked to sign (eth_signTypedData_v4), or whose hash is signed with personal_sign. Frame 0 (VERIFY) carries the
 *  signature in its data: only its selector (first 4 bytes) and its length are committed. */
export function frameTypedData(tx: FrameTxView) {
  return {
    domain: { name: EIP712_NAME, version: EIP712_VERSION, chainId: tx.chainId, verifyingContract: tx.sender },
    types: FRAME_EIP712_TYPES,
    primaryType: 'FrameTransaction' as const,
    message: {
      nonce: tx.nonce, maxFee: tx.maxFee, maxPriorityFee: tx.maxPriorityFee,
      frames: tx.frames.map((f, i) => ({
        mode: f.mode, flags: f.flags, target: f.target, execGasLimit: f.execGasLimit, stateGasLimit: f.stateGasLimit, value: f.value,
        dataLength: BigInt(size(f.data)), dataHash: keccak256(i === 0 ? slice(f.data, 0, Math.min(4, size(f.data))) : f.data),
      })),
    },
  };
}

/** The EIP-712 digest the account recovers the signer from (signature kind 'typed'); 'personal' signs the EIP-191 wrapping of it. */
export const framesDigest = (tx: FrameTxView): Hex => hashTypedData(frameTypedData(tx));

// ---- layout rules (mirror of NativeLayout.sol); returns null if acceptable, otherwise the first violated rule ----------------------------
export const VERIFY_NATIVE_SELECTOR: Hex = slice(keccak256(stringToHex('verifyNativeV1(bytes)')), 0, 4);
export const ROTATE_NATIVE_SELECTOR: Hex = slice(keccak256(stringToHex('rotateNativeV1(address,address)')), 0, 4);

/** Layout errors: the numeric code is shared with NativeLayout.sol (0 = acceptable). */
export const LAYOUT_ERRORS = [
  'ok', 'sender is not this account', 'fewer than two frames', 'too many frames', 'frame 0 is not VERIFY (no frame may precede it)',
  'frame 0 flags must be 3 (approve execution and payment)', 'frame 0 target is not this account', 'frame 0 carries value', 'frame 0 is not verifyNativeV1',
  'frame 1 is not SENDER', 'frame 1 flags must be 0 (no scope bits, no atomic batch)', 'frame 1 target is not this account', 'frame 1 carries value',
  'frame 1 is not a well-formed rotateNativeV1 call', 'reserved (was: retire list bound; the rotation frame has no list)', 'rotation frame execution gas limit below the analytic bound',
  'rotation frame state gas limit below the analytic bound', 'application frame mode not allowed', 'application frame flags not allowed',
  'application frame data exceeds the maximum', 'frame 0 state gas limit must be 0',
] as const;

export function checkNativeLayout(tx: FrameTxView, account: Hex): number {
  const f = tx.frames;
  const eq = (a: Hex, b: Hex) => a.toLowerCase() === b.toLowerCase();
  if (!eq(tx.sender, account)) return 1;
  if (f.length < 2) return 2;
  if (f.length > 2 + MAX_APP_FRAMES) return 3;
  const v = f[0]!, r = f[1]!;
  if (v.mode !== FRAME_MODE.VERIFY) return 4;
  if (v.flags !== FLAG_APPROVE_EXECUTION_AND_PAYMENT) return 5;
  if (!eq(v.target, account)) return 6;
  if (v.value !== 0n) return 7;
  if (v.stateGasLimit !== 0n) return 20;
  if (size(v.data) < 4 || slice(v.data, 0, 4) !== VERIFY_NATIVE_SELECTOR) return 8;
  if (r.mode !== FRAME_MODE.SENDER) return 9;
  if (r.flags !== 0) return 10;
  if (!eq(r.target, account)) return 11;
  if (r.value !== 0n) return 12;
  const len = size(r.data);
  if (len !== ROTATION_DATA_LENGTH || slice(r.data, 0, 4) !== ROTATE_NATIVE_SELECTOR) return 13;
  if (r.execGasLimit < ROTATE_EXEC_BOUND) return 15;
  if (r.stateGasLimit < ROTATE_STATE_BOUND) return 16;
  let appBytes = 0;
  for (let i = 2; i < f.length; i++) {
    const a = f[i]!;
    if (a.mode !== FRAME_MODE.SENDER && a.mode !== FRAME_MODE.DEFAULT) return 17;
    if ((a.flags & ~FLAG_ATOMIC_BATCH) !== 0) return 18;
    appBytes += size(a.data);
  }
  if (appBytes > MAX_APP_DATA_BYTES) return 19;
  return 0;
}
