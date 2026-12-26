// Crash-safe migration of a format-2 wallet configuration (config.json -> config.v2.json): a crash is injected after EVERY step, in-process (the files are left exactly as the step left them) and for two
// steps with a real process exit. After each crash the next start must recover to ONE consistent state with the account binding, the recovery metadata and the journal untouched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { FileStore } from '../src/journal-file.ts';
import { foreignAccountRecords, ConfigAmbiguous, ConfigMigrationRefused, InjectedCrash, MIGRATION_STEPS, existingWallet, resolveConfig, saveConfigRecord, usesFormat2, summarizeJournal, type MigrationStep, type ConfigRecord } from '../src/config-store.ts';

const ACCT = `0x${'ab'.repeat(20)}`; const EXT = `0x${'0e'.repeat(20)}`; const ROT = `0x${'01'.repeat(20)}`;
const CFG = (over: ConfigRecord = {}): ConfigRecord => ({ version: 1, chainId: 1337, rpcUrl: 'http://127.0.0.1:8545', entryPoint: `0x${'43'.repeat(20)}`, schedule: {}, factory: `0x${'22'.repeat(20)}`, salt: `0x${'00'.repeat(32)}`, family: 0, index: 0, signer: 'software', account: ACCT, initialKeys: [ROT, EXT], recoveryKeys: [{ address: EXT, label: 'paper', createdAt: '2026-01-01T00:00:00Z', backupVerified: true }], addresses: { "m/44'/0'": ROT }, ...over });
const sha = (f: string): string => createHash('sha256').update(readFileSync(f)).digest('hex');

async function wallet(opts: { journal?: 'none' | 'v1' | 'v2'; cfg?: ConfigRecord } = {}): Promise<{ dir: string; cfgText: string; journalSha: string | undefined }> {
  const dir = mkdtempSync(join(tmpdir(), 'bunker-cfgmig-'));
  const cfg = opts.cfg ?? CFG(); const cfgText = JSON.stringify(cfg, null, 2); writeFileSync(join(dir, 'config.json'), cfgText, { mode: 0o600 });
  const j = opts.journal ?? 'v2';
  if (j !== 'none') {
    const s = new FileStore(join(dir, 'journal.jsonl'));
    await s.append('journal.init', { v: 1, chainId: 1337, genesisHash: `0x${'11'.repeat(32)}`, entryPoint: `0x${'43'.repeat(20)}`, factory: cfg.factory, family: 0, index: 0, signer: 'software', implementations: [`0x${'33'.repeat(20)}`], nonce: 'n'.repeat(32) });
    await s.append('account.bound', { account: cfg.account ?? ACCT });
    if (j === 'v2') { await s.append('journal.format', { v: 2, firstRecord: 'authority.registered' }); await s.append('authority.registered', { address: EXT, origin: 'external', label: 'paper', account: ACCT }); }
    s.close();
  }
  return { dir, cfgText, journalSha: existsSync(join(dir, 'journal.jsonl')) ? sha(join(dir, 'journal.jsonl')) : undefined };
}
const files = (dir: string): string[] => readdirSync(dir).filter((f) => f !== 'journal.jsonl').sort();
const strip = (c: ConfigRecord): ConfigRecord => { const { version: _v, migration: _m, ...r } = c; return r; };

test('migration happens for a wallet using format-2 features, verified, old file removed, journal byte-identical', async () => {
  const w = await wallet(); const r = resolveConfig(w.dir);
  assert.equal(r.layout, 'v2'); assert.deepEqual(files(w.dir), ['config.v2.json']);
  const now = JSON.parse(readFileSync(join(w.dir, 'config.v2.json'), 'utf8')) as ConfigRecord;
  assert.equal(now.version, 2); assert.equal(now.migration, undefined); assert.deepEqual(strip(now), strip(JSON.parse(w.cfgText)));
  assert.equal(sha(join(w.dir, 'journal.jsonl')), w.journalSha); assert.equal(statSync(join(w.dir, 'config.v2.json')).mode & 0o777, 0o600);
  assert.equal(resolveConfig(w.dir).actions.length, 0); // idempotent
});

test('a format-1 wallet (no recipe, no recovery metadata, format-1 journal) stays on config.json', async () => {
  const c = CFG(); delete c.initialKeys; delete c.recoveryKeys; const w = await wallet({ journal: 'v1', cfg: c });
  assert.equal(usesFormat2(c, summarizeJournal(join(w.dir, 'journal.jsonl'))), false);
  const r = resolveConfig(w.dir); assert.equal(r.layout, 'legacy'); assert.deepEqual(files(w.dir), ['config.json']); assert.equal(readFileSync(join(w.dir, 'config.json'), 'utf8'), w.cfgText);
});
test('a journal format marker alone triggers the migration', async () => {
  const c = CFG(); delete c.initialKeys; delete c.recoveryKeys; const w = await wallet({ journal: 'v2', cfg: c });
  assert.equal(resolveConfig(w.dir).layout, 'v2'); assert.deepEqual(files(w.dir), ['config.v2.json']);
});

for (const crashAfter of MIGRATION_STEPS.filter((s) => s !== 'done')) {
  test(`crash injected after step "${crashAfter}": the next start recovers to one consistent v2 state`, async () => {
    const w = await wallet();
    assert.throws(() => resolveConfig(w.dir, { onStep: (s: MigrationStep) => { if (s === crashAfter) throw new InjectedCrash(s); } }), InjectedCrash);
    const mid = files(w.dir);
    // whatever the crash left: at least one configuration, never none, and the journal is untouched
    assert.ok(mid.some((f) => f === 'config.json' || f === 'config.v2.json'), `state after crash: ${mid.join(',')}`);
    assert.equal(sha(join(w.dir, 'journal.jsonl')), w.journalSha);
    // the stale lock of the crashed (here: same, still alive) process is the one thing that must not block: simulate the process being gone
    rmSync(join(w.dir, 'config.migrate.lock'), { force: true });
    const r = resolveConfig(w.dir);
    assert.equal(r.layout, 'v2'); assert.deepEqual(files(w.dir), ['config.v2.json'], 'one file, no temporary leftovers');
    const now = JSON.parse(readFileSync(join(w.dir, 'config.v2.json'), 'utf8')) as ConfigRecord;
    assert.equal(now.migration, undefined); assert.equal(now.version, 2);
    assert.deepEqual(strip(now), strip(JSON.parse(w.cfgText)), 'account binding, recipe and recovery metadata preserved');
    assert.equal(sha(join(w.dir, 'journal.jsonl')), w.journalSha);
  });
}

test('REAL process exit (not an exception) at the steps around the old file removal', async () => {
  for (const at of ['renamed', 'old-removed', 'final-tmp-written']) {
    const w = await wallet();
    const code = `import('${new URL('../src/config-store.js', import.meta.url).href}').then((m) => { m.resolveConfig(${JSON.stringify(w.dir)}, { onStep: (s) => { if (s === ${JSON.stringify(at)}) process.exit(137); } }); });`;
    const x = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' }); assert.equal(x.status, 137, x.stderr);
    const r = resolveConfig(w.dir); assert.equal(r.layout, 'v2', at); assert.deepEqual(files(w.dir), ['config.v2.json'], at);
    assert.deepEqual(strip(JSON.parse(readFileSync(join(w.dir, 'config.v2.json'), 'utf8'))), strip(JSON.parse(w.cfgText)), at); assert.equal(sha(join(w.dir, 'journal.jsonl')), w.journalSha, at);
  }
});

test('both files present and NOT our interrupted migration: ambiguous, refused, nothing changed', async () => {
  const w = await wallet(); resolveConfig(w.dir);
  const other = CFG({ account: `0x${'cd'.repeat(20)}` }); writeFileSync(join(w.dir, 'config.json'), JSON.stringify(other)); // e.g. an old binary's init, or a restored copy
  const before = [readFileSync(join(w.dir, 'config.json'), 'utf8'), readFileSync(join(w.dir, 'config.v2.json'), 'utf8')];
  assert.throws(() => resolveConfig(w.dir), (e: Error) => e instanceof ConfigAmbiguous && /account/.test(e.message));
  assert.throws(() => saveConfigRecord(w.dir, CFG()), ConfigAmbiguous);
  assert.deepEqual([readFileSync(join(w.dir, 'config.json'), 'utf8'), readFileSync(join(w.dir, 'config.v2.json'), 'utf8')], before);
});
test('both files present, identical content, but no pending marker (restored backup): ambiguous', async () => {
  const w = await wallet(); resolveConfig(w.dir); writeFileSync(join(w.dir, 'config.json'), w.cfgText);
  assert.throws(() => resolveConfig(w.dir), ConfigAmbiguous);
});
test('pending marker but the old file changed since: ambiguous', async () => {
  const w = await wallet();
  assert.throws(() => resolveConfig(w.dir, { onStep: (s) => { if (s === 'renamed') throw new InjectedCrash(s); } }), InjectedCrash); rmSync(join(w.dir, 'config.migrate.lock'), { force: true });
  writeFileSync(join(w.dir, 'config.json'), JSON.stringify({ ...CFG(), rpcUrl: 'http://elsewhere' }));
  assert.throws(() => resolveConfig(w.dir), ConfigAmbiguous);
});
test('config account differs from the journal binding: migration refused, nothing changed', async () => {
  const w = await wallet(); const bad = CFG({ account: `0x${'cd'.repeat(20)}` }); writeFileSync(join(w.dir, 'config.json'), JSON.stringify(bad));
  assert.throws(() => resolveConfig(w.dir), ConfigMigrationRefused); assert.deepEqual(files(w.dir), ['config.json']); assert.equal(sha(join(w.dir, 'journal.jsonl')), w.journalSha);
});
test('corrupt journal (damaged middle line): migration refused', async () => {
  const w = await wallet(); const t = readFileSync(join(w.dir, 'journal.jsonl'), 'utf8').split('\n'); t[1] = t[1]!.slice(0, 20); writeFileSync(join(w.dir, 'journal.jsonl'), t.join('\n'));
  assert.throws(() => resolveConfig(w.dir), ConfigMigrationRefused); assert.deepEqual(files(w.dir), ['config.json']);
});
test('verification failure keeps the old file: a v2 written differently than intended is not accepted', async () => {
  const w = await wallet();
  assert.throws(() => resolveConfig(w.dir, { onStep: (s) => { if (s === 'renamed') { const f = join(w.dir, 'config.v2.json'); const c = JSON.parse(readFileSync(f, 'utf8')); c.account = `0x${'cd'.repeat(20)}`; writeFileSync(f, JSON.stringify(c)); } } }), ConfigMigrationRefused);
  assert.ok(existsSync(join(w.dir, 'config.json')), 'the old file is still there');
});
test('journal modified during the migration (prefix changed): old file kept', async () => {
  const w = await wallet();
  assert.throws(() => resolveConfig(w.dir, { onStep: (s) => { if (s === 'dir-synced') { const f = join(w.dir, 'journal.jsonl'); writeFileSync(f, readFileSync(f, 'utf8').replace('paper', 'pap3r')); } } }), ConfigMigrationRefused);
  assert.ok(existsSync(join(w.dir, 'config.json')));
});
test('journal that GROWS during the migration is fine', async () => {
  const w = await wallet();
  resolveConfig(w.dir, { onStep: (s) => { if (s === 'dir-synced') { const f = join(w.dir, 'journal.jsonl'); const s2 = new FileStore(f); void s2.append('account.implementation', { account: ACCT, recognized: true }); s2.close(); } } });
  assert.deepEqual(files(w.dir), ['config.v2.json']);
});
test('saveConfigRecord: v2 stays v2; an existing legacy file without features stays legacy, with features migrates; ANY new wallet (init) starts v2', async () => {
  const w = await wallet(); resolveConfig(w.dir); saveConfigRecord(w.dir, { ...CFG(), rpcUrl: 'http://x' }); assert.deepEqual(files(w.dir), ['config.v2.json']); assert.equal((JSON.parse(readFileSync(join(w.dir, 'config.v2.json'), 'utf8')) as ConfigRecord).rpcUrl, 'http://x');
  const d = mkdtempSync(join(tmpdir(), 'bunker-cfgmig-')); const c0 = CFG(); delete c0.initialKeys; delete c0.recoveryKeys; delete c0.account;
  writeFileSync(join(d, 'config.json'), JSON.stringify(c0)); saveConfigRecord(d, c0); assert.deepEqual(files(d), ['config.json']); // an existing pre-format-2 wallet
  saveConfigRecord(d, { ...c0, account: ACCT, initialKeys: [ROT, EXT] }); assert.deepEqual(files(d), ['config.v2.json']); // deploy: legacy file migrated by the verified path
  const e = mkdtempSync(join(tmpdir(), 'bunker-cfgmig-')); saveConfigRecord(e, CFG()); assert.deepEqual(files(e), ['config.v2.json']);
  const f = mkdtempSync(join(tmpdir(), 'bunker-cfgmig-')); saveConfigRecord(f, c0); assert.deepEqual(files(f), ['config.v2.json']); assert.equal((JSON.parse(readFileSync(join(f, 'config.v2.json'), 'utf8')) as ConfigRecord).version, 2); // init: no config.json at all
});
test('existingWallet reports configs and journal entries', async () => {
  const w = await wallet(); assert.deepEqual(existingWallet(w.dir), { config: ['config.json'], journalEntries: 4 }); resolveConfig(w.dir); assert.deepEqual(existingWallet(w.dir).config, ['config.v2.json']);
  assert.deepEqual(existingWallet(mkdtempSync(join(tmpdir(), 'bunker-cfgmig-'))), { config: [], journalEntries: 0 });
});
test('foreignAccountRecords flags op.prepared / account.bound of another account only', () => {
  const other = `0x${'cd'.repeat(20)}`;
  const es = [{ seq: 0, type: 'account.bound', data: { account: ACCT } }, { seq: 1, type: 'op.prepared', data: { sender: ACCT } }, { seq: 2, type: 'op.prepared', data: { sender: other } }, { seq: 3, type: 'sign.intent', data: {} }];
  assert.deepEqual(foreignAccountRecords(es, ACCT.toUpperCase().replace('0X', '0x')), [{ seq: 2, type: 'op.prepared', account: other }]);
  assert.deepEqual(foreignAccountRecords(es.slice(0, 2), ACCT), []);
});
