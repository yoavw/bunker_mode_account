// Session evidence of the running page (R0 section 9, stateless): built on demand from what is in memory (the verified account, the discovery, imported artifacts).
// Nothing here is persisted. Imported artifacts are never authoritative: their retirement statements are CLAIMS, artifacts bound to another chain identity are
// FOREIGN evidence, and exposure evidence from any of them only ever ADDS.
import { importSession, isStateUnavailableMessage, newSession, observeFromDiscovery, parseSession, recordObservedRetired, revalidateClaims, ParseError, SnapshotRetry, withSnapshot } from '@bunker/recovery-core';
import type { RevalidationReport, SessionState } from '@bunker/recovery-core';
import { state } from './state.ts';
import type { AppState } from './state.ts';

export interface ImportOutcome { source: string; applied: boolean; mismatches: string[] }
export interface WorkingSession { evidence: SessionState; outcomes: ImportOutcome[] }

/** the session of the verified account: imported artifacts folded in, plus this page's own observations. null until an account was verified with an observed genesis hash. */
export function workingSession(st: Pick<AppState, 'verified' | 'imported' | 'observed' | 'discovery'> = state): WorkingSession | null {
  const v = st.verified; if (!v?.observedGenesis || v.chainId > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  let s = newSession(v.account, Number(v.chainId), { genesisHash: v.observedGenesis, entryPoint: v.entryPoint, ...(v.factory ? { factory: v.factory } : {}) });
  const outcomes: ImportOutcome[] = [];
  for (const a of st.imported) { const { session: next, applied, mismatches } = importSession(s, a.artifact, { source: a.source, time: a.time }); s = next; outcomes.push({ source: a.source, applied, mismatches }); }
  for (const o of st.observed) s = recordObservedRetired(s, o.address, { block: o.block, blockHash: o.blockHash });
  const d = st.discovery; if (d && d.usableForDecisions && d.account.toLowerCase() === v.account.toLowerCase()) s = observeFromDiscovery(s, d);
  return { evidence: s, outcomes };
}
/** strict parse of a session file; kept in memory only */
export function addImportedSession(text: string, source: string, now: Date = new Date()): void {
  const artifact = parseSession(text);   // throws ParseError on anything unexpected
  state.imported = [...state.imported.filter((x) => x.source !== source), { source: source.slice(0, 80), time: now.toISOString(), artifact }];
}
/** re-reads every claimed retirement at the pinned block of the verification; promotes only what the chain confirms */
export async function checkClaims(): Promise<RevalidationReport> {
  const v = state.verified, w = workingSession(); if (!v || !w) throw new ParseError('no-session', 'check the account first');
  // R4b: a fresh snapshot; a state-unavailable answer discards it and retries on a newer block
  const { session, report } = (await withSnapshot(v.reader, async (snap) => {
    const r = await revalidateClaims(v.reader, w.evidence, snap.number);
    const bad = r.report.unreadable.find((u) => u.status === 'unreadable' && isStateUnavailableMessage(u.error)); if (bad && bad.status === 'unreadable') throw new SnapshotRetry('state unavailable', bad.error);
    return r;
  })).value;
  const known = new Set(state.observed.map((o) => o.address.toLowerCase()));
  for (const o of session.observedRetired) if (!known.has(o.address.toLowerCase())) state.observed = [...state.observed, o];
  return report;
}
