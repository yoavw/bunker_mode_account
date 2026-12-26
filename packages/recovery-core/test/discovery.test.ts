import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pad } from 'viem';
import { ChainReader, RpcClient } from '../src/rpc.ts';
import { discoverAuthorities, scanDerivation } from '../src/discovery.ts';
import type { DiscoveryOptions } from '../src/discovery.ts';
import { ERC1967_IMPLEMENTATION_SLOT } from '../src/implementation.ts';
import { ENTRYPOINT_V09 } from '../src/hash.ts';
import { TOPICS } from '../src/abi.ts';
import { addr, artifact, FakeChain, filledRuntime, haveArtifacts } from './helpers.ts';

const ACCOUNT = addr(0xacc0001), FACTORY = addr(0xfac0001), IMPL = addr(0xabc0001), IMPL2 = addr(0xabc0002);
const K = [addr(0x1001), addr(0x1002), addr(0x1003), addr(0x1004)];
const t = (a: string) => pad(a as `0x${string}`, { size: 32 });
const reader = (c: FakeChain, c2?: FakeChain) => new ChainReader(new RpcClient({ endpoint: 'http://a.test', fetch: c.fetch, retries: 0 }), c2 ? new RpcClient({ endpoint: 'http://b.test', fetch: c2.fetch, retries: 0 }) : undefined);
const S = { skip: haveArtifacts ? false : 'contracts/out missing (run forge build)' };
const accCode = (impl = IMPL) => filledRuntime('SimpleBunkerModeAccount.sol/SimpleBunkerModeAccount.json', (k) => (k === 'self' ? impl : ENTRYPOINT_V09));

/** account created at block 10 with K0,K1; at block 20 K0 retired and K2 authorized */
function world(): FakeChain {
  const c = new FakeChain();
  c.code.set(ACCOUNT, artifact('ERC1967Proxy.sol/ERC1967Proxy.json').deployedBytecode.object); c.code.set(IMPL, accCode());
  c.setStorage(ACCOUNT, ERC1967_IMPLEMENTATION_SLOT, `0x${'00'.repeat(12)}${IMPL.slice(2)}`);
  const L = (topics: `0x${string}`[], blockNumber: bigint, address = ACCOUNT) => c.logs.push({ address, topics, blockNumber });
  L([TOPICS.AccountCreated, t(ACCOUNT), t(IMPL)], 10n, FACTORY);
  L([TOPICS.Upgraded, t(IMPL)], 10n); L([TOPICS.KeyAuthorized, t(K[0]!)], 10n); L([TOPICS.KeyAuthorized, t(K[1]!)], 10n);
  L([TOPICS.KeyRetired, t(K[0]!)], 20n); L([TOPICS.KeyAuthorized, t(K[2]!)], 20n);
  c.keys.set(K[0]!, 2); c.keys.set(K[1]!, 1); c.keys.set(K[2]!, 1);
  // keys are stored by lowercase address
  return c;
}
const opts = (o: Partial<DiscoveryOptions> = {}): DiscoveryOptions => ({ account: ACCOUNT, factory: FACTORY, ...o });
const states_ = (r: { authorities: { address: string; state: unknown }[] }) => Object.fromEntries(r.authorities.map((a) => [a.address.toLowerCase(), a.state]));
const state = (r: Awaited<ReturnType<typeof discoverAuthorities>>) => Object.fromEntries(r.authorities.map((a) => [a.address.toLowerCase(), a.state]));

test('complete discovery: exact states, creation block from the factory log, coverage, conditional (never complete)', S, async () => {
  const c = world(); const r = await discoverAuthorities(reader(c), opts());
  assert.deepEqual(state(r), { [K[0]!]: 2, [K[1]!]: 1, [K[2]!]: 1 });
  assert.equal(r.creation.block, 10n); assert.equal(r.creation.source, 'factory-log');
  assert.deepEqual(r.coveredRanges, [{ from: 10n, to: 1000n }]); assert.deepEqual(r.failedRanges, []);
  assert.equal(r.implementation.classification, 'trusted-current');
  assert.equal(r.implementationChangeEvidence.upgradeEvidence, false); assert.equal(r.implementationChangeEvidence.initialEventSeen, true);
  assert.equal(r.completeness, 'conditional'); assert.equal(r.unknownAuthoritiesPossible, true); assert.deepEqual(r.incompleteReasons, []);
  assert.match(r.statement, /CONDITIONAL on log completeness/); assert.match(r.statement, /unknown authorities remain possible/); assert.ok(r.assumptions.length >= 4);
  assert.deepEqual(r.observedGaps, { failedRanges: [], uncoveredRanges: [], rpcDisagreements: [] });
  assert.deepEqual(r.conditions.map((x) => x.id).slice(0, 4), ['rpc-log-completeness', 'implementation-history', 'canonicality', 'evm-event-semantics']);
  assert.equal(r.canonicality, 'verified-at-time'); assert.equal(r.usableForDecisions, true); assert.match(r.canonicalityDetail.primary, /same hash/);
  assert.equal(r.pinnedBlock.number, 1000n); assert.equal(r.pinnedBlock.hashStillCanonical, true);
  const k0 = r.authorities.find((a) => a.address.toLowerCase() === K[0]!)!; assert.equal(k0.authorizedAtBlock, 10n); assert.equal(k0.retiredAtBlock, 20n);
  assert.ok(!('complete' in r) && r.completeness !== ('complete' as string));
});
test('all keys() reads and the implementation reads use ONE pinned block number (a tag is resolved once)', S, async () => {
  const c = world(); const blocks = new Set<string>();
  c.override = (m, p) => { if (m === 'eth_call') blocks.add(p[1]); if (m === 'eth_getStorageAt') blocks.add(p[2]); return undefined; };
  await discoverAuthorities(reader(c), opts({ pin: 'finalized' }));
  assert.deepEqual([...blocks], ['0x3e8']);
});
test('a provider that errors on large ranges: the chunk shrinks adaptively and coverage stays complete', S, async () => {
  const c = world(); c.head = 1000n; let calls = 0;
  c.getLogsHook = (f) => { calls++; if (f.toBlock - f.fromBlock > 100n) throw { code: -32000, message: 'block range too large' }; };
  const r = await discoverAuthorities(reader(c), opts({ fromBlock: 10n }));
  assert.deepEqual(r.coveredRanges, [{ from: 10n, to: 1000n }]); assert.deepEqual(r.failedRanges, []); assert.ok(calls > 8, `calls ${calls}`);
  assert.equal(r.completeness, 'conditional'); assert.deepEqual(state(r), { [K[0]!]: 2, [K[1]!]: 1, [K[2]!]: 1 });
});
test('pruned/failing ranges are listed as failed and make the result incomplete (never silently complete)', S, async () => {
  const c = world();
  c.getLogsHook = (f) => { if (f.toBlock >= 10n && f.fromBlock <= 25n && f.address?.toLowerCase() === ACCOUNT) throw { code: -32000, message: 'missing trie node: pruned' }; };
  const r = await discoverAuthorities(reader(c), opts({ fromBlock: 10n, chunk: { min: 16n } }));
  assert.ok(r.failedRanges.length > 0); assert.equal(r.completeness, 'incomplete'); assert.equal(r.unknownAuthoritiesPossible, true);
  assert.ok(r.failedRanges.every((x) => x.purpose === 'account-logs' && /pruned/.test(x.error)));
  const got = [...r.coveredRanges, ...r.failedRanges].sort((a, b) => Number(a.from - b.from));
  assert.equal(got[0]!.from, 10n); assert.equal(got[got.length - 1]!.to, 1000n);   // together they tile the whole span
  assert.match(r.statement, /INCOMPLETE/); assert.ok(r.incompleteReasons.some((x) => /could not be fetched/.test(x)));
  assert.deepEqual(r.authorities, []);   // no events were fetched: nothing claimed
});
test('a request budget stops the scan and reports the remainder as failed', S, async () => {
  const c = world(); c.getLogsHook = (f) => { if (f.toBlock - f.fromBlock > 10n) throw { code: -32000, message: 'range' }; };
  const r = await discoverAuthorities(reader(c), opts({ fromBlock: 10n, chunk: { min: 4n, maxRequests: 5 } }));
  assert.ok(r.failedRanges.some((x) => x.error === 'request budget exhausted')); assert.equal(r.completeness, 'incomplete');
});
test('an Upgraded event after creation is implementation-change evidence: never claimed complete', S, async () => {
  const c = world(); c.logs.push({ address: ACCOUNT, topics: [TOPICS.Upgraded, t(IMPL2)], blockNumber: 500n });
  const r = await discoverAuthorities(reader(c), opts());
  assert.equal(r.implementationChangeEvidence.upgradeEvidence, true); assert.equal(r.implementationChangeEvidence.upgradedEvents.filter((u) => u.role === 'upgrade').length, 1);
  assert.equal(r.completeness, 'incomplete'); assert.equal(r.unknownAuthoritiesPossible, true); assert.ok(r.incompleteReasons.some((x) => /implementation changed/.test(x)));
});
test('current implementation different from the creation implementation is evidence even without any Upgraded log', S, async () => {
  const c = world(); c.logs = c.logs.filter((l) => l.topics[0] !== TOPICS.Upgraded);
  c.code.set(IMPL2, accCode(IMPL2)); c.setStorage(ACCOUNT, ERC1967_IMPLEMENTATION_SLOT, `0x${'00'.repeat(12)}${IMPL2.slice(2)}`);
  const r = await discoverAuthorities(reader(c), opts());
  assert.equal(r.implementationChangeEvidence.upgradeEvidence, true); assert.equal(r.completeness, 'incomplete');
});
test('untrusted or non-proxy current implementation: states are returned but the result is incomplete', S, async () => {
  const c = world(); c.code.set(IMPL, '0x6001600055');
  const r = await discoverAuthorities(reader(c), opts());
  assert.equal(r.implementation.classification, 'untrusted'); assert.equal(r.completeness, 'incomplete'); assert.deepEqual(state(r), { [K[0]!]: 2, [K[1]!]: 1, [K[2]!]: 1 });
  c.setStorage(ACCOUNT, ERC1967_IMPLEMENTATION_SLOT, `0x${'00'.repeat(32)}`);
  assert.equal((await discoverAuthorities(reader(c), opts())).implementation.classification, 'not-a-proxy');
});
test('wrong factory / no AccountCreated log: creation not established -> incomplete; user from-block and no-factory modes record assumptions', S, async () => {
  const c = world();
  const wrong = await discoverAuthorities(reader(c), opts({ factory: addr(0xdead) }));
  assert.equal(wrong.creation.source, 'assumed-genesis'); assert.equal(wrong.completeness, 'incomplete'); assert.ok(wrong.incompleteReasons.some((x) => /no AccountCreated/.test(x)));
  const user = await discoverAuthorities(reader(c), { account: ACCOUNT, fromBlock: 10n });
  assert.equal(user.creation.source, 'user'); assert.ok(user.assumptions.some((x) => /user-supplied block 10/.test(x))); assert.equal(user.completeness, 'conditional');
  const late = await discoverAuthorities(reader(c), { account: ACCOUNT, fromBlock: 15n });
  assert.deepEqual(state(late), { [K[0]!]: 2, [K[2]!]: 1 });   // events before the start are not covered: K1 is not found. This is exactly why the start is an assumption
  assert.ok(late.implementationChangeEvidence.upgradedEvents.length === 0);
  const nofac = await discoverAuthorities(reader(c), { account: ACCOUNT });
  assert.equal(nofac.creation.block, 0n); assert.ok(nofac.assumptions.some((x) => /block 0/.test(x))); assert.equal(nofac.completeness, 'conditional');
});
test('an ACTIVE authority absent from the logs (hint or derivation) is a contradiction: incomplete; derived labels attach to logged addresses', S, async () => {
  const c = world(); c.keys.set(K[3]!, 1);   // active, but nothing logged it
  const r = await discoverAuthorities(reader(c), opts({ hints: [{ address: K[3]!, source: 'descriptor' }] }));
  const rec = r.authorities.find((a) => a.address.toLowerCase() === K[3]!)!;
  assert.equal(rec.state, 1); assert.equal(rec.inLogs, false); assert.match(rec.contradiction!, /ACTIVE but absent/); assert.equal(r.completeness, 'incomplete');
  const c2 = world();
  const derive = (id: { key: number; role: number }) => (id.role === 1 ? [K[1]!, addr(0x2002), null][id.key] ?? null : null);
  const d = await discoverAuthorities(reader(c2), opts({ derivation: { derive: derive as never, range: { family: { from: 0, to: 0 }, chainId: { from: 1337, to: 1337 }, index: { from: 0, to: 0 }, role: [1], key: { from: 0, to: 2 } } } }));
  const k1 = d.authorities.find((a) => a.address.toLowerCase() === K[1]!)!; assert.equal(k1.paths[0]!.path, "m/44'/60'/0'/9999'/1337'/0'/1'/0'"); assert.ok(k1.inLogs && k1.sources.includes('derivation-scan'));
  const unseen = d.authorities.find((a) => a.address.toLowerCase() === addr(0x2002))!; assert.equal(unseen.state, 0); assert.equal(unseen.inLogs, false); assert.equal(unseen.contradiction, undefined);
  assert.deepEqual(d.derivation, { scanned: 2, skipped: 1, notInLogs: [unseen.address] }); assert.equal(d.completeness, 'conditional');
});
test('log/state contradictions and unreadable keys() are reported and make the result incomplete', S, async () => {
  const c = world(); c.keys.set(K[0]!, 1);   // logged as retired, state says active
  const r = await discoverAuthorities(reader(c), opts()); assert.match(r.authorities.find((a) => a.address.toLowerCase() === K[0]!)!.contradiction!, /retired but keys\(\) is not 2/); assert.equal(r.completeness, 'incomplete');
  const c2 = world(); c2.override = (m, p) => (m === 'eth_call' && String(p[0].data).includes(K[1]!.slice(2)) ? '0x07' : undefined);
  const u = await discoverAuthorities(reader(c2), opts()); assert.equal(u.authorities.find((a) => a.address.toLowerCase() === K[1]!)!.state, null); assert.equal(u.completeness, 'incomplete');
});
test('cross-RPC disagreement (second endpoint with fewer logs) is reported and makes the result incomplete; agreement stays conditional', S, async () => {
  const a = world(), b = world();
  const agree = await discoverAuthorities(reader(a, b), opts()); assert.equal(agree.crossCheck.enabled, true); assert.deepEqual(agree.crossCheck.disagreements, []); assert.equal(agree.completeness, 'conditional');
  b.logs = b.logs.filter((l) => !(l.topics[0] === TOPICS.KeyAuthorized && l.topics[1] === t(K[2]!)));   // the second provider "forgets" an event
  const dis = await discoverAuthorities(reader(a, b), opts());
  assert.ok(dis.crossCheck.disagreements.some((x) => x.method === 'eth_getLogs')); assert.equal(dis.completeness, 'incomplete'); assert.ok(dis.incompleteReasons.some((x) => /second endpoint/.test(x)));
  const c = world(); const down = new ChainReader(new RpcClient({ endpoint: 'http://a.test', fetch: c.fetch, retries: 0 }), new RpcClient({ endpoint: 'http://b.test', fetch: async () => { throw new Error('x'); }, retries: 0 }));
  const r = await discoverAuthorities(down, opts()); assert.ok(r.crossCheck.secondaryFailures.length > 0); assert.deepEqual(states_(r), states_(await discoverAuthorities(reader(c), opts())));   // an unreachable second endpoint does not block the primary answer ...
  assert.equal(r.canonicality, 'unresolved'); assert.equal(r.completeness, 'incomplete'); assert.equal(r.usableForDecisions, false);   // ... but the configured cross-check of the pin could not be completed: unresolved, not success
});
test('a reorganized pin is reported', S, async () => {
  const c = world(); let n = 0;
  c.override = (m, p) => (m === 'eth_getBlockByNumber' && p[0] === '0x3e8' && ++n > 1 ? { number: '0x3e8', hash: `0x${'ee'.repeat(32)}`, parentHash: `0x${'00'.repeat(32)}`, timestamp: '0x1' } : undefined);
  const r = await discoverAuthorities(reader(c), opts({ pin: 1000n })); assert.equal(r.pinnedBlock.hashStillCanonical, false); assert.equal(r.completeness, 'incomplete');
  assert.equal(r.canonicality, 'reorged'); assert.equal(r.usableForDecisions, false); assert.match(r.canonicalityDetail.primary, /DIFFERENT hash/); assert.ok(r.incompleteReasons.some((x) => /must not be used for decisions/.test(x)));
});
test('canonicality: the hash is re-read from the primary AND the second endpoint; any change = reorged; a failing re-check = unresolved (never success); success = verified-at-time', S, async () => {
  const other = (n: bigint) => ({ number: `0x${n.toString(16)}`, hash: `0x${'ee'.repeat(32)}`, parentHash: `0x${'00'.repeat(32)}`, timestamp: '0x1' });
  // the SECOND endpoint reports another hash on the re-check only (the pin-time read agreed)
  const a = world(), b = world(); let n = 0;
  b.override = (m, p) => (m === 'eth_getBlockByNumber' && p[0] === '0x3e8' && ++n > 1 ? other(1000n) : undefined);
  const r = await discoverAuthorities(reader(a, b), opts({ pin: 1000n })); assert.equal(r.canonicality, 'reorged'); assert.match(r.canonicalityDetail.secondary!, /DIFFERENT/); assert.equal(r.usableForDecisions, false);
  // the re-check of the primary FAILS (timeout / error): unresolved, an open condition
  const c = world(); let m = 0;
  c.override = (meth, p) => { if (meth === 'eth_getBlockByNumber' && p[0] === '0x3e8' && ++m > 1) throw { code: -32000, message: 'node went away' }; return undefined; };
  const u = await discoverAuthorities(reader(c), opts({ pin: 1000n })); assert.equal(u.canonicality, 'unresolved'); assert.equal(u.pinnedBlock.hashStillCanonical, null); assert.equal(u.completeness, 'incomplete'); assert.equal(u.usableForDecisions, false);
  assert.match(u.canonicalityDetail.primary, /re-check failed/); assert.ok(u.incompleteReasons.some((x) => /UNRESOLVED/.test(x))); assert.equal(u.unknownAuthoritiesPossible, true);
  // the re-check returns a null block (head moved back): not a success either
  const d = world(); let k = 0; d.override = (meth, p) => (meth === 'eth_getBlockByNumber' && p[0] === '0x3e8' && ++k > 1 ? null : undefined);
  assert.equal((await discoverAuthorities(reader(d), opts({ pin: 1000n }))).canonicality, 'unresolved');
  // both endpoints re-confirm: verified-at-time, and the conditions still say so
  const ok = await discoverAuthorities(reader(world(), world()), opts({ pin: 1000n })); assert.equal(ok.canonicality, 'verified-at-time'); assert.ok(ok.conditions.some((x) => x.id === 'canonicality' && /not final/.test(x.text)));
});
test('observed gaps are separate from conditions: failed/uncovered ranges and disagreements are listed; unknownAuthoritiesPossible is true in EVERY case; completeness has two values only', S, async () => {
  const c = world(); c.getLogsHook = (f) => { if (f.address?.toLowerCase() === ACCOUNT.toLowerCase() && f.fromBlock <= 500n && f.toBlock >= 500n && f.toBlock - f.fromBlock < 300n) throw { code: -32000, message: 'pruned' }; };
  const r = await discoverAuthorities(reader(c), opts({ chunk: { initial: 200n, min: 16n } }));
  assert.equal(r.completeness, 'incomplete'); assert.ok(r.observedGaps.failedRanges.length > 0); assert.ok(r.observedGaps.uncoveredRanges.length > 0);
  assert.ok(r.observedGaps.uncoveredRanges.some((u) => r.observedGaps.failedRanges.some((f) => f.purpose === 'account-logs' && u.from <= f.from && u.to >= f.to)));
  assert.equal(r.unknownAuthoritiesPossible, true);
  const a = world(), b = world(); b.logs = b.logs.filter((l) => l.topics[0] !== TOPICS.KeyRetired);
  const dis = await discoverAuthorities(reader(a, b), opts()); assert.ok(dis.observedGaps.rpcDisagreements.length > 0); assert.equal(dis.unknownAuthoritiesPossible, true);
  for (const x of [r, dis, await discoverAuthorities(reader(world()), opts())]) assert.ok(x.completeness === 'incomplete' || x.completeness === 'conditional');
});
test('derivation scan is bounded and returns addresses only', async () => {
  const range = { family: { from: 0, to: 0 }, chainId: { from: 1, to: 1 }, index: { from: 0, to: 1 }, role: [0, 1] as (0 | 1)[], key: { from: 0, to: 3 } };
  const seen: string[] = [];
  const r = await scanDerivation((id) => { seen.push(`${id.index}/${id.role}/${id.key}`); return addr(id.key + 1); }, range);
  assert.equal(r.matches.length, 16); assert.equal(seen.length, 16); assert.equal(r.matches[0]!.path, "m/44'/60'/0'/9999'/1'/0'/0'/0'");
  await assert.rejects(() => scanDerivation(() => null, { ...range, key: { from: 0, to: 1000 } }), /more than the limit/);
  await assert.rejects(() => scanDerivation(() => null, range, 5000), /cannot exceed/);
  await assert.rejects(() => scanDerivation(() => null, { ...range, role: [] }), /no role/);
});
