// Types of the planner (R2_SPEC sections 2-4, 6, 7): control evidence, refusals with stable codes, the immutable Plan.
import type { Address, Hex } from 'viem';
import type { Canonicality, KeyState } from '../discovery.ts';
import type { ChainBinding, ExposureEvidence } from '../session.ts';
import type { FundingReport, VerificationGas } from './gas.ts';
import type { ReplacementMethod, UnsignedOperation } from './canonical.ts';

export type { KeyState, ReplacementMethod };
export type ControlKind = 'hardware-derived' | 'provider-listed' | 'imported-key' | 'verified-backup' | 'generated-pending-backup' | 'user-statement';
/** `verified`: this application saw the control path work (device derived the address, provider listed it, a key/keystore derived it, a saved backup was decrypted);
 *  `pending`: a generated key whose saved backup has not been verified yet (signing is refused until it is); `claimed`: the user's STATEMENT only: never verified control. */
export type ControlStrength = 'verified' | 'pending' | 'claimed';
export const CONTROL_STRENGTH: Readonly<Record<ControlKind, ControlStrength>> = { 'hardware-derived': 'verified', 'provider-listed': 'verified', 'imported-key': 'verified', 'verified-backup': 'verified', 'generated-pending-backup': 'pending', 'user-statement': 'claimed' };
export interface ControlEvidence { kind: ControlKind; detail?: string }
export const strengthOf = (e: ControlEvidence): ControlStrength => CONTROL_STRENGTH[e.kind];

/** a replacement or addition as chosen by the user (untrusted input: text addresses, method-specific facts) */
export interface ReplacementChoice {
  address: string;
  method: ReplacementMethod;
  /** hardware: the derivation path the device derived the address at (shown for the user's future access) */
  path?: string; device?: 'ledger' | 'trezor';
  /** pasted: the user's explicit statement that they hold independent access to this address (a statement, labelled as such) */
  statedIndependentAccess?: boolean;
  /** generated: the saved backup was verified (the signing gate checks the BackupLedger again) */
  backupVerified?: boolean;
  label?: string;
}
export interface PlannedAuthority { address: Address; method: ReplacementMethod; path?: string; device?: 'ledger' | 'trezor'; control: ControlEvidence & { strength: ControlStrength }; label?: string }

export type RefusalCode =
  | 'context-identity-failed' | 'context-binding-mismatch' | 'implementation-untrusted' | 'implementation-unreadable' | 'discovery-reorged' | 'discovery-unresolved' | 'discovery-cross-check-disagreement'
  | 'state-unreadable' | 'authenticator-invalid' | 'authenticator-not-active' | 'authenticator-uncertain-outcome'
  | 'address-invalid' | 'address-zero' | 'address-bad-checksum' | 'address-not-fresh' | 'address-is-authenticator' | 'address-duplicate' | 'address-reserved' | 'address-exposed'
  | 'access-not-stated' | 'hardware-derivation-missing' | 'method-unknown' | 'override-invalid' | 'acknowledgement-invalid'
  | 'retire-replacement' | 'retire-addition' | 'retire-duplicate'
  | 'no-controllable-authority' | 'no-independent-fallback' | 'replacement-not-active-after' | 'call-shape-refused'
  | 'too-many-additions' | 'too-many-retirements'
  | 'gas-schedule-unsupported' | 'execution-reverts-in-simulation' | 'gas-estimate-unavailable' | 'funding-insufficient' | 'fee-cap-too-low' | 'operation-read-failed';
export type RefusalRole = 'plan' | 'context' | 'authenticator' | 'replacement' | 'addition' | 'retirement' | 'operation';
export interface Refusal { code: RefusalCode; role: RefusalRole; address?: Address; detail: string }

export interface ExposureOverride { address: string; reason: string }
/** `primary-alone`: the user explicitly continues with the primary endpoint ALONE because the configured second endpoint was UNAVAILABLE (a disagreement can never be acknowledged away) */
export type Acknowledgement = { kind: 'unresolved-canonicality' | 'uncertain-authenticator' | 'primary-alone'; text: string };
export interface RecordedOverride { address: Address; reason: string; evidence: ExposureEvidence[] }

export interface AuthorityFact {
  address: Address; role: 'authenticator' | 'replacement' | 'addition' | 'retirement' | 'remaining';
  /** keys() at the pinned block (null: unreadable) */
  state: KeyState | null;
  control?: ControlEvidence & { strength: ControlStrength };
  /** exposure evidence of THIS session and its imported artifacts (never "none means safe") */
  exposure: { level: 'possibly-exposed' | 'exposed' | null; elsewhere: boolean; statement: string };
  enumerated: boolean;
}
export interface DiscoveryFacts {
  canonicality: Canonicality; usableForDecisions: boolean; completeness: 'incomplete' | 'conditional'; unknownAuthoritiesPossible: true;
  conditions: string[]; incompleteReasons: string[]; upgradeEvidence: boolean; failedRanges: number; uncoveredRanges: number; rpcDisagreements: number; /** outcome of the optional second-endpoint cross-check */ crossCheck: 'not-configured' | 'agreed' | 'unavailable' | 'disagreement'; statement: string;
}
export interface LockoutSummary {
  /** addresses active after the plan, among those enumerated and examined (a lower bound of the real active set: unknown authorities may exist) */
  activeAfter: Address[];
  controllableAfter: { address: Address; kind: ControlKind; strength: ControlStrength }[];
  /** the weakest basis on which the user's future control rests: `verified` (some verified path), `pending` (a generated key awaiting backup verification), `claimed` (only the user's statement) */
  assurance: 'verified' | 'pending' | 'claimed';
  finalStates: { address: Address; state: 0 | 1 | 2 }[];
  /** the account is NOT reported as secured: undiscovered authorities cannot be excluded */
  securedClaim: false; note: string;
}
export interface Plan {
  readonly format: 'bunker-recovery-plan/1';
  readonly planHash: Hex;
  readonly binding: ChainBinding;
  readonly pinnedBlock: { readonly number: bigint; readonly hash: Hex };
  readonly authenticator: { readonly address: Address; readonly exposure: AuthorityFact['exposure']; readonly control?: ControlEvidence & { strength: ControlStrength } };
  readonly replacement: PlannedAuthority;
  readonly additions: readonly PlannedAuthority[];
  readonly retirements: readonly Address[];
  readonly operation: Readonly<UnsignedOperation>;
  readonly userOpHash: Hex;
  readonly gas: { readonly verification: VerificationGas; readonly callGas: { basis: string; raw: bigint | null; note: string }; readonly preVerificationGasBasis: string };
  readonly fees: { readonly baseFee: bigint; readonly maxFeePerGas: bigint; readonly maxPriorityFeePerGas: bigint; readonly maxAuthorizedFee: bigint; readonly capped: boolean };
  readonly funding: FundingReport;
  readonly execution: { readonly status: 'succeeds' | 'reverts' | 'unknown'; readonly basis: 'state-override' | 'plain' | 'explicit-limit' | 'none'; readonly reason?: string };
  readonly lockout: LockoutSummary;
  readonly facts: readonly AuthorityFact[];
  readonly discovery: DiscoveryFacts;
  readonly overrides: { readonly exposure: readonly RecordedOverride[] };
  readonly acknowledgements: readonly Acknowledgement[];
  readonly warnings: readonly string[];
}
export type PlanResult = { ok: true; plan: Plan; warnings: string[] } | { ok: false; refusals: Refusal[] };
