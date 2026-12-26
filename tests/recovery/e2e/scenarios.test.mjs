// Dev-chain scenarios for @bunker/recovery-core against REAL contracts on the suite's own geth (127.0.0.1:8646): real EntryPoint v0.9 from genesis, the compiled
// implementation and factory, real rotations/retirements signed by the HARNESS (test keys) and submitted via handleOps from a plain EOA.
// The library under test only reads: nothing here asks it to sign.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as rc from '@bunker/recovery-core';
import { ENTRY_POINT, RPC, CHAIN_ID, acct, artifact, createAccount, deploy, factoryAbi, head, keyState, mine, nodeFetch, pub, retireCall, addCall, rotate, saltOf, startProxy, transfer, upgradeCall, getAddress } from './lib.mjs';

const reader = (url = RPC, second, opts = {}) => new rc.ChainReader(new rc.RpcClient({ endpoint: url, fetch: nodeFetch, retries: 1, retryDelayMs: 10, ...opts }), second ? new rc.RpcClient({ endpoint: second, fetch: nodeFetch, retries: 1, retryDelayMs: 10 }) : undefined);
const states = (r) => Object.fromEntries(r.authorities.map((a) => [a.address.toLowerCase(), a.state]));
const merge = (rs) => { const out = []; for (const r of [...rs].sort((a, b) => Number(a.from - b.from))) { const l = out[out.length - 1]; if (l && r.from <= l.to + 1n) l.to = r.to > l.to ? r.to : l.to; else out.push({ from: r.from, to: r.to }); } return out; };
const W = {};   // shared deployments

before(async () => {
  const code = await pub.getCode({ address: ENTRY_POINT });
  assert.ok(code && code !== '0x', `no EntryPoint on ${RPC}: start the chain with tests/recovery/env/up.sh`);
  assert.equal(await pub.getChainId(), CHAIN_ID);
  W.impl = await deploy(artifact('SimpleBunkerModeAccount.sol', 'SimpleBunkerModeAccount'), [ENTRY_POINT]);
  W.impl2 = await deploy(artifact('SimpleBunkerModeAccount.sol', 'SimpleBunkerModeAccount'), [ENTRY_POINT]);       // a second instance of the SAME build
  W.implV2 = await deploy(artifact('TestAccounts.sol', 'TestAccountV2'), [ENTRY_POINT]);                           // a different implementation
  W.implOtherEp = await deploy(artifact('SimpleBunkerModeAccount.sol', 'SimpleBunkerModeAccount'), ['0x000000000000000000000000000000000000dEaD']);   // same code, other EntryPoint
  W.factory = await deploy(artifact('BunkerAccountFactory.sol', 'BunkerAccountFactory'), [W.impl]);
  W.factoryV2 = await deploy(artifact('BunkerAccountFactory.sol', 'BunkerAccountFactory'), [W.implV2]);
  W.factoryOtherEp = await deploy(artifact('BunkerAccountFactory.sol', 'BunkerAccountFactory'), [W.implOtherEp]);
});

test('the compiled implementation, a second instance and the factory are recognized through masked runtime hashes; look-alikes are not', async () => {
  const r = reader();
  const cls = async (a) => { const { account } = await createAccount(W.factory, [acct(`cls/${a}`).address], saltOf(`cls/${a}`)); return (await rc.classifyImplementation(r, account, await head())).classification; };
  assert.equal(await cls('x'), 'trusted-current');
  const v = await rc.classifyImplementation(r, W.impl, await head()); assert.equal(v.classification, 'not-a-proxy');   // an implementation itself is not a proxy
  const id = await rc.verifyChainIdentity(reader(), { expectedChainId: CHAIN_ID, factory: W.factory, block: await head() });
  assert.equal(id.ok, true, JSON.stringify(id.checks));
  assert.deepEqual(id.checks.map((c) => `${c.id}:${c.status}`), ['chain-id:pass', 'genesis-hash:unverified', 'entrypoint-code:pass', 'factory-code:pass', 'factory-implementation:pass']);
  const g = (await r.getBlock(0n)).hash;
  assert.equal((await rc.verifyChainIdentity(reader(), { expectedChainId: CHAIN_ID, genesisHash: g, factory: W.factory, block: await head() })).checks.find((c) => c.id === 'genesis-hash').status, 'pass');
});

test('complete discovery: active, retired and never-authorized states, creation block from the factory log, exact coverage, "conditional" (never "complete")', async () => {
  const [A, B, C, D, E, F] = ['s1/a', 's1/b', 's1/c', 's1/d', 's1/e', 's1/f'].map(acct);
  const { account, block: createdAt } = await createAccount(W.factory, [A.address, B.address], saltOf('s1'));
  await transfer(account, 10n ** 18n);
  const op1 = await rotate({ account, signer: A, next: C.address, calls: [addCall(account, [D.address])] });                 // A retired, C and D authorized
  const op2 = await rotate({ account, signer: C, next: E.address, calls: [retireCall(account, [B.address])], kind: 'personal' }); // C retired, E authorized, B retired
  await mine(2);
  const r = await rc.discoverAuthorities(reader(), { account, factory: W.factory, hints: [{ address: F.address, source: 'descriptor' }] });
  assert.deepEqual(states(r), { [A.address.toLowerCase()]: 2, [B.address.toLowerCase()]: 2, [C.address.toLowerCase()]: 2, [D.address.toLowerCase()]: 1, [E.address.toLowerCase()]: 1, [F.address.toLowerCase()]: 0 });
  assert.deepEqual(r.authorities.map((x) => [x.address, x.state]).map(([a, s]) => `${a.toLowerCase()}:${s}`).sort(), Object.entries(states(r)).map(([a, s]) => `${a}:${s}`).sort());
  assert.equal(r.creation.block, createdAt); assert.equal(r.creation.source, 'factory-log'); assert.equal(r.creation.implementation.toLowerCase(), W.impl.toLowerCase());
  assert.equal(r.implementation.classification, 'trusted-current'); assert.equal(r.implementationChangeEvidence.upgradeEvidence, false); assert.equal(r.implementationChangeEvidence.initialEventSeen, true);
  assert.deepEqual(r.coveredRanges, [{ from: createdAt, to: r.pinnedBlock.number }]); assert.deepEqual(r.failedRanges, []);
  const rec = (k) => r.authorities.find((x) => x.address.toLowerCase() === k.address.toLowerCase());
  assert.equal(rec(A).authorizedAtBlock, createdAt); assert.equal(rec(A).retiredAtBlock, op1.block); assert.equal(rec(B).retiredAtBlock, op2.block); assert.equal(rec(C).authorizedAtBlock, op1.block); assert.equal(rec(E).authorizedAtBlock, op2.block);
  assert.equal(rec(F).inLogs, false); assert.deepEqual(rec(F).sources, ['hint']); assert.equal(rec(F).contradiction, undefined);
  assert.equal(r.completeness, 'conditional'); assert.equal(r.unknownAuthoritiesPossible, true); assert.deepEqual(r.incompleteReasons, []); assert.match(r.statement, /CONDITIONAL on log completeness/);
  assert.equal(r.pinnedBlock.hashStillCanonical, true);
  // authoritative on-chain reads agree with every reported state
  for (const k of [A, B, C, D, E, F]) assert.equal(rec(k).state, await keyState(account, k.address, r.pinnedBlock.number));
});

test('keys() states are read at ONE pinned block: every state/code/storage read of a discovery carries the same block number, even while the chain advances', async () => {
  const [A, B] = ['s10/a', 's10/b'].map(acct);
  const { account } = await createAccount(W.factory, [A.address], saltOf('s10')); await transfer(account, 10n ** 18n);
  const proxy = await startProxy(async (r) => { if (r.method === 'eth_call') await mine(1); return undefined; });   // the chain advances DURING the reads
  try {
    const before = await head();
    const r = await rc.discoverAuthorities(reader(proxy.url), { account, factory: W.factory });
    const blocks = new Set(proxy.log.filter((x) => ['eth_call', 'eth_getStorageAt', 'eth_getCode'].includes(x.method)).map((x) => (x.method === 'eth_getStorageAt' ? x.params[2] : x.params[1])));
    assert.equal(blocks.size, 1, [...blocks].join()); assert.equal([...blocks][0], `0x${r.pinnedBlock.number.toString(16)}`); assert.ok(r.pinnedBlock.number >= before);
    assert.ok((await head()) > r.pinnedBlock.number);                                                      // the chain really moved on
    // pin to an EARLIER block, then rotate: the historical states are reproduced exactly
    const pinned = await head(); await rotate({ account, signer: A, next: B.address });
    const old = await rc.discoverAuthorities(reader(), { account, factory: W.factory, pin: pinned, hints: [{ address: B.address, source: 'hint' }] });
    assert.deepEqual(states(old), { [A.address.toLowerCase()]: 1, [B.address.toLowerCase()]: 0 });
    const now = await rc.discoverAuthorities(reader(), { account, factory: W.factory });
    assert.deepEqual(states(now), { [A.address.toLowerCase()]: 2, [B.address.toLowerCase()]: 1 });
  } finally { await proxy.close(); }
});

test('an external (non-derived) authority only: found without any derivation knowledge; a descriptor with just the account suffices; the authority is verified active at a pinned block', async () => {
  const X = acct('s2/external-only');
  const { account } = await createAccount(W.factory, [X.address], saltOf('s2'));
  const r = await rc.discoverAuthorities(reader(), { account, factory: W.factory });
  assert.deepEqual(states(r), { [X.address.toLowerCase()]: 1 }); assert.deepEqual(r.authorities[0].paths, []); assert.equal(r.authorities[0].inLogs, true); assert.equal(r.completeness, 'conditional');
  const parsed = rc.parseDescriptor(JSON.stringify({ format: 'bunker-recovery-descriptor/1', account: getAddress(account), authorities: [{ address: X.address, kind: 'external', label: 'cold wallet' }] }));
  assert.equal(parsed.descriptor.authorities[0].kind, 'external');
  const check = await rc.verifyActiveAuthority(reader(), account, X.address, r.pinnedBlock.number); assert.deepEqual([check.state, check.active, check.warnings], [1, true, []]);
  assert.equal((await rc.verifyActiveAuthority(reader(), account, acct('s2/other').address, r.pinnedBlock.number)).active, false);
  // a derivation scan over a range that does NOT contain the external authority finds nothing and changes nothing
  const m = new rc.MnemonicAccess('test test test test test test test test test test test junk');
  const d = await rc.discoverAuthorities(reader(), { account, factory: W.factory, derivation: { derive: (id) => m.addressAt(id), range: { family: { from: 0, to: 0 }, chainId: { from: CHAIN_ID, to: CHAIN_ID }, index: { from: 0, to: 0 }, role: [0, 1], key: { from: 0, to: 1 } } } });
  assert.equal(d.derivation.scanned, 4); assert.equal(d.derivation.notInLogs.length, 4); assert.ok(d.authorities.filter((a) => !a.inLogs).every((a) => a.state === 0)); assert.equal(d.authorities.find((a) => a.address.toLowerCase() === X.address.toLowerCase()).state, 1);
});

test('derived addresses: a Bunker-path mnemonic account is found AND labelled with its paths by the bounded scan', async () => {
  const m = new rc.MnemonicAccess('test test test test test test test test test test test junk');
  const id = (role, key) => ({ family: 0, chainId: CHAIN_ID, index: 0, role, key });
  const keys = [m.addressAt(id(1, 0)), m.addressAt(id(0, 0))];
  const { account } = await createAccount(W.factory, keys, saltOf('s-derived'));
  const r = await rc.discoverAuthorities(reader(), { account, factory: W.factory, derivation: { derive: (i) => m.addressAt(i), range: { family: { from: 0, to: 0 }, chainId: { from: CHAIN_ID, to: CHAIN_ID }, index: { from: 0, to: 0 }, role: [0, 1], key: { from: 0, to: 2 } } } });
  const logged = r.authorities.filter((a) => a.inLogs); assert.equal(logged.length, 2);
  assert.deepEqual(logged.map((a) => a.paths.map((p) => p.path)).sort(), [["m/44'/60'/0'/9999'/1337'/0'/0'/0'"], ["m/44'/60'/0'/9999'/1337'/0'/1'/0'"]]);
  assert.equal(r.derivation.scanned, 6); assert.equal(r.derivation.notInLogs.length, 4); assert.ok(r.authorities.filter((a) => !a.inLogs).every((a) => a.state === 0 && !a.contradiction));
  assert.equal(r.completeness, 'conditional');
});

test('wrong chain id: identity and descriptor claims fail', async () => {
  const { account } = await createAccount(W.factory, [acct('s3').address], saltOf('s3'));
  const id = await rc.verifyChainIdentity(reader(), { expectedChainId: 1, factory: W.factory, block: await head() });
  assert.equal(id.ok, false); assert.equal(id.checks.find((c) => c.id === 'chain-id').status, 'fail'); assert.match(id.checks.find((c) => c.id === 'chain-id').detail, /reports chain id 1337, expected 1/);
  const d = rc.parseDescriptor(JSON.stringify({ format: 'bunker-recovery-descriptor/1', account: getAddress(account), chain: { chainId: 1 } })).descriptor;
  const v = await rc.verifyDescriptorOnChain(reader(), d, await head()); assert.equal(v.ok, false); assert.equal(v.checks.find((c) => c.id === 'descriptor-chain-id').status, 'fail');
  const g = await rc.verifyChainIdentity(reader(), { expectedChainId: CHAIN_ID, genesisHash: `0x${'11'.repeat(32)}`, block: await head() }); assert.equal(g.checks.find((c) => c.id === 'genesis-hash').status, 'fail');
});

test('wrong factory: no code, a non-factory contract, a factory that never created the account; a factory with an untrusted implementation', async () => {
  const { account } = await createAccount(W.factory, [acct('s4').address], saltOf('s4'));
  const status = async (f) => (await rc.verifyChainIdentity(reader(), { expectedChainId: CHAIN_ID, factory: f, block: await head() })).checks.filter((c) => c.id.startsWith('factory')).map((c) => `${c.id}:${c.status}`);
  assert.deepEqual(await status('0x00000000000000000000000000000000000fAce1'), ['factory-code:fail']);
  assert.deepEqual(await status(W.impl), ['factory-code:fail']);                                    // an implementation is not a factory
  assert.deepEqual(await status(W.factoryV2), ['factory-code:pass', 'factory-implementation:fail']);   // the real factory build, but pointing at TestAccountV2
  assert.deepEqual(await status(W.factoryOtherEp), ['factory-code:pass', 'factory-implementation:fail']);
  // discovery with a factory that never created this account: the creation block is not established -> incomplete
  const r = await rc.discoverAuthorities(reader(), { account, factory: W.factoryV2 });
  assert.equal(r.creation.source, 'assumed-genesis'); assert.equal(r.completeness, 'incomplete'); assert.ok(r.incompleteReasons.some((x) => /no AccountCreated/.test(x)));
  assert.equal(r.authorities.length, 1);   // the account's own logs were still scanned from genesis
});

test('untrusted implementation: a different implementation, and the same code with another EntryPoint immutable, are classified untrusted', async () => {
  const k = acct('s5/k');
  const v2 = (await createAccount(W.factoryV2, [k.address], saltOf('s5/v2'))).account;
  const rep2 = await rc.classifyImplementation(reader(), v2, await head());
  assert.equal(rep2.classification, 'untrusted'); assert.equal(rep2.implementation.toLowerCase(), W.implV2.toLowerCase()); assert.equal(rep2.proxyCodeMatches, true); assert.equal(rep2.evaluation.matched, null); assert.match(rep2.reasons[0], /not in the built-in list/);
  const bad = (await createAccount(W.factoryOtherEp, [k.address], saltOf('s5/ep'))).account;
  const rep3 = await rc.classifyImplementation(reader(), bad, await head());
  assert.equal(rep3.classification, 'untrusted'); assert.equal(rep3.evaluation.matched.source, 'built-in'); assert.equal(rep3.evaluation.entryPointMatches, false); assert.equal(rep3.evaluation.entryPointImmutable, getAddress('0x000000000000000000000000000000000000dEaD'));
  const d = await rc.discoverAuthorities(reader(), { account: v2, factory: W.factoryV2 });
  assert.equal(d.implementation.classification, 'untrusted'); assert.equal(d.completeness, 'incomplete'); assert.deepEqual(states(d), { [k.address.toLowerCase()]: 1 });
  // the user may import a trust list: then (and only then) the same code is recognized, still not for the other EntryPoint
  const list = rc.parseTrustList({ format: 'bunker-implementation-trust/1', entries: [{ codeHashMasked: rep3.evaluation.codeHashMasked, entryPoint: '0x000000000000000000000000000000000000dEaD', note: 'test' }] });
  assert.equal((await rc.classifyImplementation(reader(), bad, await head(), { imported: list })).classification, 'untrusted');   // expected EntryPoint is still v0.9
  assert.equal((await rc.classifyImplementation(reader(), bad, await head(), { imported: list, expectedEntryPoint: '0x000000000000000000000000000000000000dEaD' })).classification, 'trusted-current');
  // a counterfactual (undeployed) account
  const cf = await rc.classifyImplementation(reader(), '0x00000000000000000000000000000000000fAce2', await head()); assert.equal(cf.classification, 'not-a-proxy'); assert.equal(cf.accountHasCode, false);
});

test('implementation upgraded mid-history: Upgraded evidence is reported and the result is never "complete" (also when the new implementation is another copy of the trusted build)', async () => {
  const [A, B, C] = ['s6/a', 's6/b', 's6/c'].map(acct);
  const { account, block: createdAt } = await createAccount(W.factory, [A.address], saltOf('s6')); await transfer(account, 10n ** 18n);
  // (1) upgrade to a second instance of the SAME trusted build, signed by A and executed as a call inside the rotation
  const up = await rotate({ account, signer: A, next: B.address, calls: [upgradeCall(account, W.impl2)] });
  let r = await rc.discoverAuthorities(reader(), { account, factory: W.factory });
  assert.equal(r.implementation.classification, 'trusted-current'); assert.equal(r.implementation.implementation.toLowerCase(), W.impl2.toLowerCase());
  const ev = r.implementationChangeEvidence; assert.equal(ev.upgradeEvidence, true); assert.equal(ev.creationImplementation.toLowerCase(), W.impl.toLowerCase());
  assert.deepEqual(ev.upgradedEvents.map((u) => [u.role, u.implementation.toLowerCase(), u.block]), [['initial', W.impl.toLowerCase(), createdAt], ['upgrade', W.impl2.toLowerCase(), up.block]]);
  assert.equal(r.completeness, 'incomplete'); assert.equal(r.unknownAuthoritiesPossible, true); assert.ok(r.incompleteReasons.some((x) => /implementation changed/.test(x)));
  assert.deepEqual(states(r), { [A.address.toLowerCase()]: 2, [B.address.toLowerCase()]: 1 });
  // (2) a second upgrade to a different implementation: now the current one is untrusted too
  await rotate({ account, signer: B, next: C.address, calls: [upgradeCall(account, W.implV2)] });
  r = await rc.discoverAuthorities(reader(), { account, factory: W.factory });
  assert.equal(r.implementation.classification, 'untrusted'); assert.equal(r.implementationChangeEvidence.upgradedEvents.filter((u) => u.role === 'upgrade').length, 2); assert.equal(r.completeness, 'incomplete');
  // a creation-point-only scan (user from-block at creation) sees the same
  const u = await rc.discoverAuthorities(reader(), { account, fromBlock: createdAt }); assert.equal(u.implementationChangeEvidence.upgradeEvidence, true);
});

const proxyOf = (mode) => startProxy(async (r) => {
  if (r.method !== 'eth_getLogs') return mode.other?.(r);
  const f = r.params[0]; const from = BigInt(f.fromBlock), to = BigInt(f.toBlock);
  return mode.logs(from, to, f);
});
test('an RPC that errors on large ranges: the chunk shrinks adaptively, coverage is exactly complete, the result stays "conditional"', async () => {
  const [A, B] = ['s7a/a', 's7a/b'].map(acct);
  const { account, block } = await createAccount(W.factory, [A.address], saltOf('s7a')); await transfer(account, 10n ** 18n); await mine(30); await rotate({ account, signer: A, next: B.address }); await mine(20);
  const p = await proxyOf({ logs: (from, to) => (to - from >= 8n ? { error: { code: -32000, message: 'query exceeds max block range 8' } } : undefined) });
  try {
    const r = await rc.discoverAuthorities(reader(p.url, undefined, { retries: 0 }), { account, factory: W.factory, chunk: { min: 1n } });
    assert.deepEqual(r.failedRanges, []); assert.deepEqual(merge(r.coveredRanges), [{ from: block, to: r.pinnedBlock.number }]);
    assert.deepEqual(states(r), { [A.address.toLowerCase()]: 2, [B.address.toLowerCase()]: 1 }); assert.equal(r.completeness, 'conditional');
    const logCalls = p.log.filter((x) => x.method === 'eth_getLogs'); assert.ok(logCalls.length > 6, `getLogs calls ${logCalls.length}`);
    assert.ok(logCalls.some((x) => BigInt(x.params[0].toBlock) - BigInt(x.params[0].fromBlock) >= 8n), 'the first attempts were large');
  } finally { await p.close(); }
});
test('truncated / pruned log ranges: failed ranges are listed exactly, the result is incomplete, no authority is silently dropped from the claim', async () => {
  const [A, B, Z] = ['s7b/a', 's7b/b', 's7b/z'].map(acct);
  const { account, block } = await createAccount(W.factory, [A.address, Z.address], saltOf('s7b')); await transfer(account, 10n ** 18n); await mine(15); await rotate({ account, signer: A, next: B.address }); await mine(5);
  const prunedBelow = block + 10n;   // the provider "pruned" everything before this block
  const p = await proxyOf({ logs: (from) => (from < prunedBelow ? { error: { code: -32000, message: 'History has been pruned for this block' } } : undefined) });
  try {
    const r = await rc.discoverAuthorities(reader(p.url, undefined, { retries: 0 }), { account, factory: W.factory, fromBlock: block, chunk: { min: 1n } });
    assert.deepEqual(merge(r.failedRanges), [{ from: block, to: prunedBelow - 1n }]); assert.ok(r.failedRanges.every((x) => x.purpose === 'account-logs' && /pruned/.test(x.error)));
    assert.deepEqual(merge(r.coveredRanges), [{ from: prunedBelow, to: r.pinnedBlock.number }]);
    assert.equal(r.completeness, 'incomplete'); assert.equal(r.unknownAuthoritiesPossible, true); assert.match(r.statement, /^INCOMPLETE/);
    // Z was authorized at creation (pruned part) and never touched again: it is NOT enumerated, and nothing claims otherwise. A is found only through its later retirement log.
    assert.ok(!(Z.address.toLowerCase() in states(r))); assert.equal(states(r)[A.address.toLowerCase()], 2); assert.equal(r.authorities.find((x) => x.address.toLowerCase() === A.address.toLowerCase()).authorizedAtBlock, undefined); assert.equal(states(r)[B.address.toLowerCase()], 1);
    // supplying Z as a hint (descriptor) widens the examination: its authoritative state (ACTIVE) is read, but completeness stays incomplete and the contradiction is flagged
    const h = await rc.discoverAuthorities(reader(p.url, undefined, { retries: 0 }), { account, factory: W.factory, fromBlock: block, chunk: { min: 1n }, hints: [{ address: Z.address, source: 'descriptor' }] });
    const z = h.authorities.find((x) => x.address.toLowerCase() === Z.address.toLowerCase()); assert.equal(z.state, 1); assert.match(z.contradiction, /ACTIVE but absent/); assert.equal(h.completeness, 'incomplete');
  } finally { await p.close(); }
});
test('pruned history that hides the factory log: the creation block is unknown and the result is incomplete with the failed ranges listed', async () => {
  const { account } = await createAccount(W.factory, [acct('s7c').address], saltOf('s7c')); await mine(5);
  const p = await proxyOf({ logs: (_f, _t, f) => (f.address?.toLowerCase() === W.factory.toLowerCase() ? { error: { code: -32000, message: 'pruned' } } : undefined) });
  try {
    const r = await rc.discoverAuthorities(reader(p.url, undefined, { retries: 0 }), { account, factory: W.factory, chunk: { min: 64n } });
    assert.ok(r.failedRanges.some((x) => x.purpose === 'creation-search')); assert.equal(r.completeness, 'incomplete'); assert.ok(r.incompleteReasons.some((x) => /creation block is unknown/.test(x)));
  } finally { await p.close(); }
});

test('cross-RPC disagreement: a second endpoint that silently drops logs (or lies about the chain id) is detected and reported; agreement is clean; an unreachable second endpoint is not mandatory', async () => {
  const [A, B] = ['s8/a', 's8/b'].map(acct);
  const { account, block } = await createAccount(W.factory, [A.address], saltOf('s8')); await transfer(account, 10n ** 18n); await rotate({ account, signer: A, next: B.address }); await mine(2);
  const ok = await startProxy();
  const liar = await proxyOf({ logs: async (from, to, f) => { const up = await (await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [f] }) })).json(); return { result: (up.result ?? []).filter((l) => BigInt(l.blockNumber) <= block) }; } });   // forgets everything after creation
  try {
    const clean = await rc.discoverAuthorities(reader(RPC, ok.url), { account, factory: W.factory });
    assert.deepEqual(clean.crossCheck.disagreements, []); assert.equal(clean.crossCheck.enabled, true); assert.equal(clean.completeness, 'conditional');
    const dis = await rc.discoverAuthorities(reader(RPC, liar.url), { account, factory: W.factory });
    assert.ok(dis.crossCheck.disagreements.some((x) => x.method === 'eth_getLogs')); assert.equal(dis.completeness, 'incomplete'); assert.ok(dis.incompleteReasons.some((x) => /second endpoint disagreed/.test(x)));
    assert.deepEqual(states(dis), { [A.address.toLowerCase()]: 2, [B.address.toLowerCase()]: 1 });   // the primary answer is kept; the disagreement is reported, not resolved
    const chainLiar = await startProxy((r) => (r.method === 'eth_chainId' ? { result: '0x1' } : undefined));
    const rd = reader(RPC, chainLiar.url); const id = await rc.verifyChainIdentity(rd, { expectedChainId: CHAIN_ID, block: await head() });
    assert.equal(id.checks[0].status, 'pass'); assert.equal(rd.disagreements.length, 1); assert.equal(rd.disagreements[0].method, 'eth_chainId'); await chainLiar.close();
    const dead = await rc.discoverAuthorities(reader(RPC, 'http://127.0.0.1:9/'), { account, factory: W.factory }); assert.equal(dead.completeness, 'incomplete'); assert.equal(dead.canonicality, 'unresolved'); assert.ok(dead.crossCheck.secondaryFailures.length > 0);
  } finally { await ok.close(); await liar.close(); }
});

test('descriptor: the offline counterfactual recomputation equals factory.getAddress on chain (many random key sets and salts); wrong counterfactual data is refused and also fails the on-chain check', async () => {
  for (let i = 0; i < 6; i++) {
    const keys = Array.from({ length: 1 + (i % 3) }, (_, k) => acct(`s9/${i}/${k}`).address); const salt = saltOf(`s9/${i}`);
    const onchain = await pub.readContract({ address: W.factory, abi: factoryAbi, functionName: 'getAddress', args: [keys, salt] });
    assert.equal(rc.computeCounterfactualAddress({ factory: W.factory, implementation: W.impl, initialKeys: keys, salt }), getAddress(onchain), `case ${i}`);
    if (i === 0) { const { account } = await createAccount(W.factory, keys, salt); assert.equal(getAddress(account), getAddress(onchain)); }
  }
  const keys = [acct('s9/0/0').address]; const salt = saltOf('s9/0'); const account = await pub.readContract({ address: W.factory, abi: factoryAbi, functionName: 'getAddress', args: [keys, salt] });
  const doc = { format: 'bunker-recovery-descriptor/1', chain: { chainId: CHAIN_ID }, factory: W.factory, account: getAddress(account), implementation: { address: W.impl }, counterfactual: { salt, initialKeys: keys } };
  const ok = rc.parseDescriptor(JSON.stringify(doc)); assert.equal(ok.counterfactual, 'match');
  const v = await rc.verifyDescriptorOnChain(reader(), ok.descriptor, await head()); assert.equal(v.ok, true, JSON.stringify(v.checks));
  assert.deepEqual(v.checks.map((c) => `${c.id}:${c.status}`).sort(), ['descriptor-chain-id:pass', 'descriptor-counterfactual:pass', 'descriptor-implementation:pass']);
  for (const bad of [{ ...doc, counterfactual: { salt: saltOf('other'), initialKeys: keys } }, { ...doc, counterfactual: { salt, initialKeys: [acct('s9/zz').address] } }, { ...doc, implementation: { address: W.impl2 } }, { ...doc, factory: W.factoryV2 }])
    assert.throws(() => rc.parseDescriptor(JSON.stringify(bad)), (e) => e.code === 'counterfactual-mismatch');
  // without an implementation claim the offline check cannot run; the ON-CHAIN check then refuses the wrong data
  const noImpl = { ...doc, implementation: undefined, counterfactual: { salt: saltOf('other'), initialKeys: keys } };
  const p = rc.parseDescriptor(JSON.stringify(noImpl)); assert.equal(p.counterfactual, 'unverifiable-no-implementation');
  const on = await rc.verifyDescriptorOnChain(reader(), p.descriptor, await head()); assert.equal(on.ok, false); assert.equal(on.checks.find((c) => c.id === 'descriptor-counterfactual').status, 'fail');
});

test('library under test sends no signing method and no transaction: every request it made in this run is a read', async () => {
  const p = await startProxy();
  try {
    const [A] = ['s11/a'].map(acct); const { account } = await createAccount(W.factory, [A.address], saltOf('s11'));
    const rd = reader(p.url); const b = await head();
    await rc.verifyChainIdentity(rd, { expectedChainId: CHAIN_ID, factory: W.factory, block: b }); await rc.discoverAuthorities(rd, { account, factory: W.factory }); await rc.verifyActiveAuthority(rd, account, A.address, b);
    const methods = new Set(p.log.map((x) => x.method));
    assert.deepEqual([...methods].filter((m) => !['eth_chainId', 'eth_getBlockByNumber', 'eth_getCode', 'eth_getStorageAt', 'eth_call', 'eth_getLogs'].includes(m)), []);
  } finally { await p.close(); }
});
