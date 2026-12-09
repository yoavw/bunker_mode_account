// (Platform-free part; file storage is eoa-file.ts.) The wallet-managed submission EOA (decision: independent random key, never derived from the bunker seed; docs/OFFCHAIN_ARCHITECTURE.md §5).
// It pays only for the outer handleOps transactions and has NO authority over the bunker account. Storage: an scrypt + AES-256-GCM encrypted
// file by default; an unencrypted 0600 file only with an explicit opt-in for unattended use. The decrypted key may be held in an EoaSession for
// the length of an authorised session (e.g. `bunker watch`).
import { formatEther, bytesToHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { Address, Hex, LocalAccount } from 'viem';
import { SECP256K1_N } from '@bunker/core';
import type { Client } from './chain.ts';

/** a fresh random secp256k1 key (Web Crypto's getRandomValues: Node 20+ and every browser/extension context) */
export const generateEoaKey = (): Hex => { for (;;) { const b = globalThis.crypto.getRandomValues(new Uint8Array(32)); const v = BigInt(bytesToHex(b)); if (v > 0n && v < SECP256K1_N) return bytesToHex(b); } };

/** Holds the decrypted key for an authorised session; lock() drops the reference (best effort in a garbage-collected runtime). */
export class EoaSession {
  private acct: LocalAccount | null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** `idleMs`: lock automatically after this long without use (each use of `account` restarts the timer); omit for the lifetime of the process */
  constructor(key: Hex, readonly idleMs?: number) { this.acct = privateKeyToAccount(key); this.arm(); }
  private arm(): void { if (this.idleMs === undefined) return; if (this.timer) clearTimeout(this.timer); this.timer = setTimeout(() => this.lock(), this.idleMs); this.timer.unref?.(); }
  get account(): LocalAccount { if (!this.acct) throw new Error('the submission EOA session is locked'); this.arm(); return this.acct; }
  get address(): Address { return this.account.address; }
  get locked(): boolean { return this.acct === null; }
  lock(): void { this.acct = null; if (this.timer) clearTimeout(this.timer); this.timer = null; }
}

/** Hard rule: the submission EOA is never a bunker key and never an authority of the account. */
export function assertNotBunkerAuthority(eoa: Address, bunkerAddresses: readonly Address[]): void {
  if (bunkerAddresses.some((a) => a.toLowerCase() === eoa.toLowerCase())) throw new Error('the submission EOA must never be a bunker signing key or a key authorised on the account');
}

/** Funding guidance without a fixed ETH figure: a multiple of the worst-case cost of one handleOps transaction. */
export function balanceAdvice(balance: bigint, worstCaseOuterCost: bigint, k = 3n, upperMultiple = 10n): { level: 'empty' | 'low' | 'ok' | 'high'; target: bigint; message: string } {
  const target = worstCaseOuterCost * k;
  if (balance < worstCaseOuterCost) return { level: balance === 0n ? 'empty' : 'low', target, message: `balance ${formatEther(balance)} is below one worst-case outer transaction (${formatEther(worstCaseOuterCost)}); fund about ${formatEther(target)} (operational gas only)` };
  if (balance > target * upperMultiple) return { level: 'high', target, message: `balance ${formatEther(balance)} is far above the operational reserve (${formatEther(target)}); this is an ordinary software-key EOA: sweep the excess to the bunker account` };
  return { level: 'ok', target, message: `balance ${formatEther(balance)} covers the reserve (${formatEther(target)})` };
}
