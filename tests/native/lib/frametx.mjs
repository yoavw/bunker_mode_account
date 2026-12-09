// EIP-8141 frame transaction encoding, revision f1bcca1b (wire format cross-checked with the alloy-eip8141 fixtures used by the client):
//   0x06 || rlp([chain_id, (nonce_keys, EIP-8250, devnet-2 clients only), nonce, sender, frames, signatures, fees, blob_versioned_hashes])
//   frames = [[mode, flags, target, [execution, state], value, data], ...]   target = empty bytes for "null (sender)"
//   fees = [max_fee, max_priority_fee_per_gas]
// Frames authenticate the transaction: there is NO outer signature. Our account uses signatures = [] (the signature, when present, is in VERIFY data).
import { toRlp, toHex, keccak256, concat } from 'viem';
export const MODE = { DEFAULT: 0, VERIFY: 1, SENDER: 2 };
export const FLAG = { NONE: 0, EXECUTION: 1 << 1 | 0, PAYMENT: 1, EXECUTION_AND_PAYMENT: 3, ATOMIC_BATCH: 4 };
FLAG.EXECUTION = 2;
const num = (n) => { const b = BigInt(n); return b === 0n ? '0x' : toHex(b); };
export function frame({ mode, flags = 0, target = null, execution, state = 0n, value = 0n, data = '0x' }) {
  return [num(mode), num(flags), target ?? '0x', [num(execution), num(state)], num(value), data];
}
// nonceKeys: EIP-8250 keyed nonces as implemented by the devnet-2 clients: `[]` selects the account nonce; `null` keeps the pre-8250 wire format (field absent).
export function encodeFrameTx({ chainId, nonce, sender, frames, maxFee, maxPriorityFee, signatures = [], blobHashes = [], nonceKeys = [] }) {
  const payload = [num(chainId), ...(nonceKeys === null ? [] : [nonceKeys.map(num)]), num(nonce), sender, frames.map(frame), signatures, [num(maxFee), num(maxPriorityFee)], blobHashes];
  return concat(['0x06', toRlp(payload)]);
}
export const txHash = (raw) => keccak256(raw); // hash of the raw envelope (informational; the node's identifying hash may differ in later revisions)
