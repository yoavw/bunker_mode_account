// Builds the unpacked extension into dist/ (production) or dist-test/ (--test: scripted fake Trezor, crash points, static localhost host permissions). No remote code, no eval.
import { build } from 'esbuild';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundledPackages, noticeText } from '../../scripts/notices.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const TEST = process.argv.includes('--test');
const out = join(root, TEST ? 'dist-test' : 'dist');
rmSync(out, { recursive: true, force: true }); mkdirSync(out, { recursive: true });
// @trezor/protocol's Safe 7 (THP) code imports node:crypto; THP is not used here, so a throwing stub keeps the bundle free of Node built-ins (and fails loudly if ever reached)
const stubNode = { name: 'stub-node-crypto', setup(b) {
  b.onResolve({ filter: /^(node:)?crypto$/ }, (a) => ({ path: a.path, namespace: 'stub' }));
  b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ loader: 'js', contents: 'const f=()=>{throw new Error("node:crypto unavailable in the browser")};export default {};export const createHash=f,randomBytes=f,createCipheriv=f,createDecipheriv=f;' }));
} };
const r = await build({
  entryPoints: { background: 'src/background.ts', app: 'src/pages/app.ts', sign: 'src/pages/sign.ts', popup: 'src/pages/popup.ts' },
  outdir: out, bundle: true, format: 'esm', platform: 'browser', target: 'es2022', minify: !TEST, sourcemap: false, legalComments: 'none', metafile: true, plugins: [stubNode],
  inject: ['src/buffer-shim.mjs'], mainFields: ['browser', 'module', 'main'], conditions: ['browser', 'import'],
  define: { global: 'globalThis', 'process.env.NODE_ENV': '"production"', __BUNKER_TEST__: TEST ? 'true' : 'false' }, logLevel: 'warning',
});
const manifest = JSON.parse(readFileSync(join(root, 'src/manifest.json'), 'utf8'));
if (TEST) { manifest.name += ' [TEST BUILD]'; manifest.host_permissions = ['http://127.0.0.1/*', 'http://localhost/*']; }
writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2));
for (const f of ['app.html', 'sign.html', 'popup.html']) cpSync(join(root, 'src/pages', f), join(out, f));
const files = Object.keys(r.metafile.outputs).map((f) => f.replace(/^.*dist(-test)?\//, ''));
const sums = Object.fromEntries(files.map((f) => [f, createHash('sha256').update(readFileSync(join(out, f))).digest('hex').slice(0, 16)]));
// the notices of everything bundled, and our own licence, ship INSIDE the artifact (metafile input paths are relative to the working directory)
writeFileSync(join(out, 'THIRD_PARTY_NOTICES.txt'), noticeText(bundledPackages(r.metafile), process.cwd()));
cpSync(join(root, '..', '..', 'LICENSE'), join(out, 'LICENSE'));
console.log(`${TEST ? 'TEST' : 'production'} build in ${out}\n${files.map((f) => `  ${f} ${sums[f]}`).join('\n')}`);
