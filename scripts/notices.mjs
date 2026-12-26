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
/** `supplement` (optional, used by the recovery page only): { perPackage: { 'name@version': entryId }, entries: [{ id, title, source, text }] }: licence texts that the installed packages do not carry (verified against the
 *  upstream source named in each entry). A package with no licence file points at its entry instead of the generic note; a package whose declared licence differs from its shipped file gets a pointer too; the entries are
 *  appended as SUPPLEMENTARY NOTICES. Without `supplement` the output is exactly what it always was (the extension and verifier builds call it without). */
export function noticeText(dirs, base, supplement) {
  const refs = Object.fromEntries((supplement?.entries ?? []).map((e, i) => [e.id, `SUPPLEMENTARY NOTICE ${i + 1}`]));
  const parts = ['THIRD-PARTY NOTICES\n\nThis artifact bundles the following third-party packages. Each is reproduced with its licence text as installed. Bunker Mode\'s own code is MIT-licensed (see LICENSE).\n'];
  for (const d of dirs) {
    const abs = [resolve(base, d), resolve(base, '..', '..', d), resolve(base, '..', d)].find((c) => existsSync(c)); if (!abs) throw new Error(`cannot locate the bundled package ${d} to read its licence`); const pj = existsSync(join(abs, 'package.json')) ? JSON.parse(readFileSync(join(abs, 'package.json'), 'utf8')) : {};
    const lic = readdirSync(abs).find((f) => /^(licen[sc]e|copying|notice)(\.(md|txt))?$/i.test(f));
    const lics = readdirSync(abs).filter((f) => /^(licen[sc]e|copying|notice)(\.(md|txt))?$/i.test(f));
    parts.push(`\n================================================================================\n${pj.name ?? d} ${pj.version ?? ''}\nDeclared licence: ${typeof pj.license === 'object' ? JSON.stringify(pj.license) : pj.license ?? '(none declared)'}${pj.repository ? `\nRepository: ${typeof pj.repository === 'string' ? pj.repository : pj.repository.url}` : ''}\n`);
    const sid = supplement?.perPackage?.[`${pj.name}@${pj.version}`]; if (sid && !refs[sid]) throw new Error(`supplement entry ${sid} does not exist`);
    if (!lic) parts.push(sid ? `(The installed package ships no licence file. Its licence text and attribution, taken from the upstream source, are in ${refs[sid]} at the end of this document.)\n` : '(The installed package ships no licence file; the licence above is taken from its package.json. See the upstream repository for the copyright holder\'s notice.)\n');
    else { for (const f of lics) parts.push(`--- ${f} ---\n${readFileSync(join(abs, f), 'utf8').trim()}\n`); if (sid) parts.push(`NOTE: the licence declared in package.json differs from, or is not fully covered by, the licence file shipped above; see ${refs[sid]} at the end of this document.\n`); }
  }
  if (supplement?.entries?.length) {
    parts.push(`\n================================================================================\nSUPPLEMENTARY NOTICES\n\nLicence texts and attributions that the installed packages do not carry. Each was taken from the upstream source named in its entry.\n`);
    supplement.entries.forEach((e, i) => parts.push(`\n--------------------------------------------------------------------------------\nSUPPLEMENTARY NOTICE ${i + 1}: ${e.title}\nSource: ${e.source}\n\n${e.text.trim()}\n`));
  }
  return parts.join('');
}
