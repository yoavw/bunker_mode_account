// Expected-address list: strict parsing, identity binding, matching, and what a match does and does not claim.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { getAddress } from 'viem';
import { parseExpectedList, matchReplacement, ListError, verifyOperation, formatReport, LIST_FORMAT, LIST_SCHEME } from '../src/index.ts';

const sigs = JSON.parse(readFileSync(join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..', '..', 'packages', 'core', 'test', 'vectors', 'signature-types.json'), 'utf8'));
const o = sigs.ops[0]; const OP = { ...o.userOp, signature: o.signaturePersonal };
const NEXT = getAddress(o.next); const SENDER = getAddress(o.userOp.sender); const CHAIN = sigs.chainId as number;
const A = (n: number) => getAddress(`0x${n.toString(16).padStart(40, '0')}`);
const path = (role: number, key: number, family = 0, chain = CHAIN, index = 0) => `m/44'/60'/${family}'/9999'/${chain}'/${index}'/${role}'/${key}'`;
const list = (over: Record<string, unknown> = {}, entries?: unknown[]) => ({
  format: LIST_FORMAT, scheme: LIST_SCHEME, account: SENDER, chainId: CHAIN, family: 0, index: 0,
  origin: { tool: 'bunker-recover', generated: '2026-12-09', note: 'exported on another machine' },
  entries: entries ?? [{ role: 1, key: 3, path: path(1, 3), address: A(3) }, { role: 1, key: 4, path: path(1, 4), address: NEXT }, { role: 0, key: 2, path: path(0, 2), address: A(22) }], ...over,
});

test('a valid list parses; addresses are checksummed; the origin block is carried as a claim', () => {
  const l = parseExpectedList(JSON.stringify(list())); assert.equal(l.entries.length, 3); assert.equal(l.origin?.tool, 'bunker-recover'); assert.equal(l.account, SENDER);
});

test('malformed, unknown-field, mis-bound and ambiguous lists are rejected whole', () => {
  const bad: Array<[string, unknown]> = [
    ['not json', '{nope'], ['array', []], ['wrong format', list({ format: 'x' })], ['wrong scheme', list({ scheme: "m/44'/60'/0'/0'" })],
    ['unknown top field', list({ xpub: 'xpub…' })], ['bad account', list({ account: '0x12' })], ['chain 0', list({ chainId: 0 })], ['empty entries', list({}, [])],
    ['unknown entry field', list({}, [{ role: 1, key: 1, path: path(1, 1), address: A(1), privateKey: '0x1' }])],
    ['role 2', list({}, [{ role: 2, key: 1, path: path(2, 1), address: A(1) }])],
    ['non-hardened path', list({}, [{ role: 1, key: 1, path: "m/44'/60'/0'/9999'/1337'/0'/1'/1", address: A(1) }])],
    ['path of another chain', list({}, [{ role: 1, key: 1, path: path(1, 1, 0, 99), address: A(1) }])],
    ['path of another family', list({}, [{ role: 1, key: 1, path: path(1, 1, 7), address: A(1) }])],
    ['path of another role', list({}, [{ role: 1, key: 1, path: path(0, 1), address: A(1) }])],
    ['bad address', list({}, [{ role: 1, key: 1, path: path(1, 1), address: '0xabc' }])],
    ['same slot twice', list({}, [{ role: 1, key: 1, path: path(1, 1), address: A(1) }, { role: 1, key: 1, path: path(1, 1), address: A(2) }])],
    ['same address at two paths (ambiguous)', list({}, [{ role: 1, key: 1, path: path(1, 1), address: A(1) }, { role: 1, key: 2, path: path(1, 2), address: A(1) }])],
    ['origin with a stray field', list({ origin: { tool: 'x', signature: '0x00' } })],
  ];
  for (const [name, v] of bad) assert.throws(() => parseExpectedList(v), ListError, name);
});

test('identity binding: another account or chain rejects the list; a missing address is "not in list"; a present one matches exactly one entry', () => {
  const l = parseExpectedList(list());
  assert.equal(matchReplacement(l, { account: A(0x99), chainId: CHAIN, replacement: NEXT }).status, 'rejected');
  assert.equal(matchReplacement(l, { account: SENDER, chainId: 99, replacement: NEXT }).status, 'rejected');
  assert.equal(matchReplacement(l, { account: SENDER, chainId: CHAIN, replacement: A(0x77) }).status, 'not_in_list');
  const m = matchReplacement(l, { account: SENDER, chainId: CHAIN, replacement: NEXT }); assert.equal(m.status, 'match'); if (m.status === 'match') assert.equal(m.entry.key, 4);
});

test('verifyOperation: a match is reported as matching THE LIST, never as authenticity; the explicit --expected-next keeps working beside it', async () => {
  const r = await verifyOperation({ operation: OP, chainId: CHAIN, entryPoint: sigs.entryPoint, expectedList: list() });
  assert.match(r.verification.replacementList, /^matches entry role 1 \(normal\) key 4/);
  assert.match(r.verification.replacement, /^NOT compared with an --expected-next; compared only with the supplied address list/); assert.ok(!r.findings.some((f) => /^REPLACEMENT NOT VERIFIED/.test(f.text)), 'the misleading "NOT VERIFIED" warning is replaced by the precise statement');
  assert.ok(r.findings.some((f) => /compared only with the supplied address list \(no --expected-next was given\)/.test(f.text)));
  const txt = formatReport(r);
  assert.match(txt, /replacement list +matches entry role 1/); assert.match(txt, /does not prove the list is authentic or independent/);
  assert.ok(r.findings.some((f) => /nothing here establishes that the list is authentic/.test(f.text)));
  assert.ok(r.findings.some((f) => /origin block CLAIMS: tool=bunker-recover/.test(f.text) && /not proof/.test(f.text)));
  assert.ok(!r.findings.some((f) => f.blocking));
  const both = await verifyOperation({ operation: OP, chainId: CHAIN, entryPoint: sigs.entryPoint, expectedList: list(), expectedNext: NEXT });
  assert.equal(both.verification.replacement, 'matches the expected replacement');
  const wrongNext = await verifyOperation({ operation: OP, chainId: CHAIN, entryPoint: sigs.entryPoint, expectedList: list(), expectedNext: A(5) });
  assert.equal(wrongNext.verification.replacement, 'DOES NOT MATCH the expected replacement'); assert.ok(wrongNext.findings.some((f) => f.blocking));
});

test('verifyOperation: not in the list / identity mismatch / malformed list are BLOCKING findings; no list means "not supplied"', async () => {
  const none = await verifyOperation({ operation: OP, chainId: CHAIN, entryPoint: sigs.entryPoint });
  assert.equal(none.verification.replacementList, 'not supplied'); assert.match(none.verification.replacement, /NOT VERIFIED/); assert.ok(none.findings.some((f) => /^REPLACEMENT NOT VERIFIED/.test(f.text)));
  const rejected = await verifyOperation({ operation: OP, chainId: CHAIN, entryPoint: sigs.entryPoint, expectedList: list({ account: A(0x55) }) });
  assert.match(rejected.verification.replacement, /NOT VERIFIED/, 'a rejected list does not turn the replacement into a checked one');
  const miss = await verifyOperation({ operation: OP, chainId: CHAIN, entryPoint: sigs.entryPoint, expectedList: list({}, [{ role: 1, key: 3, path: path(1, 3), address: A(3) }]) });
  assert.equal(miss.verification.replacementList, 'NOT IN the supplied list'); assert.ok(miss.findings.some((f) => f.blocking));
  const other = await verifyOperation({ operation: OP, chainId: CHAIN, entryPoint: sigs.entryPoint, expectedList: list({ account: A(0x55) }) });
  assert.match(other.verification.replacementList, /^list REJECTED: .*wallet identity mismatch/); assert.ok(other.findings.some((f) => f.blocking));
  const chain = await verifyOperation({ operation: OP, chainId: CHAIN, entryPoint: sigs.entryPoint, expectedList: list({ chainId: 5 }, [{ role: 1, key: 4, path: path(1, 4, 0, 5), address: NEXT }]) });
  assert.match(chain.verification.replacementList, /^list REJECTED: .*chain/);
  const junk = await verifyOperation({ operation: OP, chainId: CHAIN, entryPoint: sigs.entryPoint, expectedList: '{"format":"x"}' });
  assert.match(junk.verification.replacementList, /^list REJECTED: format/); assert.ok(junk.findings.some((f) => f.blocking));
});
