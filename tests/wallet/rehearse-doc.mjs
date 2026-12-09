#!/usr/bin/env node
// Executes the shell commands of docs/HARDWARE_E2E.md EXACTLY as written, with the software TEST signer substituted for the device, so that the
// instructions can be shown to work as documented. Only the device is replaced: `source tests/wallet/hw-env.sh ledger|trezor` becomes `... software`;
// physical actions (reject on the device, unplugging) are simulated through BUNKER_TEST_FAULT where the block says so.
// A block is a ```bash fence preceded by an HTML comment  <!-- run {"expect":["regex"],"fault":"reject","skip":"reason","input":"yes\n"} -->
// Every block is run in a fresh bash that first sources hw-env.sh (the doc says: keep using the terminal where you sourced it).
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
// usage: node rehearse-doc.mjs [doc ...] [--only id,id]   (default: docs/HARDWARE_E2E.md). For the software procedure:
//        node rehearse-doc.mjs docs/DEV_ENVIRONMENT.md docs/SOFTWARE_E2E.md   (profile `rehearsal`, its own mnemonic; shell variables persist across blocks like in one terminal)
const argv = process.argv.slice(2);
const oi = argv.indexOf('--only');
const only = oi >= 0 ? argv[oi + 1] : undefined;
const docs = argv.filter((a, i) => !a.startsWith('--') && argv[i - 1] !== '--only');
if (!docs.length) docs.push('docs/HARDWARE_E2E.md');
const software = docs.some((d) => /SOFTWARE_E2E/.test(d));
const blocks = docs.flatMap((d) => [...readFileSync(join(root, d), 'utf8').matchAll(/<!-- run (\{.*?\}) -->\s*```bash\n([\s\S]*?)```/g)].map((m) => ({ opts: JSON.parse(m[1]), cmd: m[2], doc: d })));
const results = []; let transcript = '';
rmSync(join(root, '.bunker-dev', 'software'), { recursive: true, force: true });
if (software && !only) { rmSync(join(root, '.bunker-dev', 'sw-rehearsal'), { recursive: true, force: true }); rmSync(join(root, '.bunker-dev', 'sw-rehearsal.mnemonic'), { force: true }); }
const STATE = join(root, '.bunker-dev', 'rehearsal-vars.sh');
if (!only) rmSync(STATE, { force: true });
const env = { ...process.env, PATH: `${process.env.FORGE_DIR ?? ''}:${process.env.PATH}`, ...(software ? { SW_PROFILE: 'rehearsal' } : {}) };
let n = 0;
for (const b of blocks) {
  n++;
  const id = b.opts.id ?? `block${n}`;
  if (only && id !== only && !String(only).split(',').includes(id)) continue;
  if (b.opts.skip) { results.push({ id, verdict: 'SKIPPED', why: b.opts.skip }); console.log(`SKIP ${id}: ${b.opts.skip}`); continue; }
  const cmd = b.cmd.replace(/source tests\/wallet\/hw-env\.sh (ledger|trezor)/g, 'source tests/wallet/hw-env.sh software').replace(/source tests\/wallet\/sw-env\.sh interactive/g, 'source tests/wallet/sw-env.sh rehearsal');
  const envSrc = software ? 'source tests/wallet/sw-env.sh >/dev/null' : 'source tests/wallet/hw-env.sh software >/dev/null';
  const pre = (/(hw|sw)-env\.sh/.test(cmd) ? '' : `${envSrc}\n`) + `[ -f ${STATE} ] && source ${STATE} 2>/dev/null\n`;
  const post = `\n__rc=$?\n{ for v in $(compgen -v | grep -E '^[A-Z][A-Z0-9_]*$'); do case $v in BASH*|UID|EUID|PPID|SHELLOPTS|OPTERR|OPTIND|PIPESTATUS|LINES|COLUMNS|BUNKER_TEST_FAULT) ;; *) declare -p $v 2>/dev/null | grep -v '^declare -[a-zA-Z]*r' ;; esac; done; } > ${STATE}.new 2>/dev/null; mv ${STATE}.new ${STATE}\nexit $__rc\n`;
  const r = spawnSync('bash', ['-c', `set -o pipefail\n${pre}${cmd}${post}`], { cwd: root, env: { ...env, ...(b.opts.fault ? { BUNKER_TEST_FAULT: b.opts.fault } : {}) }, input: b.opts.input ?? 'yes\n', encoding: 'utf8', timeout: 400_000 });
  const out = (r.stdout ?? '') + (r.stderr ?? '');
  transcript += `\n##### ${id}\n$ ${cmd}\n${out}\n(exit ${r.status})\n`;
  const problems = [];
  for (const rx of b.opts.expect ?? []) if (!new RegExp(rx).test(out)) problems.push(`missing /${rx}/`);
  for (const rx of b.opts.notExpect ?? []) if (new RegExp(rx).test(out)) problems.push(`unexpected /${rx}/`);
  const wantFail = b.opts.exit === 'nonzero';
  if (wantFail ? r.status === 0 : r.status !== 0) problems.push(`exit status ${r.status}`);
  results.push({ id, verdict: problems.length ? 'FAIL' : 'PASS', problems });
  console.log(`${problems.length ? 'FAIL' : 'PASS'} ${id}${problems.length ? ' ' + problems.join('; ') : ''}`);
  if (problems.length) console.log(out.slice(-1500));
}
mkdirSync(join(root, 'tests', 'wallet', 'reports'), { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
writeFileSync(join(root, 'tests', 'wallet', 'reports', `hw-procedure-rehearsal-${stamp}.txt`), transcript);
writeFileSync(join(root, 'tests', 'wallet', 'reports', `hw-procedure-rehearsal-${stamp}.json`), JSON.stringify({ when: new Date().toISOString(), results }, null, 2));
const failed = results.filter((x) => x.verdict === 'FAIL').length;
console.log(`\n${results.filter((x) => x.verdict === 'PASS').length} PASS, ${failed} FAIL, ${results.filter((x) => x.verdict === 'SKIPPED').length} skipped`);
process.exit(failed ? 1 : 0);
