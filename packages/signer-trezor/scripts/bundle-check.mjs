// Proves the shared Trezor signer bundles for the browser from locally installed packages only,
// and reports what ends up in the bundle (size, packages, URLs, Node built-in stubs).
import { build } from 'esbuild';
import { writeFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const dir = mkdtempSync(join(tmpdir(), 'bunker-trezor-bundle-'));
const stubbed = new Set();
const stubNode = {
  name: 'stub-node-builtins',
  setup(b) {
    // THP (Trezor Safe 7 protocol) pulls in node:crypto; we do not support THP, so stub it and record it.
    b.onResolve({ filter: /^(node:)?(crypto|fs|path|os|net|http|https|stream|zlib|url|util|assert|tls|dns|child_process)$/ }, (a) => { stubbed.add(a.path); return { path: a.path, namespace: 'stub' }; });
    b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export default {}; export const createHash=()=>{throw new Error("node builtin unavailable in browser")}; export const randomBytes=createHash; export const createCipheriv=createHash; export const createDecipheriv=createHash;', loader: 'js' }));
  },
};
const out = join(dir, 'bundle.js');
const r = await build({
  stdin: { contents: `export * from '${join(root, 'dist/src/index.js')}'; export * from '${join(root, 'dist/src/browser.js')}';`, resolveDir: root, loader: 'js' },
  bundle: true, platform: 'browser', format: 'iife', globalName: 'BunkerTrezor', minify: true, metafile: true, outfile: out,
  inject: [join(here, 'buffer-shim.mjs')], plugins: [stubNode], define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'error',
});
const text = readFileSync(out, 'utf8');
const urls = [...new Set(text.match(/https?:\/\/[A-Za-z0-9._~:/?#@!$&'()*+,;=%-]+/g) ?? [])];
const pk = {};
for (const [k, v] of Object.entries(Object.values(r.metafile.outputs)[0].inputs)) { const m = k.match(/node_modules\/((?:@[^/]+\/)?[^/]+)/); pk[m ? m[1] : '(own)'] = (pk[m ? m[1] : '(own)'] ?? 0) + v.bytesInOutput; }
const summary = { bytes: text.length, topPackages: Object.entries(pk).sort((a, b) => b[1] - a[1]).slice(0, 10), stubbedNodeBuiltins: [...stubbed], urlsInBundle: urls, mentionsConnectTrezorIo: /connect\.trezor\.io/.test(text), mentionsTrezorConnectPkg: /@trezor\/connect/.test(text) };
console.log(JSON.stringify(summary, null, 2));
if (summary.mentionsConnectTrezorIo || summary.mentionsTrezorConnectPkg) { console.error('FAIL: vendor-hosted / reference-licensed code reference found'); process.exit(1); }
