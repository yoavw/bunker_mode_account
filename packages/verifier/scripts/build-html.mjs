// Builds dist/verifier.html: ONE file, no external resources. The bundle is minified from this package's sources + viem only.
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { bundledPackages, noticeText } from '../../../scripts/notices.mjs';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const r = await build({ entryPoints: [join(root, 'web/app.ts')], bundle: true, minify: true, format: 'iife', platform: 'browser', target: 'es2022', write: false, metafile: true, legalComments: 'none', define: { 'process.env.NODE_ENV': '"production"' } });
const js = r.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
const notices = noticeText(bundledPackages(r.metafile), process.cwd()) + '\n\nBunker Mode (this tool): MIT licence, see the repository LICENSE.\n';
// the licences travel INSIDE the single file (an HTML comment: inert, no script or resource), so a copy of the page is a compliant copy
const html = readFileSync(join(root, 'web/index.template.html'), 'utf8').replace('/*BUNDLE*/', () => js).replace('</body>', () => `<!--\n${notices.replace(/-{2,}/g, (m) => m.split('').join(' '))}\n--></body>`);
mkdirSync(join(root, 'dist'), { recursive: true });
writeFileSync(join(root, 'dist/verifier.html'), html);
console.log(`dist/verifier.html ${html.length} bytes sha256 ${createHash('sha256').update(html).digest('hex')}`);
