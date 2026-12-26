// EIP-1193 provider access, READ-ONLY: EIP-6963 discovery, an explicit `connect` (eth_requestAccounts, only when the caller invokes it), account watching, and
// `verifyActiveAuthority`, which checks `keys(address) == 1` at a pinned block through OUR RPC, never through the provider. No signature, test signature, chain
// switch or transaction is ever requested from a provider. A non-empty code at the address is NOT a disqualification (an EIP-7702 delegated EOA can sign
// with ECDSA); a contract account only produces a warning (its ERC-1271 signatures are refused later by signature.ts).
import { getAddress, isAddress, size } from 'viem';
import type { Address } from 'viem';
import { decodeKeyState, encodeKeys } from './abi.ts';
import { eip7702DelegateOfCode } from './hash.ts';
import { RecoveryError } from './errors.ts';
import { sameAddress } from './hex.ts';
import type { AccessMethod } from './authority.ts';
import { ChainReader } from './rpc.ts';

export interface Eip1193Provider {
  request(args: { method: string; params?: readonly unknown[] }): Promise<unknown>;
  on?(event: string, listener: (...a: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...a: unknown[]) => void): unknown;
}
export interface ProviderInfo { uuid: string; name: string; icon: string; rdns: string }
export interface ProviderDetail { info: ProviderInfo; provider: Eip1193Provider }
/** the minimal window/EventTarget surface used by EIP-6963 */
export interface EventTargetLike { addEventListener(t: string, l: (e: { detail?: unknown }) => void): void; removeEventListener(t: string, l: (e: { detail?: unknown }) => void): void; dispatchEvent(e: unknown): unknown }

/** EIP-6963: announce a request and collect announcements for `timeoutMs` (default 300). Does not touch any provider. `makeEvent` builds `new Event('eip6963:requestProvider')`. */
export async function discoverProviders(target: EventTargetLike, makeEvent: (type: string) => unknown, timeoutMs = 300): Promise<ProviderDetail[]> {
  const found = new Map<string, ProviderDetail>();
  const onAnnounce = (e: { detail?: unknown }) => {
    const d = e.detail as { info?: Record<string, unknown>; provider?: unknown } | undefined;
    const i = d?.info; const p = d?.provider as Eip1193Provider | undefined;
    if (!i || typeof i.uuid !== 'string' || typeof i.name !== 'string' || typeof i.rdns !== 'string' || !p || typeof p.request !== 'function') return;
    found.set(i.uuid.slice(0, 64), { info: { uuid: i.uuid.slice(0, 64), name: i.name.slice(0, 64), rdns: i.rdns.slice(0, 128), icon: typeof i.icon === 'string' && i.icon.startsWith('data:image/') ? i.icon.slice(0, 20_000) : '' }, provider: p });
  };
  target.addEventListener('eip6963:announceProvider', onAnnounce);
  try { target.dispatchEvent(makeEvent('eip6963:requestProvider')); await new Promise((r) => setTimeout(r, timeoutMs)); }
  finally { target.removeEventListener('eip6963:announceProvider', onAnnounce); }
  return [...found.values()];
}

const asAddresses = (v: unknown): Address[] => {
  if (!Array.isArray(v) || v.length > 64 || !v.every((x) => typeof x === 'string' && isAddress(x, { strict: false }))) throw new RecoveryError('bad-accounts', 'the provider returned an invalid account list');
  return v.map((x) => getAddress(x as string));
};
/** `eth_requestAccounts`: prompts the user. Call ONLY from an explicit user action. Returns the selected (first) address and all exposed accounts. */
export async function connect(provider: Eip1193Provider): Promise<{ selected: Address; accounts: Address[] }> {
  const accounts = asAddresses(await provider.request({ method: 'eth_requestAccounts' }));
  if (accounts.length === 0) throw new RecoveryError('no-accounts', 'the provider exposed no account');
  return { selected: accounts[0]!, accounts };
}
/** `eth_accounts` (no prompt): the accounts already exposed to this page */
export async function currentAccounts(provider: Eip1193Provider): Promise<Address[]> { return asAddresses(await provider.request({ method: 'eth_accounts' })); }

export interface WatchHandlers { onAccountsChanged?(accounts: Address[]): void; onChainChanged?(chainId: string | null): void; onDisconnect?(): void }
/** subscribes to accountsChanged / chainChanged / disconnect; returns an unsubscribe function. Malformed account lists are reported as an empty list (treat as changed); a malformed chain id as `null` (treat as changed). */
export function watch(provider: Eip1193Provider, h: WatchHandlers): () => void {
  const onAcc = (v: unknown) => { let list: Address[] = []; try { list = asAddresses(v); } catch { /* malformed: report empty */ } h.onAccountsChanged?.(list); };
  const onChain = (v: unknown) => h.onChainChanged?.(typeof v === 'string' && /^0x[0-9a-fA-F]{1,16}$/.test(v) ? v : null);
  const onDis = () => h.onDisconnect?.();
  provider.on?.('accountsChanged', onAcc); provider.on?.('chainChanged', onChain); provider.on?.('disconnect', onDis);
  return () => { provider.removeListener?.('accountsChanged', onAcc); provider.removeListener?.('chainChanged', onChain); provider.removeListener?.('disconnect', onDis); };
}

export interface AuthorityCheck { address: Address; state: 0 | 1 | 2 | null; active: boolean; block: bigint; warnings: string[] }
/** keys(address) == 1 at the pinned block, read through OUR reader. A contract-account address only produces a warning. */
export async function verifyActiveAuthority(reader: ChainReader, account: Address, address: Address, block: bigint): Promise<AuthorityCheck> {
  const warnings: string[] = [];
  const state = decodeKeyState(await reader.call(account, encodeKeys(address), block));
  if (state === null) warnings.push('keys() returned an unexpected value');
  const code = await reader.getCode(address, block);
  if (size(code) > 0) {
    const d = eip7702DelegateOfCode(code);
    warnings.push(d ? `${address} is an EIP-7702 delegated account (delegate ${d}); plain ECDSA signatures from its key remain valid` : `${address} has contract code: it is a contract account, whose ERC-1271 signatures are NOT accepted; only a plain ECDSA signature from the authorized address works`);
  }
  return { address, state, active: state === 1, block, warnings };
}

/** access method wrapping a connected provider: `holds` = the address is among `eth_accounts` (no prompt, no signature) */
export class Eip1193Access implements AccessMethod {
  readonly kind = 'eip1193' as const;
  constructor(readonly provider: Eip1193Provider, readonly label = 'external wallet') {}
  describe(): string { return `${this.label} (EIP-1193 provider; addresses only)`; }
  async holds(address: Address): Promise<boolean> { return (await currentAccounts(this.provider)).some((a) => sameAddress(a, address)); }
}

// ---- R6b: bounded connection --------------------------------------------------------------------------------------------------------------
// CONNECTION and READ requests (eth_accounts, eth_chainId, eth_requestAccounts) are bounded and cancellable because NO signature has been handed to the wallet at that point: giving up on them loses nothing and
// discloses nothing. This is deliberately DIFFERENT from the pending wallet SEND request (submit/external.ts: 10-minute wait, `ambiguous` outcome, reconciliation by hash): the signed operation is
// already inside that request, so a timeout or a cancelled wait there never implies that the wallet cannot still broadcast it. Nothing in this section is used for a send.
/** a read request (no prompt) that the wallet does not answer within this time is reported as "did not answer" */
export const WALLET_READ_TIMEOUT_MS = 20_000;
/** `eth_requestAccounts` shows a prompt the user has to act on: it gets longer, still bounded */
export const WALLET_PROMPT_TIMEOUT_MS = 30_000;
export type ConnectOutcome =
  | { state: 'connected'; selected: Address; accounts: Address[]; /** false: the page was already authorised (eth_accounts answered), no connection prompt was requested */ prompted: boolean }
  | { state: 'timeout'; method: string; waitedMs: number }
  | { state: 'cancelled' }
  | { state: 'rejected'; detail: string }
  | { state: 'no-accounts' }
  | { state: 'error'; detail: string };
export interface ConnectionAttempt {
  /** settles exactly once; an answer that arrives AFTER it settled (timeout or cancel) is never applied: the wallet's late response is dropped here */
  readonly outcome: Promise<ConnectOutcome>;
  /** gives up waiting (EIP-1193 has no way to withdraw a request: a wallet prompt may stay open, and its late answer is ignored) */
  cancel(): void;
  /** the methods sent to the wallet by this attempt (only `eth_accounts`, `eth_requestAccounts`) */
  readonly methods: readonly string[];
}
const errCode = (e: unknown): number | undefined => (typeof e === 'object' && e !== null && typeof (e as { code?: unknown }).code === 'number' ? (e as { code: number }).code : undefined);
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 200);
/**
 * Connects to a wallet provider: `eth_accounts` FIRST (no prompt; when the page is already authorised nothing else is asked), and only when it returns no account `eth_requestAccounts` (the prompt).
 * Each request is bounded (`readTimeoutMs`, `promptTimeoutMs`); `cancel()` ends the wait. Only the explicitly passed provider object is used (never `window.ethereum`).
 */
export function startConnection(provider: Eip1193Provider, o: { readTimeoutMs?: number; promptTimeoutMs?: number } = {}): ConnectionAttempt {
  const methods: string[] = []; let done = false; let cancelFn: () => void = () => undefined; let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = new Promise<ConnectOutcome>((resolve) => {
    const finish = (r: ConnectOutcome) => { if (done) return; done = true; if (timer) clearTimeout(timer); resolve(r); };
    cancelFn = () => finish({ state: 'cancelled' });
    /** one bounded request; a late answer finds `done` set and the caller's continuation is skipped */
    const ask = (method: string, ms: number): Promise<{ ok: true; value: unknown } | { ok: false; error: unknown } | { ok: 'timeout' }> => new Promise((res) => {
      methods.push(method); let settled = false; const t = setTimeout(() => { if (!settled) { settled = true; res({ ok: 'timeout' }); } }, ms); timer = t;
      let req: Promise<unknown>; try { req = Promise.resolve(provider.request({ method })); } catch (e) { req = Promise.reject(e); }
      req.then((value) => { if (!settled) { settled = true; clearTimeout(t); res({ ok: true, value }); } }, (error) => { if (!settled) { settled = true; clearTimeout(t); res({ ok: false, error }); } });
    });
    void (async () => {
      const readMs = o.readTimeoutMs ?? WALLET_READ_TIMEOUT_MS, promptMs = o.promptTimeoutMs ?? WALLET_PROMPT_TIMEOUT_MS;
      const first = await ask('eth_accounts', readMs); if (done) return;
      if (first.ok === 'timeout') { finish({ state: 'timeout', method: 'eth_accounts', waitedMs: readMs }); return; }
      if (first.ok === true) {
        let list: Address[] | null = null; try { list = asAddresses(first.value); } catch { list = null; }
        if (list && list.length > 0) { finish({ state: 'connected', selected: list[0]!, accounts: list, prompted: false }); return; }
      }
      // no authorisation yet (or the read failed in a way that a prompt may fix, e.g. 4100 unauthorized): ask the wallet explicitly
      const second = await ask('eth_requestAccounts', promptMs); if (done) return;
      if (second.ok === 'timeout') { finish({ state: 'timeout', method: 'eth_requestAccounts', waitedMs: promptMs }); return; }
      if (second.ok === false) { finish(errCode(second.error) === 4001 ? { state: 'rejected', detail: errMsg(second.error) } : { state: 'error', detail: errMsg(second.error) }); return; }
      let list: Address[]; try { list = asAddresses(second.value); } catch (e) { finish({ state: 'error', detail: errMsg(e) }); return; }
      if (list.length === 0) finish({ state: 'no-accounts' }); else finish({ state: 'connected', selected: list[0]!, accounts: list, prompted: true });
    })();
  });
  return { outcome, cancel: () => cancelFn(), methods };
}
/** one bounded READ request (no prompt), for example `eth_chainId`; resolves `{ timeout: true }` instead of hanging. A late answer is dropped. */
export async function boundedRead(provider: Eip1193Provider, method: string, ms: number = WALLET_READ_TIMEOUT_MS): Promise<{ ok: true; value: unknown } | { ok: false; timeout: boolean; error?: string }> {
  return new Promise((resolve) => {
    let settled = false; const t = setTimeout(() => { if (!settled) { settled = true; resolve({ ok: false, timeout: true }); } }, ms);
    let req: Promise<unknown>; try { req = Promise.resolve(provider.request({ method })); } catch (e) { req = Promise.reject(e); }
    req.then((value) => { if (!settled) { settled = true; clearTimeout(t); resolve({ ok: true, value }); } }, (e) => { if (!settled) { settled = true; clearTimeout(t); resolve({ ok: false, timeout: false, error: errMsg(e) }); } });
  });
}
