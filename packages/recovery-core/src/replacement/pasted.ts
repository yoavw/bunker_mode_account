// Replacement method 1 (R2_SPEC section 3): PASTE an externally generated address. Nothing but the address: no key, no derivation metadata, no proof-of-possession signature. Eligibility
// (keys()==0 at the pinned block, not the authenticator, not an existing authority, not reserved by a plan of the session, exposure elsewhere) is checked by `checkEligibility`
// (plan/eligibility.ts) and again by the planner. The user must STATE independent access: it is recorded as a CLAIM, never as verified control.
import type { ReplacementChoice } from '../plan/types.ts';
export const PASTED_ADDRESS_NOTICE = 'Ownership of a pasted address, and whether its key was exposed before, cannot be established from the address. State 0 on this account does not prove non-exposure. You must hold independent access (a hardware wallet, an offline key or another wallet you control): this application will not keep any key for you.';
export function pastedChoice(address: string, o: { statedIndependentAccess: boolean; label?: string }): ReplacementChoice {
  return { address, method: 'pasted', statedIndependentAccess: o.statedIndependentAccess, ...(o.label ? { label: o.label } : {}) };
}
