// Shared helpers for the build and the gates: file walking, import extraction, the TCB listing from esbuild metafiles.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PKG = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const REPO = resolve(PKG, '..', '..');
export const walk = (dir) => (existsSync(dir) ? readdirSync(dir).flatMap((n) => { const p = join(dir, n); return statSync(p).isDirectory() ? walk(p) : [p]; }) : []);
export const rel = (p) => relative(PKG, p).split('\\').join('/');

const IMPORT_RE = /(?:^|[^\w.$])(?:import|export)\s+(type\s+)?(?:[^'";]*?\sfrom\s*)?['"]([^'"]+)['"]|(?:^|[^\w.$])import\s*\(\s*['"]([^'"]+)['"]\s*\)|(?:^|[^\w.$])require\s*\(\s*['"]([^'"]+)['"]\s*\)/gm;
/** import specifiers of a source text: [{ spec, typeOnly }] */
export function importsOf(text) {
  return [...text.matchAll(IMPORT_RE)].map((m) => ({ spec: m[2] ?? m[3] ?? m[4], typeOnly: Boolean(m[1]) }));
}
export const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');

/** npm package directory (the LAST node_modules segment, so nested copies are distinct) of a metafile input path, or null */
export function npmDirOf(inputPath) {
  const m = inputPath.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//);
  return m ? m[1] : null;
}
/** the sorted TCB description of one or more esbuild metafiles: npm packages with versions and licences, workspace packages, and stubbed modules */
export function tcbOf(metafiles, base = PKG) {
  const npm = new Map(), workspace = new Map(), stubs = new Set(), own = new Set();
  for (const mf of metafiles) for (const f of Object.keys(mf.inputs)) {
    if (f.startsWith('(disabled):')) { stubs.add(`disabled-by-browser-field:${f.slice(11).replace(/^.*node_modules\//, '')}`); continue; }
    const d = npmDirOf(f);
    if (d) {
      let pj; try { pj = JSON.parse(readFileSync(resolve(base, d, 'package.json'), 'utf8')); } catch { throw new Error('cannot read package.json for input ' + f); }
      npm.set(pj.name, { version: pj.version, license: typeof pj.license === 'object' ? JSON.stringify(pj.license) : (pj.license ?? 'UNKNOWN'), dir: d });
    } else if (/^[a-z-]+:/.test(f)) stubs.add(f);
    else {
      const m = f.match(/^\.\.\/([^/]+)\//);
      if (m) { const pj = JSON.parse(readFileSync(resolve(base, '..', m[1], 'package.json'), 'utf8')); workspace.set(pj.name, pj.version); }
      else own.add(f.split('/')[0]);
    }
  }
  const sortObj = (m, f) => Object.fromEntries([...m.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, f(v)]));
  return { npm: sortObj(npm, (v) => ({ version: v.version, license: v.license })), workspace: sortObj(workspace, (v) => v), stubbed: [...stubs].sort(), ownSourceDirs: [...own].sort(), npmDirs: [...npm.values()].map((v) => v.dir).sort() };
}
export const tcbForAllowlist = (t) => ({ npm: t.npm, workspace: t.workspace, stubbed: t.stubbed });
