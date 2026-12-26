// Shared fixture of the R2a tests: a fake chain with one account (real proxy and implementation runtime code from contracts/out), keys in the three states, an EntryPoint nonce,
// balances, fee data and gas simulations, plus helpers to build the verified context and a default planner input. Tests that need artifacts skip when contracts/out is absent.
import { getAddress, pad, toHex } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';
import type { Address, Hex } from 'viem';
import { TOPICS, SELECTORS } from '../src/abi.ts';
import { ChainReader, RpcClient } from '../src/rpc.ts';
import { discoverAuthorities } from '../src/discovery.ts';
import type { DiscoveryResult } from '../src/discovery.ts';
import { ERC1967_IMPLEMENTATION_SLOT } from '../src/implementation.ts';
import { ENTRYPOINT_V09 } from '../src/hash.ts';
import { newSession } from '../src/session.ts';
import type { ChainBinding, SessionState } from '../src/session.ts';
import { buildPlan } from '../src/plan/planner.ts';
import type { PlannerInput, VerifiedContext } from '../src/plan/planner.ts';
import { SCHEDULE_PRAGUE } from '../src/plan/gas.ts';
import { readFileSync } from 'node:fs';
import { addr, artifact, FakeChain, filledRuntime, haveArtifacts } from './helpers.ts';

/** the canonical EntryPoint v0.9.0 runtime code (from the bundler dev-chain genesis); the fresh verification checks its identity */
const EP_CODE = (() => { try { const g = JSON.parse(readFileSync(new URL('../../../../tests/bundler/env/genesis.json', import.meta.url), 'utf8')); const k = Object.keys(g.alloc).find((x) => x.toLowerCase().endsWith('433709009b8330fda32311df1c2afa402ed8d009'))!; return g.alloc[k].code as Hex; } catch { return '0x' as Hex; } })();

export const SKIP = { skip: haveArtifacts ? false : 'contracts/out missing (run forge build)' };
export const ACCOUNT = getAddress(addr(0xacc0001)), FACTORY = getAddress(addr(0xfac0001)), IMPL = getAddress(addr(0xabc0001));
export const GENESIS: Hex = `0x${'0a'.repeat(32)}`;
/** throw-away TEST keys of the authenticator A and of B (the test harness may sign with them; the library under test never holds them) */
export const KEYS = { A: `0x${'a1'.repeat(32)}` as Hex, B: `0x${'b2'.repeat(32)}` as Hex, F1: `0x${'f1'.repeat(32)}` as Hex };
/** a cast of addresses: A,B active; C retired; F1..F6 never authorized */
export const K = { A: privateKeyToAddress(KEYS.A), B: privateKeyToAddress(KEYS.B), C: getAddress(addr(0xc0ffee03)), F1: privateKeyToAddress(KEYS.F1), F2: getAddress(addr(0xf1ab1e02)), F3: getAddress(addr(0xf1ab1e03)), F4: getAddress(addr(0xf1ab1e04)), F5: getAddress(addr(0xf1ab1e05)), F6: getAddress(addr(0xf1ab1e06)) };
const t = (a: string) => pad(a as Hex, { size: 32 });
export interface World { chain: FakeChain; reader: ChainReader; nonce: bigint; deposit: bigint; balance: bigint; baseFee: bigint; tip: bigint | null; estimate: ((p: any[]) => bigint | 'revert' | 'no-override-unsupported') | null; simulate: 'ok' | 'revert'; calls: { method: string; params: any[] }[] }
export function makeWorld(o: { head?: bigint } = {}): World {
  const chain = new FakeChain(); if (o.head) chain.head = o.head;
  chain.code.set(ACCOUNT.toLowerCase(), artifact('ERC1967Proxy.sol/ERC1967Proxy.json').deployedBytecode.object);
  chain.code.set(IMPL.toLowerCase(), filledRuntime('SimpleBunkerModeAccount.sol/SimpleBunkerModeAccount.json', (k) => (k === 'self' ? IMPL : ENTRYPOINT_V09)));
  chain.code.set(ENTRYPOINT_V09.toLowerCase(), EP_CODE);
  chain.setStorage(ACCOUNT, ERC1967_IMPLEMENTATION_SLOT, `0x${'00'.repeat(12)}${IMPL.slice(2)}`);
  const L = (topics: Hex[], blockNumber: bigint, address: string = ACCOUNT) => chain.logs.push({ address: address as Address, topics, blockNumber });
  L([TOPICS.AccountCreated, t(ACCOUNT), t(IMPL)], 10n, FACTORY); L([TOPICS.Upgraded, t(IMPL)], 10n);
  L([TOPICS.KeyAuthorized, t(K.A)], 10n); L([TOPICS.KeyAuthorized, t(K.B)], 10n); L([TOPICS.KeyAuthorized, t(K.C)], 10n); L([TOPICS.KeyRetired, t(K.C)], 20n);
  chain.keys.set(K.A.toLowerCase(), 1); chain.keys.set(K.B.toLowerCase(), 1); chain.keys.set(K.C.toLowerCase(), 2);
  const w: World = { chain, reader: undefined as never, nonce: 7n, deposit: 0n, balance: 10n ** 18n, baseFee: 1_000_000_000n, tip: 1_500_000_000n, estimate: null, simulate: 'ok', calls: [] };
  chain.override = (method, params) => {
    w.calls.push({ method, params });
    if (method === 'eth_call') {
      const { to, data, from } = params[0] as { to: string; data: Hex; from?: string };
      if (from && from.toLowerCase() === ENTRYPOINT_V09.toLowerCase()) { if (w.simulate === 'revert') throw { code: -32000, message: 'execution reverted' }; return '0x'; }   // the execution simulation of an explicit gas limit
      if (to.toLowerCase() === ENTRYPOINT_V09.toLowerCase() && data.startsWith(SELECTORS.getNonce)) return pad(toHex(w.nonce), { size: 32 });
      if (to.toLowerCase() === ENTRYPOINT_V09.toLowerCase() && data.startsWith(SELECTORS.balanceOf)) return pad(toHex(w.deposit), { size: 32 });
    }
    if (method === 'eth_getBalance') return toHex(w.balance);
    if (method === 'eth_maxPriorityFeePerGas') { if (w.tip === null) throw { code: -32601, message: 'method not found' }; return toHex(w.tip); }
    if (method === 'eth_getBlockByNumber' && params[0] === '0x0') return { number: '0x0', hash: GENESIS, parentHash: `0x${'00'.repeat(32)}`, timestamp: '0x0', baseFeePerGas: toHex(w.baseFee) };
    if (method === 'eth_getBlockByNumber' && params[0] === 'latest') { const n = chain.head; return { number: toHex(n), hash: chain.blockHash(n), parentHash: chain.blockHash(n - 1n), timestamp: toHex(1_700_000_000n + n), baseFeePerGas: toHex(w.baseFee) }; }
    if (method === 'eth_estimateGas') {
      const r = w.estimate ? w.estimate(params) : 150_000n;
      if (r === 'revert') throw { code: -32000, message: 'execution reverted' };
      if (r === 'no-override-unsupported') { if (params[2]) throw { code: -32602, message: 'state override not supported' }; return toHex(150_000n); }
      return toHex(r);
    }
    return undefined;
  };
  w.reader = new ChainReader(new RpcClient({ endpoint: 'http://r2a.test', fetch: chain.fetch, retries: 0 }));
  return w;
}
export const binding = (): ChainBinding => ({ chainId: 1337, genesisHash: GENESIS, entryPoint: ENTRYPOINT_V09, account: ACCOUNT, factory: FACTORY });
export const freshSession = (): SessionState => newSession(ACCOUNT, 1337, { genesisHash: GENESIS, entryPoint: ENTRYPOINT_V09, factory: FACTORY });
export async function context(w: World, d?: DiscoveryResult): Promise<VerifiedContext> {
  const disc = d ?? await discoverAuthorities(w.reader, { account: ACCOUNT, factory: FACTORY });
  return { binding: binding(), identity: { ok: true, checks: [], block: disc.pinnedBlock.number }, discovery: disc };
}
export const pasted = (a: string, stated = true) => ({ address: a, method: 'pasted' as const, statedIndependentAccess: stated });
/** the default planner input: authenticator A (imported key), replacement F1 pasted; B stays active with a provider-listed control path */
export async function baseInput(w: World, over: Partial<PlannerInput> = {}): Promise<PlannerInput> {
  return { reader: w.reader, context: await context(w), session: freshSession(), authenticator: { address: K.A, control: { kind: 'imported-key' } }, replacement: pasted(K.F1), controls: [{ address: K.B, kind: 'provider-listed' }], gas: { schedule: SCHEDULE_PRAGUE }, ...over };
}
export async function planOk(w: World, over: Partial<PlannerInput> = {}) {
  const r = await buildPlan(await baseInput(w, over));
  if (!r.ok) throw new Error(`planner refused: ${r.refusals.map((x) => `${x.code}(${x.role})`).join(', ')}`);
  return r.plan;
}
export const codes = (r: { ok: boolean; refusals?: { code: string }[] }) => (r.ok ? [] : r.refusals!.map((x) => x.code));
