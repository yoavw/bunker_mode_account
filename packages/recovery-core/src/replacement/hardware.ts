// Replacement method 3 (R2_SPEC section 3): DERIVE a fresh hardware-backed address. The address is derived ON THE DEVICE (no key, seed, xpub or chain code is exported) at a Bunker spec-v2
// path or a user path; the derivation information is returned for the plan, the review and the user's own backup. The same eligibility checks as every replacement apply.
import type { Address } from 'viem';
import { bunkerPath, bunkerPathString, formatPath, parsePathString } from '../authority.ts';
import type { BunkerKeyId } from '../authority.ts';
import type { LedgerAccess, TrezorAccess } from '../hardware.ts';
import { checkEligibility } from '../plan/eligibility.ts';
import type { EligibilityReport } from '../plan/eligibility.ts';
import type { ReplacementChoice } from '../plan/types.ts';
import { isAddress } from 'viem';
import type { ChainReader } from '../rpc.ts';
import type { SessionState } from '../session.ts';
import { pastedChoice } from './pasted.ts';

export interface HardwareDerivation { address: Address; path: string; device: 'ledger' | 'trezor'; scheme: 'bunker-v2' | 'user-path'; id?: BunkerKeyId }
export interface HardwareReplacement { choice: ReplacementChoice; derivation: HardwareDerivation; /** what the user must keep to regain access later */ info: string[] }
const INFO = (path: string, device: string): string[] => [`Device: ${device}.`, `Derivation path: ${path}. Keep this path: the same device (or the same seed on another device) derives the address again.`, 'No key, seed, xpub or chain code was exported by this application.', 'A Bunker v2 path is fully hardened and is NOT protected against compromise of the seed that derives it; for seed compromise use an independently controlled device or seed.'];
/**
 * R5a: the addresses this SESSION derived on a hardware device, with their derivation evidence (device, path, scheme). In memory only, like the session; it is never serialized, never imported, never inferred:
 * an entry exists only because `deriveHardwareReplacement` was given this log and the device itself returned that address at that path in this session.
 */
export class HardwareDerivationLog {
  private readonly byAddress = new Map<string, HardwareDerivation>();
  record(d: HardwareDerivation): void { this.byAddress.set(d.address.toLowerCase(), Object.freeze({ ...d })); }
  /** EXACT address equality (case-insensitive hex), nothing else: a different address, a prefix or a near match never finds an entry */
  lookup(address: string): HardwareDerivation | undefined { return typeof address === 'string' && isAddress(address, { strict: false }) ? this.byAddress.get(address.toLowerCase()) : undefined; }
  list(): HardwareDerivation[] { return [...this.byAddress.values()]; }
}
export type ReplacementEvidence = 'hardware-derivation' | 'user-statement';
/**
 * The replacement choice for an address the user PASTED. When the address EXACTLY equals one derived on a hardware device in this session (the log), the verified hardware-derivation evidence is kept (method `hardware`,
 * the recorded device and path): pasting it is not a downgrade to a mere user statement. Any other address, even one that differs in a single character, is an ordinary pasted choice (`user-statement`, which still
 * needs the user's explicit statement of independent access). Nothing is inferred about addresses that were not derived here.
 */
export function replacementChoiceForPasted(address: string, o: { statedIndependentAccess: boolean; label?: string; log?: HardwareDerivationLog }): { choice: ReplacementChoice; evidence: ReplacementEvidence; derivation?: HardwareDerivation } {
  const d = o.log?.lookup(address);
  if (d) return { choice: { address: d.address, method: 'hardware', path: d.path, device: d.device, ...(o.label ? { label: o.label } : {}) }, evidence: 'hardware-derivation', derivation: d };
  return { choice: pastedChoice(address, { statedIndependentAccess: o.statedIndependentAccess, ...(o.label ? { label: o.label } : {}) }), evidence: 'user-statement' };
}
/** derives ONE address on the device at `where` (a Bunker key id or a user path); with `log` the derivation is recorded in it (the evidence `replacementChoiceForPasted` uses) */
export async function deriveHardwareReplacement(device: LedgerAccess | TrezorAccess, where: BunkerKeyId | string, o: { label?: string; log?: HardwareDerivationLog } = {}): Promise<HardwareReplacement> {
  const bunker = typeof where !== 'string'; const comps = bunker ? bunkerPath(where) : parsePathString(where);
  const address = await device.addressAtPath(comps); const path = formatPath(comps);
  const derivation: HardwareDerivation = { address, path, device: device.kind, scheme: bunker ? 'bunker-v2' : 'user-path', ...(bunker ? { id: where } : {}) };
  o.log?.record(derivation);
  return { choice: { address, method: 'hardware', path, device: device.kind, ...(o.label ? { label: o.label } : {}) }, derivation, info: INFO(bunker ? bunkerPathString(where) : path, device.kind) };
}
/** Derives successive `key` components starting at `start` (bounded: at most `maxTries`) until an address passes the eligibility checks; returns it with the report of every candidate tried. */
export async function findFreshHardwareReplacement(o: { log?: HardwareDerivationLog; device: LedgerAccess | TrezorAccess; start: BunkerKeyId; maxTries?: number; reader: ChainReader; account: Address; block: bigint; session: SessionState; authenticator?: Address }): Promise<{ found?: HardwareReplacement & { eligibility: EligibilityReport }; tried: { path: string; address: Address; eligibility: EligibilityReport }[] }> {
  const tried: { path: string; address: Address; eligibility: EligibilityReport }[] = [];
  for (let k = 0; k < Math.min(o.maxTries ?? 8, 32); k++) {
    const id: BunkerKeyId = { ...o.start, key: o.start.key + k };
    const h = await deriveHardwareReplacement(o.device, id, o.log ? { log: o.log } : {});
    const eligibility = await checkEligibility({ reader: o.reader, account: o.account, block: o.block, address: h.derivation.address, session: o.session, ...(o.authenticator ? { authenticator: o.authenticator } : {}) });
    tried.push({ path: h.derivation.path, address: h.derivation.address, eligibility });
    if (eligibility.eligible) return { found: { ...h, eligibility }, tried };
  }
  return { tried };
}
