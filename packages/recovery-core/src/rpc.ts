// The ONLY network module of recovery-core. A minimal JSON-RPC 2.0 client over an INJECTED `fetch` and only user-supplied endpoints: nothing here knows any
// default endpoint, and no other file in src/ may perform network I/O (test/network-policy.test.ts). Every response is validated; nothing is trusted because a
// provider sent it. Endpoints may embed API keys, so error messages carry the origin only.
import type { Address, Hex } from 'viem';
import { RecoveryError } from './errors.ts';
import { isHexBytes } from './hex.ts';

export interface FetchResponseLike { ok: boolean; status: number; text(): Promise<string> }
export type FetchLike = (url: string, init: { method: 'POST'; headers: Record<string, string>; body: string; signal?: AbortSignal; redirect?: 'error'; credentials?: 'omit'; cache?: 'no-store'; referrerPolicy?: 'no-referrer' }) => Promise<FetchResponseLike>;
/** the platform `fetch` as a FetchLike (the caller opts in explicitly: this module never reaches for the global by itself) */
export const platformFetch = (): FetchLike => {
  const f = (globalThis as { fetch?: unknown }).fetch;
  if (typeof f !== 'function') throw new RecoveryError('no-fetch', 'this platform has no fetch');
  return f.bind(globalThis) as unknown as FetchLike;
};

export type RpcErrorKind = 'rpc' | 'range-limit' | 'transport' | 'timeout' | 'http' | 'invalid-response';
export class RpcError extends RecoveryError {
  readonly kind: RpcErrorKind; readonly rpcCode?: number;
  constructor(kind: RpcErrorKind, message: string, rpcCode?: number) { super(`rpc-${kind}`, message); this.kind = kind; if (rpcCode !== undefined) this.rpcCode = rpcCode; }
}
const RANGE_RE = /range|limit|too many|too large|exceed|more than|10000|window|results/i;

export interface RpcOptions {
  endpoint: string; fetch: FetchLike;
  timeoutMs?: number;        // default 15000
  retries?: number;          // transport/timeout/HTTP 429+5xx/-32005 retries, default 2
  retryDelayMs?: number;     // default 250, doubles
  maxBatch?: number;         // default 20
  maxResponseChars?: number; // default 8 MiB
  sleep?: (ms: number) => Promise<void>;
}
const origin = (u: string): string => { try { return new URL(u).origin; } catch { return '(invalid endpoint)'; } };

export class RpcClient {
  readonly label: string;
  private readonly o: Required<Omit<RpcOptions, 'endpoint' | 'fetch'>> & { endpoint: string; fetch: FetchLike };
  private id = 1;
  requestCount = 0;
  constructor(opts: RpcOptions) {
    let u: URL;
    try { u = new URL(opts.endpoint); } catch { throw new RecoveryError('bad-endpoint', 'the RPC endpoint is not a valid URL'); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new RecoveryError('bad-endpoint', 'only http(s) RPC endpoints are supported');
    this.label = u.origin;
    this.o = { timeoutMs: 15_000, retries: 2, retryDelayMs: 250, maxBatch: 20, maxResponseChars: 8 * 1024 * 1024, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), ...opts, endpoint: opts.endpoint, fetch: opts.fetch };
    if (this.o.maxBatch < 1 || this.o.maxBatch > 100) throw new RecoveryError('bad-option', 'maxBatch must be between 1 and 100');
  }

  private async post(body: unknown): Promise<unknown> {
    const text = JSON.stringify(body);
    let lastErr: RpcError | undefined;
    for (let attempt = 0; attempt <= this.o.retries; attempt++) {
      if (attempt > 0) await this.o.sleep(this.o.retryDelayMs * 2 ** (attempt - 1));
      this.requestCount++;
      const ctl = typeof AbortController === 'function' ? new AbortController() : undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, rej) => { timer = setTimeout(() => { rej(new RpcError('timeout', `RPC request to ${this.label} timed out after ${this.o.timeoutMs} ms`)); ctl?.abort(); }, this.o.timeoutMs); });
      try {
        const init = { method: 'POST' as const, headers: { 'content-type': 'application/json', accept: 'application/json' }, body: text, redirect: 'error' as const, credentials: 'omit' as const, cache: 'no-store' as const, referrerPolicy: 'no-referrer' as const, ...(ctl ? { signal: ctl.signal } : {}) };
        const res = await Promise.race([this.o.fetch(this.o.endpoint, init), timeout]);
        if (!res.ok) {
          const retriable = res.status === 429 || res.status >= 500;
          const e = new RpcError('http', `RPC endpoint ${this.label} answered HTTP ${res.status}`, res.status);
          if (retriable) { lastErr = e; continue; }
          throw e;
        }
        const raw = await Promise.race([res.text(), timeout]);
        if (typeof raw !== 'string' || raw.length > this.o.maxResponseChars) throw new RpcError('invalid-response', `RPC response from ${this.label} is missing or too large`);
        try { return JSON.parse(raw); } catch { throw new RpcError('invalid-response', `RPC response from ${this.label} is not JSON`); }
      } catch (e) {
        if (e instanceof RpcError) { if (e.kind === 'timeout') { lastErr = e; continue; } throw e; }
        lastErr = new RpcError('transport', `RPC transport failure talking to ${this.label}`); // the underlying message may contain the full URL: not forwarded
      } finally { if (timer) clearTimeout(timer); }
    }
    throw lastErr ?? new RpcError('transport', 'RPC request failed');
  }

  private static unwrap(entry: unknown, expectId: number, label: string): unknown {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) throw new RpcError('invalid-response', `RPC response from ${label} is not an object`);
    const e = entry as Record<string, unknown>;
    if (e.jsonrpc !== '2.0') throw new RpcError('invalid-response', `RPC response from ${label} lacks jsonrpc 2.0`);
    if (e.id !== expectId) throw new RpcError('invalid-response', `RPC response id mismatch from ${label}`);
    const hasResult = Object.hasOwn(e, 'result'), hasError = Object.hasOwn(e, 'error');
    if (hasResult === hasError) throw new RpcError('invalid-response', `RPC response from ${label} must carry exactly one of result and error`);
    if (hasError) {
      const err = e.error as { code?: unknown; message?: unknown } | null;
      const code = typeof err?.code === 'number' ? err.code : undefined;
      const msg = typeof err?.message === 'string' ? err.message.slice(0, 200) : 'error';
      throw new RpcError(code === -32005 || (code !== undefined && RANGE_RE.test(msg)) ? 'range-limit' : 'rpc', `RPC error from ${label}: ${msg}`, code);
    }
    return e.result;
  }

  async request(method: string, params: readonly unknown[] = []): Promise<unknown> {
    const id = this.id++;
    for (let attempt = 0; ; attempt++) {
      try { return RpcClient.unwrap(await this.post({ jsonrpc: '2.0', id, method, params }), id, this.label); }
      catch (e) {
        if (e instanceof RpcError && e.rpcCode === -32005 && attempt < this.o.retries) { await this.o.sleep(this.o.retryDelayMs * 2 ** attempt); continue; }
        throw e;
      }
    }
  }
  /** Batch of calls, split into batches of at most `maxBatch`; the per-call outcome is returned (errors are values), order preserved. */
  async batch(calls: readonly { method: string; params: readonly unknown[] }[]): Promise<({ ok: true; result: unknown } | { ok: false; error: RpcError })[]> {
    const out: ({ ok: true; result: unknown } | { ok: false; error: RpcError })[] = [];
    for (let i = 0; i < calls.length; i += this.o.maxBatch) {
      const slice = calls.slice(i, i + this.o.maxBatch);
      const ids = slice.map(() => this.id++);
      let resp: unknown;
      try { resp = await this.post(slice.map((c, n) => ({ jsonrpc: '2.0', id: ids[n], method: c.method, params: c.params }))); }
      catch (e) { const err = e instanceof RpcError ? e : new RpcError('transport', 'batch failed'); for (let n = 0; n < slice.length; n++) out.push({ ok: false, error: err }); continue; }
      if (!Array.isArray(resp) || resp.length > slice.length) {
        const err = new RpcError('invalid-response', `batch response from ${this.label} is not an array of the expected size`);
        for (let n = 0; n < slice.length; n++) out.push({ ok: false, error: err });
        continue;
      }
      const byId = new Map<number, unknown>();
      for (const r of resp) { const rid = (r as { id?: unknown } | null)?.id; if (typeof rid === 'number' && !byId.has(rid)) byId.set(rid, r); }
      for (let n = 0; n < slice.length; n++) {
        const entry = byId.get(ids[n]!);
        if (entry === undefined) { out.push({ ok: false, error: new RpcError('invalid-response', `no response for batch item ${n}`) }); continue; }
        try { out.push({ ok: true, result: RpcClient.unwrap(entry, ids[n]!, this.label) }); } catch (e) { out.push({ ok: false, error: e as RpcError }); }
      }
    }
    return out;
  }
}

/** an RpcClient over the platform transport, for applications that must not name the network API themselves (explicit opt-in, like `platformFetch`) */
export const platformRpcClient = (endpoint: string, o: Omit<RpcOptions, 'endpoint' | 'fetch'> = {}): RpcClient => new RpcClient({ ...o, endpoint, fetch: platformFetch() });

// ---- validated, typed reads --------------------------------------------------------------------------------------------------------
export type BlockSelector = bigint | 'latest' | 'safe' | 'finalized' | 'earliest';
const qhex = (n: bigint): Hex => `0x${n.toString(16)}`;
export const blockParam = (b: BlockSelector): string => (typeof b === 'bigint' ? qhex(b) : b);
const QUANTITY = /^0x(0|[1-9a-fA-F][0-9a-fA-F]*)$/;
function asQuantity(v: unknown, what: string): bigint {
  if (typeof v !== 'string' || !QUANTITY.test(v) || v.length > 66) throw new RpcError('invalid-response', `${what}: not a hex quantity`);
  return BigInt(v);
}
function asBytes(v: unknown, what: string): Hex {
  if (!isHexBytes(v, 24_576 * 4)) throw new RpcError('invalid-response', `${what}: not hex bytes`);
  return v;
}
function asHash(v: unknown, what: string): Hex {
  if (!isHexBytes(v, 32) || (v as string).length !== 66) throw new RpcError('invalid-response', `${what}: not a 32-byte hash`);
  return v as Hex;
}
export interface BlockInfo { number: bigint; hash: Hex; parentHash: Hex; timestamp: bigint; /** present on chains with EIP-1559 */ baseFeePerGas?: bigint }
export interface TxReceipt { transactionHash: Hex; status: 0 | 1; blockNumber: bigint; blockHash: Hex; from: Address; to: Address | null; gasUsed: bigint; logs: LogEntry[] }
export interface TxInfo { hash: Hex; from: Address; to: Address | null; nonce: bigint; input: Hex; blockNumber: bigint | null; blockHash: Hex | null; /** the transferred value, when the node reports it (R5a: external-wallet verification needs it to be 0) */ value?: bigint }
export interface LogEntry { address: Address; topics: Hex[]; data: Hex; blockNumber: bigint; blockHash: Hex; transactionHash: Hex; logIndex: number; removed: boolean }
export interface LogFilter { address?: Address; topics?: (Hex | Hex[] | null)[]; fromBlock: bigint; toBlock: bigint }
const lcAddr = (v: unknown, what: string): Address => {
  if (typeof v !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(v)) throw new RpcError('invalid-response', `${what}: not an address`);
  return v.toLowerCase() as Address;
};

export type BlockHashResult = { ok: true; hash: Hex } | { ok: false; error: string };
export interface Disagreement { method: string; detail: string; primary: string; secondary: string }
export interface SecondaryFailure { method: string; message: string }

/**
 * Typed reads over a primary endpoint and an OPTIONAL second endpoint for cross-checking (never mandatory). Reads pinned to a block number or independent of
 * the head (chain id, genesis, code, storage, logs of a closed range) are compared: a mismatch is recorded in `disagreements` and the primary answer is returned,
 * so the caller can refuse to proceed. A failing secondary is recorded and never blocks the primary.
 */
export class ChainReader {
  readonly disagreements: Disagreement[] = [];
  readonly secondaryFailures: SecondaryFailure[] = [];
  constructor(readonly primary: RpcClient, readonly secondary?: RpcClient) {}
  get hasSecondary(): boolean { return this.secondary !== undefined; }
  get requestCount(): number { return this.primary.requestCount + (this.secondary?.requestCount ?? 0); }

  private async read<T>(method: string, params: readonly unknown[], parse: (v: unknown) => T, compare: boolean): Promise<T> {
    const p = this.primary.request(method, params).then(parse);
    if (!compare || !this.secondary) return p;
    const s = this.secondary.request(method, params).then(parse).then((v) => ({ ok: true as const, v }), (e: unknown) => ({ ok: false as const, e }));
    const [pv, sv] = await Promise.all([p.then((v) => ({ ok: true as const, v }), (e: unknown) => ({ ok: false as const, e })), s]);
    if (!pv.ok) throw pv.e;
    if (!sv.ok) { this.secondaryFailures.push({ method, message: sv.e instanceof Error ? sv.e.message.slice(0, 200) : 'secondary failed' }); return pv.v; }
    const a = JSON.stringify(pv.v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)), b = JSON.stringify(sv.v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));
    if (a !== b) this.disagreements.push({ method, detail: `${method} ${JSON.stringify(params, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)).slice(0, 160)}`, primary: a.slice(0, 160), secondary: b.slice(0, 160) });
    return pv.v;
  }

  chainId(): Promise<bigint> { return this.read('eth_chainId', [], (v) => asQuantity(v, 'eth_chainId'), true); }
  blockNumber(): Promise<bigint> { return this.read('eth_blockNumber', [], (v) => asQuantity(v, 'eth_blockNumber'), false); }
  async getBlock(b: BlockSelector): Promise<BlockInfo> {
    return this.read('eth_getBlockByNumber', [blockParam(b), false], (v) => {
      if (typeof v !== 'object' || v === null) throw new RpcError('invalid-response', 'block not found');
      const o = v as Record<string, unknown>;
      return { number: asQuantity(o.number, 'block.number'), hash: asHash(o.hash, 'block.hash'), parentHash: asHash(o.parentHash, 'block.parentHash'), timestamp: asQuantity(o.timestamp, 'block.timestamp'),
        ...(o.baseFeePerGas !== undefined && o.baseFeePerGas !== null ? { baseFeePerGas: asQuantity(o.baseFeePerGas, 'block.baseFeePerGas') } : {}) };
    }, typeof b === 'bigint');
  }
  /** the hash of block number `n` as reported by EACH configured endpoint separately (no comparison, no merging): used to re-validate a pinned block */
  async blockHashEach(n: bigint): Promise<{ primary: BlockHashResult; secondary?: BlockHashResult }> {
    const one = (c: RpcClient): Promise<BlockHashResult> => c.request('eth_getBlockByNumber', [blockParam(n), false]).then((v): BlockHashResult => {
      if (typeof v !== 'object' || v === null) throw new RpcError('invalid-response', 'block not found');
      const o = v as Record<string, unknown>; if (asQuantity(o.number, 'block.number') !== n) throw new RpcError('invalid-response', 'a different block was returned');
      return { ok: true, hash: asHash(o.hash, 'block.hash') };
    }, (e: unknown): BlockHashResult => ({ ok: false, error: e instanceof Error ? e.message.slice(0, 160) : 'error' })).catch((e: unknown): BlockHashResult => ({ ok: false, error: e instanceof Error ? e.message.slice(0, 160) : 'error' }));
    const [primary, secondary] = await Promise.all([one(this.primary), this.secondary ? one(this.secondary) : Promise.resolve(undefined)]);
    return { primary, ...(secondary ? { secondary } : {}) };
  }
  getCode(a: Address, block: BlockSelector): Promise<Hex> { return this.read('eth_getCode', [a, blockParam(block)], (v) => asBytes(v, 'eth_getCode'), typeof block === 'bigint'); }
  async getStorageAt(a: Address, slot: Hex, block: BlockSelector): Promise<Hex> {
    return this.read('eth_getStorageAt', [a, slot, blockParam(block)], (v) => {
      if (typeof v !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(v)) throw new RpcError('invalid-response', 'eth_getStorageAt: not a storage word');
      return `0x${v.slice(2).padStart(64, '0')}` as Hex;
    }, typeof block === 'bigint');
  }
  call(to: Address, data: Hex, block: BlockSelector): Promise<Hex> { return this.read('eth_call', [{ to, data }, blockParam(block)], (v) => asBytes(v, 'eth_call'), typeof block === 'bigint'); }
  /** `eth_estimateGas` of a call (simulation only: no signature, no transaction). `stateOverride` maps an address to storage slots (`stateDiff`) as supported by geth/reth. Head-dependent: not compared. */
  estimateGas(call: { from?: Address; to: Address; data: Hex }, block: BlockSelector, stateOverride?: Record<string, { stateDiff: Record<string, Hex> }>): Promise<bigint> {
    return this.read('eth_estimateGas', [call, blockParam(block), ...(stateOverride ? [stateOverride] : [])], (v) => asQuantity(v, 'eth_estimateGas'), false);
  }
  /** `eth_call` from an explicit sender with an optional gas limit (a simulation); head-dependent reads are not compared */
  callFrom(call: { from: Address; to: Address; data: Hex; gas?: bigint }, block: BlockSelector, stateOverride?: Record<string, { stateDiff: Record<string, Hex> }>): Promise<Hex> {
    const c = { from: call.from, to: call.to, data: call.data, ...(call.gas !== undefined ? { gas: qhex(call.gas) } : {}) };
    return this.read('eth_call', [c, blockParam(block), ...(stateOverride ? [stateOverride] : [])], (v) => asBytes(v, 'eth_call'), false);
  }
  /** `eth_getTransactionCount` (nonce of an account); `pending` includes the node's mempool. Head-dependent: not compared. */
  getTransactionCount(a: Address, tag: 'latest' | 'pending'): Promise<bigint> { return this.read('eth_getTransactionCount', [a, tag], (v) => asQuantity(v, 'eth_getTransactionCount'), false); }
  /** `eth_getTransactionReceipt`; `null` while the transaction is not mined (or unknown to the node). Read-only. */
  getTransactionReceipt(hash: Hex): Promise<TxReceipt | null> {
    return this.read('eth_getTransactionReceipt', [hash], (v) => {
      if (v === null) return null;
      if (typeof v !== 'object') throw new RpcError('invalid-response', 'receipt is not an object');
      const o = v as Record<string, unknown>; const st = asQuantity(o.status, 'receipt.status'); if (st !== 0n && st !== 1n) throw new RpcError('invalid-response', 'receipt.status is not 0 or 1');
      if (!Array.isArray(o.logs) || o.logs.length > 2000) throw new RpcError('invalid-response', 'receipt.logs is not a bounded array');
      return { transactionHash: asHash(o.transactionHash, 'receipt.transactionHash'), status: Number(st) as 0 | 1, blockNumber: asQuantity(o.blockNumber, 'receipt.blockNumber'), blockHash: asHash(o.blockHash, 'receipt.blockHash'), from: lcAddr(o.from, 'receipt.from'),
        to: o.to === null || o.to === undefined ? null : lcAddr(o.to, 'receipt.to'), gasUsed: asQuantity(o.gasUsed, 'receipt.gasUsed'),
        logs: o.logs.map((x, i): LogEntry => { const l = x as Record<string, unknown>; if (typeof l !== 'object' || l === null || !Array.isArray(l.topics) || l.topics.length > 4) throw new RpcError('invalid-response', `receipt log ${i} is malformed`);
          return { address: lcAddr(l.address, `log ${i}.address`), topics: l.topics.map((t, k) => asHash(t, `log ${i}.topics[${k}]`)), data: asBytes(l.data, `log ${i}.data`), blockNumber: asQuantity(l.blockNumber, `log ${i}.blockNumber`), blockHash: asHash(l.blockHash, `log ${i}.blockHash`), transactionHash: asHash(l.transactionHash, `log ${i}.transactionHash`), logIndex: Number(asQuantity(l.logIndex, `log ${i}.logIndex`)), removed: l.removed === true }; }) };
    }, false);
  }
  /** `eth_getTransactionByHash`: the fields needed to check WHAT a mined transaction carried; `null` if unknown. Read-only. */
  getTransaction(hash: Hex): Promise<TxInfo | null> {
    return this.read('eth_getTransactionByHash', [hash], (v) => {
      if (v === null) return null;
      if (typeof v !== 'object') throw new RpcError('invalid-response', 'transaction is not an object');
      const o = v as Record<string, unknown>;
      return { hash: asHash(o.hash, 'tx.hash'), from: lcAddr(o.from, 'tx.from'), to: o.to === null || o.to === undefined ? null : lcAddr(o.to, 'tx.to'), nonce: asQuantity(o.nonce, 'tx.nonce'), input: asBytes(o.input, 'tx.input'),
        blockNumber: o.blockNumber === null || o.blockNumber === undefined ? null : asQuantity(o.blockNumber, 'tx.blockNumber'), blockHash: o.blockHash === null || o.blockHash === undefined ? null : asHash(o.blockHash, 'tx.blockHash'),
        ...(o.value !== undefined && o.value !== null ? { value: asQuantity(o.value, 'tx.value') } : {}) };
    }, false);
  }
  /** the transactions of block `n` with their fields (`eth_getBlockByNumber` with full transactions; read-only, bounded to 2000 transactions); `null` when the block is unknown. Used only for the bounded reconciliation scan. */
  getBlockTransactions(n: bigint): Promise<{ number: bigint; hash: Hex; transactions: TxInfo[] } | null> {
    return this.read('eth_getBlockByNumber', [blockParam(n), true], (v) => {
      if (v === null) return null;
      if (typeof v !== 'object') throw new RpcError('invalid-response', 'block is not an object');
      const o = v as Record<string, unknown>; if (!Array.isArray(o.transactions) || o.transactions.length > 2000) throw new RpcError('invalid-response', 'block.transactions is not a bounded array');
      const number = asQuantity(o.number, 'block.number'); const hash = asHash(o.hash, 'block.hash');
      return { number, hash, transactions: o.transactions.map((x, i): TxInfo => {
        if (typeof x !== 'object' || x === null) throw new RpcError('invalid-response', `block transaction ${i} is not an object`);
        const t = x as Record<string, unknown>;
        return { hash: asHash(t.hash, 'tx.hash'), from: lcAddr(t.from, 'tx.from'), to: t.to === null || t.to === undefined ? null : lcAddr(t.to, 'tx.to'), nonce: asQuantity(t.nonce, 'tx.nonce'), input: asBytes(t.input, 'tx.input'), blockNumber: number, blockHash: hash,
          ...(t.value !== undefined && t.value !== null ? { value: asQuantity(t.value, 'tx.value') } : {}) };
      }) };
    }, false);
  }
  /** `eth_maxPriorityFeePerGas` (the node's suggestion) */
  maxPriorityFeePerGas(): Promise<bigint> { return this.read('eth_maxPriorityFeePerGas', [], (v) => asQuantity(v, 'eth_maxPriorityFeePerGas'), false); }
  getBalance(a: Address, block: BlockSelector): Promise<bigint> { return this.read('eth_getBalance', [a, blockParam(block)], (v) => asQuantity(v, 'eth_getBalance'), typeof block === 'bigint'); }
  async getLogs(f: LogFilter): Promise<LogEntry[]> {
    if (f.fromBlock > f.toBlock) throw new RecoveryError('bad-range', 'getLogs range is inverted');
    const filter = { ...(f.address ? { address: f.address } : {}), ...(f.topics ? { topics: f.topics } : {}), fromBlock: qhex(f.fromBlock), toBlock: qhex(f.toBlock) };
    return this.read('eth_getLogs', [filter], (v) => {
      if (!Array.isArray(v)) throw new RpcError('invalid-response', 'eth_getLogs: not an array');
      return v.map((x, i): LogEntry => {
        if (typeof x !== 'object' || x === null) throw new RpcError('invalid-response', `log ${i} is not an object`);
        const o = x as Record<string, unknown>;
        if (!Array.isArray(o.topics) || o.topics.length > 4) throw new RpcError('invalid-response', `log ${i}: bad topics`);
        return { address: lcAddr(o.address, `log ${i}.address`), topics: o.topics.map((t, k) => asHash(t, `log ${i}.topics[${k}]`)), data: asBytes(o.data, `log ${i}.data`), blockNumber: asQuantity(o.blockNumber, `log ${i}.blockNumber`),
          blockHash: asHash(o.blockHash, `log ${i}.blockHash`), transactionHash: asHash(o.transactionHash, `log ${i}.transactionHash`), logIndex: Number(asQuantity(o.logIndex, `log ${i}.logIndex`)), removed: o.removed === true };
      });
    }, true);
  }
  /** many `eth_call`s to one block, batched (limits from the client's maxBatch). Outcome per call; the secondary (if any) is compared item by item. */
  async callMany(calls: readonly { to: Address; data: Hex }[], block: bigint): Promise<({ ok: true; value: Hex } | { ok: false; error: RpcError })[]> {
    const mk = (c: { to: Address; data: Hex }) => ({ method: 'eth_call', params: [{ to: c.to, data: c.data }, blockParam(block)] as const });
    const norm = (r: { ok: true; result: unknown } | { ok: false; error: RpcError }) => {
      if (!r.ok) return r;
      try { return { ok: true as const, value: asBytes(r.result, 'eth_call') }; } catch (e) { return { ok: false as const, error: e as RpcError }; }
    };
    const prim = (await this.primary.batch(calls.map(mk))).map(norm);
    if (this.secondary) {
      const sec = (await this.secondary.batch(calls.map(mk))).map(norm);
      prim.forEach((p, i) => {
        const s = sec[i]!;
        if (p.ok && s.ok && p.value !== s.value) this.disagreements.push({ method: 'eth_call', detail: `eth_call ${calls[i]!.to} ${calls[i]!.data.slice(0, 74)} @${block}`, primary: p.value, secondary: s.value });
        else if (p.ok && !s.ok) this.secondaryFailures.push({ method: 'eth_call', message: s.error.message.slice(0, 200) });
      });
    }
    return prim;
  }
}
