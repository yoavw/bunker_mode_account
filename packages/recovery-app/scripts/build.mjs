#!/usr/bin/env node
// Builds dist/recovery.html (production) or dist-test/recovery-test.html (--test: adds the fake-device test hook). ONE self-contained file, reproducible:
// no timestamps, no absolute paths, sorted notices. Flags: --test, --update-allowlist, --no-double (skip the build-twice check), --out FILE.
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { noticeText } from '../../../scripts/notices.mjs';
import { PKG, REPO, tcbForAllowlist, tcbOf } from './lib.mjs';
import { artifactGates, sha256b64, sourceGates } from './gates.mjs';

const argv = process.argv.slice(2);
const TEST = argv.includes('--test'), UPDATE = argv.includes('--update-allowlist');
const outIdx = argv.indexOf('--out');
const OUT = outIdx >= 0 ? argv[outIdx + 1] : join(PKG, TEST ? 'dist-test/recovery-test.html' : 'dist/recovery.html');
const read = (f) => readFileSync(join(PKG, f), 'utf8');

// vendor Ledger libraries ship network helpers (axios) that address derivation never needs; a throwing stub replaces axios, and the Trezor THP code's node:crypto
const stubs = { name: 'stub-modules', setup(b) {
  b.onResolve({ filter: /^(node:)?crypto$|^axios$/ }, (a) => ({ path: a.path, namespace: 'stub' }));
  b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ loader: 'js', contents: a.path.endsWith('crypto')
    ? 'const f=()=>{throw new Error("node:crypto is not available in this build")};export default {};export const createHash=f,randomBytes=f,createCipheriv=f,createDecipheriv=f;'
    : 'const f=()=>{throw new Error("network access through axios is disabled in this build")};export default f;export const create=f;' }));
} };
const common = { absWorkingDir: PKG, bundle: true, minify: true, format: 'iife', platform: 'browser', target: 'es2022', write: false, metafile: true, legalComments: 'none', logLevel: 'warning',
  define: { 'process.env.NODE_ENV': '"production"', global: 'globalThis' }, inject: ['src/buffer-shim.ts'], mainFields: ['browser', 'module', 'main'] };

async function buildOnce() {
  const worker = await build({ ...common, entryPoints: ['src/kdf-worker.ts'], plugins: [stubs] });
  const workerJs = worker.outputFiles[0].text;
  const virtual = { name: 'virtual', setup(b) {
    b.onResolve({ filter: /^virtual:kdf-worker-source$/ }, (a) => ({ path: a.path, namespace: 'virtual' }));
    b.onLoad({ filter: /.*/, namespace: 'virtual' }, () => ({ loader: 'js', contents: `export default ${JSON.stringify(workerJs)};` }));
    if (TEST) b.onResolve({ filter: /\/hooks\.ts$/ }, (a) => (a.importer.includes('/src/') ? { path: join(PKG, 'test-hook/hooks.ts') } : undefined));
  } };
  const main = await build({ ...common, entryPoints: ['src/index.ts'], plugins: [stubs, virtual] });
  const js = main.outputFiles[0].text.replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--');
  const metafiles = [main.metafile, worker.metafile];
  const tcb = tcbOf(metafiles);
  const notices = noticeText(tcb.npmDirs, PKG, JSON.parse(readFileSync(join(PKG, '../../scripts/notices-supplement.json'), 'utf8')));
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const css = read('web/app.css').trim();
  const csp = ["default-src 'none'", `script-src 'sha256-${sha256b64(js)}'`, `style-src 'sha256-${sha256b64(css)}'`, 'connect-src http: https:', 'img-src data:', "worker-src blob:", "base-uri 'none'", "form-action 'none'", "frame-src 'none'", "object-src 'none'"].join('; ');
  const comment = `<!--\n${notices.replace(/-{2,}/g, (m) => m.split('').join(' '))}\n-->`;
  const html = read('web/index.template.html')
    .replace('/*CSP*/', () => csp).replace('/*CSS*/', () => css).replace('/*LICENCES*/', () => esc(notices)).replace('/*NOTICES_COMMENT*/', () => comment).replace('/*BUNDLE*/', () => js);
  return { html, bundles: [js, workerJs], metafiles, tcb, mainBytes: main.metafile, workerBytes: worker.metafile, csp };
}

const signingAllowlist = JSON.parse(read('allowlist/signing-code.json'));
const urlAllowlist = new Set(read('allowlist/urls.txt').split('\n').map((l) => l.replace(/#.*/, '').trim()).filter(Boolean));
const failures = sourceGates().map((x) => `source: ${x}`);
const a = await buildOnce();
if (UPDATE) { writeFileSync(join(PKG, 'allowlist/tcb.json'), JSON.stringify(tcbForAllowlist(a.tcb), null, 2) + '\n'); console.log('allowlist/tcb.json regenerated: REVIEW the diff'); }
const tcbAllowlist = JSON.parse(read('allowlist/tcb.json'));
failures.push(...artifactGates(a.html, { bundles: a.bundles, metafiles: a.metafiles, tcb: tcbForAllowlist(a.tcb), tcbAllowlist, urlAllowlist, signingAllowlist, isTest: TEST }));
if (!argv.includes('--no-double')) { const b = await buildOnce(); if (b.html !== a.html) failures.push('NON-DETERMINISTIC: two consecutive builds differ'); }
if (failures.length) { console.error(`BUILD GATES FAILED:\n${failures.map((f) => `  ${f}`).join('\n')}`); process.exit(1); }
mkdirSync(dirname(OUT), { recursive: true }); writeFileSync(OUT, a.html);

// size report
const per = {};
for (const mf of a.metafiles) for (const o of Object.values(mf.outputs)) for (const [k, v] of Object.entries(o.inputs)) { const n = k.replace(/^.*node_modules\/((?:@[^/]+\/)?[^/]+)\/.*$/, '$1').replace(/^\.\.\/([^/]+)\/.*$/, '@bunker/$1 (workspace)').replace(/^(src|virtual:|stub:).*$/, 'app source and stubs'); per[n] = (per[n] ?? 0) + v.bytesInOutput; }
// the size is the UTF-8 BYTE length of the file as written (writeFileSync encodes a string as UTF-8), not the JavaScript string length: the two differ when the page contains non-ASCII text
console.log(`${TEST ? 'TEST ' : ''}${OUT.replace(PKG + '/', '')}: ${Buffer.byteLength(a.html, 'utf8')} bytes (${(Buffer.byteLength(a.html, 'utf8') / 1024).toFixed(0)} KiB), bundle ${(Buffer.byteLength(a.bundles[0], 'utf8') / 1024).toFixed(0)} KiB, worker ${(Buffer.byteLength(a.bundles[1], 'utf8') / 1024).toFixed(0)} KiB`);
console.log(`sha256 ${createHash('sha256').update(a.html).digest('hex')}`);
console.log('gates: source, CSP+hashes, single script/style, no external refs, no test hook' + (TEST ? ' (test build: hook present)' : '') + ', URL allowlist, TCB allowlist, signing code only in the allowlisted modules' + (argv.includes('--no-double') ? '' : ', deterministic (2 builds identical)') + ': all passed');
console.log('size by package (bytes in output, main+worker):\n' + Object.entries(per).sort((x, y) => y[1] - x[1]).slice(0, 14).map(([k, v]) => `  ${String(v).padStart(8)}  ${k}`).join('\n'));
void REPO;
