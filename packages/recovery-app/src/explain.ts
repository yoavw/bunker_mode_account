// Step 5: explain the security state in plain words. Pure function of the discovery result and the access records. NEVER produces a "safe" verdict:
// exposure of an active authority cannot be ruled out from the chain, and discovery is at best conditional.
import { exposureReport } from '@bunker/recovery-core';
import type { DiscoveryResult, ExposureReport, SessionState } from '@bunker/recovery-core';
import type { Address } from 'viem';
import type { AccessRecord, VerifiedAccount } from './state.ts';

export interface AuthorityRow {
  address: Address; state: 0 | 1 | 2 | null; heldBy: string[]; derivedPaths: string[];
  headline: string; detail: string; contradiction?: string;
  /** what THIS page (and the files imported into it) knows about exposure of this address, including use on other accounts/chains; absent when no session exists */
  exposure?: ExposureReport;
  /** an imported file CLAIMS this authority was retired: display only, never used for any decision */
  claimedRetiredBy?: string[];
}
export interface SecurityView {
  counts: { active: number; retired: number; examinedNeverAuthorized: number; unreadable: number };
  active: AuthorityRow[]; retired: AuthorityRow[]; other: AuthorityRow[];
  controllable: AuthorityRow[]; notControllable: AuthorityRow[];
  headline: string; unknowns: string[]; limitations: string[];
  completenessWords: string;
  canonicalityWords: string;
  /** imported artifacts: how each was treated; claims and foreign evidence are counted, never trusted */
  artifacts?: { outcomes: { source: string; applied: boolean; mismatches: string[] }[]; claims: number; foreignPlans: number; foreignClaims: number };
}
export const EQUAL_AUTHORITY_TEXT = 'The emergency key has no special on-chain privilege. An attacker who controls any other active authority can potentially retire the emergency key, upgrade the account or move assets before a recovery completes. An independent emergency authority only helps while a usable authority remains active, and recovery cannot reverse malicious actions that already happened. That is why retiring compromised authorities matters more than merely adding new ones, and why this tool never claims that the account is secured.';
export const EXPOSURE_TEXT = 'The chain cannot tell whether a key was ever copied, typed into a website, or used to sign something elsewhere. "Not authorized" and "retired" say nothing about past exposure, and "active" never means "safe".';

export const EXPOSURE_SCOPE_TEXT = 'An ECDSA key is the same key on every account and chain, so its exposure is global. This page only knows about uses recorded in this session and in files you imported into it; it stores nothing and cannot know every historical use of a key. "No exposure recorded" never means "not exposed".';
export function completenessWords(d: DiscoveryResult): string {
  if (d.completeness === 'incomplete') return 'INCOMPLETE. Authorities that are not listed may exist. Do not treat this list as everything the account trusts.';
  return 'CONDITIONAL. No gap was observed while reading the history, but this is only as good as the node: it assumes the node returned every matching log, that the account\'s earlier code followed the same rules, that the block is still part of the chain and that the events mean what the code says. Unknown authorities remain possible, always: a scan can never prove that none exist.';
}
export function canonicalityWords(d: DiscoveryResult): string {
  if (d.canonicality === 'reorged') return 'The block this reading was pinned to was REPLACED by a chain reorganization. Do not use this result for any decision; run the check again.';
  if (d.canonicality === 'unresolved') return 'After reading, the pinned block could not be looked up again, so it is UNRESOLVED whether it is still part of the chain. Treat this result as unverified.';
  return 'The pinned block was looked up again after reading and still has the same hash. That is a point-in-time check, not finality: a later reorganization can still change the result.';
}

export function buildSecurityView(d: DiscoveryResult, access: readonly AccessRecord[], v: Pick<VerifiedAccount, 'implementation'>, liveHeld: ReadonlyMap<string, string[]> = new Map(), session?: { evidence: SessionState; outcomes: { source: string; applied: boolean; mismatches: string[] }[] } | null): SecurityView {
  const rows: AuthorityRow[] = d.authorities.map((a) => {
    const k = a.address.toLowerCase();
    const heldBy = new Set<string>(liveHeld.get(k) ?? []);
    const derivedPaths: string[] = [];
    for (const r of access) { if (r.kind === 'eip1193') continue; for (const e of r.entries) if (e.address.toLowerCase() === k) { heldBy.add(r.label); if (e.path) derivedPaths.push(e.path); } }
    const headline = a.state === 1 ? 'Active' : a.state === 2 ? 'Retired' : a.state === 0 ? 'Not authorized (you asked about it)' : 'State could not be read';
    const detail = a.state === 1
      ? 'It can currently authorize operations on this account. Whether it has been exposed cannot be determined.'
      : a.state === 2 ? 'It was authorized and has since been retired; it cannot authorize operations any more. A retired key can still have been exposed earlier.'
      : a.state === 0 ? 'The account has never authorized this address, as of the pinned block. Examined only because you or a file supplied it.' : (a.stateError ?? 'unreadable');
    const claims = session ? session.evidence.claimedRetired.filter((c) => c.address.toLowerCase() === k).map((c) => c.source) : [];
    return { address: a.address, state: a.state, heldBy: [...heldBy], derivedPaths, headline, detail, ...(a.contradiction ? { contradiction: a.contradiction } : {}),
      ...(session ? { exposure: exposureReport(session.evidence, a.address) } : {}), ...(claims.length ? { claimedRetiredBy: claims } : {}) };
  });
  const active = rows.filter((r) => r.state === 1), retired = rows.filter((r) => r.state === 2), other = rows.filter((r) => r.state !== 1 && r.state !== 2);
  const controllable = active.filter((r) => r.heldBy.length > 0), notControllable = active.filter((r) => r.heldBy.length === 0);
  const unknowns: string[] = [];
  if (d.completeness === 'incomplete') unknowns.push(...d.incompleteReasons);
  if (d.failedRanges.length) unknowns.push(`${d.failedRanges.length} part(s) of the history could not be read, so authorities added or retired there are unknown.`);
  if (d.implementationChangeEvidence.upgradeEvidence) unknowns.push('The account\'s code may have changed in the past; earlier code might have followed other rules.');
  if (v.implementation.classification !== 'trusted-current') unknowns.push(`The account's current code is "${v.implementation.classification}": the key states above cannot be interpreted with Bunker Mode rules.`);
  unknowns.push('Unknown authorities may exist whatever this result says: a log scan can never prove that none exist.');
  if (!d.usableForDecisions) unknowns.push(canonicalityWords(d));
  unknowns.push('Whether any active authority (or retired one) has been exposed is not knowable from the chain.');
  unknowns.push('A key that is active and absent from every list you provided may exist if the history is incomplete.');
  const headline = `${active.length} active and ${retired.length} retired authorit${active.length + retired.length === 1 ? 'y' : 'ies'} found. ${controllable.length} of the ${active.length} active one(s) can be reached with what you provided; ${notControllable.length} cannot.`;
  return {
    counts: { active: active.length, retired: retired.length, examinedNeverAuthorized: rows.filter((r) => r.state === 0).length, unreadable: rows.filter((r) => r.state === null).length },
    active, retired, other, controllable, notControllable, headline, unknowns,
    limitations: [EQUAL_AUTHORITY_TEXT, EXPOSURE_TEXT, EXPOSURE_SCOPE_TEXT, 'This tool cannot claim exclusive control of the account: that would require proof that every authority is known and trusted.'],
    completenessWords: completenessWords(d), canonicalityWords: canonicalityWords(d),
    ...(session ? { artifacts: { outcomes: session.outcomes, claims: session.evidence.claimedRetired.length, foreignPlans: session.evidence.foreign.length, foreignClaims: session.evidence.foreignClaims.length } } : {}),
  };
}
