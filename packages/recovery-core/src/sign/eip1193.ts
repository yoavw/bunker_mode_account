// EIP-1193 provider signer (MetaMask and others), R0 section 6B: `personal_sign [0x<32-byte hash>, address]`, nothing else. `eth_accounts` is read before and after (no prompt); the
// provider's `accountsChanged` / `disconnect` events and a timeout during the request make the outcome UNCERTAIN (a signature may have been produced); `4001` is a PROVIDER-REPORTED
// decline, not proof that no signature exists. No chain switch, no transaction, no test or proof-of-possession signature, no typed data; the provider never builds the operation.
// An EIP-7702-delegated EOA can sign with ECDSA and is allowed; ERC-1271 / contract-account blobs (anything but 65 bytes) are rejected by the flow's independent verification.
import type { Address } from 'viem';
import { currentAccounts, watch } from '../eip1193.ts';
import type { Eip1193Provider } from '../eip1193.ts';
import { sameAddress } from '../hex.ts';
import type { PreflightResult, SignerPort, SignOutcome, SignRequest } from './flow.ts';

/** the ONLY provider methods this module ever calls */
const ALLOWED_METHODS: ReadonlySet<string> = new Set(['eth_accounts', 'personal_sign']);
export class Eip1193Signer implements SignerPort {
  readonly kind = 'eip1193' as const;
  constructor(private readonly provider: Eip1193Provider, private readonly o: { label?: string; timeoutMs?: number } = {}) {}
  describe(): string { return `${this.o.label ?? 'external wallet'} (EIP-1193 provider)`; }
  private guarded(): Eip1193Provider {
    const p = this.provider;
    return { request: (args) => { if (!ALLOWED_METHODS.has(args.method)) throw new Error(`method ${args.method.slice(0, 40)} is not allowed`); return p.request(args); }, ...(p.on ? { on: p.on.bind(p) } : {}), ...(p.removeListener ? { removeListener: p.removeListener.bind(p) } : {}) };
  }
  async preflight(req: SignRequest): Promise<PreflightResult> {
    try {
      const accounts = await currentAccounts(this.guarded());
      return accounts.some((a) => sameAddress(a, req.address)) ? { ok: true } : { ok: false, code: 'provider-account-not-listed', detail: `the wallet does not expose ${req.address}: connect it and select that account, then try again` };
    } catch (e) { return { ok: false, code: 'provider-unavailable', detail: e instanceof Error ? e.message.slice(0, 120) : 'the provider did not answer eth_accounts' }; }
  }
  async sign(req: SignRequest): Promise<SignOutcome> {
    const p = this.guarded(); let changed = false, disconnected = false;
    const unwatch = watch(p, { onAccountsChanged: () => { changed = true; }, onDisconnect: () => { disconnected = true; } });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      let before: Address[];
      try { before = await currentAccounts(p); } catch { return { kind: 'uncertain', reason: 'the account list could not be read before the request (no request was sent)' }; }
      if (!before.some((a) => sameAddress(a, req.address))) return { kind: 'uncertain', reason: 'the account is no longer exposed by the wallet (no request was sent)' };
      const timeout = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(Object.assign(new Error('timeout'), { code: 'bunker-timeout' })), this.o.timeoutMs ?? 5 * 60_000); });
      let result: unknown;
      try { result = await Promise.race([p.request({ method: 'personal_sign', params: [req.userOpHash, req.address] }), timeout]); }
      catch (e) {
        const code = (e as { code?: unknown }).code;
        if (code === 4001) return { kind: 'declined', basis: 'provider-reported' };
        if (code === 'bunker-timeout') return { kind: 'uncertain', reason: 'the request timed out: a signature may still be produced' };
        return { kind: 'uncertain', reason: `the provider reported an error${typeof code === 'number' || typeof code === 'string' ? ` (${String(code).slice(0, 20)})` : ''}; a signature may have been produced` };
      }
      let after: Address[] = [];
      try { after = await currentAccounts(p); } catch { return { kind: 'uncertain', reason: 'the account list could not be read after the request: the provider state is unknown' }; }
      if (disconnected) return { kind: 'uncertain', reason: 'the provider disconnected during the request: the returned value was not used' };
      if (changed || !after.some((a) => sameAddress(a, req.address))) return { kind: 'uncertain', reason: 'the wallet account changed during the request: the returned value was not used' };
      if (typeof result !== 'string') return { kind: 'uncertain', reason: 'the provider returned a value that is not a hex string' };
      return { kind: 'signed', signature: result as `0x${string}` };
    } finally { if (timer) clearTimeout(timer); unwatch(); }
  }
}
