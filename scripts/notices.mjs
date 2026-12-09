// Third-party notices for a BUNDLED artifact: the full licence text (copyright notice included) of every npm package that esbuild actually bundled into it, taken from the installed
// package. A package-licence inventory (THIRD_PARTY_LICENSES.md) is not enough to redistribute a bundle: MIT/BSD/Apache require the copyright and licence text to accompany copies.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** package directories (relative to the repository root, e.g. node_modules/viem, node_modules/@noble/hashes) that contributed code to a build (esbuild metafile) */
export function bundledPackages(metafile) {
  const dirs = new Set();
  for (const f of Object.keys(metafile.inputs)) {
    const m = f.match(/^(.*?node_modules\/(?:@[^/]+\/)?[^/]+)\//); if (m) dirs.add(m[1]);
  }
  return [...dirs].sort();
}
export function noticeText(dirs, base) {
  const parts = ['THIRD-PARTY NOTICES\n\nThis artifact bundles the following third-party packages. Each is reproduced with its licence text as installed. Bunker Mode\'s own code is MIT-licensed (see LICENSE).\n'];
  for (const d of dirs) {
    const abs = [resolve(base, d), resolve(base, '..', '..', d), resolve(base, '..', d)].find((c) => existsSync(c)); if (!abs) throw new Error(`cannot locate the bundled package ${d} to read its licence`); const pj = existsSync(join(abs, 'package.json')) ? JSON.parse(readFileSync(join(abs, 'package.json'), 'utf8')) : {};
    const lic = readdirSync(abs).find((f) => /^(licen[sc]e|copying|notice)(\.(md|txt))?$/i.test(f));
    const lics = readdirSync(abs).filter((f) => /^(licen[sc]e|copying|notice)(\.(md|txt))?$/i.test(f));
    parts.push(`\n================================================================================\n${pj.name ?? d} ${pj.version ?? ''}\nDeclared licence: ${typeof pj.license === 'object' ? JSON.stringify(pj.license) : pj.license ?? '(none declared)'}${pj.repository ? `\nRepository: ${typeof pj.repository === 'string' ? pj.repository : pj.repository.url}` : ''}\n`);
    if (!lic) parts.push('(The installed package ships no licence file; the licence above is taken from its package.json. See the upstream repository for the copyright holder\'s notice.)\n');
    else for (const f of lics) parts.push(`--- ${f} ---\n${readFileSync(join(abs, f), 'utf8').trim()}\n`);
  }
  return parts.join('');
}
