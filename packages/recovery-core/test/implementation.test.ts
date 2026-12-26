import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keccak256, getAddress } from 'viem';
import { ChainReader, RpcClient } from '../src/rpc.ts';
import { builtInTrust, classifyImplementation, ERC1967_IMPLEMENTATION_SLOT, evaluateImplementationCode, KNOWN, maskCode, maskedCodeHash, parseTrustList, regionAddress, TRUST_FORMAT, checkRegions } from '../src/implementation.ts';
import { ENTRYPOINT_V09 } from '../src/hash.ts';
import { addr, artifact, FakeChain, filledRuntime, haveArtifacts, REPO } from './helpers.ts';

const IMPL = addr(0xabc0001), ACCOUNT = addr(0xacc0001);
const fill = (impl = IMPL, ep: string = ENTRYPOINT_V09) => (k: string) => (k === 'self' ? impl : (ep as `0x${string}`));
const proxyRuntime = () => artifact('ERC1967Proxy.sol/ERC1967Proxy.json').deployedBytecode.object as `0x${string}`;
const reader = (c: FakeChain) => new ChainReader(new RpcClient({ endpoint: 'http://x.test', fetch: c.fetch, retries: 0 }));
const slotWord = (a: string) => `0x${'0'.repeat(24)}${a.slice(2).toLowerCase()}` as `0x${string}`;
const S = { skip: haveArtifacts ? false : 'contracts/out missing (run forge build)' };

test('built-in list matches the checked-in layout and the slot constant', () => {
  assert.equal(ERC1967_IMPLEMENTATION_SLOT, `0x${(BigInt(keccak256(new TextEncoder().encode('eip1967.proxy.implementation'))) - 1n).toString(16)}`);
  assert.equal(KNOWN.entryPoint, ENTRYPOINT_V09);
  assert.equal(builtInTrust().length, 1);
  assert.ok(KNOWN.account.immutables.some((r) => r.kind === 'entryPoint') && KNOWN.account.immutables.some((r) => r.kind === 'self'));
});
test('maskCode zeroes exactly the regions; overlapping/out-of-range regions are refused', () => {
  const code = `0x${'ff'.repeat(100)}` as const;
  const m = maskCode(code, [{ kind: 'self', start: 10, length: 32 }]);
  assert.equal(m, `0x${'ff'.repeat(10)}${'00'.repeat(32)}${'ff'.repeat(58)}`);
  assert.throws(() => maskCode(code, [{ kind: 'self', start: 90, length: 32 }]), /outside/);
  assert.throws(() => checkRegions([{ kind: 'self', start: 0, length: 32 }, { kind: 'self', start: 16, length: 32 }], 100), /overlapping/);
  assert.equal(regionAddress(`0x${'00'.repeat(12)}${'ab'.repeat(20)}${'00'.repeat(10)}`, { kind: 'self', start: 0, length: 32 }), getAddress(`0x${'ab'.repeat(20)}`));
  assert.equal(regionAddress(`0x01${'00'.repeat(11)}${'ab'.repeat(20)}`, { kind: 'self', start: 0, length: 32 }), null);
});
test('the artifact-built runtime (immutables filled) hashes to the built-in value, whatever the immutable values', S, () => {
  const code = filledRuntime('SimpleBunkerModeAccount.sol/SimpleBunkerModeAccount.json', fill());
  assert.equal(maskedCodeHash(code, KNOWN.account.immutables), KNOWN.account.codeHashMasked);
  const other = filledRuntime('SimpleBunkerModeAccount.sol/SimpleBunkerModeAccount.json', fill(addr(0x999), addr(0x777)));
  assert.equal(maskedCodeHash(other, KNOWN.account.immutables), KNOWN.account.codeHashMasked);
  assert.notEqual(keccak256(code), keccak256(other));   // the RAW hash is deployment specific: this is why masking exists
});
test('evaluation: trusted when hash, EntryPoint immutable and self immutable all match', S, () => {
  const code = filledRuntime('SimpleBunkerModeAccount.sol/SimpleBunkerModeAccount.json', fill());
  const ev = evaluateImplementationCode(code, IMPL, ENTRYPOINT_V09, builtInTrust());
  assert.equal(ev.matched?.source, 'built-in'); assert.ok(ev.entryPointMatches && ev.selfImmutableMatches); assert.deepEqual(ev.reasons, []);
  assert.equal(ev.entryPointImmutable, ENTRYPOINT_V09);
});
test('evaluation: a different EntryPoint immutable, a foreign self immutable and modified code are all NOT trusted', S, () => {
  const bad = evaluateImplementationCode(filledRuntime('SimpleBunkerModeAccount.sol/SimpleBunkerModeAccount.json', fill(IMPL, addr(0x1234))), IMPL, ENTRYPOINT_V09, builtInTrust());
  assert.ok(bad.matched && !bad.entryPointMatches); assert.match(bad.reasons.join(), /EntryPoint immutable/);
  const selfBad = evaluateImplementationCode(filledRuntime('SimpleBunkerModeAccount.sol/SimpleBunkerModeAccount.json', fill(addr(0x5)) ), IMPL, ENTRYPOINT_V09, builtInTrust());
  assert.ok(selfBad.matched && !selfBad.selfImmutableMatches);
  const code = filledRuntime('SimpleBunkerModeAccount.sol/SimpleBunkerModeAccount.json', fill());
  const flipped = `${code.slice(0, 2 + 2 * 2000)}${code.slice(2 + 2 * 2000, 4 + 2 * 2000) === 'ff' ? '00' : 'ff'}${code.slice(4 + 2 * 2000)}` as `0x${string}`;
  assert.equal(evaluateImplementationCode(flipped, IMPL, ENTRYPOINT_V09, builtInTrust()).matched, null);
  assert.equal(evaluateImplementationCode(`${code}00`, IMPL, ENTRYPOINT_V09, builtInTrust()).matched, null);   // trailing byte: length differs
});
test('evaluation: an imported entry trusts its hash only for the EntryPoint it names', S, () => {
  const code = filledRuntime('SimpleBunkerModeAccount.sol/SimpleBunkerModeAccount.json', fill(IMPL, addr(0x4337)));
  const list = parseTrustList({ format: TRUST_FORMAT, entries: [{ codeHashMasked: KNOWN.account.codeHashMasked, entryPoint: addr(0x4337), note: 'test deployment with another EntryPoint' }] });
  assert.equal(list[0]!.source, 'imported');
  assert.ok(evaluateImplementationCode(code, IMPL, addr(0x4337), list).entryPointMatches);
  assert.ok(!evaluateImplementationCode(code, IMPL, ENTRYPOINT_V09, list).entryPointMatches);                 // expected EntryPoint is v0.9: not trusted
  assert.ok(!evaluateImplementationCode(code, IMPL, addr(0x4337), builtInTrust()).entryPointMatches);        // the built-in entry names v0.9 only
});
test('trust list parser: strict, bounded, explicit', () => {
  const h = KNOWN.account.codeHashMasked;
  const ok = { format: TRUST_FORMAT, entries: [{ codeHashMasked: h, entryPoint: ENTRYPOINT_V09, note: 'n' }] };
  assert.equal(parseTrustList(JSON.stringify(ok)).length, 1);
  const bad: unknown[] = [null, [], { ...ok, format: 'x' }, { ...ok, extra: 1 }, { format: TRUST_FORMAT, entries: [] }, { format: TRUST_FORMAT, entries: Array(33).fill(ok.entries[0]) },
    { ...ok, entries: [{ ...ok.entries[0], note: 'x'.repeat(257) }] }, { ...ok, entries: [{ ...ok.entries[0], codeHashMasked: '0x12' }] }, { ...ok, entries: [{ ...ok.entries[0], entryPoint: '0x12' }] },
    { ...ok, entries: [{ ...ok.entries[0], extra: 1 }] }, { ...ok, entries: [{ ...ok.entries[0] }, { ...ok.entries[0] }] }, { ...ok, entries: [{ ...ok.entries[0], immutables: [{ kind: 'entryPoint', start: 0, length: 32 }] }] },
    { ...ok, entries: [{ ...ok.entries[0], codeLength: 100, immutables: [{ kind: 'entryPoint', start: 90, length: 32 }] }] }, { ...ok, entries: [{ ...ok.entries[0], codeLength: 100, immutables: [{ kind: 'other', start: 0, length: 32 }] }] },
    { ...ok, entries: [{ ...ok.entries[0], note: 5 }] }];
  for (const b of bad) assert.throws(() => parseTrustList(b as never), /./, JSON.stringify(b)?.slice(0, 80));
  assert.throws(() => parseTrustList('x'.repeat(70_000)), /too large/); assert.throws(() => parseTrustList('{'), /JSON/);
});
test('classification via the chain: trusted-current, untrusted variants, not-a-proxy, unreadable', S, async () => {
  const c = new FakeChain();
  c.code.set(ACCOUNT.toLowerCase(), proxyRuntime()); c.setStorage(ACCOUNT, ERC1967_IMPLEMENTATION_SLOT, slotWord(IMPL));
  c.code.set(IMPL.toLowerCase(), filledRuntime('SimpleBunkerModeAccount.sol/SimpleBunkerModeAccount.json', fill()));
  const r = await classifyImplementation(reader(c), ACCOUNT, 10n);
  assert.equal(r.classification, 'trusted-current'); assert.equal(r.implementation, getAddress(IMPL)); assert.equal(r.proxyCodeMatches, true); assert.deepEqual(r.reasons, []);
  // an address alone is never identity: same address, different code
  c.code.set(IMPL.toLowerCase(), '0x6001600055');
  assert.equal((await classifyImplementation(reader(c), ACCOUNT, 10n)).classification, 'untrusted');
  // no code at the implementation
  c.code.delete(IMPL.toLowerCase()); assert.equal((await classifyImplementation(reader(c), ACCOUNT, 10n)).classification, 'untrusted');
  // wrong EntryPoint immutable
  c.code.set(IMPL.toLowerCase(), filledRuntime('SimpleBunkerModeAccount.sol/SimpleBunkerModeAccount.json', fill(IMPL, addr(0x1))));
  assert.equal((await classifyImplementation(reader(c), ACCOUNT, 10n)).classification, 'untrusted');
  // the account is not the known proxy (a look-alike): untrusted even with a recognized implementation
  c.code.set(IMPL.toLowerCase(), filledRuntime('SimpleBunkerModeAccount.sol/SimpleBunkerModeAccount.json', fill())); c.code.set(ACCOUNT.toLowerCase(), '0x600060005260206000f3');
  const lookalike = await classifyImplementation(reader(c), ACCOUNT, 10n); assert.equal(lookalike.classification, 'untrusted'); assert.equal(lookalike.proxyCodeMatches, false);
  // empty slot / no code / dirty slot
  c.code.set(ACCOUNT.toLowerCase(), proxyRuntime()); c.setStorage(ACCOUNT, ERC1967_IMPLEMENTATION_SLOT, `0x${'00'.repeat(32)}`);
  assert.equal((await classifyImplementation(reader(c), ACCOUNT, 10n)).classification, 'not-a-proxy');
  c.setStorage(ACCOUNT, ERC1967_IMPLEMENTATION_SLOT, `0x01${'00'.repeat(11)}${'ab'.repeat(20)}`); assert.equal((await classifyImplementation(reader(c), ACCOUNT, 10n)).classification, 'not-a-proxy');
  c.code.delete(ACCOUNT.toLowerCase()); assert.equal((await classifyImplementation(reader(c), ACCOUNT, 10n)).classification, 'not-a-proxy');
  c.override = (m) => { if (m === 'eth_getCode') throw { code: -32000, message: 'boom' }; return undefined; };
  assert.equal((await classifyImplementation(reader(c), ACCOUNT, 10n)).classification, 'unreadable');
});
test('the slot is read at the PINNED block number, never through the proxy', S, async () => {
  const c = new FakeChain(); const seen: string[][] = [];
  c.override = (m, p) => { seen.push([m, JSON.stringify(p)]); return undefined; };
  await classifyImplementation(reader(c), ACCOUNT, 77n);
  assert.ok(seen.every(([m]) => ['eth_getCode', 'eth_getStorageAt'].includes(m!)));
  assert.ok(seen.every(([, p]) => p!.includes('"0x4d"')));
});
test('regenerating the list from contracts/out reproduces the checked-in file', S, async () => {
  const { generate } = (await import(new URL('packages/recovery-core/scripts/gen-implementation-hashes.mjs', REPO).href)) as { generate(): unknown };
  const { readFileSync } = await import('node:fs');
  assert.equal(`${JSON.stringify(generate(), null, 1)}\n`, readFileSync(new URL('packages/recovery-core/src/known-implementations.json', REPO), 'utf8'));
});
test('the canonical EntryPoint hash equals the genesis deployment and the proxy hash equals the artifact runtime', S, async () => {
  const { readFileSync } = await import('node:fs');
  const g = JSON.parse(readFileSync(new URL('tests/bundler/env/genesis.json', REPO), 'utf8'));
  const code = g.alloc['433709009B8330FDa32311DF1C2AFA402eD8D009'].code as string;
  assert.equal(keccak256((code.startsWith('0x') ? code : `0x${code}`) as `0x${string}`), KNOWN.entryPointCanonical.codeHash);
  assert.equal(keccak256(proxyRuntime()), KNOWN.proxy.codeHash);
});
