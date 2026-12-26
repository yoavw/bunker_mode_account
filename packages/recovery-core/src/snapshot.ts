// The snapshot manager (R4b, priority change after the physical test on a NON-ARCHIVE node). A consistent block snapshot is held only for a GROUP of related state reads; it never has to survive a
// user-interaction stage. Every independent operation that needs current state acquires a FRESH snapshot (`withSnapshot`). When the node no longer serves the state of the snapshot block ("historical
// state is not available": a pruned/non-archive node keeps roughly the newest 128 blocks), the snapshot is DISCARDED and the group is retried on a fresh block, a bounded number of times, never by silently
// falling back to unrelated "latest" reads. If it still fails, the error is `historical-state-unavailable` (distinct from an unknown/incompatible implementation) and carries the RAW RPC error text.
// Only read-only calls happen here. No archive RPC is required. (EIP-1898 block-hash queries are not used: they are not uniformly supported by nodes, and a fresh number-based block works everywhere.)
import type { Hex } from 'viem';
import { RecoveryError } from './errors.ts';
import type { ChainReader } from './rpc.ts';

/** what nodes say when the state of an old block is gone (geth: "historical state ... is not available", "missing trie node"; erigon/nethermind variants) */
const STATE_UNAVAILABLE_RE = /historical state|state (is )?not available|state .{0,40}(pruned|unavailable)|missing trie node|(no|unknown) state (for|at) block|state at block .{0,40}not (found|available)|block state.{0,20}not available/i;
export const isStateUnavailableMessage = (m: string): boolean => STATE_UNAVAILABLE_RE.test(m);
/** true for an Error/RpcError (or a per-call `{ error }` outcome) whose message says that the state of the requested block is not available */
const rawOf = (e: unknown): string => (typeof e === 'string' ? e : e instanceof Error ? e.message : typeof e === 'object' && e !== null && 'message' in e ? String((e as { message: unknown }).message) : String(e));
export function isStateUnavailable(e: unknown): boolean {
  if (e instanceof HistoricalStateUnavailable || e instanceof SnapshotRetry) return true;
  const m = typeof e === 'string' ? e : e instanceof Error ? e.message : typeof e === 'object' && e !== null && 'message' in e ? String((e as { message: unknown }).message) : '';
  return m !== '' && STATE_UNAVAILABLE_RE.test(m);
}
/** thrown inside a snapshot group to discard the snapshot and retry on a fresh block (a state-unavailable answer, or a block that was reorganized away) */
export class SnapshotRetry extends Error { constructor(readonly why: string, readonly raw: string) { super(why); this.name = 'SnapshotRetry'; } }
/** the final failure after the bounded retries: the node does not serve recent state either, or keeps changing. `raw` is the node's own text (diagnostics). */
export class HistoricalStateUnavailable extends RecoveryError {
  constructor(readonly raw: string, readonly attempts: number) { super('historical-state-unavailable', `the node could not serve the state of a recent block after ${attempts} fresh attempt(s) (historical state unavailable on this node; this is NOT an unknown or incompatible account implementation). Node answer: ${raw.slice(0, 300)}`); }
}
/** inside a group: turns a state-unavailable per-call outcome into a retry of the whole group */
export function throwIfStateUnavailable(results: readonly ({ ok: true } | { ok: false; error: { message: string } })[]): void {
  for (const r of results) if (!r.ok && isStateUnavailableMessage(r.error.message)) throw new SnapshotRetry('state unavailable', r.error.message);
}
export interface Snapshot { number: bigint; hash: Hex }
export interface SnapshotRun<T> { value: T; snapshot: Snapshot; attempts: number; /** snapshots that were discarded and why (diagnostics) */ discarded: { block: bigint; why: string; raw: string }[] }
export interface SnapshotOptions { tag?: 'latest' | 'safe' | 'finalized'; attempts?: number; /** re-read the snapshot block's hash after the group: a changed hash (reorganization) discards the snapshot (default true) */ recheckCanonical?: boolean }

/**
 * Runs `fn` against a FRESH snapshot (the newest block unless `tag` says otherwise). `fn` must make all its state reads at `snapshot.number`. A state-unavailable error, a `SnapshotRetry` or a reorganization
 * of the snapshot block discards the snapshot and re-runs `fn` on a new fresh block (at most `attempts`, default 4). Any other error propagates unchanged.
 */
export async function withSnapshot<T>(reader: ChainReader, fn: (s: Snapshot) => Promise<T>, o: SnapshotOptions = {}): Promise<SnapshotRun<T>> {
  const attempts = Math.max(1, o.attempts ?? 4); const discarded: SnapshotRun<T>['discarded'] = []; let last = '';
  for (let a = 1; a <= attempts; a++) {
    const b = await reader.getBlock(o.tag ?? 'latest'); const snapshot: Snapshot = { number: b.number, hash: b.hash };
    try {
      const value = await fn(snapshot);
      if (o.recheckCanonical !== false) {
        const again = await reader.getBlock(snapshot.number);
        if (again.hash.toLowerCase() !== snapshot.hash.toLowerCase()) throw new SnapshotRetry('the snapshot block was reorganized away', `block ${snapshot.number} changed hash`);
      }
      return { value, snapshot, attempts: a, discarded };
    } catch (e) {
      if (e instanceof SnapshotRetry) { discarded.push({ block: snapshot.number, why: e.why, raw: e.raw }); last = e.raw; continue; }
      if (isStateUnavailable(e)) { const raw = rawOf(e); discarded.push({ block: snapshot.number, why: 'state unavailable', raw }); last = raw; continue; }
      throw e;
    }
  }
  throw new HistoricalStateUnavailable(last, attempts);
}
/** `classifyImplementation` reports a failed read as `unreadable` instead of throwing: inside a group a state-unavailable reason must discard the snapshot, not be read as "unknown implementation" */
export function retryIfImplementationStateUnavailable(r: { classification: string; reasons: readonly string[] }): void {
  if (r.classification === 'unreadable') { const bad = r.reasons.find((x) => isStateUnavailableMessage(x)); if (bad) throw new SnapshotRetry('state unavailable', bad); }
}
