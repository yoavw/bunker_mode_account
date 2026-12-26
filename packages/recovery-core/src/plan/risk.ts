// The deterministic risk statement for a replacement/addition authority that has recorded signing exposure, and its presentation form (R4a). Shared by the submission module (prepare.ts) and the
// signing-side resume module (sign/resume.ts): neither may import the other, so the pure statement code lives here. No signing, no I/O.
import type { Address, Hex } from 'viem';
import { exposureByAddress } from '../session.ts';
import type { ExposureEvidence } from '../session.ts';
import type { SessionRef } from './reserve.ts';

/** the exact statement the user must confirm for the CURRENT exposure evidence of one authority (a stale or generic text is not accepted) */
export function riskStatement(address: Address, evidence: readonly Pick<ExposureEvidence, 'kind' | 'account' | 'chainId'>[]): string {
  const k = [...new Set(evidence.map((e) => `${e.kind} on ${e.account.toLowerCase()}@${e.chainId}`))].sort().join('; ');
  return `I confirm that ${address.toLowerCase()} has recorded signing exposure (${k}), that state 0 does not prove it is unexposed, and that I still choose to authorize it`;
}
export interface RiskConfirmation { address: string; statement: string }
/** a plain-language description of one kind of recorded exposure evidence (the machine kind stays in `kind`) */
const EVIDENCE_PLAIN: Record<string, string> = {
  signed: 'a signature by this key over an operation was seen or imported',
  uncertain: 'a signing request for this key was started and its outcome is unknown, so a signature may exist',
  'declined-by-provider': 'a signing request for this key was reported as declined by the provider (not proof that no signature exists)',
  'exported-for-external-signing': 'an operation for this key was exported for external signing, so a signature may exist outside this application',
  'recoverable-unknown-provenance': 'a signature recoverable to this key was imported, with no proof that its holder made it',
  'alternative-digest': 'a signature was imported that only recovers to this key under another reading of the signed data',
};
export interface RiskEvidenceItem { kind: string; plain: string; account: Address; chainId: number; planHash: Hex; source: string }
/**
 * The user-facing form of a risk (R4a): a SHORT plain-language summary for the main warning, the full address and the detailed evidence for an expandable section, and the deterministic BINDING string
 * (`riskStatement`, semantics unchanged) that a confirmation must carry. The summary is not the confirmation: confirming means passing `binding` back, bound to the CURRENT evidence.
 */
export interface StructuredRisk { summary: string; replacementAddress: Address; evidence: RiskEvidenceItem[]; binding: string }
export function structuredRisk(address: Address, evidence: readonly ExposureEvidence[]): StructuredRisk {
  const items = [...new Map(evidence.map((e) => [`${e.kind}|${e.account.toLowerCase()}|${e.chainId}|${e.planHash.toLowerCase()}|${e.source}`, e])).values()]
    .map((e): RiskEvidenceItem => ({ kind: e.kind, plain: EVIDENCE_PLAIN[e.kind] ?? 'exposure evidence of a kind this version does not describe', account: e.account, chainId: e.chainId, planHash: e.planHash, source: e.source }))
    .sort((a, b) => (`${a.kind}|${a.account}|${a.chainId}|${a.planHash}|${a.source}` < `${b.kind}|${b.account}|${b.chainId}|${b.planHash}|${b.source}` ? -1 : 1));
  return { summary: 'This replacement key may already have been exposed. Authorizing it could weaken the protection Bunker gives this account. Choosing another fresh address is preferable.', replacementAddress: address, evidence: items, binding: riskStatement(address, evidence) };
}
export interface Risk { address: Address; role: 'replacement' | 'addition'; evidence: ExposureEvidence[]; /** the deterministic binding string a confirmation must equal (unchanged) */ statement: string; /** the same risk in presentation form: short summary, full address, detailed evidence, binding */ presentation: StructuredRisk }
export function risksOf(op: { replacement: Address; additions: readonly Address[] }, session: SessionRef): Risk[] {
  const ev = exposureByAddress(session.state); const out: Risk[] = [];
  for (const [role, address] of [['replacement', op.replacement], ...op.additions.map((x) => ['addition', x] as const)] as const) {
    const e = ev.get(address.toLowerCase()) ?? []; if (e.length) out.push({ address, role, evidence: e, statement: riskStatement(address, e), presentation: structuredRisk(address, e) });
  }
  return out;
}

