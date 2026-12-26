// R5b: the guided "find my account" action: exactly the existing sequence (identity checks and implementation classification, then the authority discovery) run automatically, with the same functions the 13
// steps use. Read-only; nothing is signed or sent. The ONLY new decision is a presentation one: the discovery is not started for an account that failed an identity check or is not recognised.
import type { DiscoveryResult } from '@bunker/recovery-core';
import { worthDiscovering } from './account-status.ts';
import { runDiscovery } from './discover.ts';
import { notify, state } from './state.ts';
import type { VerifiedAccount } from './state.ts';
import { runVerification } from './verify.ts';
import type { VerifyInput } from './verify.ts';

export interface FindHooks { verified?(v: VerifiedAccount): void; discovered?(d: DiscoveryResult): void; progress?(message: string): void }
export async function findAccount(input: VerifyInput, hooks: FindHooks = {}): Promise<{ v: VerifiedAccount; d: DiscoveryResult | null }> {
  state.verified = null; state.discovery = null; notify();
  hooks.progress?.('Checking the network and the account on your node...');
  const v = await runVerification(input); state.verified = v; notify(); hooks.verified?.(v);
  if (!worthDiscovering(v)) return { v, d: null };
  hooks.progress?.('Looking up the account\'s keys in its history (this can take a moment for a long history)...');
  const d = await runDiscovery(v, state, {}); state.discovery = d; notify(); hooks.discovered?.(d);
  return { v, d };
}
