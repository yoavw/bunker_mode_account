import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
const sigs = JSON.parse(readFileSync(join(root, '..', 'core', 'test', 'vectors', 'signature-types.json'), 'utf8'));

test('the single-file build has a no-network CSP, no external resource tags, and runs against a stub DOM', async () => {
  execFileSync('node', [join(root, 'scripts', 'build-html.mjs')], { cwd: root });
  const html = readFileSync(join(root, 'dist', 'verifier.html'), 'utf8');
  assert.match(html, /connect-src 'none'/); assert.match(html, /default-src 'none'/);
  assert.ok(!/<(link|img|iframe)\b|<script[^>]*\bsrc=/i.test(html));
  const js = html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'));
  const els: Record<string, { value: string; textContent: string; h?: () => Promise<void> }> = {};
  const el = (id: string) => (els[id] ??= { value: '', textContent: '' });
  const o = sigs.ops[0]; const u = o.userOp;
  el('op').value = JSON.stringify({ ...u, signature: o.signaturePersonal }); el('chain').value = String(sigs.chainId); el('idx').value = '0'; el('next').value = o.next; el('signer').value = sigs.keys.rot.address;
  const doc = { getElementById: (id: string) => ({ get value() { return el(id).value; }, set textContent(v: string) { el(id).textContent = v; }, addEventListener: (_e: string, h: () => Promise<void>) => { el(id).h = h; } }) };
  runInNewContext(js, { document: doc, console, TextEncoder, TextDecoder, crypto: globalThis.crypto, setTimeout, clearTimeout, URL, Uint8Array, BigInt, atob, btoa, queueMicrotask, structuredClone });
  await el('run').h!();
  assert.match(el('out').textContent, /canonical userOpHash/);
  assert.ok(el('out').textContent.includes(o.userOpHash));
  assert.match(el('out').textContent, /AGREE/);
});

test('the single-file page accepts an expected-address list: match, mismatch and a rejected list are all reported, and a match is not presented as authenticity', async () => {
  const html = readFileSync(join(root, 'dist', 'verifier.html'), 'utf8');
  assert.match(html, /id="list"/); assert.match(html, /does not prove the list is authentic or independent/);
  const js = html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'));
  const o = sigs.ops[0]; const u = o.userOp;
  const mk = (account: string, addr: string) => JSON.stringify({ format: 'bunker-expected-addresses/1', scheme: "m/44'/60'/family'/9999'/chain'/index'/role'/key'", account, chainId: sigs.chainId, family: 0, index: 0, entries: [{ role: 1, key: 4, path: `m/44'/60'/0'/9999'/${sigs.chainId}'/0'/1'/4'`, address: addr }] });
  const run = async (list: string) => {
    const els: Record<string, { value: string; textContent: string; h?: () => Promise<void> }> = {};
    const el = (id: string) => (els[id] ??= { value: '', textContent: '' });
    el('op').value = JSON.stringify({ ...u, signature: o.signaturePersonal }); el('chain').value = String(sigs.chainId); el('idx').value = '0'; el('list').value = list;
    const doc = { getElementById: (id: string) => ({ get value() { return el(id).value; }, set textContent(v: string) { el(id).textContent = v; }, addEventListener: (_e: string, h: () => Promise<void>) => { el(id).h = h; } }) };
    runInNewContext(js, { document: doc, console, TextEncoder, TextDecoder, crypto: globalThis.crypto, setTimeout, clearTimeout, URL, Uint8Array, BigInt, atob, btoa, queueMicrotask, structuredClone });
    await el('run').h!(); return el('out').textContent;
  };
  assert.match(await run(mk(u.sender, o.next)), /replacement list +matches entry role 1/);
  assert.match(await run(mk(u.sender, '0x0000000000000000000000000000000000000077')), /replacement list +NOT IN the supplied list/);
  assert.match(await run(mk('0x0000000000000000000000000000000000000099', o.next)), /replacement list +list REJECTED/);
});
