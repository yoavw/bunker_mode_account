#!/usr/bin/env node
// Host preflight: runs BEFORE any device interaction (and before anything is compiled).
// Checks toolchain, workspace dependencies, builds the workspace packages with the LOCAL compiler, verifies the
// local signature-verification path, and prints actionable fixes. Exit code 1 if anything blocks a run.
//   node bin/preflight.mjs <ledger|trezor|browser|python|all> [--no-build]
import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const here = dirname(fileURLToPath(import.meta.url));
const target = process.argv[2] ?? 'all';
const noBuild = process.argv.includes('--no-build');
const want = (...f) => target === 'all' || f.includes(target);

let root = here;
while (root !== dirname(root) && !(existsSync(join(root, 'package.json')) && JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).workspaces)) root = dirname(root);
const rows = []; let blocked = false;
const ok = (name, detail = '') => rows.push(['ok', name, detail]);
const warn = (name, detail, fix) => rows.push(['warn', name, detail, fix]);
const bad = (name, detail, fix) => { blocked = true; rows.push(['FAIL', name, detail, fix]); };
const FIX_INSTALL = `cd ${root} && npm ci --include=dev   (installs devDependencies too, including the TypeScript toolchain)`;

// 1. Node
const major = Number(process.versions.node.split('.')[0]);
major >= 20 ? ok('Node.js', process.version) : bad('Node.js', `${process.version} is too old (need >= 20)`, 'install Node 20 or newer (22 recommended)');

// 2. workspace install
if (!existsSync(join(root, 'package.json')) || !JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).workspaces) bad('repository root', `no monorepo root found above ${here}`, 'run this from inside the repository checkout');
if (!existsSync(join(root, 'node_modules'))) bad('npm install', 'node_modules is missing at the repository root', FIX_INSTALL);

// 3. why dev dependencies might be missing
const omit = `${process.env.npm_config_omit ?? ''} ${process.env.NPM_CONFIG_OMIT ?? ''}`;
if (process.env.NODE_ENV === 'production' || /dev/.test(omit) || process.env.npm_config_production === 'true') warn('npm environment', `NODE_ENV=${process.env.NODE_ENV ?? ''} omit=${omit.trim()} makes plain \`npm ci\` skip devDependencies (TypeScript, @types/*)`, `use: ${FIX_INSTALL}`);

// 4. TypeScript toolchain (local, NOT whatever tsc is on PATH)
const req = createRequire(join(root, 'package.json'));
// Read package.json straight from node_modules: some packages (e.g. @trezor/*) hide it behind their `exports` map.
const readVersion = (name) => {
  for (const dir of [join(root, 'node_modules', name), join(here, '..', 'node_modules', name)]) {
    try { return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version; } catch { /* try next */ }
  }
  return null;
};
const cmp = (a, b) => { const A = a.split('.').map(Number), B = b.split('.').map(Number); for (let i = 0; i < 3; i++) if ((A[i] ?? 0) !== (B[i] ?? 0)) return (A[i] ?? 0) - (B[i] ?? 0); return 0; };
let tscBin = null;
if (want('trezor', 'browser', 'python', 'ledger')) {
  const tsv = readVersion('typescript');
  if (!tsv) {
    const g = spawnSync('tsc', ['--version'], { encoding: 'utf8' });
    bad('TypeScript (local)', `not installed in the workspace${g.status === 0 ? `; a different tsc on PATH (${g.stdout.trim()}) would be picked up by \`npm run build\` and it does not know our compiler options` : ''}`, FIX_INSTALL);
  } else if (cmp(tsv, '5.7.0') < 0) bad('TypeScript (local)', `${tsv} is too old (need >= 5.7 for rewriteRelativeImportExtensions)`, FIX_INSTALL);
  else { ok('TypeScript (local)', tsv); tscBin = req.resolve('typescript/bin/tsc'); }
  for (const t of ['@types/node', ...(want('trezor', 'browser', 'all') ? ['@types/w3c-web-usb'] : [])]) {
    const v = readVersion(t); v ? ok(t, v) : bad(t, 'type definitions missing (compilation would fail with TS2688 "Cannot find type definition file")', FIX_INSTALL);
  }
}

// 5. runtime modules
const needModules = [['viem', ['ledger', 'trezor', 'browser', 'python']]];
if (want('ledger')) needModules.push(['@ledgerhq/hw-app-eth', ['ledger']], ['@ledgerhq/hw-transport-node-hid', ['ledger']]);
if (want('trezor')) needModules.push(['@trezor/protobuf', ['trezor']], ['@trezor/transport-common', ['trezor']], ['usb', ['trezor']]);
if (want('browser')) needModules.push(['esbuild', ['browser']], ['@ledgerhq/hw-transport-webhid', ['browser']], ['@ledgerhq/hw-transport-webusb', ['browser']], ['buffer', ['browser']]);
for (const [m] of needModules) {
  const v = readVersion(m); v ? ok(`module ${m}`, v) : bad(`module ${m}`, 'not installed', FIX_INSTALL);
}
if (want('trezor') && readVersion('usb')) {
  try { await import(pathToFileURL(req.resolve('usb')).href); ok('native usb binding', 'loads'); } catch (e) { bad('native usb binding', String(e.message).split('\n')[0], 'Linux: sudo apt install -y build-essential libusb-1.0-0-dev libudev-dev, then reinstall: ' + FIX_INSTALL); }
}
if (want('ledger') && readVersion('@ledgerhq/hw-transport-node-hid')) {
  try { req('@ledgerhq/hw-transport-node-hid'); ok('native HID binding', 'loads'); } catch (e) { bad('native HID binding', String(e.message).split('\n')[0], 'Linux: sudo apt install -y build-essential libusb-1.0-0-dev libudev-dev, then reinstall: ' + FIX_INSTALL); }
}

// 6. build workspace packages with the local compiler (clear diagnosis on failure)
if (!blocked && !noBuild && tscBin && want('trezor', 'browser', 'python', 'ledger', 'all')) {
  for (const pkg of ['packages/core', ...(want('trezor', 'browser', 'python', 'all') ? ['packages/signer-trezor'] : [])]) {
    const r = spawnSync(process.execPath, [tscBin, '-p', join(root, pkg)], { encoding: 'utf8', cwd: root });
    if (r.status === 0) ok(`build ${pkg}`, 'compiled with the local TypeScript');
    else {
      const out = `${r.stdout}${r.stderr}`;
      const toolchain = /TS5023|TS5025|Unknown compiler option|TS2688|Cannot find type definition/.test(out);
      bad(`build ${pkg}`, out.split('\n').filter(Boolean).slice(0, 4).join(' | '), toolchain ? `looks like a toolchain/type-definition problem: ${FIX_INSTALL}` : 'a real compile error: please send this output');
    }
  }
}

// 7. built output present (when --no-build) and local verification self-test
if (!blocked) {
  for (const pkg of ['packages/core/dist/src/index.js', ...(want('trezor', 'browser', 'python', 'all') ? ['packages/signer-trezor/dist/src/index.js'] : [])]) existsSync(join(root, pkg)) ? ok(`built ${pkg}`) : bad(`built ${pkg}`, 'missing', `build first: node ${join(here, 'preflight.mjs')} ${target}   (without --no-build)`);
}
if (!blocked) {
  try {
    const { verificationSelfTest } = await import('../src/messages.mjs');
    const n = await verificationSelfTest();
    ok('local signature verification', `self-test passed (${n} digest kinds): device signatures can be verified on this host`);
  } catch (e) { bad('local signature verification', String(e.message).split('\n')[0], FIX_INSTALL); }
}

// 8. python (only when asked)
if (want('python')) {
  const py = process.env.PYTHON ?? 'python3';
  const r = spawnSync(py, [join(here, '..', 'python', 'trezor_diagnostics.py'), '--preflight'], { encoding: 'utf8' });
  if (r.error) bad('python', `cannot run ${py}: ${r.error.message}`, 'install Python 3.9+ (set PYTHON=/path/to/python to choose one)');
  else if (r.status === 0) ok('python backend', (r.stdout.trim().split('\n').pop() ?? '').slice(0, 160));
  else bad('python backend', (r.stdout + r.stderr).trim().split('\n').slice(0, 6).join(' | '), `python3 -m venv .venv && . .venv/bin/activate && pip install -r ${join(here, '..', 'python', 'requirements.txt')}`);
}

const W = Math.max(...rows.map((r) => r[1].length)) + 2;
console.log(`\nBunker diagnostics host preflight (target: ${target}) — no device is contacted\n`);
for (const [s, n, d, fix] of rows) {
  console.log(`  ${s === 'ok' ? '✔' : s === 'warn' ? '!' : '✖'} ${n.padEnd(W)} ${d}`);
  if (fix) console.log(`      FIX: ${fix}`);
}
console.log(blocked ? '\nPreflight FAILED: fix the items marked ✖ before touching a device.\n' : '\nPreflight passed.\n');
process.exit(blocked ? 1 : 0);
