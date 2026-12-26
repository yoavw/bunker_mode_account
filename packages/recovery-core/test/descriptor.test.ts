import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getAddress } from 'viem';
import { computeCounterfactualAddress, DESCRIPTOR_LIMITS, expectedListAuthorities, parseDescriptor, parseExpectedAddresses, parsePath, verifyDescriptorOnChain } from '../src/descriptor.ts';
import { ParseError } from '../src/errors.ts';
import { ChainReader, RpcClient } from '../src/rpc.ts';
import { encodeAccountImplementation, encodeFactoryGetAddress, SELECTORS } from '../src/abi.ts';
import { addr, FakeChain, fixture } from './helpers.ts';

const base = JSON.parse(fixture('descriptor-counterfactual.json'));
const mutate = (f: (d: any) => void) => { const d = structuredClone(base); f(d); return JSON.stringify(d); };
const refuse = (text: string | Uint8Array, re: RegExp, label = '') => assert.throws(() => parseDescriptor(text), (e: Error) => e instanceof ParseError && re.test(`${e.code} ${e.message}`), label);

test('a Python-computed counterfactual account is recomputed offline (embedded ERC1967Proxy creation code + CREATE2)', () => {
  const p = parseDescriptor(JSON.stringify(base));
  assert.equal(p.counterfactual, 'match'); assert.equal(p.computedAccount, getAddress(base.account)); assert.equal(p.descriptor.account, getAddress(base.account));
  assert.equal(p.descriptor.authorities![0]!.kind, 'derived'); assert.deepEqual((p.descriptor.authorities![0] as any).derivation, { family: 0, chainId: 1337, index: 0, role: 1, key: 0 });
  assert.equal(p.descriptor.authorities![1]!.kind, 'external'); assert.deepEqual(p.descriptor.extensions, base.extensions);
});
test('wrong counterfactual data is REFUSED (salt, key order, key set, implementation, factory)', () => {
  refuse(mutate((d) => { d.counterfactual.salt = `0x${'00'.repeat(32)}`; }), /counterfactual-mismatch/);
  refuse(mutate((d) => { d.counterfactual.initialKeys.reverse(); }), /counterfactual-mismatch/, 'order matters');
  refuse(mutate((d) => { d.counterfactual.initialKeys.pop(); }), /counterfactual-mismatch/);
  refuse(mutate((d) => { d.implementation.address = `0x${'1c'.repeat(20)}`; }), /counterfactual-mismatch/);
  refuse(mutate((d) => { d.factory = `0x${'fb'.repeat(20)}`; }), /counterfactual-mismatch/);
  refuse(mutate((d) => { d.account = `0x${'ab'.repeat(20)}`; }), /counterfactual-mismatch/);
});
test('counterfactual data that cannot be checked offline is reported as such (the chain check is separate)', () => {
  assert.equal(parseDescriptor(mutate((d) => { delete d.factory; })).counterfactual, 'unverifiable-no-factory');
  assert.equal(parseDescriptor(mutate((d) => { delete d.implementation; })).counterfactual, 'unverifiable-no-implementation');
  assert.equal(parseDescriptor(mutate((d) => { delete d.counterfactual; })).counterfactual, 'absent');
});
test('minimal descriptor: only format and account', () => {
  const p = parseDescriptor(JSON.stringify({ format: 'bunker-recovery-descriptor/1', account: `0x${'ab'.repeat(20)}` }));
  assert.equal(p.descriptor.authorities, undefined); assert.equal(p.counterfactual, 'absent');
  refuse('{"format":"bunker-recovery-descriptor/1"}', /bad-address/); refuse('{"account":"0x00"}', /bad-format/);
});
test('unknown fields are refused except extensions; extensions are bounded and never interpreted', () => {
  refuse(mutate((d) => { d.surprise = 1; }), /unknown-field/); refuse(mutate((d) => { d.chain.extra = 1; }), /unknown-field/); refuse(mutate((d) => { d.authorities[0].extra = 1; }), /unknown-field/);
  refuse(mutate((d) => { d.hints.other = 1; }), /unknown-field/); refuse(mutate((d) => { d.derivation.x = 1; }), /unknown-field/); refuse('{"__proto__":{},"format":"bunker-recovery-descriptor/1","account":"0x' + 'ab'.repeat(20) + '"}', /unknown-field/);
  assert.ok(parseDescriptor(mutate((d) => { d.extensions = { 'chain': 'ignored', 'account': '0x1', deep: { a: { b: { c: 1 } } } }; })));
  refuse(mutate((d) => { d.extensions = { blob: 'x'.repeat(1000), more: Array(20).fill('y'.repeat(900)) }; }), /extensions-too-large/);
  refuse(mutate((d) => { d.extensions = [1]; }), /bad-shape/);
  refuse(mutate((d) => { d.extensions = { nested: { privateKey: '0x' + 'ab'.repeat(32) } }; }), /secret-material/);
  refuse(mutate((d) => { d.extensions = { Mnemonic: 'x' }; }), /secret-material/);
});
test('limits: size, nesting, counts, string length, EIP-55', () => {
  refuse(`{"format":"x","pad":"${'a'.repeat(DESCRIPTOR_LIMITS.maxBytes)}"}`, /too-large/);
  refuse(new Uint8Array(DESCRIPTOR_LIMITS.maxBytes + 1), /too-large/); refuse(new Uint8Array([0xff, 0xfe]), /bad-encoding/);
  refuse(mutate((d) => { d.extensions = { a: { b: { c: { d: { e: { f: 1 } } } } } }; }), /too-deep/);                           // 7 levels of nesting
  assert.ok(parseDescriptor(mutate((d) => { d.extensions = { a: { b: { c: { d: { e: 1 } } } } }; })));                          // exactly 6: ok
  refuse('['.repeat(10_000) + ']'.repeat(10_000), /too-deep/);
  refuse(mutate((d) => { d.authorities = Array.from({ length: 257 }, (_, i) => ({ address: addr(0x1000 + i), kind: 'external' })); }), /bad-authorities/);
  assert.ok(parseDescriptor(mutate((d) => { delete d.counterfactual; d.authorities = Array.from({ length: 256 }, (_, i) => ({ address: addr(0x1000 + i), kind: 'external' })); })));
  refuse(mutate((d) => { d.counterfactual.initialKeys = Array.from({ length: 33 }, (_, i) => addr(0x2000 + i)); }), /bad-keys/);
  refuse(mutate((d) => { d.counterfactual.initialKeys = []; }), /bad-keys/);
  refuse(mutate((d) => { d.origin.note = 'x'.repeat(257); }), /bad-string/); refuse(mutate((d) => { d.authorities[1].label = 'x'.repeat(65); }), /bad-string/);
  refuse(mutate((d) => { d.extensions = { s: 'x'.repeat(1025) }; }), /string-too-long/); refuse(mutate((d) => { d.origin.tool = 'x'.repeat(65); }), /bad-string/);
  const lower = `0x${'ab'.repeat(20)}`; const mixedBad = getAddress(lower).replace(/[a-f]/, (c) => c.toUpperCase()).replace(/[A-F]/, (c) => c.toLowerCase());
  refuse(mutate((d) => { d.account = mixedBad === getAddress(lower) ? '0xAbababababababababababababababababababaB' : mixedBad; delete d.counterfactual; }), /bad-checksum/);
  assert.ok(parseDescriptor(mutate((d) => { d.account = getAddress(lower); delete d.counterfactual; })));
  refuse(mutate((d) => { d.account = '0x1234'; }), /bad-address/);
});
test('authority records: roles, paths, kinds, duplicates, derivation consistency', () => {
  refuse(mutate((d) => { d.authorities[0].role = 'emergency'; }), /role-path-mismatch/); refuse(mutate((d) => { d.authorities[0].role = 'admin'; }), /bad-role/);
  refuse(mutate((d) => { d.authorities[0].path = "m/44'/60'/0/9999'/1337'/0'/1'/0'"; }), /bad-path/); refuse(mutate((d) => { d.authorities[0].path = "m/44'/60'/0'/9998'/1337'/0'/1'/0'"; }), /bad-path/);
  refuse(mutate((d) => { d.authorities[0].path = "m/44'/60'/0'/9999'/1338'/0'/1'/0'"; }), /chain-path-mismatch/); refuse(mutate((d) => { d.authorities[0].path = "m/44'/60'/1'/9999'/1337'/0'/1'/0'"; }), /derivation-mismatch/);
  refuse(mutate((d) => { d.authorities[0].path = "m/44'/60'/0'/9999'/1337'/0'/1'/2147483648'"; }), /bad-path/);
  refuse(mutate((d) => { d.authorities[1].path = "m/44'/60'/0'/9999'/1337'/0'/1'/1'"; }), /unknown-field/);          // external authorities carry NO derivation metadata
  refuse(mutate((d) => { d.authorities[1].role = 'emergency'; }), /unknown-field/); refuse(mutate((d) => { d.authorities[1].kind = 'hardware'; }), /bad-kind/);
  refuse(mutate((d) => { delete d.authorities[0].path; }), /bad-string/); refuse(mutate((d) => { d.authorities[1].address = d.authorities[0].address; }), /duplicate-authority/);
  refuse(mutate((d) => { d.counterfactual.initialKeys[1] = d.counterfactual.initialKeys[0]; }), /duplicate-key/); refuse(mutate((d) => { d.counterfactual.initialKeys[0] = '0x0000000000000000000000000000000000000000'; }), /zero-key/);
  assert.equal(parsePath("m/44'/60'/0'/9999'/0'/0'/1'/0'"), null); assert.deepEqual(parsePath("m/44'/60'/3'/9999'/5'/2'/0'/7'"), { family: 3, chainId: 5, index: 2, role: 0, key: 7 });
});
test('scalar fields: dates, chain id, spec, hints', () => {
  refuse(mutate((d) => { d.createdAt = 'yesterday'; }), /bad-date/); refuse(mutate((d) => { d.createdAt = '2026-13-45T99:99:99Z'; }), /bad-date/);
  refuse(mutate((d) => { d.chain.chainId = '1337'; }), /bad-number/); refuse(mutate((d) => { d.chain.chainId = 0; }), /bad-number/); refuse(mutate((d) => { d.chain = {}; }), /missing-field/); refuse(mutate((d) => { d.chain.genesisHash = '0x12'; }), /bad-length/);
  refuse(mutate((d) => { d.derivation.spec = 1; }), /bad-spec/); refuse(mutate((d) => { d.derivation.family = -1; }), /bad-number/); refuse(mutate((d) => { d.derivation.index = 2 ** 31; }), /bad-number/);
  refuse(mutate((d) => { d.hints.complete = 'yes'; }), /bad-bool/); refuse(mutate((d) => { d.hints.observedAtBlock = -1; }), /bad-number/); refuse(mutate((d) => { d.hints.highWater.rotating = 1.5; }), /bad-number/);
  refuse('not json', /bad-json/); refuse('', /bad-json/); refuse('[]', /bad-shape/); refuse('null', /bad-shape/);
});
test('hostile-input fuzz: seeded mutations of the fixture only ever produce a descriptor or a ParseError (no other exception, no hang)', () => {
  const text = JSON.stringify(base); let seed = 7; const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed; };
  let accepted = 0, refused = 0;
  for (let i = 0; i < 3000; i++) {
    let t = text; const n = 1 + (rnd() % 4);
    for (let k = 0; k < n; k++) {
      const p = rnd() % t.length; const op = rnd() % 4;
      t = op === 0 ? t.slice(0, p) + t.slice(p + 1) : op === 1 ? t.slice(0, p) + String.fromCharCode(32 + (rnd() % 95)) + t.slice(p + 1) : op === 2 ? t.slice(0, p) + t.slice(p, p + 5) + t.slice(p) : t.slice(0, p) + (['{', '[', '"', '\\', ',', '0x', 'null'][rnd() % 7]!) + t.slice(p);
    }
    try { parseDescriptor(t); accepted++; } catch (e) { assert.ok(e instanceof ParseError, `${(e as Error).name}: ${(e as Error).message}`); refused++; }
  }
  assert.ok(refused > 1000, `refused ${refused}, accepted ${accepted}`);
});
test('the factory/implementation claims are verified on chain at a pinned block (a claim never adds trust)', async () => {
  const p = parseDescriptor(JSON.stringify(base)).descriptor; const c = new FakeChain();
  const reader = () => new ChainReader(new RpcClient({ endpoint: 'http://x.test', fetch: c.fetch, retries: 0 }));
  const fac = p.factory!.toLowerCase();
  c.override = (m, params) => {
    if (m !== 'eth_call') return undefined;
    const d = params[0].data as string;
    if (d === encodeFactoryGetAddress(p.counterfactual!.initialKeys, p.counterfactual!.salt)) return `0x${'0'.repeat(24)}${p.account.slice(2).toLowerCase()}`;
    if (d === encodeAccountImplementation()) return `0x${'0'.repeat(24)}${p.implementation!.address!.slice(2).toLowerCase()}`;
    return undefined;
  };
  c.code.set(p.implementation!.address!.toLowerCase(), '0x6001');
  const ok = await verifyDescriptorOnChain(reader(), p, 10n);
  assert.equal(ok.checks.find((x) => x.id === 'descriptor-counterfactual')!.status, 'pass'); assert.equal(ok.checks.find((x) => x.id === 'descriptor-implementation')!.status, 'pass'); assert.equal(ok.checks.find((x) => x.id === 'descriptor-chain-id')!.status, 'pass');
  assert.equal(ok.checks.find((x) => x.id === 'descriptor-code-hash'), undefined);
  const wrong = await verifyDescriptorOnChain(reader(), { ...p, chain: { chainId: 1 } }, 10n); assert.equal(wrong.ok, false);
  c.override = (m, params) => (m === 'eth_call' && params[0].data.startsWith(SELECTORS.factoryGetAddress) ? `0x${'0'.repeat(24)}${addr(5).slice(2)}` : undefined);
  const bad = await verifyDescriptorOnChain(reader(), p, 10n); assert.equal(bad.checks.find((x) => x.id === 'descriptor-counterfactual')!.status, 'fail'); assert.equal(bad.ok, false);
  const claimed = await verifyDescriptorOnChain(reader(), { ...p, implementation: { address: p.implementation!.address!, codeHash: `0x${'11'.repeat(32)}` } }, 10n);
  assert.equal(claimed.checks.find((x) => x.id === 'descriptor-code-hash')!.status, 'fail');
});
test('computeCounterfactualAddress is a pure function of factory, implementation, ordered keys and salt', () => {
  const p = { factory: addr(0xfac), implementation: addr(0x1b), initialKeys: [addr(1), addr(2)], salt: `0x${'00'.repeat(32)}` as const };
  const a = computeCounterfactualAddress(p); assert.equal(a, computeCounterfactualAddress({ ...p }));
  assert.notEqual(a, computeCounterfactualAddress({ ...p, initialKeys: [addr(2), addr(1)] })); assert.notEqual(a, computeCounterfactualAddress({ ...p, salt: `0x${'00'.repeat(31)}01` }));
});

// ---- bunker-expected-addresses/1 ----------------------------------------------------------------------------------------------------------------
const list = () => ({ format: 'bunker-expected-addresses/1', scheme: "m/44'/60'/family'/9999'/chain'/index'/role'/key'", account: addr(0xacc), chainId: 1337, family: 0, index: 0, origin: { tool: 't', generated: 'now', note: 'n' },
  entries: [0, 1].flatMap((role) => [0, 1, 2].map((key) => ({ role, key, path: `m/44'/60'/0'/9999'/1337'/0'/${role}'/${key}'`, address: addr(0x100 + role * 10 + key) }))) });
test('expected-address list: strict parse and conversion to authority claims', () => {
  const p = parseExpectedAddresses(JSON.stringify(list())); assert.equal(p.entries.length, 6);
  const a = expectedListAuthorities(p); assert.equal(a.length, 6); assert.equal((a[0] as any).role, 'emergency'); assert.equal((a[3] as any).path, "m/44'/60'/0'/9999'/1337'/0'/1'/0'");
  const bads: ((l: any) => void)[] = [(l) => { l.extra = 1; }, (l) => { l.scheme = 'x'; }, (l) => { l.entries[0].path = "m/44'/60'/0'/9999'/1337'/0'/0'/1'"; }, (l) => { l.entries[1].key = 0; l.entries[1].path = l.entries[0].path; }, (l) => { l.entries[1].address = l.entries[0].address; }, (l) => { l.entries = []; }, (l) => { l.chainId = 0; }, (l) => { l.origin.x = 'y'; }, (l) => { l.entries[0].role = 2; }];
  for (const f of bads) { const l = list(); f(l); assert.throws(() => parseExpectedAddresses(JSON.stringify(l))); }
  assert.throws(() => parseExpectedAddresses('x')); assert.throws(() => parseExpectedAddresses('[]'));
});
