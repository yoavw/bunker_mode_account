import { build } from 'esbuild';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
const stubNode = {
  // @trezor/protocol's THP (Safe 7) code imports node:crypto; we never use THP in the browser.
  name: 'stub-node-crypto', setup(b) {
    b.onResolve({ filter: /^(node:)?crypto$/ }, (a) => ({ path: a.path, namespace: 'stub' }));
    b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ loader: 'js', contents: 'const f=()=>{throw new Error("node:crypto unavailable in browser")};export default {};export const createHash=f,randomBytes=f,createCipheriv=f,createDecipheriv=f;' }));
  },
};
const r = await build({ plugins: [stubNode],
  entryPoints: ['browser/entry.mjs'], inject: ['browser/buffer-shim.mjs'], bundle: true, write: false, format: 'iife', platform: 'browser', target: 'es2022', minify: false, legalComments: 'none',
  define: { global: 'globalThis', 'process.env.NODE_ENV': '"production"' }, logLevel: 'warning',
  mainFields: ['browser', 'module', 'main'],
});
const js = r.outputFiles[0].text.replace(/<\/script>/g, '<\\/script>');
const html = readFileSync('browser/index.template.html', 'utf8').replace('/*BUNDLE*/', () => js);
mkdirSync('dist', { recursive: true }); writeFileSync('dist/index.html', html);
console.log(`dist/index.html ${(html.length / 1024).toFixed(0)} KiB sha256=${createHash('sha256').update(html).digest('hex')}`);
