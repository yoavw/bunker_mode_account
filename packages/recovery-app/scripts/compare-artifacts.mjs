#!/usr/bin/env node
// Compares two builds of dist/recovery.html region by region, to establish WHAT differs between them.
//   node packages/recovery-app/scripts/compare-artifacts.mjs <tested.html> <candidate.html> [--allow-notices]
// The page has a fixed layout (web/index.template.html): a Content-Security-Policy <meta>, one <style>, the visible licence text (<details id="licences"><pre>), one inline <script>
// (the whole application; the key-derivation worker is embedded in it as a string, so identical script bytes mean an identical worker), and a trailing HTML comment with the same notices.
// Each region is cut out by its exact markers; the REST of the file (every tag and attribute outside those regions, the "skeleton") is compared too.
// With --allow-notices the only permitted differences are the two inert licence-notice regions (the <pre> text and the trailing comment). Exit code 0 = all required regions identical.
// No network, no dependencies; reads the two files only.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const allowNotices = process.argv.includes('--allow-notices');
if (args.length !== 2) { console.error('usage: compare-artifacts.mjs <tested.html> <candidate.html> [--allow-notices]'); process.exit(2); }
const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex');
const bytes = (s) => Buffer.byteLength(s, 'utf8');

function cut(html, startMarker, endMarker, from = 0) {
  const a = html.indexOf(startMarker, from); if (a < 0) throw new Error(`marker not found: ${JSON.stringify(startMarker)}`);
  const b = html.indexOf(endMarker, a + startMarker.length); if (b < 0) throw new Error(`marker not found: ${JSON.stringify(endMarker)}`);
  return { start: a + startMarker.length, end: b, text: html.slice(a + startMarker.length, b) };
}
/** the regions of one artifact, and its skeleton: the file with every region replaced by a fixed placeholder */
function split(file) {
  const html = readFileSync(file, 'utf8');
  const csp = cut(html, '<meta http-equiv="Content-Security-Policy" content="', '">');
  const style = cut(html, '<style>', '</style>');
  const licences = cut(html, '<details id="licences">', '</details>');
  const pre = cut(html, '<pre>', '</pre>', licences.start - 1 > 0 ? licences.start : 0);
  const script = cut(html, '</footer>\n<script>', '</script>\n<!--\nTHIRD-PARTY NOTICES');
  const commentStart = html.indexOf('\n<!--\nTHIRD-PARTY NOTICES', script.end); if (commentStart < 0) throw new Error('notices comment not found');
  const commentEnd = html.indexOf('\n-->', commentStart); if (commentEnd < 0) throw new Error('notices comment end not found');
  const comment = { start: commentStart, end: commentEnd + 4, text: html.slice(commentStart, commentEnd + 4) };
  if (html.slice(comment.end).trim() !== '</body></html>') throw new Error(`unexpected content after the notices comment: ${JSON.stringify(html.slice(comment.end, comment.end + 80))}`);
  if (!(pre.start >= licences.start && pre.end <= licences.end)) throw new Error('licence <pre> outside the licences section');
  const regions = [['csp', csp], ['style', style], ['pre', pre], ['script', script], ['comment', comment]].sort((x, y) => x[1].start - y[1].start);
  let skeleton = '', at = 0; for (const [name, r] of regions) { skeleton += html.slice(at, r.start) + `\u0000${name}\u0000`; at = r.end; } skeleton += html.slice(at);
  return { html, csp: csp.text, style: style.text, script: script.text, pre: pre.text, comment: comment.text, skeleton };
}
const A = split(args[0]), B = split(args[1]);
const rows = [];
const check = (name, a, b, required) => { const same = a === b; rows.push({ name, same, required, a, b }); };
check('Content-Security-Policy (includes the sha256 of the script and of the style)', A.csp, B.csp, true);
check('<style> (all CSS)', A.style, B.style, true);
check('<script> (all executable JavaScript, including the embedded key-derivation worker)', A.script, B.script, true);
check('skeleton (every tag, attribute, link and text outside the five regions)', A.skeleton, B.skeleton, true);
check('visible licence text (<details id="licences"><pre>)', A.pre, B.pre, !allowNotices);
check('notices HTML comment', A.comment, B.comment, !allowNotices);

// the notice regions must be inert text: no markup, no script, no comment terminator inside the comment
const inertProblems = [];
for (const [n, f] of [['tested', A], ['candidate', B]]) {
  if (/</.test(f.pre)) inertProblems.push(`${n}: the visible notice text contains an unescaped "<"`);
  if (/-->/.test(f.comment.slice(5, -4))) inertProblems.push(`${n}: the notices comment contains "-->" before its end`);
  if (/--/.test(f.comment.slice(5, -4))) inertProblems.push(`${n}: the notices comment contains "--" inside the comment`);
}
console.log(`tested:    ${args[0]}\n           ${bytes(A.html)} bytes, sha256 ${sha(A.html)}\ncandidate: ${args[1]}\n           ${bytes(B.html)} bytes, sha256 ${sha(B.html)}\n`);
let fail = false;
for (const r of rows) {
  const status = r.same ? 'IDENTICAL' : r.required ? 'DIFFERENT  <-- NOT ALLOWED' : 'different (allowed: inert notice text)';
  if (!r.same && r.required) fail = true;
  console.log(`${status.padEnd(42)} ${r.name}\n${' '.repeat(43)}tested ${bytes(r.a)} bytes ${sha(r.a).slice(0, 16)}...   candidate ${bytes(r.b)} bytes ${sha(r.b).slice(0, 16)}...`);
}
for (const p of inertProblems) { fail = true; console.log(`NOT INERT: ${p}`); }
// which notice entries changed (headings are the "name version" lines between the separator lines)
const heads = (t) => { const m = new Map(); const parts = t.split(/={80}\n/).slice(1); for (const p of parts) { const h = p.split('\n')[0].trim(); m.set(h, sha(p.trim())); } return m; };
const hp = (f) => heads(f.pre.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')), ha = hp(A), hb = hp(B);
const added = [...hb.keys()].filter((k) => !ha.has(k)), removed = [...ha.keys()].filter((k) => !hb.has(k)), changed = [...hb.keys()].filter((k) => ha.has(k) && ha.get(k) !== hb.get(k));
console.log(`\nnotice entries: tested ${ha.size}, candidate ${hb.size}; added ${added.length}, removed ${removed.length}, changed ${changed.length}`);
for (const [l, xs] of [['added', added], ['removed', removed], ['changed', changed]]) for (const x of xs) console.log(`  ${l}: ${x}`);
console.log(fail ? '\nRESULT: FAIL' : `\nRESULT: PASS (${allowNotices ? 'executable content, CSS, CSP and skeleton are byte-identical; only the inert licence-notice regions may differ' : 'the two files are identical in every region'})`);
process.exit(fail ? 1 : 0);
