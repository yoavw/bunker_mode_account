import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getAddress } from 'viem';
import { ChainReader, RpcClient } from '../src/rpc.ts';
import { verifyChainIdentity } from '../src/chainIdentity.ts';
import { ENTRYPOINT_V09 } from '../src/hash.ts';
import { addr, FakeChain, filledRuntime, haveArtifacts, REPO } from './helpers.ts';

const reader = (c: FakeChain) => new ChainReader(new RpcClient({ endpoint: 'http://x.test', fetch: c.fetch, retries: 0 }));
const IMPL = addr(0xabc0001), FACTORY = addr(0xfac0001);
const A = 'SimpleBunkerModeAccount.sol/SimpleBunkerModeAccount.json', F = 'BunkerAccountFactory.sol/BunkerAccountFactory.json';
const genesis = JSON.parse(readFileSync(new URL('tests/bundler/env/genesis.json', REPO), 'utf8'));
const epCode = (() => { const c = genesis.alloc['433709009B8330FDa32311DF1C2AFA402eD8D009'].code as string; return (c.startsWith('0x') ? c : `0x${c}`) as `0x${string}`; })();
function chain(): FakeChain {
  const c = new FakeChain();
  c.code.set(ENTRYPOINT_V09.toLowerCase(), epCode);
  c.code.set(FACTORY.toLowerCase(), filledRuntime(F, () => IMPL)); c.factoryImpl.set(FACTORY.toLowerCase(), IMPL);
  c.code.set(IMPL.toLowerCase(), filledRuntime(A, (k) => (k === 'self' ? IMPL : ENTRYPOINT_V09)));
  return c;
}
const S = { skip: haveArtifacts ? false : 'contracts/out missing (run forge build)' };
const status = (r: Awaited<ReturnType<typeof verifyChainIdentity>>, id: string) => r.checks.find((c) => c.id === id)?.status;

test('all checks pass on a chain with the canonical EntryPoint and the known factory', S, async () => {
  const c = chain(); const g = (await reader(c).getBlock(0n)).hash;
  const r = await verifyChainIdentity(reader(c), { expectedChainId: 1337, genesisHash: g, factory: FACTORY, block: 10n });
  assert.equal(r.ok, true, JSON.stringify(r.checks)); for (const id of ['chain-id', 'genesis-hash', 'entrypoint-code', 'factory-code', 'factory-implementation']) assert.equal(status(r, id), 'pass', id);
});
test('wrong chain id, wrong genesis and a missing genesis claim', S, async () => {
  const c = chain();
  const r1 = await verifyChainIdentity(reader(c), { expectedChainId: 1, factory: FACTORY, block: 10n });
  assert.equal(r1.ok, false); assert.equal(status(r1, 'chain-id'), 'fail'); assert.equal(status(r1, 'genesis-hash'), 'unverified');
  const r2 = await verifyChainIdentity(reader(c), { expectedChainId: 1337, genesisHash: `0x${'11'.repeat(32)}`, block: 10n });
  assert.equal(status(r2, 'genesis-hash'), 'fail'); assert.equal(r2.ok, false);
});
test('EntryPoint code that is not the canonical v0.9 runtime fails; non-canonical addresses are unverified, never trusted', S, async () => {
  const c = chain(); c.code.set(ENTRYPOINT_V09.toLowerCase(), `${epCode.slice(0, -2)}00` as `0x${string}`);
  assert.equal(status(await verifyChainIdentity(reader(c), { expectedChainId: 1337, block: 10n }), 'entrypoint-code'), 'fail');
  c.code.delete(ENTRYPOINT_V09.toLowerCase()); assert.equal(status(await verifyChainIdentity(reader(c), { expectedChainId: 1337, block: 10n }), 'entrypoint-code'), 'fail');
  const r = await verifyChainIdentity(reader(c), { expectedChainId: 1337, entryPoint: addr(0x4337), block: 10n }); assert.equal(status(r, 'entrypoint-code'), 'unverified');
});
test('wrong factory: no code, a different contract, a tampered ACCOUNT_IMPLEMENTATION, an untrusted implementation', S, async () => {
  const c = chain();
  assert.equal(status(await verifyChainIdentity(reader(c), { expectedChainId: 1337, factory: addr(0xdead), block: 10n }), 'factory-code'), 'fail');
  c.code.set(addr(0xbeef).toLowerCase(), '0x6001600055'); assert.equal(status(await verifyChainIdentity(reader(c), { expectedChainId: 1337, factory: addr(0xbeef), block: 10n }), 'factory-code'), 'fail');
  c.factoryImpl.set(FACTORY.toLowerCase(), addr(0x99));                        // the getter disagrees with the embedded immutable
  assert.equal(status(await verifyChainIdentity(reader(c), { expectedChainId: 1337, factory: FACTORY, block: 10n }), 'factory-code'), 'fail');
  c.factoryImpl.set(FACTORY.toLowerCase(), IMPL); c.code.set(IMPL.toLowerCase(), '0x6001600055');              // known factory, unknown implementation behind it
  const r = await verifyChainIdentity(reader(c), { expectedChainId: 1337, factory: FACTORY, block: 10n });
  assert.equal(status(r, 'factory-code'), 'pass'); assert.equal(status(r, 'factory-implementation'), 'fail'); assert.equal(r.ok, false);
  void getAddress;
});
