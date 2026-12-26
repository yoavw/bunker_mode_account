// In-memory application state (D5: nothing is persisted anywhere). Only PUBLIC data is kept: addresses, block numbers, check results. Secrets (private keys,
// keystore passwords, mnemonics) never enter this object: they are used and dropped inside the access modules.
import type { Address, Hex } from 'viem';
import type { ObservedRetirement, SessionState, AccessKind, ChainReader, ChainIdentityReport, Check, DiscoveryResult, ExpectedAddressList, ImplementationReport, ParsedDescriptor, TrustEntry, BunkerKeyId, Eip1193Provider } from '@bunker/recovery-core';

export interface PinnedInfo { number: bigint; hash: Hex; requested: string }
export interface VerifiedAccount {
  account: Address; chainId: bigint; chainIdSource: 'user' | 'descriptor' | 'file' | 'endpoint'; genesis?: Hex;
  /** the hash of block 0 as read from the node (an observation, used to bind session artifacts; `genesis` is only what the user typed) */
  observedGenesis?: Hex; factory?: Address; entryPoint: Address;
  family?: number; index?: number; fromBlock?: bigint;
  pin: PinnedInfo; endpointLabel: string; secondaryLabel?: string;
  identity: ChainIdentityReport; implementation: ImplementationReport; descriptorChecks: Check[]; localChecks: Check[];
  crossCheck: { enabled: boolean; disagreements: { method: string; detail: string }[]; secondaryFailures: { method: string; message: string }[] };
  trust: TrustEntry[];
  verdict: 'consistent' | 'problem' | 'incomplete';
  reader: ChainReader;
}
export interface DerivedEntry { address: Address; path: string; id?: BunkerKeyId }
export interface AccessRecord {
  id: string; kind: AccessKind; label: string;
  /** public addresses this access method reaches (derived on a device/mnemonic, or the one imported/connected address) */
  entries: DerivedEntry[];
  /** EIP-1193 only */
  provider?: Eip1193Provider; connected?: boolean; accounts?: Address[]; selected?: Address;
  warnings: string[];
  /** EIP-1193: the selected address checked against the account at the pinned block, through OUR node */
  authority?: { state: 0 | 1 | 2 | null; active: boolean; block: bigint; warnings: string[] } | { error: string };
  /** Trezor only: result of the temporary relaxation (restored and read back?) */
  safety?: string;
}
export interface AppState {
  descriptor: ParsedDescriptor | null;
  expectedList: ExpectedAddressList | null;
  importedTrust: TrustEntry[];
  verified: VerifiedAccount | null;
  access: AccessRecord[];
  discovery: DiscoveryResult | null;
  /** imported session artifacts (parsed, in memory only; never authoritative) with the name they came from */
  imported: { source: string; time: string; artifact: SessionState }[];
  /** retirements this page re-observed while checking imported claims (pinned reads of THIS page) */
  observed: ObservedRetirement[];
}
type Listener = () => void;
const listeners = new Set<Listener>();
export const state: AppState = { descriptor: null, expectedList: null, importedTrust: [], verified: null, access: [], discovery: null, imported: [], observed: [] };
export const subscribe = (l: Listener): (() => void) => { listeners.add(l); return () => listeners.delete(l); };
export const notify = (): void => { for (const l of [...listeners]) l(); };
/** a changed account/endpoint/pin invalidates everything derived from the old verification */
export function resetDerived(): void { state.verified = null; state.discovery = null; state.observed = []; notify(); }
let seq = 1;
export const nextId = (prefix: string): string => `${prefix}-${seq++}`;
/** access records changed: discovery results are stale but the verification stays */
export function resetDiscoveryOnly(): void { state.discovery = null; }
