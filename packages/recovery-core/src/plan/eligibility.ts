// Eligibility of replacement/addition choices (R2_SPEC section 3) and of the authenticating authority against the session (R0 section 9 / R2_SPEC section 10).
// Pure functions over already-read facts plus one chain-reading helper (`readKeyStates`: keys() at ONE pinned block through the recovery-core reader: never trusted from input).
import { throwIfStateUnavailable, withSnapshot } from '../snapshot.ts';
import type { Snapshot } from '../snapshot.ts';
import type { Address } from 'viem';
import { decodeKeyState, encodeKeys } from '../abi.ts';
import { parsePathString } from '../authority.ts';
import { RecoveryError } from '../errors.ts';
import { sameAddress, strictAddress, ZERO_ADDRESS } from '../hex.ts';
import type { ChainReader } from '../rpc.ts';
import { exposureByAddress, exposureReport, isThisAccount, reservations } from '../session.ts';
import type { SessionState } from '../session.ts';
import { REPLACEMENT_METHODS } from './canonical.ts';
import { CONTROL_STRENGTH } from './types.ts';
import type { Acknowledgement, ControlKind, ExposureOverride, KeyState, PlannedAuthority, RecordedOverride, Refusal, RefusalRole, ReplacementChoice } from './types.ts';

const lc = (a: string): string => a.toLowerCase();
export const MAX_REASON = 256;

/** Validates one choice WITHOUT any chain or session access: address form, checksum, method-specific facts. Returns the planned authority (with its control evidence) or refusals. */
export function checkChoice(role: Extract<RefusalRole, 'replacement' | 'addition'>, c: ReplacementChoice): { planned?: PlannedAuthority; address?: Address; refusals: Refusal[] } {
  const refusals: Refusal[] = []; let address: Address | undefined;
  if (typeof c !== 'object' || c === null) return { refusals: [{ code: 'address-invalid', role, detail: 'the choice is not an object' }] };
  try { address = strictAddress(c.address, `${role} address`); }
  catch (e) { const code = e instanceof RecoveryError && e.code === 'bad-checksum' ? 'address-bad-checksum' : 'address-invalid'; refusals.push({ code, role, detail: e instanceof Error ? e.message : 'invalid address' }); }
  if (address && lc(address) === ZERO_ADDRESS) refusals.push({ code: 'address-zero', role, address, detail: 'the zero address cannot be authorized' });
  if (!REPLACEMENT_METHODS.includes(c.method)) { refusals.push({ code: 'method-unknown', role, ...(address ? { address } : {}), detail: `unknown replacement method "${String(c.method).slice(0, 20)}" (pasted, generated or hardware)` }); return { ...(address ? { address } : {}), refusals }; }
  let kind: ControlKind | undefined;
  if (c.method === 'pasted') {
    if (c.statedIndependentAccess !== true) refusals.push({ code: 'access-not-stated', role, ...(address ? { address } : {}), detail: 'a pasted address needs the user\'s explicit statement of independent access: this application cannot establish ownership or earlier exposure from an address' });
    else kind = 'user-statement';
  } else if (c.method === 'generated') kind = c.backupVerified === true ? 'verified-backup' : 'generated-pending-backup';
  else {
    let ok = typeof c.path === 'string' && (c.device === 'ledger' || c.device === 'trezor');
    if (ok) { try { parsePathString(c.path!); } catch { ok = false; } }
    if (!ok) refusals.push({ code: 'hardware-derivation-missing', role, ...(address ? { address } : {}), detail: 'a hardware replacement needs the device (ledger/trezor) and the derivation path the device derived the address at' });
    else kind = 'hardware-derived';
  }
  if (refusals.length || !address || !kind) return { ...(address ? { address } : {}), refusals };
  const planned: PlannedAuthority = { address, method: c.method, ...(c.path !== undefined ? { path: c.path } : {}), ...(c.device ? { device: c.device } : {}), control: { kind, strength: CONTROL_STRENGTH[kind] }, ...(c.label !== undefined ? { label: c.label.slice(0, 64) } : {}) };
  return { planned, address, refusals };
}

/** Session-dependent rules of a replacement/addition: reservations of any plan of the session, recorded exposure (refused unless the user gave an explicit informed override). */
export function checkAgainstSession(role: 'replacement' | 'addition', address: Address, session: SessionState, overrides: readonly ExposureOverride[]): { refusals: Refusal[]; overridden?: RecordedOverride } {
  const refusals: Refusal[] = [];
  const held = reservations(session).get(lc(address));
  if (held) refusals.push({ code: 'address-reserved', role, address, detail: `${address} is already reserved as ${held.kind} by plan ${held.planId} of this session or an imported artifact` });
  const ev = exposureByAddress(session).get(lc(address));
  if (ev && ev.length) {
    const ov = overrides.find((o) => typeof o.address === 'string' && sameAddress(o.address, address));
    if (!ov) refusals.push({ code: 'address-exposed', role, address, detail: `${address} has recorded signing exposure (${ev.map((e) => `${e.kind} on ${e.account}@${e.chainId}`).join('; ').slice(0, 300)}): refused unless the user gives an explicit informed override. State 0 does not prove non-exposure` });
    else if (typeof ov.reason !== 'string' || ov.reason.trim().length === 0 || ov.reason.length > MAX_REASON) refusals.push({ code: 'override-invalid', role, address, detail: `the exposure override for ${address} needs a reason of 1 to ${MAX_REASON} characters` });
    else return { refusals, overridden: { address, reason: ov.reason.trim(), evidence: ev } };
  }
  return { refusals };
}

/** The authenticating authority against the session: an uncertain, provider-declined or exported-for-signing outcome on THIS account keeps the authority possibly exposed; a different plan with it is refused unless acknowledged. */
export function checkAuthenticatorOutcome(session: SessionState, authenticator: Address, acks: readonly Acknowledgement[], exceptPlanHash?: string): { refusals: Refusal[]; warnings: string[]; acknowledged?: Acknowledgement } {
  const evs = (exposureByAddress(session).get(lc(authenticator)) ?? []).filter((e) => isThisAccount(session, e) && (exceptPlanHash === undefined || lc(e.planHash) !== lc(exceptPlanHash)));
  const open = evs.filter((e) => e.kind === 'uncertain' || e.kind === 'declined-by-provider' || e.kind === 'exported-for-external-signing');
  const warnings: string[] = [];
  if (evs.some((e) => e.kind === 'signed')) warnings.push(`${authenticator} has already signed on this account (its public key is exposed); that is inherent in using it and the plan retires it`);
  if (open.length === 0) return { refusals: [], warnings };
  const ack = acks.find((a) => a.kind === 'uncertain-authenticator');
  if (ack) return { refusals: [], warnings: [...warnings, `${authenticator} has an uncertain earlier signing outcome (${[...new Set(open.map((e) => e.kind))].join(', ')}); the user acknowledged it`], acknowledged: ack };
  return { refusals: [{ code: 'authenticator-uncertain-outcome', role: 'authenticator', address: authenticator, detail: `an earlier signing attempt with ${authenticator} has an uncertain or provider-reported outcome (${[...new Set(open.map((e) => e.kind))].join(', ')}): a signature may exist. A DIFFERENT plan with this authority needs an explicit acknowledgement; the identical reviewed plan can be retried explicitly (retryIdentical)` }], warnings };
}

export function validAck(a: Acknowledgement): boolean { return (a.kind === 'unresolved-canonicality' || a.kind === 'uncertain-authenticator' || a.kind === 'primary-alone') && typeof a.text === 'string' && a.text.trim().length > 0 && a.text.length <= 512; }

/**
 * R4b: keys() of every address at ONE FRESH snapshot (acquired now, never carried over from an earlier stage). A state-unavailable answer discards the snapshot and retries on a newer block (bounded);
 * the result says which block was used. Throws `historical-state-unavailable` (with the node's raw text) when even recent state cannot be read.
 */
export async function readKeyStatesFresh(reader: ChainReader, account: Address, addresses: readonly Address[], o: { attempts?: number } = {}): Promise<{ states: Map<string, KeyState | null>; snapshot: Snapshot; attempts: number }> {
  const uniq = [...new Map(addresses.filter((a) => lc(a) !== ZERO_ADDRESS).map((a) => [lc(a), a])).values()];
  const run = await withSnapshot(reader, async (snap) => {
    const res = await reader.callMany(uniq.map((a) => ({ to: account, data: encodeKeys(a) })), snap.number); throwIfStateUnavailable(res);
    const out = new Map<string, KeyState | null>(); uniq.forEach((a, i) => { const r = res[i]!; out.set(lc(a), r.ok ? decodeKeyState(r.value) : null); }); return out;
  }, { ...(o.attempts ? { attempts: o.attempts } : {}) });
  return { states: run.value, snapshot: run.snapshot, attempts: run.attempts };
}
/** keys() of every address at ONE pinned block via the reader (batched); an unreadable or malformed answer is `null`, never state 0 */
export async function readKeyStates(reader: ChainReader, account: Address, addresses: readonly Address[], block: bigint): Promise<Map<string, KeyState | null>> {
  const uniq = [...new Map(addresses.filter((a) => lc(a) !== ZERO_ADDRESS).map((a) => [lc(a), a])).values()];
  const res = await reader.callMany(uniq.map((a) => ({ to: account, data: encodeKeys(a) })), block);
  const out = new Map<string, KeyState | null>();
  uniq.forEach((a, i) => { const r = res[i]!; out.set(lc(a), r.ok ? decodeKeyState(r.value) : null); });
  return out;
}

export interface EligibilityReport { eligible: boolean; refusals: Refusal[]; /** keys() at the pinned block (null: unreadable) */ state: KeyState | null; address?: Address; exposure: ReturnType<typeof exposureReport> | null }
/**
 * Eligibility of ONE candidate address as a replacement/addition BEFORE planning (R2_SPEC section 3): valid non-zero address (checksum if mixed case), keys()==0 at the pinned block
 * (read here through the reader), not the authenticator, not reserved by any plan of the session, no recorded exposure (unless overridden). `state 0` never proves non-exposure.
 */
export async function checkEligibility(o: { reader: ChainReader; account: Address; block?: bigint; address: string; role?: 'replacement' | 'addition'; authenticator?: Address; session: SessionState; overrides?: readonly ExposureOverride[]; otherCandidates?: readonly string[] }): Promise<EligibilityReport> {
  const role = o.role ?? 'replacement'; const refusals: Refusal[] = []; let address: Address;
  try { address = strictAddress(o.address, `${role} address`); } catch (e) { return { eligible: false, refusals: [{ code: e instanceof RecoveryError && e.code === 'bad-checksum' ? 'address-bad-checksum' : 'address-invalid', role, detail: e instanceof Error ? e.message : 'invalid address' }], state: null, exposure: null }; }
  if (lc(address) === ZERO_ADDRESS) refusals.push({ code: 'address-zero', role, address, detail: 'the zero address cannot be authorized' });
  if (o.authenticator && sameAddress(address, o.authenticator)) refusals.push({ code: 'address-is-authenticator', role, address, detail: 'the address is the authenticating authority' });
  if ((o.otherCandidates ?? []).some((x) => sameAddress(x, address))) refusals.push({ code: 'address-duplicate', role, address, detail: 'the address appears twice in the plan' });
  let state: KeyState | null = null;
  let readAt = ''; let rawErr = '';
  try {
    if (o.block === undefined) { const r = await readKeyStatesFresh(o.reader, o.account, [address]); state = r.states.get(lc(address)) ?? null; readAt = `block ${r.snapshot.number}`; }
    else { state = (await readKeyStates(o.reader, o.account, [address], o.block)).get(lc(address)) ?? null; readAt = `block ${o.block}`; }
  } catch (e) { state = null; rawErr = e instanceof Error ? e.message : String(e); }
  if (state === null) refusals.push({ code: 'state-unreadable', role, address, detail: `keys(${address}) could not be read${readAt ? ` at ${readAt}` : ''}${rawErr ? ` (${rawErr.slice(0, 300)})` : ''}` });
  else if (state !== 0) refusals.push({ code: 'address-not-fresh', role, address, detail: `${address} is already an authority of this account (state ${state}: ${state === 1 ? 'active' : 'retired'}); only a never-authorized address can be authorized` });
  refusals.push(...checkAgainstSession(role, address, o.session, o.overrides ?? []).refusals);
  return { eligible: refusals.length === 0, refusals, state, address, exposure: exposureReport(o.session, address) };
}

const evId = (e: { address: string; account: string; chainId: number; planHash: string; kind: string; source: string }): string => [lc(e.address), lc(e.account), e.chainId, lc(e.planHash), e.kind, e.source].join('|');
/**
 * REVALIDATION of a PREPARED plan's replacement and addition authorities against the CURRENT session (R3 review section 2): exposure evidence imported or recorded AFTER the plan was prepared must not be
 * bypassed. For each authority: reserved by ANOTHER plan -> refused (the plan's OWN reservation is accounted for and fine); recorded exposure -> refused unless (a) the user gives a NEW explicit informed override
 * now (`fresh`), or (b) the override recorded in the plan covers EVERY piece of evidence present now (evidence added after preparation is not covered by an older override). Run before any signer is
 * invoked (signPlan, offline export) and again before submission.
 */
export function revalidateAuthorities(plan: { planHash: string; replacement: { address: Address }; additions: readonly { address: Address }[]; overrides: { exposure: readonly RecordedOverride[] } }, session: SessionState, fresh: readonly ExposureOverride[] = []): Refusal[] {
  const refusals: Refusal[] = []; const own = `p-${plan.planHash.slice(2, 14)}`;
  const held = reservations(session); const ev = exposureByAddress(session);
  const roles: [Extract<RefusalRole, 'replacement' | 'addition'>, Address][] = [['replacement', plan.replacement.address], ...plan.additions.map((a) => ['addition', a.address] as ['addition', Address])];
  for (const [role, address] of roles) {
    const r = held.get(lc(address));
    if (r && r.planId !== own) refusals.push({ code: 'address-reserved', role, address, detail: `${address} is reserved as ${r.kind} by another plan (${r.planId}) of this session or an imported artifact` });
    const evs = ev.get(lc(address)) ?? [];
    if (!evs.length) continue;
    const f = fresh.find((o) => typeof o.address === 'string' && sameAddress(o.address, address));
    if (f) { if (typeof f.reason !== 'string' || f.reason.trim().length === 0 || f.reason.length > MAX_REASON) refusals.push({ code: 'override-invalid', role, address, detail: `the exposure override for ${address} needs a reason of 1 to ${MAX_REASON} characters` }); continue; }
    const rec = plan.overrides.exposure.find((o) => sameAddress(o.address, address)); const known = new Set((rec?.evidence ?? []).map(evId));
    const added = evs.filter((e) => !known.has(evId(e)));
    if (!rec) refusals.push({ code: 'address-exposed', role, address, detail: `${address} now has recorded signing exposure that this plan did not have when it was prepared (${evs.map((e) => `${e.kind} on ${e.account}@${e.chainId}`).join('; ').slice(0, 300)}): signing is refused unless the user gives a new explicit informed override. State 0 does not prove non-exposure` });
    else if (added.length) refusals.push({ code: 'address-exposed', role, address, detail: `${address} has exposure evidence that was recorded AFTER the earlier override (${added.map((e) => `${e.kind} on ${e.account}@${e.chainId}`).join('; ').slice(0, 300)}): the earlier override does not cover it; a new explicit informed override is required` });
  }
  return refusals;
}
