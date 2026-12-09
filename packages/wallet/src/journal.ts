// Append-only journal behind a small Store interface (decision U2, docs/OFFCHAIN_ARCHITECTURE.md §3 and §8).
//
// WHAT THE INTEGRITY FEATURES ACTUALLY GIVE (and what they do not):
//   * every entry carries seq, the previous entry's hash and its own SHA-256; a half-written last line (crash during a write) is detected and
//     discarded; an accidental modification, deletion or reordering in the MIDDLE of the file is detected and refuses to open.
//   * the chain is NOT anchored anywhere. Anyone who can replace the whole file can recompute every hash, roll the journal back to an earlier
//     state or delete it. It is NOT protection against malicious modification, replacement or rollback.
//   * the journal holds no private keys, but pending signatures and signed operations are security-sensitive (a signature can expose the
//     public key of a still-active authority, and a signed operation authorises effects that have not happened yet). The file store creates the
//     directory 0700 and the file 0600; never put the journal in telemetry, ordinary logs, crash reports or cloud synchronisation.
// Concurrency (Node): the file store takes an exclusive lock file (O_EXCL with the owner's pid; a lock whose process is gone is taken over). This
// coordinates instances on ONE machine sharing the store; it says nothing about wallets on other machines.
//
// PLATFORM-FREE: this module imports nothing from node:*. The Node file backend is journal-file.ts (exported from `@bunker/wallet/node`), the browser
// backend is journal-idb.ts. All backends implement the same ASYNC append: `await append()` resolves only after the entry is durable according to the
// backend's declared durability (`Store.durability`); reads are synchronous from an in-memory mirror that `refresh()` re-synchronises with the backing store.
import { sha256, toBytes } from 'viem';

export interface JournalEntry { seq: number; prev: string; ts: number; type: string; data: unknown; hash: string }
/** 'fsync': written and fsynced. 'strict': the browser was asked for and confirmed strict durability. 'default': the browser's default (may be lazily flushed). 'memory': not durable at all (tests). */
export type Durability = 'fsync' | 'strict' | 'default' | 'memory';
export interface AppendOptions {
  /**
   * Compare-and-append: the number of entries the caller's decision was based on. If the store holds a different number of entries (another context appended
   * in between) the append fails with JournalConflict and nothing is written. Security-critical decisions (a new signing intent, a reservation) pass it.
   */
  expectedLength?: number;
}
export interface Store {
  /** the durability of the store as most recently confirmed: for the browser backend, of the latest write transaction (each write is checked, not only an initial probe) */
  readonly durability: Durability;
  append(type: string, data: unknown, opts?: AppendOptions): Promise<JournalEntry>;
  /**
   * The durability THIS PARTICULAR write (the entry object `append` returned) was committed with, captured inside the write itself and never re-read from mutable store state.
   * Anything that gates a disclosure (a signature, an outer transaction) must judge the write by this value, not by `Store.durability`, which a concurrent write may have changed.
   * `undefined` for an entry this store instance did not write.
   */
  durabilityOf(entry: JournalEntry): Durability | undefined;
  /** import entries produced elsewhere, VERBATIM (hashes preserved). They must continue the current chain exactly. */
  appendEntries(entries: readonly JournalEntry[], opts?: AppendOptions): Promise<void>;
  /** the in-memory mirror (synchronous). It can be stale in a multi-context store until `refresh()`. */
  readAll(): JournalEntry[];
  /** re-read what other contexts appended; verifies the chain continues; throws JournalCorrupt if history changed */
  refresh(): Promise<void>;
  close(): void;
}
export class JournalCorrupt extends Error {}
export class JournalLocked extends Error {}
/** The store changed between the caller's read and its append (compare-and-append failed): nothing was written. Re-read and decide again. */
export class JournalConflict extends Error { constructor(readonly expected: number, readonly actual: number) { super(`the journal changed since it was read (expected ${expected} entries, found ${actual}): another context wrote; nothing was appended`); this.name = 'JournalConflict'; } }
/** A write could not be made durable. `kind`: quota (storage full), aborted (transaction aborted), unavailable (no storage), other: nothing may be assumed written. 'committed_unverified': the transaction COMMITTED but the store could not re-verify itself afterwards (the entry exists; the store refuses further use until reopened): never treat it as "definitely not written". */
export class JournalWriteError extends Error { constructor(message: string, readonly kind: 'quota' | 'aborted' | 'unavailable' | 'other' | 'committed_unverified') { super(message); this.name = 'JournalWriteError'; } }
/** The journal database that this wallet was initialised with does not exist (deleted, never created in this profile, or storage cleared). An empty journal is NOT evidence that no key ever signed. */
export class JournalMissing extends Error { constructor(m = 'the journal database does not exist') { super(m); this.name = 'JournalMissing'; } }
/** The journal exists but is not the one this wallet is bound to (a different journal identity, a different wallet, or a replaced database). */
export class JournalIdentityMismatch extends Error { constructor(m: string) { super(m); this.name = 'JournalIdentityMismatch'; } }
/** The journal is SHORTER than, or disagrees with, what this installation has previously seen of it (truncated, emptied, rolled back or replaced). */
export class JournalRollback extends Error { constructor(m: string) { super(m); this.name = 'JournalRollback'; } }
/** The journal database already exists where a NEW journal was to be created. */
export class JournalExists extends Error { constructor(m = 'a journal database already exists: it is not replaced') { super(m); this.name = 'JournalExists'; } }
/**
 * Independent record of the furthest head this installation has seen (kept OUTSIDE the journal database, e.g. next to the wallet configuration). It only ever advances.
 * A journal that is shorter than the witness, or whose entry at witness.length-1 has another hash, has been truncated, rolled back or replaced.
 * It cannot detect the loss of the witness together with the journal (all extension storage gone), a coordinated rollback of both, or another installation's history.
 */
export interface HeadWitness { load(): Promise<{ length: number; lastHash: string } | undefined>; /** atomically: store `head` only if it is longer than the stored one */ advance(head: { length: number; lastHash: string }): Promise<void> }
/** An import that would rewrite history. */
export class JournalDivergence extends Error { constructor(readonly at: number) { super(`the imported journal and the current journal DIVERGE at entry ${at}: importing would discard history, so nothing was changed`); this.name = 'JournalDivergence'; } }

export const GENESIS = '0'.repeat(64);
/** BigInt-safe canonical JSON: bigints become {"$bigint":"…"}; keys are sorted. */
export function canonical(v: unknown): string {
  const norm = (x: unknown): unknown => {
    if (typeof x === 'bigint') return { $bigint: x.toString() };
    if (Array.isArray(x)) return x.map(norm);
    if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x as Record<string, unknown>).filter(([, y]) => y !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, y]) => [k, norm(y)]));
    return x;
  };
  return JSON.stringify(norm(v));
}
export function revive(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(revive);
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (Object.keys(o).length === 1 && typeof o.$bigint === 'string') return BigInt(o.$bigint);
    return Object.fromEntries(Object.entries(o).map(([k, y]) => [k, revive(y)]));
  }
  return v;
}
export const entryHash = (seq: number, prev: string, ts: number, type: string, data: unknown): string =>
  sha256(toBytes(`${seq}|${prev}|${ts}|${type}|${canonical(data)}`), 'hex').slice(2);

/** Verify the chain of a parsed journal. Throws JournalCorrupt with the position of the first problem. */
export function verifyChain(entries: readonly JournalEntry[], from: { length: number; lastHash: string } = { length: 0, lastHash: GENESIS }): void {
  let prev = from.lastHash;
  entries.forEach((e, k) => {
    const i = from.length + k;
    if (e.seq !== i) throw new JournalCorrupt(`entry ${i}: sequence number ${e.seq}`);
    if (e.prev !== prev) throw new JournalCorrupt(`entry ${i}: previous-hash mismatch (modified, removed or reordered entry)`);
    if (entryHash(e.seq, e.prev, e.ts, e.type, e.data) !== e.hash) throw new JournalCorrupt(`entry ${i}: hash mismatch (modified entry)`);
    prev = e.hash;
  });
}

/** Build the next entry on top of a known head. */
export function buildEntry(length: number, lastHash: string, type: string, data: unknown): JournalEntry {
  const ts = Date.now(); const d = revive(JSON.parse(canonical(data)));
  return { seq: length, prev: lastHash, ts, type, data: d, hash: entryHash(length, lastHash, ts, type, d) };
}
export const headOf = (entries: readonly JournalEntry[]): { length: number; lastHash: string } => ({ length: entries.length, lastHash: entries.length ? entries[entries.length - 1]!.hash : GENESIS });

export class MemoryStore implements Store {
  readonly durability: Durability = 'memory';
  private entries: JournalEntry[] = [];
  private readonly written = new WeakSet<JournalEntry>();
  // the body runs synchronously: callers that do not await (tests) still see the entry immediately
  async append(type: string, data: unknown, opts: AppendOptions = {}): Promise<JournalEntry> {
    if (opts.expectedLength !== undefined && opts.expectedLength !== this.entries.length) throw new JournalConflict(opts.expectedLength, this.entries.length);
    const h = headOf(this.entries); const e = buildEntry(h.length, h.lastHash, type, data); this.entries.push(e); this.written.add(e); return e;
  }
  durabilityOf(entry: JournalEntry): Durability | undefined { return this.written.has(entry) ? this.durability : undefined; }
  async appendEntries(entries: readonly JournalEntry[], opts: AppendOptions = {}): Promise<void> {
    if (opts.expectedLength !== undefined && opts.expectedLength !== this.entries.length) throw new JournalConflict(opts.expectedLength, this.entries.length);
    const h = headOf(this.entries); verifyChain(entries, h); this.entries.push(...entries.map((e) => ({ ...e })));
  }
  readAll(): JournalEntry[] { return this.entries.map((e) => ({ ...e })); }
  async refresh(): Promise<void> {}
  close(): void {}
}

/**
 * Import a journal exported elsewhere (explicit export/import only). It can NEVER overwrite or discard history silently:
 *  - the chain must verify; an empty current journal adopts it; an import that is a prefix of the current journal changes nothing ('already_contained');
 *  - an import that EXTENDS the current journal appends only the new entries ('fast_forwarded');
 *  - anything else (the two disagree at some entry) throws JournalDivergence and changes nothing: export the current journal first and decide offline.
 * The current state is refreshed first, and the append is compare-and-append against what was compared.
 */
export async function importJournal(store: Store, imported: readonly JournalEntry[], opts: { /** content/identity validation (see validateJournalContent): throws to refuse the whole import. A valid hash chain proves consistency, not ownership or authenticity. */ validate?: (entries: readonly JournalEntry[]) => void } = {}): Promise<{ kind: 'adopted' | 'already_contained' | 'fast_forwarded'; appended: number }> {
  verifyChain(imported);
  opts.validate?.(imported);
  await store.refresh();
  const cur = store.readAll();
  const n = Math.min(cur.length, imported.length);
  for (let i = 0; i < n; i++) if (cur[i]!.hash !== imported[i]!.hash) throw new JournalDivergence(i);
  if (imported.length <= cur.length) return { kind: 'already_contained', appended: 0 };
  await store.appendEntries(imported.slice(cur.length), { expectedLength: cur.length });
  return { kind: cur.length === 0 ? 'adopted' : 'fast_forwarded', appended: imported.length - cur.length };
}
