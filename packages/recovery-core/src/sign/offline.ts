// OFFLINE / external signing (R0 section 6D, R2_SPEC section 8): export the UNSIGNED package after the intent is recorded, import the signature later. The application cannot know whether
// the user signed elsewhere, so exporting records the intent AND an `exported-for-external-signing` exposure record for the authenticator: after an export the authenticator is
// possibly exposed whatever happens next. Importing validates cryptographically (artifact/operation.ts) and records exposure evidence for every signature that recovers.
import { buildOperationArtifact, EVIDENCE_KIND, importOperationArtifact, inspectSignature, serializeOperationArtifact } from '../artifact/operation.ts';
import type { ImportResult, OperationArtifact, SubmissionChecker } from '../artifact/operation.ts';
import { recordExportForSigning, recordIntent, recordOf, recordOutcome } from '../plan/reserve.ts';
import type { SessionRef } from '../plan/reserve.ts';
import type { Plan } from '../plan/types.ts';
import { verifyPlanStatic } from '../plan/verify.ts';
import { recordExposure } from '../session.ts';
import type { ChainBinding } from '../session.ts';
import { gatePlan } from './flow.ts';
import type { SelectedAuthority, SignPlanOptions, SignPlanResult } from './flow.ts';
import type { Hex } from 'viem';

export type ExportResult = { status: 'exported'; artifact: OperationArtifact; json: string; userOpHash: Hex } | Extract<SignPlanResult, { status: 'refused' }>;
export async function exportForExternalSigning(plan: Plan, authority: SelectedAuthority, session: SessionRef, o: SignPlanOptions & { createdAt?: string }): Promise<ExportResult> {
  const g = await gatePlan(plan, authority, session, o, { allowEarlierAttempt: true }); if ('status' in g) return g;
  const it = recordIntent(session, plan); if (!it.ok) return { status: 'refused', stage: 'conflict', code: 'session-conflict', detail: it.conflicts.map((c) => c.detail).join('; ').slice(0, 400) };
  recordExportForSigning(session, plan, `unsigned-package:${plan.planHash.slice(0, 14)}`);
  const artifact = buildOperationArtifact(plan, { ...(o.createdAt ? { createdAt: o.createdAt } : {}) });
  return { status: 'exported', artifact, json: serializeOperationArtifact(artifact), userOpHash: g.userOpHash };
}

/** a bare 65-byte signature produced elsewhere for a known plan: verified against the RECOMPUTED hash and the authenticator; recorded in the session either way */
export async function attachSignature(plan: Plan, signature: string, session: SessionRef, source: string): Promise<{ status: 'signed'; signedOperation: OperationArtifact; signature: Hex } | { status: 'invalid'; problem: string; exposureRecorded: boolean }> {
  const v = verifyPlanStatic(plan); if (!v.ok || !v.userOpHash) return { status: 'invalid', problem: 'plan-inconsistent', exposureRecorded: false };
  if (!recordOf(session.state, plan)) recordIntent(session, plan);
  const ins = await inspectSignature(signature, v.userOpHash, plan.authenticator.address);
  for (const ev of ins.evidence) session.state = recordExposure(session.state, { address: ev.address, account: plan.binding.account, chainId: plan.binding.chainId, planHash: plan.userOpHash, kind: EVIDENCE_KIND[ev.class], source: `external-signature:${source}`.slice(0, 200) });
  if (ins.valid && ins.normalized) { recordOutcome(session, plan, 'signed'); return { status: 'signed', signature: ins.normalized, signedOperation: buildOperationArtifact(plan, { signature: ins.normalized }) }; }
  recordOutcome(session, plan, 'uncertain', `external signature rejected: ${ins.problem ?? 'invalid'}`);
  return { status: 'invalid', problem: ins.problem ?? 'invalid', exposureRecorded: ins.evidence.length > 0 };
}

/** a signed (or unsigned) operation artifact produced elsewhere: the full importer; the result's session replaces the running session */
export async function importSignedOperation(session: SessionRef, input: string | Uint8Array | OperationArtifact, o: { context: ChainBinding; source: string; time?: string; checker?: SubmissionChecker }): Promise<ImportResult> {
  const r = await importOperationArtifact(input, { session: session.state, context: o.context, source: o.source, ...(o.time ? { time: o.time } : {}), ...(o.checker ? { checker: o.checker } : {}) });
  session.state = r.session; return r;
}
