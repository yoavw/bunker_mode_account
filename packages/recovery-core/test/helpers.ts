// Shared test helpers: vector/fixture loaders (paths relative to the COMPILED test directory dist/test) and an in-memory fake JSON-RPC chain.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { concat, hexToBigInt, keccak256, pad, toHex } from 'viem';
import type { Address, Hex } from 'viem';
import type { FetchLike } from '../src/rpc.ts';
import { SELECTORS } from '../src/abi.ts';

export const here = (rel: string): URL => new URL(rel, import.meta.url);
// dist/test/helpers.js  ->  ../../  = package root
export const PKG = new URL('../../', import.meta.url);
export const coreVector = (name: string): any => JSON.parse(readFileSync(new URL(`../../../core/test/vectors/${name}`, import.meta.url), 'utf8'));
export const fixture = (name: string): string => readFileSync(new URL(`test/fixtures/${name}`, PKG), 'utf8');

export interface FakeLog { address: Address; topics: Hex[]; data?: Hex; blockNumber: bigint; logIndex?: number }
export class FakeChain {
  chainId = 1337n; head = 1000n;
  code = new Map<string, Hex>(); storage = new Map<string, Hex>(); keys = new Map<string, 0 | 1 | 2>(); logs: FakeLog[] = [];
  /** hook that may throw `{ code, message }` to simulate a provider error; receives eth_getLogs filters */
  getLogsHook: ((f: { address?: string; topics?: unknown[]; fromBlock: bigint; toBlock: bigint }) => void) | undefined;
  /** override the answer of any method (return undefined to fall through) */
  override: ((method: string, params: any[]) => unknown) | undefined;
  calls: string[] = [];
  factoryImpl = new Map<string, Address>();
  blockHash = (n: bigint): Hex => keccak256(toHex(`block-${n}`));
  private lc = (a: string) => a.toLowerCase();
  setStorage(a: string, slot: string, v: Hex) { this.storage.set(`${this.lc(a)}/${slot}`, v); }
  handle(method: string, params: any[]): unknown {
    this.calls.push(method);
    const o = this.override?.(method, params); if (o !== undefined) return o;
    const blk = (t: string): bigint => (t === 'latest' || t === 'finalized' || t === 'safe' ? this.head : t === 'earliest' ? 0n : BigInt(t));
    switch (method) {
      case 'eth_chainId': return toHex(this.chainId);
      case 'eth_blockNumber': return toHex(this.head);
      case 'eth_getBlockByNumber': { const n = blk(params[0]); if (n > this.head) return null; return { number: toHex(n), hash: this.blockHash(n), parentHash: this.blockHash(n - 1n), timestamp: toHex(1_700_000_000n + n) }; }
      case 'eth_getCode': return this.code.get(this.lc(params[0])) ?? '0x';
      case 'eth_getStorageAt': return this.storage.get(`${this.lc(params[0])}/${params[1]}`) ?? `0x${'00'.repeat(32)}`;
      case 'eth_call': {
        const { to, data } = params[0] as { to: string; data: Hex };
        if (data.startsWith(SELECTORS.keys)) return pad(toHex(this.keys.get(this.lc(`0x${data.slice(34)}`)) ?? 0), { size: 32 });
        if (data === SELECTORS.accountImplementation) { const i = this.factoryImpl.get(this.lc(to)); if (i) return pad(i, { size: 32 }); }
        throw { code: -32000, message: 'execution reverted' };
      }
      case 'eth_getLogs': {
        const f = params[0]; const from = BigInt(f.fromBlock), to = BigInt(f.toBlock);
        this.getLogsHook?.({ address: f.address, topics: f.topics, fromBlock: from, toBlock: to });
        return this.logs.filter((l) => l.blockNumber >= from && l.blockNumber <= to && (!f.address || this.lc(f.address) === this.lc(l.address)) &&
          (f.topics ?? []).every((t: unknown, i: number) => t === null || (Array.isArray(t) ? t.map((x: string) => x.toLowerCase()).includes((l.topics[i] ?? '').toLowerCase()) : this.lc(t as string) === this.lc(l.topics[i] ?? '')))
        ).map((l, i) => ({ address: l.address, topics: l.topics, data: l.data ?? '0x', blockNumber: toHex(l.blockNumber), blockHash: this.blockHash(l.blockNumber), transactionHash: keccak256(toHex(`tx-${l.blockNumber}-${i}`)), logIndex: toHex(l.logIndex ?? i), removed: false }));
      }
      default: throw { code: -32601, message: `method ${method} not found` };
    }
  }
  fetch: FetchLike = async (_url, init) => {
    const body = JSON.parse(init.body);
    const one = (r: { id: number; method: string; params: any[] }) => {
      try { return { jsonrpc: '2.0', id: r.id, result: this.handle(r.method, r.params) }; }
      catch (e: any) { return { jsonrpc: '2.0', id: r.id, error: { code: e.code ?? -32000, message: e.message ?? 'error' } }; }
    };
    const out = Array.isArray(body) ? body.map(one) : one(body);
    return { ok: true, status: 200, text: async () => JSON.stringify(out) };
  };
}
export const addr = (n: number | bigint): Address => `0x${BigInt(n).toString(16).padStart(40, '0')}` as Address;
export const logTopic = (a: Address): Hex => concat(['0x', pad(a, { size: 32 }).slice(2) as Hex]) as Hex;
export const big = hexToBigInt;

// ---- real compiled artifacts (contracts/out after `forge build`); tests that need them skip when absent ----------------------------------
import { existsSync } from 'node:fs';
export const REPO = new URL('../../../../', import.meta.url);   // dist/test/ -> repo root
export const artifactPath = (file: string) => new URL(`contracts/out/${file}`, REPO);
export const haveArtifacts = existsSync(artifactPath('SimpleBunkerModeAccount.sol/SimpleBunkerModeAccount.json'));
export const artifact = (file: string): any => JSON.parse(readFileSync(artifactPath(file), 'utf8'));
// immutables are identified by their DECLARATION (scripts/immutable-kinds.mjs), never by a numeric AST id: ids differ between compilation contexts
const { outReader, resolveImmutableKinds } = (await import(new URL('packages/recovery-core/scripts/immutable-kinds.mjs', REPO).href)) as typeof import('../scripts/immutable-kinds.mjs');
const kindsCache = new Map<string, Record<string, string>>();
/** runtime code of a compiled contract with its 32-byte immutable regions filled with the given address per kind */
export function filledRuntime(file: string, fill: (kind: string) => Address): Hex {
  const a = artifact(file);
  let kinds = kindsCache.get(file);
  if (!kinds) { kinds = resolveImmutableKinds(outReader(fileURLToPath(new URL('contracts/out', REPO))), file); kindsCache.set(file, kinds); }
  let hex: string = a.deployedBytecode.object.slice(2);
  for (const [id, refs] of Object.entries<any[]>(a.deployedBytecode.immutableReferences ?? {})) for (const r of refs) {
    const kind = kinds[id];
    if (!kind) throw new Error(`${file}: immutable AST id ${id} has no resolved kind`);
    const v = fill(kind).slice(2).toLowerCase().padStart(64, '0');
    hex = hex.slice(0, r.start * 2) + v + hex.slice((r.start + r.length) * 2);
  }
  return `0x${hex}`;
}
