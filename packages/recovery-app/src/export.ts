// Step 6: PUBLIC exports built from what was verified: a recovery descriptor (strict format, public data only) and a plain-text summary.
import { DESCRIPTOR_FORMAT, parseDescriptor, parsePath, sameAddress } from '@bunker/recovery-core';
import type { DescriptorAuthority, DiscoveryResult, RecoveryDescriptor } from '@bunker/recovery-core';
import type { AppState, VerifiedAccount } from './state.ts';
import { chainLabel, stateWord } from './format.ts';
import { labelsFor } from './discover.ts';
import { buildSecurityView, canonicalityWords } from './explain.ts';
import { workingSession } from './evidence.ts';

export const APP_NAME = 'bunker-recovery-app', APP_VERSION = '0.0.1';

/** a descriptor containing ONLY public, observed data. `derived` records require a path that agrees with the descriptor-level family/index and chain; anything else is `external`. */
export function buildDescriptor(v: VerifiedAccount, d: DiscoveryResult, s: Pick<AppState, 'descriptor' | 'expectedList' | 'access'>, now: Date = new Date()): RecoveryDescriptor {
  const authorities: DescriptorAuthority[] = [];
  const chainNum = Number(v.chainId);
  for (const a of d.authorities) {
    if (a.state !== 1 && a.state !== 2) continue;                       // only addresses the account actually knows about
    const own = labelsFor(a.address, s).paths.map((p) => ({ p, der: parsePath(p) })).find((x) => x.der && x.der.chainId === chainNum && (v.family === undefined || x.der.family === v.family) && (v.index === undefined || x.der.index === v.index));
    if (own?.der) authorities.push({ address: a.address, kind: 'derived', role: own.der.role === 0 ? 'emergency' : 'rotating', path: own.p, derivation: own.der });
    else authorities.push({ address: a.address, kind: 'external' });
  }
  const derivations = authorities.filter((a) => a.kind === 'derived') as Extract<DescriptorAuthority, { kind: 'derived' }>[];
  const fam = v.family ?? derivations[0]?.derivation.family, idx = v.index ?? derivations[0]?.derivation.index;
  const useDerivation = derivations.length > 0 && fam !== undefined && idx !== undefined && derivations.every((a) => a.derivation.family === fam && a.derivation.index === idx);
  const claimedImpl = v.implementation.implementation;
  const out: RecoveryDescriptor = {
    format: DESCRIPTOR_FORMAT, createdAt: now.toISOString().replace(/\.\d+Z$/, 'Z'),
    origin: { tool: APP_NAME, version: APP_VERSION, note: `exported after a read-only check at block ${v.pin.number}; discovery was ${d.completeness}` },
    chain: { chainId: chainNum, ...(v.genesis ? { genesisHash: v.genesis } : {}) },
    entryPoint: v.entryPoint, ...(v.factory ? { factory: v.factory } : {}), account: v.account,
    ...(claimedImpl && v.implementation.evaluation ? { implementation: { address: claimedImpl, codeHash: v.implementation.evaluation.codeHashRaw } } : claimedImpl ? { implementation: { address: claimedImpl } } : {}),
    ...(useDerivation ? { derivation: { spec: 2 as const, family: fam!, index: idx! } } : {}),
    // the parser's `derivation` object is derived from `path`; it is not part of the file format
    authorities: authorities.map((a): DescriptorAuthority => (a.kind !== 'derived' ? a : useDerivation ? ({ address: a.address, kind: 'derived', role: a.role, path: a.path } as DescriptorAuthority) : { address: a.address, kind: 'external' })),
    hints: { observedAtBlock: Number(v.pin.number), complete: false },
  };
  // a counterfactual recipe that was imported AND recomputed offline to this account may be carried over: it is public and self-verifying
  const cf = s.descriptor;
  if (cf && cf.counterfactual === 'match' && cf.descriptor.counterfactual && sameAddress(cf.descriptor.account, v.account) && out.factory && out.implementation?.address && cf.descriptor.implementation?.address && sameAddress(cf.descriptor.implementation.address, out.implementation.address)) out.counterfactual = cf.descriptor.counterfactual;
  // self-check: the file we are about to offer must pass our own strict parser (the same one other users will run)
  parseDescriptor(JSON.stringify(out));
  return out;
}

export function buildSummaryText(v: VerifiedAccount, d: DiscoveryResult, s: AppState, now: Date = new Date()): string {
  const ws = workingSession(s);
  const view = buildSecurityView(d, s.access, v, new Map(), ws);
  const L: string[] = [];
  L.push('Bunker Mode recovery check', `Created: ${now.toISOString()}`, `Tool: ${APP_NAME} ${APP_VERSION} (this summary was made by a read-only check: nothing was signed or sent)`, '');
  L.push(`Account: ${v.account}`, `Chain: ${chainLabel(v.chainId)} (expected value came from: ${v.chainIdSource})`, `EntryPoint: ${v.entryPoint}`, `Factory: ${v.factory ?? '(not given)'}`);
  L.push(`Node: ${v.endpointLabel}${v.secondaryLabel ? `; cross-check node: ${v.secondaryLabel}` : ''}`, `Pinned block: ${v.pin.number} (${v.pin.hash})`, '');
  L.push(`Verification verdict: ${v.verdict}`, `Implementation: ${v.implementation.classification}${v.implementation.implementation ? ` at ${v.implementation.implementation}` : ''}`);
  for (const r of v.implementation.reasons) L.push(`  - ${r}`);
  for (const c of [...v.identity.checks, ...v.descriptorChecks, ...v.localChecks]) L.push(`  [${c.status}] ${c.id}: ${c.detail}`);
  L.push('', `Discovery: ${d.completeness.toUpperCase()}`, d.statement, 'Unknown authorities possible: ALWAYS (a log scan cannot show that none exist)', `Pinned block canonicality: ${d.canonicality} (${d.usableForDecisions ? 'point-in-time check, not finality' : 'NOT usable for decisions'}). ${canonicalityWords(d)}`, `Covered log ranges: ${d.coveredRanges.map((r) => `${r.from}-${r.to}`).join(', ') || '(none)'}`);
  if (d.failedRanges.length) L.push(`Failed log ranges: ${d.failedRanges.map((r) => `${r.from}-${r.to}`).join(', ')}`);
  L.push(`Observed gaps: ${d.observedGaps.failedRanges.length} failed range(s), ${d.observedGaps.uncoveredRanges.length} uncovered range(s), ${d.observedGaps.rpcDisagreements.length} node disagreement(s)`);
  L.push('', view.headline);
  for (const r of d.authorities) L.push(`  ${r.address}  ${stateWord(r.state)}${r.contradiction ? `  (!) ${r.contradiction}` : ''}`);
  L.push('', 'Unknown / not established:');
  for (const u of view.unknowns) L.push(`  - ${u}`);
  const exposed = view.active.concat(view.retired, view.other).filter((r) => r.exposure?.level);
  if (exposed.length) { L.push('', 'Recorded exposure (this session and imported files only; never complete):'); for (const r of exposed) L.push(`  ${r.address}: ${r.exposure!.statement}`); }
  if (view.artifacts) { L.push('', 'Imported session files (never trusted):'); for (const o of view.artifacts.outcomes) L.push(`  - ${o.source}: ${o.applied ? 'matches this chain identity; retirement statements are claims only' : `foreign (${o.mismatches.join(', ')}); not applied`}`); }
  L.push('', 'Conditions (this result depends on all of them, also when no gap was observed):');
  for (const a of d.conditions) L.push(`  - ${a.text}`);
  L.push('', 'Limitations:', ...view.limitations.map((x) => `  - ${x}`));
  return L.join('\n') + '\n';
}

/** machine-readable report of the discovery, with the SAME conservative fields as the core result (bigint written as decimal strings). Informational: never imported by any tool. */
export const DISCOVERY_REPORT_FORMAT = 'bunker-recovery-discovery-report/1';
export function buildDiscoveryReport(v: VerifiedAccount, d: DiscoveryResult, now: Date = new Date()): string {
  const rng = (r: { from: bigint; to: bigint }) => ({ from: r.from.toString(), to: r.to.toString() });
  return JSON.stringify({
    format: DISCOVERY_REPORT_FORMAT, tool: `${APP_NAME} ${APP_VERSION}`, createdAt: now.toISOString(),
    account: v.account, chainId: v.chainId.toString(), pinnedBlock: { number: d.pinnedBlock.number.toString(), hash: d.pinnedBlock.hash, requested: d.pinnedBlock.requested },
    canonicality: d.canonicality, canonicalityDetail: d.canonicalityDetail, usableForDecisions: d.usableForDecisions,
    unknownAuthoritiesPossible: d.unknownAuthoritiesPossible, completeness: d.completeness,
    observedGaps: { failedRanges: d.observedGaps.failedRanges.map((r) => ({ ...rng(r), error: r.error, purpose: r.purpose })), uncoveredRanges: d.observedGaps.uncoveredRanges.map(rng), rpcDisagreements: d.observedGaps.rpcDisagreements },
    conditions: d.conditions, incompleteReasons: d.incompleteReasons, statement: d.statement,
    authorities: d.authorities.map((a) => ({ address: a.address, state: a.state, inLogs: a.inLogs, ...(a.contradiction ? { contradiction: a.contradiction } : {}) })),
  }, null, 2) + '\n';
}
