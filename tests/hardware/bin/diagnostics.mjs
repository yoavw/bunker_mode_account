#!/usr/bin/env node
// Bunker Mode hardware diagnostics (Node). Never broadcasts, never needs funds.
import { writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const SUITES = ['quick', 'standard', 'full', 'safety', 'focus', 'transition', 'path8']; // kept in sync with src/plan.mjs (checked below)

const here = dirname(fileURLToPath(import.meta.url));
const list = (v) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const { values: a, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    suite: { type: 'string', default: 'standard' }, out: { type: 'string', default: './reports' },
    only: { type: 'string' }, skip: { type: 'string' }, resume: { type: 'string' }, force: { type: 'boolean', default: false }, list: { type: 'boolean', default: false },
    'trezor-safety-workflow': { type: 'boolean', default: false }, 'trezor-transition': { type: 'boolean', default: false },
    'no-ask': { type: 'boolean', default: false }, 'no-pause': { type: 'boolean', default: false }, 'skip-preflight': { type: 'boolean', default: false },
    model: { type: 'string' }, firmware: { type: 'string' }, 'app-version': { type: 'string' }, notes: { type: 'string' },
    mock: { type: 'string' }, salt: { type: 'string' }, yes: { type: 'boolean', default: false }, help: { type: 'boolean', default: false },
  },
});
const family = positionals[0];
if (a.help || !['ledger', 'trezor'].includes(family)) {
  console.log(`usage: node bin/diagnostics.mjs <ledger|trezor> [options]
  --suite ${SUITES.join('|')}      (focus = only the unresolved D2 questions; transition = only the Trezor Strict->Prompt->Strict test)
  --only ID|GROUP|PREFIX*,...   run only these tests (see --list)       --skip ...   leave these out
  --resume reports/X.json       carry over established results (same device, same conditions); run only what is missing
  --force                       with --resume: repeat everything selected anyway
  --list                        print the tests this command would run, with what each asks of you, and exit
  --trezor-safety-workflow      Trezor: ask consent to enable TEMPORARY Prompt mode for the run, restore Strict afterwards
  --trezor-transition           shorthand for --suite transition --trezor-safety-workflow
  --no-pause                    show the announcement before each test but do not wait for Enter
  --no-ask                      no pauses and no questions at all (automatic capture only)
  --model/--firmware/--app-version/--notes   optional hints (the detected device is authoritative)
  --skip-preflight --yes --out DIR
Run with exactly one device connected and unlocked (Ledger: Ethereum app open).`);
  process.exit(a.help ? 0 : 2);
}
if (a['trezor-transition']) { a['trezor-safety-workflow'] = true; if (!process.argv.includes('--suite')) a.suite = 'transition'; }
if (a['trezor-safety-workflow'] && !process.argv.includes('--suite')) a.suite = 'safety';
if (!SUITES.includes(a.suite)) { console.error(`bad --suite (one of ${SUITES.join(', ')})`); process.exit(2); }
if (a.suite === 'transition' && !a['trezor-safety-workflow']) a['trezor-safety-workflow'] = true;
const only = list(a.only); const skip = list(a.skip);

// ---- host preflight: before anything touches a device -----------------------------------------
// Must run BEFORE any workspace module is imported: the preflight also builds packages/core and packages/signer-trezor.
if (!a['skip-preflight']) {
  const r = spawnSync(process.execPath, [join(here, 'preflight.mjs'), family], { encoding: 'utf8' });
  if (r.status !== 0) { console.error(r.stdout + r.stderr); process.exit(2); }
  console.log('host preflight passed (toolchain, dependencies, build, local signature verification). No device contacted yet.');
}

const { runSuite, selectPlan } = await import('../src/runner.mjs');
const { analyse, humanSummary } = await import('../src/report.mjs');
const { buildPlan, SUITES: PLAN_SUITES } = await import('../src/plan.mjs');
const { TEST_PATHS, formatPath } = await import('../src/paths.mjs');
const { announce, automaticSummary, DISPLAY_CHOICES, NEWLINE_CHOICES } = await import('../src/interact.mjs');
if (JSON.stringify(PLAN_SUITES) !== JSON.stringify(SUITES)) throw new Error('suite list out of sync with src/plan.mjs');

// ---- --list: what would run, and what it asks of the human ------------------------------------
if (a.list) {
  const { plan, unmatched } = selectPlan(buildPlan(a.suite, { family }), { only, skip });
  console.log(`Tests for ${family} / suite ${a.suite}${only.length ? ' / only ' + only.join(',') : ''} (${plan.length}):\n`);
  for (const t of plan) {
    const human = t.kind === 'sign' ? `SIGN, asks you to observe: ${(t.observe ?? []).join(', ') || 'nothing'}` : t.observe?.length ? `device prompt possible; observe: ${t.observe.join(', ')}` : 'no interaction';
    console.log(`  ${t.id.padEnd(46)} [${t.group}] ${human}`);
  }
  if (unmatched.length) console.log(`\nselectors that matched nothing: ${unmatched.join(', ')}`);
  process.exit(0);
}

console.log(`
=============================== READ FIRST ===============================
 * This tool NEVER broadcasts transactions, needs no funds, and does not
   export seeds, private keys or xpubs.
 * It derives addresses (no on-screen display) and, in the signing tests,
   asks the device to sign SYNTHETIC messages. Read every device screen.
 * Before each test that needs you, the tool tells you what is about to happen
   and what to count or note; it asks for your observations IMMEDIATELY after
   that one operation. "unknown" and skipping are always fine and never a failure.
 * Signing tests use ONLY these dedicated test paths (public keys of these
   keys become visible to this host and are ephemeral test keys):
     ${formatPath(TEST_PATHS.strictShaped.path)}
     ${formatPath(TEST_PATHS.hardened.path)}
   NEVER use keys from these paths as a bunker-mode authority.
 * Your regular wallet paths (m/44'/60'/0'/0/x ...) are only DERIVED, never signed with.
 * Trezor safety checks are only OBSERVED. This tool never changes them.
   ONLY with --trezor-safety-workflow / --trezor-transition (and only on a device
   in Strict mode): after you type explicit consent, the tool asks the device for
   TEMPORARY Prompt mode (you confirm on the device), runs the tests, then asks
   the device to go back to Strict. Never PromptAlways. A device already in a
   Prompt mode is never modified. Restarting the Trezor always restores Strict.
==========================================================================`);

let adapter;
if (a.mock) {
  const { makeMockAdapter } = await import('../src/adapters/mock.mjs');
  adapter = makeMockAdapter({ family, policy: a.mock });
} else if (family === 'ledger') {
  adapter = (await import('../src/adapters/ledger-node.mjs')).ledgerNodeHid();
}

const rl = (process.stdin.isTTY && !a['no-ask']) ? createInterface({ input: process.stdin, output: process.stdout }) : null;
rl?.on('close', () => { if (!globalThis.__diagDone) { console.error('\nInput closed before the run finished (Ctrl-D?). Stopping; if a device operation was pending, finish or reject it on the device.'); process.exit(1); } });
if (rl && !a.yes) {
  let ans = '';
  try { ans = await rl.question('Type "yes" (or "y") to continue: '); }
  catch (e) { console.error(`\nNo answer could be read from the terminal (${e?.message ?? e}). Nothing was done. Re-run in an interactive terminal, or pass --yes.`); process.exit(1); }
  if (!['yes', 'y'].includes(ans.trim().toLowerCase())) { console.error(`\nNot confirmed (you entered "${ans.trim().slice(0, 20)}"). Nothing was done and no device was contacted. Re-run and type yes, or pass --yes.`); process.exit(1); }
}
if (!adapter && !a.mock) {
  const { trezorDirectNode } = await import('../src/adapters/trezor-direct-node.mjs');
  const requestConsent = rl ? async (c) => {
    console.log(`\n--- ${c.title} ---`);
    for (const r of c.reasons) console.log(` WHY : ${r}`);
    for (const r of c.sideEffects) console.log(` NOTE: ${r}`);
    console.log(` PLAN: ${c.restorePlan}`);
    console.log(' DURING THIS STEP (count now): the Trezor will ask for a hold-to-confirm to enable Prompt mode, and later a confirmation to restore Strict.');
    const ans = await rl.question('Type "relax" to request temporary Prompt mode on the device, anything else to decline: ');
    return ans.trim().toLowerCase() === 'relax';
  } : null;
  adapter = trezorDirectNode({ safetyWorkflow: a['trezor-safety-workflow'], requestConsent, notify: (e) => console.log(`[safety] ${JSON.stringify(e)}`) });
}

// ---- manual-observation protocol: announce BEFORE, observe IMMEDIATELY AFTER ------------------
const num = (s) => { const t = s.trim().toLowerCase(); if (t === '') return null; if (t === 'u' || t === 'unknown') return 'unknown'; const n = Number(t); return Number.isInteger(n) && n >= 0 ? n : 'unknown'; };
const menu = async (title, choices) => {
  const lines = choices.map(([, label], i) => `${i + 1}) ${label}`).join('   ');
  const c = (await rl.question(`  ${title}\n     ${lines}   (Enter = not recorded): `)).trim();
  if (c === '') return null;
  const idx = Number(c) - 1; return choices[idx]?.[0] ?? 'unknown';
};
const interact = rl ? {
  async before({ test, ctx }) {
    console.log('\n' + announce(test, ctx));
    if (a['no-pause']) return 'go';
    const r = (await rl.question('  [Enter] start   [s] skip this test (recorded as skipped, not failed)   [q] stop the run: ')).trim().toLowerCase();
    return r === 's' ? 'skip' : r === 'q' ? 'abort' : 'go';
  },
  async after({ test, automatic }) {
    console.log(`\n  Done. Automatically captured: ${automaticSummary(automatic)}`);
    const o = {};
    for (const k of test.observe ?? []) {
      if (k === 'display') o.display = await menu('What did the device show for the message?', DISPLAY_CHOICES);
      else if (k === 'newlines') o.newlines = await menu('How did the line breaks look?', NEWLINE_CHOICES);
      else if (k === 'screens') o.screens = num(await rl.question('  Screens/pages you went through (number, u = unknown, Enter = not recorded): '));
      else if (k === 'confirmations') o.confirmations = num(await rl.question('  Physical confirmations (presses/taps/holds) (number, u = unknown, Enter = not recorded): '));
      else if (k === 'fields') o.fields = (await rl.question('  EIP-712 fields shown (short note; u = unknown; Enter = not recorded): ')).trim().slice(0, 160) || null;
    }
    const note = (await rl.question('  Anything else worth noting? (no addresses/secrets; Enter = none): ')).trim().slice(0, 160);
    if (note) o.note = note;
    return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined));
  },
} : null;

const userSupplied = Object.fromEntries(Object.entries({ model: a.model, firmware: a.firmware, appVersion: a['app-version'], notes: a.notes }).filter(([, v]) => v));
let resume = null;
if (a.resume) {
  try { resume = JSON.parse(readFileSync(a.resume, 'utf8')); } catch (e) { console.error(`cannot read --resume file: ${e.message}`); process.exit(2); }
  if (!resume.tests || !resume.family) { console.error('--resume file is not a diagnostics report'); process.exit(2); }
  if (/^MOCK/.test(resume.resultType ?? '') && !a.mock) { console.error('refusing to resume from a MOCK report'); process.exit(2); }
}
const report = await runSuite({
  adapter, suite: a.suite, interact, salt: a.salt, userSupplied, only, skip, resume, force: a.force,
  onProgress: (r) => console.log(`${(r.status ?? '').padEnd(14)} ${r.id}${r.carriedOver ? '  (carried over)' : ''}${r.error ? `  [${r.error.category}${r.error.statusCode ? ' ' + r.error.statusCode : ''}] ${r.error.message.slice(0, 100)}` : ''}${r.reason && !r.error ? '  // ' + r.reason.slice(0, 100) : ''}${r.devicePrompts?.length ? '  (device prompt: ' + r.devicePrompts.join(',') + ')' : ''}`),
});
globalThis.__diagDone = true;
rl?.close();
report.analysis = analyse(report);
mkdirSync(a.out, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const base = `${a.out}/hwdiag-${family}-node-${a.suite}${a['trezor-safety-workflow'] ? '-safetyworkflow' : ''}-${stamp}`;
writeFileSync(`${base}.json`, JSON.stringify(report, null, 2));
const summary = humanSummary(report);
writeFileSync(`${base}.txt`, summary);
console.log('\n' + summary);
console.log(`\nReports written:\n  ${base}.json\n  ${base}.txt\nPlease review them, then send both files back.${a.resume ? '' : '\nTo add missing results later without repeating these: --resume ' + base + '.json'}`);
process.exit(0);
