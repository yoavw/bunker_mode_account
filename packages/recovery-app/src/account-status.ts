// R5b: how the result of "find my account" is communicated. Pure (no DOM), unit-tested. It decides NOTHING about security: every check, the discovery and the planner run exactly as before; this module only
// sorts what they found into ONE of four classes so that a success is one concise line and a problem is never confused with another kind of problem:
//   verified        the checks passed and the discovery ran; the normal limitations of any such check apply (shown concisely, expandable)
//   missing-data    something could not be read or completed (node, connection, missing history): an actual failure, not a finding about the account
//   unrecognized    the code at the address (or the EntryPoint/factory) is not one this tool recognises: key states cannot be interpreted
//   conflict        observations contradict each other or the user's input (two nodes disagree, chain id differs, a re-checked block was replaced, a file's claims do not match the chain)
import { crossOutcome } from '@bunker/recovery-core';
import type { Check, DiscoveryResult } from '@bunker/recovery-core';
import type { VerifiedAccount } from './state.ts';
import { plural } from './format.ts';

export type AccountKind = 'verified' | 'missing-data' | 'unrecognized' | 'conflict';
export interface AccountStatus {
  kind: AccountKind; headline: string;
  /** why (empty for a verified account) */
  reasons: string[];
  /** the normal limitations of a verified result, concise (the long explanation stays under the expandable details) */
  limitations: string[];
  counts: { active: number; retired: number } | null;
  /** may the next stage be entered (a plan is built later only from a verified account; this only gates the guided navigation) */
  canContinue: boolean;
}

const IDENTITY_UNRECOGNIZED = new Set(['entrypoint-code', 'factory-code', 'factory-implementation']);
const bad = (c: Check): boolean => c.status === 'fail' || c.status === 'error';

/** only a plausibly genuine account is worth a discovery run: an unrecognised implementation, a failed identity check or a node disagreement stops the guided flow before it */
export function worthDiscovering(v: VerifiedAccount): boolean {
  const all = [...v.identity.checks, ...v.descriptorChecks, ...v.localChecks];
  return v.implementation.classification === 'trusted-current' && !all.some(bad) && v.crossCheck.disagreements.length === 0;
}

export function accountStatus(v: VerifiedAccount, d: DiscoveryResult | null): AccountStatus {
  const identity = v.identity.checks, claims = [...v.descriptorChecks, ...v.localChecks];
  const reasons: string[] = [];
  // ---- conflicting observations
  for (const c of identity) if (bad(c) && c.status === 'fail' && !IDENTITY_UNRECOGNIZED.has(c.id)) reasons.push(c.detail);
  for (const c of claims) if (c.status === 'fail') reasons.push(c.detail);
  for (const x of v.crossCheck.disagreements) reasons.push(x.detail);
  if (d) {
    if (crossOutcome(d) === 'disagreement') for (const x of d.crossCheck.disagreements) reasons.push(`the two nodes disagree: ${x.detail}`);
    if (d.canonicality === 'reorged') reasons.push('the block this reading was based on was replaced by a chain reorganization');
    for (const a of d.authorities) if (a.contradiction) reasons.push(`${a.address}: ${a.contradiction}`);
  }
  if (reasons.length) return { kind: 'conflict', headline: 'The observations conflict: do not rely on this result.', reasons: [...new Set(reasons)], limitations: [], counts: null, canContinue: false };
  // ---- unrecognized implementation (or EntryPoint / factory)
  const cls = v.implementation.classification;
  const unrec: string[] = [];
  if (cls === 'untrusted') unrec.push(...(v.implementation.reasons.length ? v.implementation.reasons : ['the account runs code that is not a known Bunker Mode build']));
  if (cls === 'not-a-proxy') unrec.push('there is no Bunker Mode account at this address on this network (no code, or not the standard proxy). Check the address and the network.');
  for (const c of identity) if (bad(c) && IDENTITY_UNRECOGNIZED.has(c.id)) unrec.push(c.detail);
  if (unrec.length) return { kind: 'unrecognized', headline: cls === 'not-a-proxy' ? 'No Bunker Mode account was found here.' : 'This tool does not recognise the account\'s code: its key states cannot be interpreted.', reasons: unrec, limitations: [], counts: null, canContinue: false };
  // ---- missing data: the node did not answer
  const miss: string[] = [];
  for (const c of identity) if (c.status === 'error') miss.push(c.detail);
  for (const c of claims) if (c.status === 'error') miss.push(c.detail);
  if (cls === 'unreadable') miss.push(`the account's code could not be read: ${v.implementation.reasons.join('; ') || 'no answer'}`);
  if (d) {
    for (const r of d.failedRanges) miss.push(`log range ${r.from} to ${r.to} could not be read (${r.error})`);
    const unread = d.authorities.filter((a) => a.state === null); if (unread.length) miss.push(`the key state of ${plural(unread.length, 'address', 'addresses')} could not be read: ${unread[0]!.stateError ?? 'no answer'}`);
    for (const f of d.crossCheck.secondaryFailures) miss.push(`the second node failed (${f.method}): ${f.message}`);
    if (d.canonicality === 'unresolved') miss.push('the block this reading was based on could not be looked up again, so it is unresolved whether it is still part of the chain');
  } else for (const f of v.crossCheck.secondaryFailures) miss.push(`the second node failed (${f.method}): ${f.message}`);
  if (miss.length) return { kind: 'missing-data', headline: 'The check could not be completed: some data could not be read.', reasons: [...new Set(miss)], limitations: [], counts: null, canContinue: false };
  if (!d) return { kind: 'missing-data', headline: 'The account looks genuine, but its keys have not been looked up yet.', reasons: ['the discovery of the account\'s keys has not run'], limitations: [], counts: null, canContinue: false };
  // ---- verified (subject to the normal limitations)
  const active = d.authorities.filter((a) => a.state === 1).length, retired = d.authorities.filter((a) => a.state === 2).length;
  const limitations = ['Keys that were never discovered cannot be ruled out: the contract keeps no list, so keys are rebuilt from your node\'s history.',
    v.crossCheck.enabled ? 'Both nodes were asked; neither can prove the chain is the real network.' : 'You are relying on the node you entered; a dishonest node could give false answers (a second node makes that harder).'];
  const unchecked = identity.filter((c) => c.status === 'unverified');
  if (unchecked.length) limitations.push(`Not checked: ${unchecked.map((c) => c.id.replace(/-/g, ' ')).join(', ')}.`);
  return { kind: 'verified', headline: `Account verified: ${plural(active, 'active key', 'active keys')} found${retired ? `, ${retired} retired` : ''}.`, reasons: [], limitations, counts: { active, retired }, canContinue: true };
}
