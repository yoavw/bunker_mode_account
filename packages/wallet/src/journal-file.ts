// Node file backend of the journal (fsync before every append resolves). Not part of the platform-free root export: import it from `@bunker/wallet/node`.
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync, writeSync, chmodSync, constants, fstatSync, ftruncateSync } from 'node:fs';
import { dirname } from 'node:path';
import { buildEntry, canonical, headOf, JournalCorrupt, JournalLocked, JournalConflict, revive, verifyChain, type AppendOptions, type Durability, type JournalEntry, type Store } from './journal.ts';

export interface FileStoreOptions { /** called when a damaged tail was discarded on open */ onRecovered?: (info: { keptEntries: number; discardedBytes: number; savedTo: string }) => void }

export class FileStore implements Store {
  readonly durability: Durability = 'fsync';
  private fd: number;
  private entries: JournalEntry[];
  private readonly lockPath: string;
  private closed = false;
  readonly path: string;
  recovered: { keptEntries: number; discardedBytes: number; savedTo: string } | null = null;

  constructor(path: string, opts: FileStoreOptions = {}) {
    this.path = path;
    const dir = dirname(path);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { chmodSync(dir, 0o700); } catch { /* not ours to change */ }
    this.lockPath = `${path}.lock`;
    this.acquire();
    try {
      this.fd = openSync(path, constants.O_RDWR | constants.O_CREAT, 0o600);
      try { chmodSync(path, 0o600); } catch { /* best effort */ }
      const text = readFileSync(this.fd, 'utf8');
      const { entries, goodBytes, needsNewline } = FileStore.parse(text);
      if (goodBytes < Buffer.byteLength(text)) {
        // a damaged/half-written tail: keep a copy for forensics, then cut the file back to the last intact entry
        const savedTo = `${path}.partial-${Date.now()}`;
        const discarded = Buffer.from(text).subarray(goodBytes);
        writeFileSync(savedTo, discarded, { mode: 0o600 });
        ftruncateSync(this.fd, goodBytes);
        fsyncSync(this.fd);
        this.recovered = { keptEntries: entries.length, discardedBytes: discarded.length, savedTo };
        opts.onRecovered?.(this.recovered);
      }
      verifyChain(entries);
      if (needsNewline) { writeSync(this.fd, '\n', goodBytes); fsyncSync(this.fd); }
      this.entries = entries;
    } catch (e) { this.release(); throw e; }
  }

  /** Parse the file. A damaged or unterminated LAST line is an interrupted write and is cut off (an unterminated line that still parses is kept: only its newline was lost); damage anywhere else is corruption. */
  private static parse(text: string): { entries: JournalEntry[]; goodBytes: number; needsNewline: boolean } {
    const entries: JournalEntry[] = [];
    const lines = text.split('\n');
    const tryParse = (line: string): JournalEntry | null => {
      try { const p = JSON.parse(line); return { ...p, data: revive(p.data) } as JournalEntry; } catch { return null; }
    };
    let good = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const last = i === lines.length - 1;
      if (last && line === '') break; // the file ends with a newline: clean
      const parsed = tryParse(line);
      if (!parsed) {
        if (last || (i === lines.length - 2 && lines[lines.length - 1] === '')) return { entries, goodBytes: good, needsNewline: false };
        throw new JournalCorrupt(`line ${i + 1} is damaged but is not the last line`);
      }
      entries.push(parsed);
      good += Buffer.byteLength(line) + (last ? 0 : 1);
      if (last) return { entries, goodBytes: good, needsNewline: true };
    }
    return { entries, goodBytes: good, needsNewline: false };
  }

  private acquire(): void {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(this.lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
        writeSync(fd, String(process.pid));
        closeSync(fd);
        return;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        let pid = NaN;
        try { pid = Number(readFileSync(this.lockPath, 'utf8')); } catch { /* raced */ }
        let alive = true;
        if (Number.isInteger(pid) && pid > 0) { try { process.kill(pid, 0); } catch (k) { alive = (k as NodeJS.ErrnoException).code === 'EPERM'; } }
        if (alive) throw new JournalLocked(`journal ${this.path} is in use by process ${pid}`);
        try { unlinkSync(this.lockPath); } catch { /* raced */ }
      }
    }
    throw new JournalLocked(`could not take the journal lock ${this.lockPath}`);
  }
  private release(): void { try { unlinkSync(this.lockPath); } catch { /* already gone */ } }

  /** Durable before the promise resolves: the entry is written and fsynced. Callers rely on this for "persist intent BEFORE the effect". */
  async append(type: string, data: unknown, opts: AppendOptions = {}): Promise<JournalEntry> {
    if (this.closed) throw new Error('journal is closed');
    if (opts.expectedLength !== undefined && opts.expectedLength !== this.entries.length) throw new JournalConflict(opts.expectedLength, this.entries.length);
    const h = headOf(this.entries); const e = buildEntry(h.length, h.lastHash, type, data);
    this.writeLines([e]); this.written.add(e);
    return e;
  }
  private readonly written = new WeakSet<JournalEntry>();
  durabilityOf(entry: JournalEntry): Durability | undefined { return this.written.has(entry) ? 'fsync' : undefined; }
  async appendEntries(entries: readonly JournalEntry[], opts: AppendOptions = {}): Promise<void> {
    if (this.closed) throw new Error('journal is closed');
    if (opts.expectedLength !== undefined && opts.expectedLength !== this.entries.length) throw new JournalConflict(opts.expectedLength, this.entries.length);
    verifyChain(entries, headOf(this.entries)); this.writeLines(entries);
  }
  private writeLines(es: readonly JournalEntry[]): void {
    const text = es.map((e) => `${JSON.stringify({ ...e, data: JSON.parse(canonical(e.data)) })}\n`).join('');
    const size = fstatSync(this.fd).size;
    writeSync(this.fd, text, size); // positional append at the known end
    fsyncSync(this.fd);
    for (const e of es) this.entries.push({ ...e, data: revive(JSON.parse(canonical(e.data))) });
  }
  async refresh(): Promise<void> { /* one process holds the exclusive lock: nothing else writes */ }
  readAll(): JournalEntry[] { return this.entries.map((e) => ({ ...e })); }
  close(): void { if (this.closed) return; this.closed = true; closeSync(this.fd); this.release(); }
}

