#!/usr/bin/env node
// Format-2 wallet configuration migration (config.json -> config.v2.json) with the REAL new CLI, the REAL published old binary, the dev chain and Rundler (software TEST signer).
//     OLD_CLI=<old-checkout> node tests/wallet/config-migration-e2e.mjs        (old checkout: commit 80dc1ee, built; BUNKER_TEST_GETH / BUNKER_TEST_BUNDLER select the chain)
// Parts: (M) migration of a real wallet, interrupted migration recovered by the CLI; (R) refusals: init over any wallet, deploy over a wallet, ambiguous old/new configurations;
// (O) the OLD binary against the migrated wallet directory incl. `deploy`, and the residual unsafe path (old `init` then old `deploy`), recorded as observed.
// Observations are written as JSON (COMPAT_OUT, default <tmp>/config-migration-observations.json). Nothing is simulated except where a check says "constructed".
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, cpSync, rmSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEther } from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import * as L from '../bundler/e2e/lib.mjs';
import * as W from '@bunker/wallet';
import * as WN from '@bunker/wallet/node';

const OLD_ROOT = process.env.OLD_CLI;
if (!OLD_ROOT || !existsSync(join(OLD_ROOT, 'packages/cli/dist/src/main.js'))) { console.error('set OLD_CLI to a built checkout of the published CLI (commit 80dc1ee)'); process.exit(2); }
const OLD = join(OLD_ROOT, 'packages/cli/dist/src/main.js');
const NEW = new URL('../../packages/cli/dist/src/main.js', import.meta.url).pathname;
const MNEMONIC = 'test test test test test test test test test test test junk';
const SW = ['--insecure-software-seed'];
const PHRASE = 'I control this key independently';
const SINK = '0x000000000000000000000000000000000000cafe';
const results = []; const OBS = [];
const check = (id, title, ok, extra) => { results.push({ id, title, verdict: ok ? 'PASS' : 'FAIL' }); console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${title}`); if (!ok && extra) console.log(String(extra).slice(0, 2500)); };
const oldVersion = spawnSync('git', ['-C', OLD_ROOT, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
console.log(`old binary: ${OLD} (commit ${oldVersion || 'unknown'})`);
const run = (bin, home, args, input = '', env = {}) => { const r = spawnSync('node', [bin, ...args], { env: { ...process.env, BUNKER_HOME: home, BUNKER_TEST_MNEMONIC: MNEMONIC, ...env }, input, encoding: 'utf8', timeout: 170_000 }); return { out: ((r.stdout ?? '') + (r.stderr ?? '')).replace(/\x1b\[[0-9;]*m/g, ''), code: r.status }; };
const sha = (f) => (existsSync(f) ? createHash('sha256').update(readFileSync(f)).digest('hex') : null);
const copyHome = (src, tag) => { const d = mkdtempSync(join(tmpdir(), `bunker-cfgm-${tag}-`)); cpSync(src, d, { recursive: true }); rmSync(join(d, 'journal.jsonl.lock'), { force: true }); return d; };
const files = (h) => readdirSync(h).sort();
const J = (h) => join(h, 'journal.jsonl'); const V2 = (h) => join(h, 'config.v2.json'); const V1 = (h) => join(h, 'config.json');
const cfg2 = (h) => JSON.parse(readFileSync(V2(h), 'utf8'));
const code = async (a) => { const c = await L.pub.getCode({ address: a }); return !!c && c !== '0x'; };
const chainOk = (h) => { try { const es = readFileSync(J(h), 'utf8').split('\n').filter(Boolean).map((l) => { const p = JSON.parse(l); return { ...p, data: W.revive(p.data) }; }); W.verifyChain(es); return es.length; } catch { return -1; } };
const keyless = () => privateKeyToAccount(generatePrivateKey());

// ------------------------------------------------------------------------------------------------ the wallet, built by the NEW CLI
const impl = await L.deploy(L.art(...L.IMPL_ARTIFACT), [(await import('@bunker/core')).ENTRYPOINT_V09]);
const factory = await L.deploy(L.art('BunkerAccountFactory.sol', 'BunkerAccountFactory'), [impl]);
const H = mkdtempSync(join(tmpdir(), 'bunker-cfgm-base-'));
const N = (args, input = '', env = {}) => run(NEW, H, args, input, env);
const INIT = ['init', '--rpc', L.GETH, '--chain-id', String(L.CHAIN_ID), '--schedule', 'prague', '--factory', factory, '--bundler', L.BUNDLER, '--priority-fee-gwei', '1', '--finality-depth', '1', '--signer', 'software'];
let r = N(INIT);
check('M0', 'init writes config.v2.json from the start (no config.json for an older binary to find, even before deploy)', r.code === 0 && files(H).join() === 'config.v2.json' && cfg2(H).version === 2 && cfg2(H).account === undefined, r.out);
const pre = readFileSync(V2(H), 'utf8');
{ const o = run(OLD, H, ['deploy', ...SW], 'yes\n'); check('M0b', 'OLD `deploy` on the init-only directory: no configuration found, nothing deployed or written', o.code !== 0 && /no configuration/.test(o.out) && files(H).join() === 'config.v2.json' && sha(V2(H)) === createHash('sha256').update(pre).digest('hex'), o.out); }
r = N(['eoa', 'create', '--unattended-plaintext']); const eoa = r.out.match(/submission EOA (0x[0-9a-fA-F]{40})/)?.[1];
await L.pub.waitForTransactionReceipt({ hash: await L.wallet.sendTransaction({ to: eoa, value: parseEther('1') }) });
const EXT = keyless();
r = N(['deploy', '--emergency-address', EXT.address, '--label', 'cold storage', ...SW], `${PHRASE}\nyes\n`);
const account = r.out.match(/deployed (0x[0-9a-fA-F]{40})/)?.[1];
check('M1', 'deploy with an external emergency authority: config.v2.json is updated in place (no config.json is ever created): ONLY config.v2.json exists, version 2, account binding + recipe recorded', !!account && files(H).includes('config.v2.json') && !files(H).includes('config.json') && cfg2(H).version === 2 && cfg2(H).account === account && cfg2(H).initialKeys?.length === 2 && cfg2(H).migration === undefined && !files(H).some((f) => f.includes('.tmp-') || f.endsWith('.lock')), `${r.out}\n${files(H)}`);
check('M1b', 'deploy changed nothing else: the init-time settings are preserved verbatim', (() => { const a = JSON.parse(pre); const b = cfg2(H); return Object.keys(a).every((k) => k === 'version' || JSON.stringify(a[k]) === JSON.stringify(b[k])); })());
await L.pub.waitForTransactionReceipt({ hash: await L.wallet.sendTransaction({ to: account, value: parseEther('0.01') }) });
N(['deposit', '--amount', '0.5'], 'yes\n');
r = N(['send', '--to', SINK, '--value', '0.0001', '--yes', ...SW]);
check('M2', 'normal operation on the v2 wallet: included; config stays v2 only', /INCLUDED/.test(r.out) && files(H).includes('config.v2.json') && !files(H).includes('config.json'), r.out);
const journalFormat = readFileSync(J(H), 'utf8').includes('"journal.format"'); const baseConfig = readFileSync(V2(H), 'utf8'); const baseJournalSha = sha(J(H)); const baseEntries = chainOk(H);
check('M3', 'the journal is format 2 (marker + authority.registered), its chain verifies', journalFormat && baseEntries > 0 && readFileSync(J(H), 'utf8').includes('authority.registered'));

// ------------------------------------------------------------------------------------------------ (M) migration of an existing wallet, interrupted migrations
console.log('\n(M) migration of an existing wallet and recovery of interrupted migrations');
const legacyLayout = (tag) => { const d = copyHome(H, tag); const c = cfg2(d); c.version = 1; writeFileSync(V1(d), JSON.stringify(c, null, 2)); rmSync(V2(d)); return d; }; // the layout every wallet made before this change has (constructed from the real v2 wallet)
{
  const d = legacyLayout('legacy'); const before = sha(J(d));
  const s = run(NEW, d, ['status', ...SW]);
  check('M4', 'an existing format-2 wallet with config.json: the first command migrates it (stderr says so), the command itself works, only config.v2.json remains, journal byte-identical, account preserved', s.code === 0 && s.out.includes(account) && /config: migrated config\.json to config\.v2\.json/.test(s.out) && files(d).includes('config.v2.json') && !files(d).includes('config.json') && sha(J(d)) === before && cfg2(d).account === account && cfg2(d).migration === undefined, s.out);
  const s2 = run(NEW, d, ['status', ...SW]); check('M5', 'the second start migrates nothing', s2.code === 0 && !/config:/.test(s2.out));
}
for (const crashAt of ['renamed', 'verified', 'old-removed', 'final-tmp-written']) {
  const d = legacyLayout(`crash-${crashAt}`); const before = sha(J(d));
  const kill = spawnSync(process.execPath, ['--input-type=module', '-e', `import * as WN from '@bunker/wallet/node'; WN.resolveConfig(${JSON.stringify(d)}, { onStep: (s) => { if (s === ${JSON.stringify(crashAt)}) process.exit(137); } });`], { encoding: 'utf8', cwd: new URL('.', import.meta.url).pathname }); const crashed = kill.status === 137; // a REAL process exit at that step
  const mid = files(d).filter((f) => f.startsWith('config')).join(',');
  const s = run(NEW, d, ['status', ...SW]);
  check(`M6-${crashAt}`, `migration interrupted after "${crashAt}" (left: ${mid}): the next CLI start completes it and the command works; one config, journal untouched, account preserved`, crashed && s.code === 0 && s.out.includes(account) && files(d).filter((f) => f.startsWith('config')).join() === 'config.v2.json' && sha(J(d)) === before && cfg2(d).account === account && cfg2(d).migration === undefined && !files(d).some((f) => f.includes('.tmp-')), `${mid}\n${s.out}`);
}

// ------------------------------------------------------------------------------------------------ (R) refusals
console.log('\n(R) refusals');
const unchanged = (d, base) => sha(V2(d)) === base.v2 && sha(V1(d)) === base.v1 && sha(J(d)) === base.j;
const snap = (d) => ({ v2: sha(V2(d)), v1: sha(V1(d)), j: sha(J(d)) });
{
  for (const [tag, d] of [['v2-only', copyHome(H, 'init-v2')], ['legacy-only', legacyLayout('init-v1')]]) {
    const b = snap(d); const x = run(NEW, d, INIT);
    check(`R1-${tag}`, `\`init\` over an existing wallet (${tag}) is refused, nothing written`, x.code !== 0 && /already holds a wallet/.test(x.out) && unchanged(d, b), x.out);
  }
  const d = copyHome(H, 'init-journal'); rmSync(V2(d)); const b = snap(d); const x = run(NEW, d, INIT);
  check('R1-journal-only', '`init` into a directory that has a journal but no configuration is refused (the journal belongs to a wallet)', x.code !== 0 && /already holds a wallet/.test(x.out) && !existsSync(V1(d)) && unchanged(d, b), x.out);
  const e = mkdtempSync(join(tmpdir(), 'bunker-cfgm-empty-')); const y = run(NEW, e, INIT); check('R1-empty', '`init` in an empty directory still works and creates config.v2.json only', y.code === 0 && files(e).join() === 'config.v2.json', y.out);
}
{
  const d = copyHome(H, 'deploy'); const b = snap(d); const x = run(NEW, d, ['deploy', ...SW], 'yes\n');
  check('R2', '`deploy` (different keys) on the existing wallet is refused ("use a new BUNKER_HOME"), nothing changed', x.code !== 0 && /already has account/.test(x.out) && unchanged(d, b), x.out);
  const d2 = copyHome(H, 'deploy-nocfgaccount'); const c = cfg2(d2); delete c.account; delete c.initialKeys; delete c.recoveryKeys; c.version = 1; rmSync(V2(d2)); writeFileSync(V1(d2), JSON.stringify(c, null, 2)); // a config with no account next to a journal that has entries
  const b2 = snap(d2); const x2 = run(NEW, d2, ['deploy', ...SW], 'yes\n');
  check('R3', '`deploy` where the configuration names no account but a journal with entries exists is refused (it would bind a new account to an existing wallet\'s journal)', x2.code !== 0 && /already holds a wallet|has a journal with entries|bound to/.test(x2.out) && !/deployed 0x/.test(x2.out) && sha(J(d2)) === b2.j, x2.out);
}
{ // ambiguous: both files, different account binding / no marker; made with the REAL old binary's init (below) and constructed variants
  const d = copyHome(H, 'amb1'); const c = cfg2(d); c.version = 1; c.account = `0x${'cd'.repeat(20)}`; writeFileSync(V1(d), JSON.stringify(c, null, 2));
  const b = snap(d); const outs = [['status', ...SW], ['account'], ['ops'], ['send', '--to', SINK, '--value', '0.0001', '--yes', ...SW], ['deploy', ...SW], INIT].map((a) => run(NEW, d, a, 'yes\n'));
  check('R4', 'both files present with a DIFFERENT account binding: EVERY command (status, account, ops, send, deploy, init) refuses and names the difference; nothing is changed', outs.every((x) => x.code !== 0 && (/BOTH config\.json and config\.v2\.json/.test(x.out) || /already holds a wallet/.test(x.out))) && unchanged(d, b), outs.map((x) => x.out).join('\n---\n'));
  const d2 = copyHome(H, 'amb2'); writeFileSync(V1(d2), baseConfig.replace('"version": 2', '"version": 1')); const b2 = snap(d2); const x = run(NEW, d2, ['status', ...SW]);
  check('R5', 'both files present with an IDENTICAL binding but no pending marker (a restored backup): refused, not guessed', x.code !== 0 && /BOTH config\.json and config\.v2\.json/.test(x.out) && unchanged(d2, b2), x.out);
}

// ------------------------------------------------------------------------------------------------ (O) the OLD binary
console.log('\n(O) the real old binary (80dc1ee) against the migrated wallet directory');
const oldRows = [];
const oldRun = (id, d, args, input = '') => { const before = { v2: sha(V2(d)), j: sha(J(d)), files: files(d).join() }; const x = run(OLD, d, args, input); const row = { id, args: args.join(' '), code: x.code, out: x.out.slice(0, 1500), filesBefore: before.files, filesAfter: files(d).join(), v2Unchanged: sha(V2(d)) === before.v2, journalUnchanged: sha(J(d)) === before.j, journalChainOk: chainOk(d) > 0 }; oldRows.push(row); OBS.push(row); console.log(`  [old] ${id}: exit ${x.code}; files ${row.filesAfter}; v2 unchanged ${row.v2Unchanged}; journal unchanged ${row.journalUnchanged}`); return { ...x, ...row }; };
{
  const d = copyHome(H, 'old'); const accounts0 = await code(account);
  const A = {};
  for (const [id, args, input] of [['status', ['status', ...SW]], ['account', ['account']], ['ops', ['ops']], ['keys-list', ['keys', 'list', ...SW]], ['send', ['send', '--to', SINK, '--value', '0.0001', '--yes', ...SW]], ['rotate', ['rotate', '--yes', ...SW]], ['deposit', ['deposit', '--amount', '0.01'], 'yes\n'], ['submit', ['submit', `0x${'00'.repeat(32)}`]], ['reconcile', ['reconcile', ...SW]], ['deploy', ['deploy', ...SW], 'yes\n'], ['deploy-yes-twice', ['deploy', '--yes', ...SW], 'yes\nyes\nyes\n']]) A[id] = oldRun(id, d, args, input ?? '');
  check('O1', 'OLD binary on the migrated directory: every one of status, account, keys list, send, rotate, deposit, submit, reconcile and DEPLOY fails with "no configuration ... run `bunker init` first"; no config.json appears; config.v2.json and the journal are byte-identical afterwards. (`ops` needs no configuration: it reads the journal only, exit 0, read-only)', Object.values(A).filter((x) => x.id !== 'ops').every((x) => x.code !== 0 && /no configuration/.test(x.out) && x.filesAfter === x.filesBefore && x.v2Unchanged && x.journalUnchanged) && A.ops.code === 0 && A.ops.journalUnchanged && A.ops.filesAfter === A.ops.filesBefore, JSON.stringify(Object.values(A).map((x) => [x.id, x.code, x.out.slice(0, 80)])));
  check('O2', 'OLD `deploy` in particular: exit != 0, deploys nothing, does not touch the account binding (the new binary still reports the same account)', A.deploy.code !== 0 && !/deployed 0x/.test(A.deploy.out) && run(NEW, d, ['account']).out.trim() === account && sha(J(d)) === baseJournalSha && sha(V2(d)) === sha(V2(H)));
  void accounts0;
  const s = run(NEW, d, ['status', ...SW]); check('O3', 'the new binary continues normally on that directory afterwards', s.code === 0 && s.out.includes(account) && files(d).join() === files(H).join());
}
{ // the residual UNSAFE path: the user initialises over the existing wallet with the old binary, then deploys
  const d = copyHome(H, 'old-init'); const baseJ = sha(J(d)); const v2Before = sha(V2(d));
  const OI = ['init', '--rpc', L.GETH, '--chain-id', String(L.CHAIN_ID), '--schedule', 'prague', '--factory', factory, '--bundler', L.BUNDLER, '--priority-fee-gwei', '1', '--finality-depth', '1', '--signer', 'software'];
  const i = oldRun('old-init', d, OI);
  const n = ['status', 'account', 'ops'].map((c) => run(NEW, d, [c, ...(c === 'status' ? SW : [])]));
  check('O4', 'RESIDUAL (observed): the OLD `init` over the existing wallet directory is accepted (exit 0) and creates a fresh config.json (no account); it neither reads nor writes config.v2.json or the journal', i.code === 0 && existsSync(V1(d)) && !('account' in JSON.parse(readFileSync(V1(d), 'utf8'))) && sha(V2(d)) === v2Before && sha(J(d)) === baseJ, i.out);
  check('O5', 'the NEW binary now sees both files with different bindings and refuses every command (status, account, ops), changing nothing', n.every((x) => x.code !== 0 && /BOTH config\.json and config\.v2\.json/.test(x.out)) && sha(V2(d)) === v2Before && sha(J(d)) === baseJ, n.map((x) => x.out).join('\n'));
  const dep = oldRun('old-deploy-after-old-init', d, ['deploy', ...SW], 'yes\n');
  const other = existsSync(V1(d)) ? JSON.parse(readFileSync(V1(d), 'utf8')).account : undefined;
  check('O6', 'RESIDUAL UNSAFE (observed): after that old `init`, the OLD `deploy` deploys a DIFFERENT account (derived keys only) and writes it into the NEW config.json; config.v2.json (the original account binding) and the journal are untouched', dep.code === 0 && /deployed 0x/.test(dep.out) && !!other && other.toLowerCase() !== account.toLowerCase() && (await code(other)) && cfg2(d).account === account && sha(V2(d)) === v2Before && sha(J(d)) === baseJ, dep.out);
  const after = {}; for (const [id, args] of [['status', ['status', ...SW]], ['ops', ['ops']], ['keys-list', ['keys', 'list', ...SW]], ['reconcile', ['reconcile', ...SW]]]) after[id] = oldRun(`old-${id}-in-reinitialised-dir`, d, args);
  const chainLen = chainOk(d);
  check('O7', 'OBSERVED: the OLD binary run in that re-initialised directory (it now has its own config.json) opens the original journal; the journal stays a valid hash chain, its earlier entries are byte-identical (prefix), and the original config.v2.json is untouched', chainLen >= baseEntries && readFileSync(J(d), 'utf8').startsWith(readFileSync(J(H), 'utf8').slice(0, readFileSync(J(H), 'utf8').length)) && sha(V2(d)) === v2Before, JSON.stringify(Object.values(after).map((x) => [x.id, x.code, x.out.slice(0, 200)])));
  // can the old binary now WRITE into the original journal on behalf of its other account?
  await L.pub.waitForTransactionReceipt({ hash: await L.wallet.sendTransaction({ to: other, value: parseEther('0.01') }) }); // fund the OTHER account the old deploy created, so that its send is not refused for a reverting simulation
  const sj = oldRun('old-send-in-reinitialised-dir', d, ['send', '--to', SINK, '--value', '0.0001', '--yes', '--no-submit', ...SW]);
  const grown = chainOk(d); const appended = readFileSync(J(d), 'utf8').split('\n').filter(Boolean).slice(baseEntries).map((l) => JSON.parse(l).type);
  console.log(`  observed: old send in the re-initialised directory: exit ${sj.code}; appended to the original journal: [${appended.join(',')}]; chain entries ${baseEntries} -> ${grown}; output: ${sj.out.slice(0, 300).replace(/\n/g, ' | ')}`);
  OBS.push({ id: 'old-send-appended', appended, chainEntriesBefore: baseEntries, chainEntriesAfter: grown });
  check('O10', 'OBSERVED (recorded, whatever it is): the old binary run `send --no-submit` in the re-initialised directory; the original journal remains a valid hash chain with an intact prefix', grown >= baseEntries && sha(V2(d)) === v2Before, `${sj.out}`);
  { const e = copyHome(d, 'after-old-send'); rmSync(V1(e)); const ns = run(NEW, e, ['status', ...SW]); const no = run(NEW, e, ['ops']);
    console.log(`  observed: after the stray config.json is removed, NEW status: exit ${ns.code}: ${ns.out.slice(0, 400).replace(/\n/g, ' | ')}\n            NEW ops: exit ${no.code}: ${no.out.slice(0, 300).replace(/\n/g, ' | ')}`);
    OBS.push({ id: 'new-after-old-send', status: { code: ns.code, out: ns.out.slice(0, 1500) }, ops: { code: no.code, out: no.out.slice(0, 1500) }, journalEntriesAfterOldSend: grown });
    check('O11', 'the NEW binary reading the original wallet after the old binary wrote records for the OTHER account WARNS prominently on `status` and `ops` (DIFFERENT account, names it) and does not lock the user out (exit 0)', ns.code === 0 && no.code === 0 && /WARNING: the journal contains \d+ record\(s\) for a DIFFERENT account/.test(ns.out) && ns.out.includes(other) && /DIFFERENT account/.test(no.out), ns.out + no.out); }
  const nn = run(NEW, d, ['status', ...SW]); check('O8', 'the NEW binary still refuses that directory (ambiguous) and never picks one of the two accounts', nn.code !== 0 && /BOTH config\.json and config\.v2\.json/.test(nn.out), nn.out);
  // recovery for the user: the message says to move the unwanted config.json away; then the wallet works again with its original account
  rmSync(V1(d)); const back = run(NEW, d, ['status', ...SW]);
  check('O9', 'after the user removes the stray config.json (as the message instructs), the original wallet works again with its original account', back.code === 0 && back.out.includes(account), back.out);
  console.log(`  observed: the old binary's \`deploy\` created account ${other}; the original account ${account}; old journal reads after the old init: ${JSON.stringify(after.status.out.slice(0, 200))}`);
}

const out = process.env.COMPAT_OUT ?? join(tmpdir(), 'config-migration-observations.json'); writeFileSync(out, JSON.stringify({ oldBinary: oldVersion, rows: OBS }, null, 2)); console.log(`observations: ${out}`);
const fail = results.filter((x) => x.verdict === 'FAIL'); console.log(`\n${results.length - fail.length} PASS, ${fail.length} FAIL`); process.exit(fail.length ? 1 : 0);
