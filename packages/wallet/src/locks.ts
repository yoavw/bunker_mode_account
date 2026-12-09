// Mutual exclusion between execution contexts that share one journal. The lifecycle that must not interleave (preflight → signing intent → device → persisted
// signature) and submission (which reads and consumes the submission EOA's nonce) each run under a named lock. Platform ports:
//  * memoryLocks(): one process (tests, Node shells: the file journal already refuses a second process).
//  * webLocks(): the browser's Web Locks API (extension pages and service worker share it); a lock is released by the browser when its holder dies.
// A lock is NOT what makes a decision safe: decisions are re-read from the journal after the lock is taken and appended with compare-and-append.
export class LockBusy extends Error { constructor(readonly name: string) { super(`"${name}" is already in progress in another context`); this.name = 'LockBusy'; } }
/** A lock held across several asynchronous steps (a hardware session). `release()` is idempotent; if the holder's context dies the browser releases the lock itself. */
export interface HeldLock { readonly name: string; release(): void }
/**
 * LOCK ORDERING (all contexts, to rule out deadlock; no step ever WAITS for a lock, a busy lock is refused at once, so a cycle cannot form even if the order were violated):
 *   1. `bunker:hw`                        the hardware session (device connection … derivation … review … signing … persistence … safety restore … release)
 *   2. `bunker:sign:<chain>:<account>`    the per-account signing lifecycle (fresh journal read … committed signature)
 *   3. `bunker:submit:<eoa>`              everything that consumes a nonce of the submission EOA (deployment, deposit, direct handleOps, retransmission, replacement)
 * A holder of a later lock never requests an earlier one.
 */
export const HW_LOCK = 'bunker:hw';
export interface LockPort {
  /** take the lock until `release()` (or until the holder's context ends); LockBusy at once if it is held elsewhere */
  acquire(name: string): Promise<HeldLock>;
  /** run `fn` while holding the exclusive lock `name`; reject with LockBusy at once if it is held elsewhere (never queue behind a signing session) */
  runExclusive<T>(name: string, fn: () => Promise<T>): Promise<T>;
}
export function memoryLocks(): LockPort {
  const held = new Set<string>();
  return {
    async runExclusive(name, fn) { if (held.has(name)) throw new LockBusy(name); held.add(name); try { return await fn(); } finally { held.delete(name); } },
    async acquire(name) { if (held.has(name)) throw new LockBusy(name); held.add(name); let done = false; return { name, release: () => { if (!done) { done = true; held.delete(name); } } }; },
  };
}
type LocksLike = { request: (name: string, opts: { mode: 'exclusive'; ifAvailable: true }, cb: (lock: unknown) => Promise<unknown>) => Promise<unknown> };
export function webLocks(locks: LocksLike | undefined = (globalThis as unknown as { navigator?: { locks?: LocksLike } }).navigator?.locks): LockPort {
  if (!locks) throw new Error('the Web Locks API is not available: competing signing sessions cannot be prevented, so signing is refused');
  return {
    acquire(name: string): Promise<HeldLock> {
      return new Promise<HeldLock>((resolve, reject) => {
        let release!: () => void; const hold = new Promise<void>((r) => { release = r; });
        locks.request(name, { mode: 'exclusive', ifAvailable: true }, async (lock) => { if (!lock) { reject(new LockBusy(name)); return undefined; } resolve({ name, release }); await hold; return undefined; }).catch(reject);
      });
    },
    async runExclusive<T>(name: string, fn: () => Promise<T>): Promise<T> {
      let busy = false;
      const out = await locks.request(name, { mode: 'exclusive', ifAvailable: true }, async (lock) => { if (!lock) { busy = true; return undefined; } return fn(); });
      if (busy) throw new LockBusy(name);
      return out as T;
    },
  };
}
