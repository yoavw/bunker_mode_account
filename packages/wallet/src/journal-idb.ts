// Browser (IndexedDB) backend of the journal. Same entry format and hash chain as the file backend, so a journal can be exported and imported between them.
//
// DURABILITY CONTRACT (what `await append()` means here, and what it does not):
//  * every append is ONE `readwrite` transaction opened with `durability: 'strict'`; the promise resolves on the transaction's `complete` event, never on a request's
//    `success`. Strict durability asks the browser to flush to storage before `complete`; it is NOT an fsync guarantee on every platform (a power loss or an OS that
//    ignores the hint can still lose a "complete" transaction). The store therefore reports `durability: 'strict'` only if the browser exposes `transaction.durability`
//    and echoes 'strict' back; otherwise it reports 'default' and a signing session that requires durability refuses to ask the device (see ExposureJournal).
//  * the head of the chain is read INSIDE the same transaction as the write, so two contexts appending at once are serialised by IndexedDB itself: each entry chains onto the
//    true head, never onto a stale in-memory view. Callers that base a decision on what they read pass `expectedLength` (compare-and-append): the append then fails with
//    JournalConflict, atomically, if anything was appended in between.
//  * a failed or aborted transaction (quota exhausted, aborted, storage unavailable) rejects with JournalWriteError and the mirror is NOT updated: nothing may be assumed written.
//  * durability is re-checked on EVERY write transaction (`durability` reflects the latest one), not only at open: a signing session re-asserts it after committing its intent.
//  * reads are synchronous from an in-memory mirror; `refresh()` (serialised per store instance) reads, in ONE transaction, the persisted entry at the mirror's head and everything after it:
//    the head hash must be unchanged (otherwise the journal was truncated, rewritten or replaced: JournalRollback), the new entries must chain onto it, and the sequence must be
//    contiguous. A rewritten entry BEFORE the head cannot hide, because it would change the head's hash; a deleted entry in the middle is caught by the full verification at open().
//    Scope, stated plainly: an incremental refresh verifies the PREVIOUSLY KNOWN HEAD and the NEW SUFFIX, not every byte of the historical prefix; the full chain is re-verified only when the store is OPENED.
//    What it does NOT detect: a journal replaced by a longer valid chain that happens to share the head (impossible without breaking the hash), loss of the journal TOGETHER
//    with the head witness, or a coordinated rollback of both. A store that detects any inconsistency is FAULTED and refuses every further read and write until reopened.
//  * IDENTITY: a journal database carries a random journalId (written in the transaction that creates it). `open(…, {mode:'open', journalId})` never creates a database: a missing database is
//    JournalMissing, another database JournalIdentityMismatch. An optional HeadWitness (kept outside this database) detects truncation, emptying and replacement.
import { buildEntry, canonical, headOf, revive, verifyChain, JournalConflict, JournalCorrupt, JournalExists, JournalIdentityMismatch, JournalMissing, JournalRollback, JournalWriteError, type AppendOptions, type Durability, type HeadWitness, type JournalEntry, type Store } from './journal.ts';

const STORE = 'entries';
const META = 'meta';
const writeError = (e: unknown, what: string): JournalWriteError => {
  const name = (e as { name?: string } | null)?.name ?? '';
  const msg = `${what}: ${(e as Error | null)?.message ?? name ?? 'unknown error'}`;
  return new JournalWriteError(msg, name === 'QuotaExceededError' ? 'quota' : name === 'AbortError' ? 'aborted' : name === 'InvalidStateError' || name === 'SecurityError' || name === 'NotFoundError' ? 'unavailable' : 'other');
};
const reqP = <T>(r: IDBRequest<T>): Promise<T> => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const parse = (rec: { json: string }): JournalEntry => { const p = JSON.parse(rec.json); return { ...p, data: revive(p.data) } as JournalEntry; };
const randomId = (): string => Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');

export interface IdbOpenOptions {
  /**
   * 'open': the journal of an EXISTING wallet: a database that does not exist is JournalMissing and is never created.
   * 'create': the journal of a NEW wallet: the database must not exist (JournalExists), and is created with its identity in one transaction.
   * 'any' (default, tests and tools): create if missing, no identity check.
   */
  mode?: 'any' | 'open' | 'create';
  /** open: the identity this wallet is bound to (mismatch → JournalIdentityMismatch). create: the identity to give the new journal (default: random). */
  journalId?: string;
  /** furthest head seen before (kept outside this database): a shorter journal, or another hash at that position, is JournalRollback */
  witness?: HeadWitness;
  /** an existing wallet's journal is never empty (it starts with its init entry): an empty one is JournalRollback */
  nonEmpty?: boolean;
}

export class IdbStore implements Store {
  durability: Durability = 'default';
  private mirror: JournalEntry[] = [];
  private closed = false;
  private faulted: Error | undefined;
  private refreshChain: Promise<unknown> = Promise.resolve();
  private witness: HeadWitness | undefined;
  private constructor(private readonly db: IDBDatabase, readonly journalId: string | undefined) {}

  /** `factory`: `indexedDB` in a browser/extension; `fake-indexeddb` in Node tests. */
  static async open(factory: IDBFactory | undefined, name = 'bunker-journal', opts: IdbOpenOptions = {}): Promise<IdbStore> {
    const mode = opts.mode ?? 'any';
    if (!factory) throw new JournalWriteError('IndexedDB is not available in this context (private mode, disabled storage or an unsupported environment): the journal cannot be kept, so nothing may be signed', 'unavailable');
    let db: IDBDatabase; let created = false; let missing = false;
    const journalId = opts.journalId ?? randomId();
    try {
      db = await new Promise<IDBDatabase>((res, rej) => {
        const r = factory.open(name, 1);
        r.onupgradeneeded = (ev) => {
          created = (ev as IDBVersionChangeEvent).oldVersion === 0;
          if (mode === 'open' && created) { missing = true; r.transaction!.onabort = () => { try { r.result.close(); } catch { /* closed by the browser */ } rej(new Error('journal does not exist')); }; r.transaction!.abort(); return; } // never create the journal of an existing wallet
          if (!r.result.objectStoreNames.contains(STORE)) r.result.createObjectStore(STORE, { keyPath: 'seq' });
          if (!r.result.objectStoreNames.contains(META)) r.result.createObjectStore(META);
          if (created) r.transaction!.objectStore(META).put({ journalId, createdAt: Date.now() }, 'identity');
        };
        r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); r.onblocked = () => rej(new Error('the journal database is blocked by another context'));
      });
    } catch (e) { if (missing) throw new JournalMissing(`the journal database "${name}" does not exist: this wallet's signing history is missing, so nothing may be signed. An empty journal is not evidence that no key ever signed; restore the journal from an export`); throw writeError(e, 'could not open the journal database'); }
    const fail = (e: Error): never => { try { db.close(); } catch { /* ignore */ } throw e; };
    if (mode === 'create' && !created) return fail(new JournalExists(`a journal database "${name}" already exists: a new wallet does not replace it`));
    let id: string | undefined;
    try {
      if (db.objectStoreNames.contains(META)) id = ((await reqP(db.transaction(META, 'readonly').objectStore(META).get('identity'))) as { journalId?: string } | undefined)?.journalId;
    } catch (e) { return fail(writeError(e, 'could not read the journal identity')); }
    if (mode === 'open' && opts.journalId && id !== opts.journalId) return fail(new JournalIdentityMismatch(`the journal database "${name}" is not the journal this wallet is bound to (its identity is ${id ?? 'missing'}, expected ${opts.journalId}): it was replaced or recreated, so nothing may be signed`));
    const s = new IdbStore(db, id);
    s.witness = opts.witness;
    db.onversionchange = () => { s.closed = true; db.close(); }; // another context is replacing or deleting the database (explicit restoration): this connection steps aside and refuses further use
    try {
      const probe = db.transaction(STORE, 'readwrite', { durability: 'strict' } as IDBTransactionOptions);
      s.durability = (probe as { durability?: string }).durability === 'strict' ? 'strict' : 'default';
      probe.abort();
    } catch { s.durability = 'default'; }
    try {
      await s.refresh(); // from genesis: the whole chain is verified at open
      if (opts.nonEmpty && s.mirror.length === 0) throw new JournalRollback(`the journal "${name}" is EMPTY but this wallet's journal always starts with an init entry: it was emptied or replaced. Nothing may be signed; restore it from an export`);
      const w = mode === 'create' ? undefined : await opts.witness?.load(); // a NEW (or being-restored) journal is empty by definition: the caller (restoration) checks the entries it loads against the witness itself
      if (w) {
        if (s.mirror.length < w.length) throw new JournalRollback(`the journal holds ${s.mirror.length} entries but this installation has seen ${w.length}: it was truncated or rolled back. Nothing may be signed; restore the newer journal from an export`);
        if (s.mirror[w.length - 1]!.hash !== w.lastHash) throw new JournalRollback(`the journal's entry ${w.length - 1} is not the entry this installation recorded: the journal was replaced or rewritten. Nothing may be signed`);
      }
      await s.advanceWitness();
    } catch (e) { s.closed = true; return fail(e as Error); }
    return s;
  }

  private witnessState: { state: 'ok' | 'degraded' | 'none'; detail?: string } = { state: 'none' };
  /**
   * Advance the witness to the verified head. Two different failures, two different treatments:
   *  - the witness DISAGREES with the journal (shorter journal, other hash at the witnessed position): a rollback/replacement: the store is faulted (JournalRollback), exactly as at open();
   *  - the witness could not be READ or WRITTEN (storage error): rollback protection is DEGRADED. A committed entry is never invalidated by this, but it is reported (`witnessHealth`), retried
   *    on every later refresh and by `repairWitness()`, and an ExposureJournal with `requireWitness` refuses further signing until it is healthy again.
   * The witness is checked against the journal BEFORE it is advanced (it also covers an interruption between a commit and its witness update).
   */
  private async advanceWitness(): Promise<void> {
    if (!this.witness) return;
    if (!this.mirror.length) return;
    let w: { length: number; lastHash: string } | undefined;
    try { w = await this.witness.load(); } catch (e) { this.witnessState = { state: 'degraded', detail: `the head witness could not be read: ${(e as Error).message}` }; return; }
    if (w) {
      if (this.mirror.length < w.length) { this.faulted = new JournalRollback(`the journal holds ${this.mirror.length} entries but the head witness recorded ${w.length}: truncated or rolled back`); throw this.faulted; }
      if (this.mirror[w.length - 1]!.hash !== w.lastHash) { this.faulted = new JournalRollback(`the journal's entry ${w.length - 1} is not the entry the head witness recorded: replaced or rewritten`); throw this.faulted; }
    }
    try { await this.witness.advance(headOf(this.mirror)); this.witnessState = { state: 'ok' }; } catch (e) { this.witnessState = { state: 'degraded', detail: `the head witness could not be updated: ${(e as Error).message}` }; }
  }
  /** 'none': no witness configured. 'degraded': the last attempt to read or update it failed (rollback protection is weaker than it was); 'ok'. NOTE the witness lives in a separate database with its own durability: it can lag the journal (never lead it) after a crash. */
  witnessHealth(): { state: 'ok' | 'degraded' | 'none'; detail?: string } { return this.witness ? this.witnessState : { state: 'none' }; }
  /** one more attempt to bring the witness up to date (after verifying it against the journal) */
  async repairWitness(): Promise<void> { if (this.witness && this.witnessState.state === 'degraded') await this.refresh(); /* refresh ends by re-verifying and advancing the witness */ }

  /**
   * Whatever the database holds, as exported lines, WITHOUT verifying anything (for forensics when the journal is faulted: what remains must be kept before a damaged database is replaced).
   * Returns [] if the database does not exist.
   */
  static async dumpRaw(factory: IDBFactory, name = 'bunker-journal'): Promise<string[]> {
    let db: IDBDatabase;
    try { db = await new Promise<IDBDatabase>((res, rej) => { const r = factory.open(name); r.onupgradeneeded = () => { r.transaction!.abort(); }; r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); } catch { return []; }
    try { if (!db.objectStoreNames.contains(STORE)) return []; const all = await reqP(db.transaction(STORE, 'readonly').objectStore(STORE).getAll()) as Array<{ seq: number; json: string }>; return all.sort((a, b) => a.seq - b.seq).map((r) => r.json); } catch { return []; } finally { db.close(); }
  }

  readAll(): JournalEntry[] { if (this.faulted) throw this.faulted; return this.mirror.map((e) => ({ ...e })); }

  /** serialised: concurrent calls on one instance run one after the other, so the mirror is never extended twice or from two different heads */
  refresh(): Promise<void> {
    const run = this.refreshChain.then(() => this.doRefresh());
    this.refreshChain = run.catch(() => undefined);
    return run;
  }
  private async doRefresh(): Promise<void> {
    if (this.faulted) throw this.faulted;
    if (this.closed) throw new Error('journal is closed');
    const have = this.mirror.length;
    let headRec: { json: string } | undefined; let recs: Array<{ seq: number; json: string }>;
    try {
      const tx = this.db.transaction(STORE, 'readonly'); const os = tx.objectStore(STORE);
      const R = (globalThis as { IDBKeyRange?: typeof IDBKeyRange }).IDBKeyRange;
      const [h, all] = await Promise.all([have > 0 ? reqP(os.get(have - 1)) : Promise.resolve(undefined), reqP(os.getAll(R ? R.lowerBound(have) : undefined))]);
      headRec = h as { json: string } | undefined; recs = (all as Array<{ seq: number; json: string }>).filter((r) => r.seq >= have); // (the range is an optimisation only)
    } catch (e) { throw writeError(e, 'could not read the journal'); }
    try {
      if (have > 0) {
        if (!headRec) throw new JournalRollback(`the journal no longer holds entry ${have - 1}, which this context has already read: it was truncated or rolled back`);
        if (parse(headRec).hash !== this.mirror[have - 1]!.hash) throw new JournalRollback(`entry ${have - 1} of the journal is not the entry this context already read: the journal was rewritten or replaced`);
      }
      const fresh = recs.map(parse);
      verifyChain(fresh, headOf(this.mirror)); // a gap, a changed hash or a rewritten history throws JournalCorrupt
      this.mirror.push(...fresh);
    } catch (e) { this.faulted = e as Error; throw e; } // FAULTED: the mirror is no longer trusted; every further use fails until the journal is reopened
    await this.advanceWitness();
  }

  private readonly written = new WeakMap<JournalEntry, Durability>();
  durabilityOf(entry: JournalEntry): Durability | undefined { return this.written.get(entry); }
  async append(type: string, data: unknown, opts: AppendOptions = {}): Promise<JournalEntry> {
    let made: JournalEntry | undefined;
    const durability = await this.write(opts, (head) => { made = buildEntry(head.length, head.lastHash, type, data); return [made]; });
    this.written.set(made!, durability); // this write's own outcome, bound to the entry object it returned
    return made!;
  }
  async appendEntries(entries: readonly JournalEntry[], opts: AppendOptions = {}): Promise<void> {
    await this.write(opts, (head) => { verifyChain(entries, head); return entries as JournalEntry[]; });
  }

  /** one transaction: read the true head, decide, write, wait for `complete` */
  private write(opts: AppendOptions, make: (head: { length: number; lastHash: string }) => JournalEntry[]): Promise<Durability> {
    if (this.closed) return Promise.reject(new Error('journal is closed'));
    if (this.faulted) return Promise.reject(this.faulted);
    return new Promise<Durability>((resolve, reject) => {
      let tx: IDBTransaction;
      try { tx = this.db.transaction(STORE, 'readwrite', { durability: 'strict' } as IDBTransactionOptions); } catch (e) { reject(writeError(e, 'could not start a journal transaction')); return; }
      // durability is evidence about THIS transaction: a browser that does not echo 'strict' downgrades the store, and a signing session re-checks after committing its intent
      const thisWrite: Durability = (tx as { durability?: string }).durability === 'strict' ? 'strict' : 'default'; // this write's own outcome, captured once: never re-read from `this.durability`
      this.durability = thisWrite;
      let failure: unknown;
      tx.oncomplete = () => {
        if (failure) { reject(failure); return; }
        // the transaction COMMITTED. A failure to re-verify afterwards must never be reported as "not written"
        this.refresh().then(() => resolve(thisWrite), (e) => reject(new JournalWriteError(`the journal write COMMITTED but the journal could not be re-verified afterwards (${(e as Error).message}); the store is faulted and must be reopened. Do not assume the entry is absent`, 'committed_unverified')));
      };
      tx.onabort = () => reject(failure ?? writeError(tx.error, 'the journal transaction was aborted'));
      tx.onerror = () => { /* followed by abort: the abort handler rejects */ };
      const os = tx.objectStore(STORE);
      const cur = os.openCursor(null, 'prev');
      cur.onerror = () => { failure = writeError(cur.error, 'could not read the journal head'); try { tx.abort(); } catch { /* already finished */ } };
      cur.onsuccess = () => {
        try {
          const last = cur.result ? parse(cur.result.value as { json: string }) : undefined;
          const head = last ? { length: last.seq + 1, lastHash: last.hash } : { length: 0, lastHash: headOf([]).lastHash };
          if (opts.expectedLength !== undefined && opts.expectedLength !== head.length) throw new JournalConflict(opts.expectedLength, head.length);
          for (const e of make(head)) { const r = os.add({ seq: e.seq, json: JSON.stringify({ ...e, data: JSON.parse(canonical(e.data)) }) }); r.onerror = () => { failure = writeError(r.error, 'could not write a journal entry'); }; }
        } catch (e) { failure = e instanceof JournalConflict || e instanceof JournalCorrupt ? e : writeError(e, 'journal write failed'); try { tx.abort(); } catch { /* already finished */ } }
      };
    });
  }

  close(): void { if (this.closed) return; this.closed = true; this.db.close(); }
}
