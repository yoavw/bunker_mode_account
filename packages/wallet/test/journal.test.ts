import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, appendFileSync, statSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore, JournalCorrupt, JournalLocked, verifyChain, canonical, entryHash } from '../src/journal.ts';
import { FileStore } from '../src/journal-file.ts';

const dir = () => mkdtempSync(join(tmpdir(), 'bunker-journal-'));

test('bigints round-trip and the chain verifies', () => {
  const s = new MemoryStore();
  s.append('a', { n: 123456789012345678901234567890n, x: ['y'] });
  s.append('b', { z: 1 });
  const e = s.readAll();
  assert.equal((e[0]!.data as { n: bigint }).n, 123456789012345678901234567890n);
  verifyChain(e);
});

test('file store: durable append, permissions 0600/0700, reopen sees the same entries', () => {
  const d = dir(); const p = join(d, 'sub', 'journal.jsonl');
  const a = new FileStore(p);
  a.append('one', { v: 1n }); a.append('two', { v: 2 });
  a.close();
  assert.equal(statSync(p).mode & 0o777, 0o600);
  assert.equal(statSync(join(d, 'sub')).mode & 0o777, 0o700);
  const b = new FileStore(p);
  assert.equal(b.readAll().length, 2);
  assert.equal((b.readAll()[0]!.data as { v: bigint }).v, 1n);
  b.append('three', {}); b.close();
  assert.equal(new FileStore(p).readAll().length, 3);
});

test('a half-written last line is discarded (and saved aside); a valid last line missing only its newline is kept', () => {
  const d = dir(); const p = join(d, 'j.jsonl');
  const a = new FileStore(p); a.append('one', { a: 1 }); a.append('two', { a: 2 }); a.close();
  appendFileSync(p, '{"seq":2,"prev":"abc","ts":1,"ty'); // torn write
  const b = new FileStore(p);
  assert.equal(b.readAll().length, 2);
  assert.ok(b.recovered && b.recovered.discardedBytes > 0 && existsSync(b.recovered.savedTo));
  b.append('three', {}); b.close();
  // lose only the newline of the last entry
  const text = readFileSync(p, 'utf8'); writeFileSync(p, text.slice(0, -1));
  const c = new FileStore(p);
  assert.equal(c.readAll().length, 3, 'a complete entry whose newline was lost is not thrown away');
  c.append('four', {}); c.close();
  verifyChain(new FileStore(p).readAll());
});

test('modification, deletion or reordering in the middle is detected and refuses to open', () => {
  const d = dir(); const p = join(d, 'j.jsonl');
  const a = new FileStore(p); for (let i = 0; i < 4; i++) a.append('e', { i }); a.close();
  const lines = readFileSync(p, 'utf8').trim().split('\n');
  const tamper = (ls: string[]) => { writeFileSync(p, ls.join('\n') + '\n'); return () => new FileStore(p); };
  assert.throws(tamper(lines.filter((_, i) => i !== 1)), JournalCorrupt);
  assert.throws(tamper([lines[0]!, lines[2]!, lines[1]!, lines[3]!]), JournalCorrupt);
  assert.throws(tamper([lines[0]!, lines[1]!.replace('"i":1', '"i":9'), lines[2]!, lines[3]!]), JournalCorrupt);
  writeFileSync(p, lines[0] + '\n' + 'garbage\n' + lines[2] + '\n');
  assert.throws(() => new FileStore(p), JournalCorrupt);
});

test('NOT protection against replacement: an attacker can recompute the whole chain (documented limitation, demonstrated)', () => {
  const s = new MemoryStore(); s.append('op.signed', { userOpHash: '0x01' });
  const forged = [{ seq: 0, prev: '0'.repeat(64), ts: 1, type: 'op.signed', data: { userOpHash: '0x02' }, hash: '' }];
  forged[0]!.hash = entryHash(0, forged[0]!.prev, 1, 'op.signed', forged[0]!.data);
  verifyChain(forged); // a fully replaced journal verifies
  assert.ok(canonical({ b: 1, a: 2 }) === '{"a":2,"b":1}');
});

test('exclusive lock: a second open fails while the first is alive; a stale lock of a dead process is taken over', () => {
  const d = dir(); const p = join(d, 'j.jsonl');
  const a = new FileStore(p);
  assert.throws(() => new FileStore(p), JournalLocked);
  a.close();
  writeFileSync(`${p}.lock`, '2147483646'); // a pid that does not exist
  const b = new FileStore(p); b.close();
  assert.ok(!readdirSync(d).includes('j.jsonl.lock'));
});
