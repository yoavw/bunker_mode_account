// Wallet configuration files in a state directory, and the crash-safe migration of a format-2 wallet from `config.json` to `config.v2.json` (docs/recovery/JOURNAL_COMPAT.md).
//
// WHY: an OLD published `bunker deploy` knows nothing about externally supplied authorities. If it finds `config.json` it deploys a different account and overwrites the account binding. An old binary
// that finds NO `config.json` stops ("no configuration ... run `bunker init` first"). So a wallet that uses format-2 features moves its configuration to `config.v2.json` and the old file is removed
// only after the new one is written durably and VERIFIED. This cannot make an obsolete binary safe in general (it can still `init`), see the residual limits in JOURNAL_COMPAT.md.
//
// The configuration holds no secret (addresses, URLs, parameters). The journal is NEVER written by this module: it is only read, to prove the migration left it byte-identical.
//
// Migration steps (each is a crash point, exercised by the tests through `onStep`):
//   start -> tmp-written -> tmp-synced -> renamed -> dir-synced -> verified -> old-removed -> old-removal-synced -> final-tmp-written -> final-renamed -> done
// The first rename publishes `config.v2.json` with a `migration` marker {from, sha256-of-the-old-bytes, state: 'pending'}. While the marker is pending, BOTH files may exist: that is the one
// state of "both present" that is recognised as our own interrupted migration (the old file must still hash to the recorded value and name the same account binding); it is completed on the next start.
// Any other "both present" state is ambiguous and refused.
import { closeSync, constants, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync, writeSync, chmodSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { revive, verifyChain, type JournalEntry } from './journal.ts';
import { FORMAT2_TYPES } from './identity.ts';

export const CONFIG_V1_NAME = 'config.json';
export const CONFIG_V2_NAME = 'config.v2.json';
export type ConfigRecord = Record<string, unknown>;

export class ConfigAmbiguous extends Error { constructor(msg: string) { super(msg); this.name = 'ConfigAmbiguous'; } }
export class ConfigMigrationRefused extends Error { constructor(msg: string) { super(msg); this.name = 'ConfigMigrationRefused'; } }
export class ConfigLocked extends Error { constructor(msg: string) { super(msg); this.name = 'ConfigLocked'; } }
/** thrown by the test hook, never by production code */
export class InjectedCrash extends Error { constructor(readonly step: string) { super(`injected crash at ${step}`); this.name = 'InjectedCrash'; } }

export const MIGRATION_STEPS = ['start', 'tmp-written', 'tmp-synced', 'renamed', 'dir-synced', 'verified', 'old-removed', 'old-removal-synced', 'final-tmp-written', 'final-renamed', 'done'] as const;
export type MigrationStep = (typeof MIGRATION_STEPS)[number];
export interface MigrateOptions { /** test hook: called when a step has COMPLETED; throw (or exit the process) to simulate a crash right there */ onStep?: (step: MigrationStep) => void; now?: () => Date }

export const configPaths = (dir: string) => ({ v1: join(dir, CONFIG_V1_NAME), v2: join(dir, CONFIG_V2_NAME), journal: join(dir, 'journal.jsonl'), lock: join(dir, 'config.migrate.lock') });
const sha256 = (b: Uint8Array | string): string => createHash('sha256').update(b).digest('hex');

// ---------------------------------------------------------------------------------------------------------------- atomic file write
/** Write a file atomically and durably: unique temp file in the same directory (exclusive, 0600), fsync, rename over the target, fsync the directory. `hook` is called after each stage. */
export function atomicWriteFile(path: string, content: string, dir: string, hook: (stage: 'tmp-written' | 'tmp-synced' | 'renamed' | 'dir-synced') => void = () => undefined): void {
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try { writeSync(fd, content); hook('tmp-written'); fsyncSync(fd); hook('tmp-synced'); } catch (e) { try { closeSync(fd); } catch { /* */ } throw e; }
  closeSync(fd);
  renameSync(tmp, path); hook('renamed');
  fsyncDir(dir); hook('dir-synced');
}
export function fsyncDir(dir: string): void { const fd = openSync(dir, constants.O_RDONLY); try { fsyncSync(fd); } finally { closeSync(fd); } }

// ---------------------------------------------------------------------------------------------------------------- the journal, read-only
export interface JournalSummary { present: boolean; entries: number; lastHash: string; /** highest format: 2 as soon as a marker or a format-2 record is present */ format: number; accountBound?: string; /** sha256 of the intact bytes (the file up to its last complete line) */ intactSha256: string; intactBytes: number }
/** Read and verify the journal WITHOUT taking its lock and WITHOUT writing: an unterminated/damaged last line is an interrupted write that the journal's owner cuts off later and is ignored here. */
export function summarizeJournal(path: string): JournalSummary {
  const none: JournalSummary = { present: false, entries: 0, lastHash: '', format: 1, intactSha256: sha256(''), intactBytes: 0 };
  if (!existsSync(path)) return none;
  const buf = readFileSync(path); const text = buf.toString('utf8');
  const lines = text.split('\n'); const entries: JournalEntry[] = []; let good = 0;
  for (let i = 0; i < lines.length; i++) {
    const last = i === lines.length - 1; const line = lines[i]!;
    if (last && line === '') break;
    let p: JournalEntry | undefined; try { const j = JSON.parse(line); p = { ...j, data: revive(j.data) } as JournalEntry; } catch { /* damaged */ }
    if (!p) { if (last) break; throw new ConfigMigrationRefused(`the journal ${path} has a damaged line ${i + 1} that is not the last: refusing to touch the configuration of a wallet whose journal is corrupt`); }
    if (last) { entries.push(p); good += Buffer.byteLength(line); break; } // an unterminated but complete last line
    entries.push(p); good += Buffer.byteLength(line) + 1;
  }
  verifyChain(entries);
  let format = 1; let accountBound: string | undefined;
  for (const e of entries) {
    const d = (e.data ?? {}) as Record<string, unknown>;
    if (e.type === 'journal.format') format = Math.max(format, Number(d.v) || 2);
    else if (FORMAT2_TYPES.has(e.type) || (e.type === 'key.reserved' && d.external === true)) format = Math.max(format, 2);
    if (e.type === 'account.bound' && typeof d.account === 'string') accountBound = d.account;
    else if (e.type === 'op.prepared' && accountBound === undefined && typeof d.sender === 'string') accountBound = d.sender; // the CLI writes no account.bound: the first prepared operation's sender is the evidence of the account (a later foreign record never overrides it)
  }
  return { present: entries.length > 0, entries: entries.length, lastHash: entries.length ? entries[entries.length - 1]!.hash : '', format, accountBound, intactSha256: sha256(buf.subarray(0, good)), intactBytes: good };
}
/** The prefix of the journal that was read before is still byte-identical and the chain verifies (the journal may have grown meanwhile). */
function journalStillIntact(path: string, before: JournalSummary): boolean {
  if (!before.present) return true;
  try {
    const buf = readFileSync(path); if (buf.length < before.intactBytes || sha256(buf.subarray(0, before.intactBytes)) !== before.intactSha256) return false;
    const now = summarizeJournal(path); return now.entries >= before.entries;
  } catch { return false; }
}

// ---------------------------------------------------------------------------------------------------------------- format-2 detection and binding
/** The wallet uses format-2 features: recorded recovery metadata / initial key recipe in the configuration, or format-2 content in the journal. */
export function usesFormat2(cfg: ConfigRecord, journal: JournalSummary): boolean {
  return (Array.isArray(cfg.initialKeys) && cfg.initialKeys.length > 0) || (Array.isArray(cfg.recoveryKeys) && cfg.recoveryKeys.length > 0) || journal.format >= 2;
}
const BINDING_FIELDS = ['account', 'initialKeys', 'salt', 'chainId', 'factory', 'entryPoint', 'family', 'index'] as const;
const lc = (v: unknown): unknown => (typeof v === 'string' ? v.toLowerCase() : Array.isArray(v) ? v.map(lc) : v);
/** fields (of the account binding) in which two configurations differ */
export const bindingDifferences = (a: ConfigRecord, b: ConfigRecord): string[] => BINDING_FIELDS.filter((k) => JSON.stringify(lc(a[k]) ?? null) !== JSON.stringify(lc(b[k]) ?? null));
const stripMeta = (c: ConfigRecord): ConfigRecord => { const { version: _v, migration: _m, ...rest } = c; return rest; };
const canon = (v: unknown): string => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([p], [q]) => (p < q ? -1 : 1))) : x));

function readJson(path: string): ConfigRecord {
  let j: unknown; try { j = JSON.parse(readFileSync(path, 'utf8')); } catch (e) { throw new ConfigAmbiguous(`${path} cannot be read as JSON (${(e as Error).message}): refusing to continue`); }
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw new ConfigAmbiguous(`${path} is not a configuration object: refusing to continue`);
  return j as ConfigRecord;
}
const checkJournalBinding = (cfg: ConfigRecord, j: JournalSummary, what: string): void => {
  if (j.accountBound && String(cfg.account ?? '').toLowerCase() !== j.accountBound.toLowerCase()) throw new ConfigMigrationRefused(`${what} names account ${String(cfg.account ?? '(none)')}, but the journal of this wallet is bound to ${j.accountBound}. Refusing to migrate or use it: the configuration was changed after deployment (an older binary's \`deploy\` does that). Restore "account" to ${j.accountBound}, or keep the directory unchanged and ask for help`);
};

// ---------------------------------------------------------------------------------------------------------------- the lock
function acquire(lock: string, waitMs = 8000): () => void {
  const until = Date.now() + waitMs;
  for (;;) {
    try { const fd = openSync(lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600); writeSync(fd, String(process.pid)); closeSync(fd); return () => { try { unlinkSync(lock); } catch { /* gone */ } }; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      let pid = NaN; try { pid = Number(readFileSync(lock, 'utf8')); } catch { /* raced */ }
      let alive = true; if (Number.isInteger(pid) && pid > 0) { try { process.kill(pid, 0); } catch (k) { alive = (k as NodeJS.ErrnoException).code === 'EPERM'; } }
      if (!alive) { try { unlinkSync(lock); } catch { /* raced */ } continue; }
      if (Date.now() > until) throw new ConfigLocked(`the configuration is being migrated or written by process ${pid} (${lock})`);
      const t = Date.now() + 50; while (Date.now() < t) { /* short busy wait: the critical section is a few file operations */ }
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------- resolution
export type ConfigLayout = 'none' | 'legacy' | 'v2';
export interface ResolvedConfig { layout: ConfigLayout; path: string; config: ConfigRecord | undefined; /** what this call did (empty when nothing) */ actions: string[] }

const AMBIGUOUS_HELP = (dir: string): string => `the state directory ${dir} holds BOTH ${CONFIG_V1_NAME} and ${CONFIG_V2_NAME} and they are not a recognised interrupted migration. This happens when an older bunker binary was run on a migrated wallet (its \`init\` creates a new ${CONFIG_V1_NAME}) or when a backup was copied back. Refusing to choose: nothing was changed. Inspect both files; the wallet's account is the one in ${CONFIG_V2_NAME} (and in the journal). Move the unwanted ${CONFIG_V1_NAME} out of the directory yourself once you have confirmed that, and never run an older binary on this directory`;

/** Remove leftovers of an interrupted atomic write (never authoritative). A temp file of a process that is still alive and recent belongs to a concurrent writer and is left alone. */
function sweepTemps(dir: string, actions: string[]): void {
  for (const f of readdirSync(dir)) {
    const m = /^config(?:\.v2)?\.json\.tmp-(\d+)-(\d+)$/.exec(f); if (!m) continue;
    let alive = true; try { process.kill(Number(m[1]), 0); } catch (k) { alive = (k as NodeJS.ErrnoException).code === 'EPERM'; }
    if (alive && Number(m[1]) !== process.pid && Date.now() - Number(m[2]) < 60_000) continue;
    try { unlinkSync(join(dir, f)); actions.push(`removed leftover temporary file ${f}`); } catch { /* raced */ }
  }
}

/**
 * Find the wallet configuration in `dir`, completing or refusing as the on-disk state demands. Never silently chooses between two files. `migrate: false` only reports what it would refuse and never
 * migrates (for read-only callers).
 */
export function resolveConfig(dir: string, opts: MigrateOptions & { migrate?: boolean } = {}): ResolvedConfig {
  const p = configPaths(dir); const actions: string[] = [];
  if (!existsSync(dir)) return { layout: 'none', path: p.v1, config: undefined, actions };
  const has1 = existsSync(p.v1); const has2 = existsSync(p.v2);
  if (!has1 && !has2) { return { layout: 'none', path: p.v1, config: undefined, actions }; }
  const needsWork = (has1 && has2) || (has2 && ((): boolean => { try { return !!(readJson(p.v2).migration); } catch { return false; } })()) || (has1 && opts.migrate !== false);
  // read-only / settled fast paths
  if (!needsWork) { if (has2) return { layout: 'v2', path: p.v2, config: validV2(readJson(p.v2), p.v2), actions }; return { layout: 'legacy', path: p.v1, config: readJson(p.v1), actions }; }
  if (has1 && !has2) { // legacy: migrate only when it uses format-2 features
    const j = summarizeJournal(p.journal); const c = readJson(p.v1);
    if (!usesFormat2(c, j)) return { layout: 'legacy', path: p.v1, config: c, actions };
  }
  const unlock = acquire(p.lock);
  try {
    sweepTemps(dir, actions);
    const a1 = existsSync(p.v1); const a2 = existsSync(p.v2); // re-evaluated under the lock: another process may have finished
    if (!a1 && !a2) return { layout: 'none', path: p.v1, config: undefined, actions };
    if (a1 && !a2) { // (the legacy check was done above; repeat under the lock)
      const j = summarizeJournal(p.journal); const c = readJson(p.v1);
      if (!usesFormat2(c, j)) return { layout: 'legacy', path: p.v1, config: c, actions };
      migrate(dir, c, j, opts, actions);
      return { layout: 'v2', path: p.v2, config: validV2(readJson(p.v2), p.v2), actions };
    }
    const c2 = validV2(readJson(p.v2), p.v2, true);
    const mig = c2.migration as { from?: string; sha256?: string; state?: string } | undefined;
    if (a1) { // both files
      const bytes1 = readFileSync(p.v1); const c1 = (() => { try { return readJson(p.v1); } catch { return undefined; } })();
      const ours = mig?.state === 'pending' && mig.from === CONFIG_V1_NAME && mig.sha256 === sha256(bytes1) && !!c1 && bindingDifferences(c1, c2).length === 0 && canon(stripMeta(c1)) === canon(stripMeta(c2));
      if (!ours) {
        const diff = c1 ? bindingDifferences(c1, c2) : ['(unreadable)'];
        throw new ConfigAmbiguous(`${AMBIGUOUS_HELP(dir)}${diff.length ? `. The account bindings differ in: ${diff.join(', ')}` : ''}`);
      }
      const j = summarizeJournal(p.journal); checkJournalBinding(c2, j, CONFIG_V2_NAME);
      verifyNew(dir, c1!, j, actions); opts.onStep?.('verified');
      removeOld(dir, p, opts, actions); finalize(dir, c2, opts, actions);
      return { layout: 'v2', path: p.v2, config: validV2(readJson(p.v2), p.v2), actions };
    }
    if (mig) { // v2 only, marker pending: the old file is already gone, only the marker is left
      const j = summarizeJournal(p.journal); checkJournalBinding(c2, j, CONFIG_V2_NAME);
      finalize(dir, c2, opts, actions);
    }
    return { layout: 'v2', path: p.v2, config: validV2(readJson(p.v2), p.v2), actions };
  } finally { unlock(); }
}

function validV2(c: ConfigRecord, path: string, keepMarker = false): ConfigRecord {
  if (c.version !== 2) throw new ConfigAmbiguous(`${path}: configuration version ${String(c.version)} is not understood by this software (expected 2): refusing to continue`);
  if (keepMarker || !c.migration) return c;
  const { migration: _m, ...rest } = c; return rest;
}

function migrate(dir: string, old: ConfigRecord, j: JournalSummary, opts: MigrateOptions, actions: string[]): void {
  const p = configPaths(dir); const step = (s: MigrationStep): void => opts.onStep?.(s);
  step('start');
  checkJournalBinding(old, j, CONFIG_V1_NAME);
  if (old.account !== undefined && typeof old.account !== 'string') throw new ConfigMigrationRefused('the account binding in config.json is not an address string');
  const oldBytes = readFileSync(p.v1);
  const next: ConfigRecord = { ...old, version: 2, migration: { from: CONFIG_V1_NAME, sha256: sha256(oldBytes), state: 'pending', at: (opts.now?.() ?? new Date()).toISOString() } };
  atomicWriteFile(p.v2, JSON.stringify(next, null, 2), dir, (s) => step(s));
  // verify what is on disk now (not what we meant to write): re-read, binding and journal
  verifyNew(dir, old, j, actions); step('verified');
  removeOld(dir, p, opts, actions);
  finalize(dir, readJson(p.v2), opts, actions);
  actions.push(`migrated ${CONFIG_V1_NAME} to ${CONFIG_V2_NAME}`);
}

/** The v2 file on disk equals the old configuration except for the version and the pending marker, names the same account binding, and the journal is intact. */
function verifyNew(dir: string, old: ConfigRecord, j: JournalSummary, _actions: string[]): void {
  const p = configPaths(dir); const now = readJson(p.v2);
  const diff = bindingDifferences(old, now);
  if (now.version !== 2 || diff.length || canon(stripMeta(old)) !== canon(stripMeta(now))) throw new ConfigMigrationRefused(`verification failed: ${CONFIG_V2_NAME} does not match ${CONFIG_V1_NAME}${diff.length ? ` (account binding differs in ${diff.join(', ')})` : ''}. ${CONFIG_V1_NAME} was NOT removed`);
  if (!journalStillIntact(p.journal, j)) throw new ConfigMigrationRefused(`verification failed: the journal is not intact (its earlier content changed or its hash chain no longer verifies). ${CONFIG_V1_NAME} was NOT removed`);
  checkJournalBinding(now, summarizeJournal(p.journal), CONFIG_V2_NAME);
}
function removeOld(dir: string, p: ReturnType<typeof configPaths>, opts: MigrateOptions, actions: string[]): void {
  unlinkSync(p.v1); opts.onStep?.('old-removed');
  fsyncDir(dir); opts.onStep?.('old-removal-synced'); actions.push(`removed ${CONFIG_V1_NAME} after verification`);
}
/** Drop the pending marker (a restored old copy must never be mistaken for our own interrupted migration). */
function finalize(dir: string, c2: ConfigRecord, opts: MigrateOptions, actions: string[]): void {
  const p = configPaths(dir); const { migration: _m, ...rest } = c2;
  atomicWriteFile(p.v2, JSON.stringify(rest, null, 2), dir, (s) => { if (s === 'tmp-written') opts.onStep?.('final-tmp-written'); if (s === 'renamed') opts.onStep?.('final-renamed'); });
  opts.onStep?.('done'); actions.push('migration marker cleared');
}

// ---------------------------------------------------------------------------------------------------------------- saving
/**
 * Save the configuration where the directory's layout says it belongs: `config.v2.json` when it exists or when there is no file yet (a new wallet, `init`); an existing legacy `config.json` stays
 * where it is unless the wallet uses format-2 features. A format-2 configuration over an existing legacy file is written to the legacy file first and migrated by the normal, verified path.
 */
export function saveConfigRecord(dir: string, cfg: ConfigRecord, opts: MigrateOptions = {}): ResolvedConfig {
  mkdirSync(dir, { recursive: true, mode: 0o700 }); try { chmodSync(dir, 0o700); } catch { /* not ours */ }
  const p = configPaths(dir);
  const cur = resolveConfig(dir, { ...opts, migrate: false }); // throws on ambiguity
  const features = usesFormat2(cfg, summarizeJournal(p.journal));
  if (cur.layout === 'v2') { const { migration: _m, ...rest } = cfg; atomicWriteFile(p.v2, JSON.stringify({ ...rest, version: 2 }, null, 2), dir); return { layout: 'v2', path: p.v2, config: { ...rest, version: 2 }, actions: [] }; }
  if (cur.layout === 'none') { // a NEW wallet (init) starts in the v2 layout: no config.json for an older binary to find
    const { migration: _m, ...rest } = cfg; atomicWriteFile(p.v2, JSON.stringify({ ...rest, version: 2 }, null, 2), dir); return { layout: 'v2', path: p.v2, config: { ...rest, version: 2 }, actions: [] }; }
  atomicWriteFile(p.v1, JSON.stringify(cfg, null, 2), dir);
  return features ? resolveConfig(dir, opts) : { layout: 'legacy', path: p.v1, config: cfg, actions: [] };
}

/** Does this directory already hold a wallet (any configuration file, or a journal with entries)? Used to refuse `init` over it. */
export function existingWallet(dir: string): { config: string[]; journalEntries: number } {
  const p = configPaths(dir);
  const config = [p.v1, p.v2].filter((f) => existsSync(f)).map((f) => f.slice(dir.length + 1));
  let journalEntries = 0; if (existsSync(p.journal)) { try { journalEntries = statSync(p.journal).size > 0 ? Math.max(1, summarizeJournal(p.journal).entries) : 0; } catch { journalEntries = 1; } }
  return { config, journalEntries };
}

// ---------------------------------------------------------------------------------------------------------------- foreign-account records
/** Journal records that name a sender account other than the wallet's (an older binary run in a re-initialised directory can append them). Detection only: nothing is refused or removed. */
export function foreignAccountRecords(entries: readonly { seq: number; type: string; data: unknown }[], account: string): { seq: number; type: string; account: string }[] {
  const a = account.toLowerCase(); const out: { seq: number; type: string; account: string }[] = [];
  for (const e of entries) {
    const d = (e.data ?? {}) as Record<string, unknown>;
    const other = e.type === 'op.prepared' && typeof d.sender === 'string' ? d.sender : e.type === 'account.bound' && typeof d.account === 'string' ? d.account : undefined;
    if (other && other.toLowerCase() !== a) out.push({ seq: e.seq, type: e.type, account: other });
  }
  return out;
}
