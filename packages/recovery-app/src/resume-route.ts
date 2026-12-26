// R6b: what a file offered to the opening-screen "resume" flow IS, and where it goes. Read OFFLINE and never trusted: the classification only decides which of the existing, strict importers handles the file and which
// stage the user lands in afterwards; every claim in the file is verified against the chain by the same code as before. A file that is not supported is EXPLAINED (what it is, where it belongs), never just refused.
import { DESCRIPTOR_FORMAT, SESSION_FORMAT, parseDescriptor, parseSession } from '@bunker/recovery-core';
import type { ParsedDescriptor, SessionState } from '@bunker/recovery-core';
import { unfinishedPlans } from '@bunker/recovery-core/plan';
import type { UnfinishedPlan } from '@bunker/recovery-core/plan';
import { parseOperationArtifact } from '@bunker/recovery-core/artifact';
import type { Address, Hex } from 'viem';

/** what an operation file CLAIMS (read offline, never trusted): used to ask only for what is missing; everything is verified against the chain afterwards (moved here from signing.ts in R6b so that routing needs no signing module) */
export interface OperationClaims { account: Address; chainId: number; genesisHash: Hex; entryPoint: Address; factory?: Address; authenticator: Address; signed: boolean; replacement?: Address; additions: Address[]; retirements: Address[]; userOpHash: Hex }
export function peekOperation(text: string): OperationClaims | null {
  try {
    const a = parseOperationArtifact(text);
    return { account: a.binding.account, chainId: a.binding.chainId, genesisHash: a.binding.genesisHash, entryPoint: a.binding.entryPoint, ...(a.binding.factory ? { factory: a.binding.factory } : {}), authenticator: a.plan.authenticator,
      signed: !!a.operation.signature && a.operation.signature !== '0x', ...(a.plan.replacements[0] ? { replacement: a.plan.replacements[0].address } : {}), additions: [...a.plan.additions], retirements: [...a.plan.retirements], userOpHash: a.userOpHash };
  } catch { return null; }
}

export const MAX_FILE_BYTES = 256 * 1024;
const OPERATION_FORMAT = 'bunker-recovery-operation/1', KEYSTORE_FORMAT = 'bunker-recovery-key/1', SUBMISSION_FORMAT = 'bunker-recovery-submission/1';   // the strict parsers of these live elsewhere; only the names are needed here
export type FileKind =
  /** a session file: public evidence (exposure, plans, reservations, claims) of earlier work on one account */
  | { kind: 'session'; record: SessionState; unfinished: UnfinishedPlan[]; bound: boolean }
  /** a saved operation: signed -> submission, unsigned -> review and authorization */
  | { kind: 'operation'; claims: OperationClaims; signed: boolean }
  /** a recovery descriptor: public facts about one account; it only fills in the account fields (everything stays a claim) */
  | { kind: 'descriptor'; descriptor: ParsedDescriptor }
  | { kind: 'unsupported'; format: string | null; title: string; explanation: string };

const WHERE: Record<string, [string, string]> = {
  [KEYSTORE_FORMAT]: ['an encrypted key backup', 'It holds a private key and belongs in the access stage ("Access my recovery key"), not here. Nothing was read from it.'],
  [SUBMISSION_FORMAT]: ['an outer-transaction record of a submission', 'It belongs to the submission of a signed operation (the submit stage, "Another way to submit"). To continue the recovery itself, load the saved operation file or the session file.'],
  'bunker-implementation-trust/1': ['an implementation trust list', 'It is an Advanced setting (Advanced mode). It cannot continue a recovery.'],
  'bunker-expected-addresses/1': ['an expected-address list', 'It is an Advanced setting (Advanced mode). It cannot continue a recovery.'],
  'bunker-recovery-discovery-report/1': ['a discovery report', 'It is informational and is never imported. To continue, load the session file, the operation file or the descriptor.'],
  'bunker-recovery-plan/1': ['a plan file', 'A plan file is not an operation. Load the operation file (bunker-recovery-operation/1) or the session file.'],
};
/** the supported files, in plain words (used by the screen's own explanation) */
export const SUPPORTED_FILES_TEXT = 'a SESSION file (public record of an earlier attempt: exposure evidence and unfinished plans), a saved SIGNED or UNSIGNED recovery operation, or a recovery DESCRIPTOR of the account';

export function classifyFile(text: string): FileKind {
  const t = text.trim();
  if (t === '') return { kind: 'unsupported', format: null, title: 'The file is empty.', explanation: `Choose a file, or paste its text. Supported: ${SUPPORTED_FILES_TEXT}.` };
  if (new TextEncoder().encode(t).length > MAX_FILE_BYTES) return { kind: 'unsupported', format: null, title: 'The file is larger than 256 KiB.', explanation: `None of the supported files (${SUPPORTED_FILES_TEXT}) is that large, so this is probably not one of them. Nothing was read.` };
  let raw: unknown; try { raw = JSON.parse(t); } catch { return { kind: 'unsupported', format: null, title: 'The file is not JSON text.', explanation: `A recovery file is a small JSON text file. Supported: ${SUPPORTED_FILES_TEXT}. If this is a screenshot, a PDF or a wallet export, it cannot be used here.` }; }
  const format = typeof raw === 'object' && raw !== null && !Array.isArray(raw) && typeof (raw as { format?: unknown }).format === 'string' ? (raw as { format: string }).format.slice(0, 80) : null;
  const bad = (why: string): FileKind => ({ kind: 'unsupported', format, title: `This looks like ${format === SESSION_FORMAT ? 'a session file' : format === OPERATION_FORMAT ? 'a recovery operation file' : 'a recovery descriptor'}, but it is not valid.`, explanation: `${why} Nothing from it was used. Export the file again from the page that made it.` });
  if (format === SESSION_FORMAT) {
    try { const s = parseSession(t); return { kind: 'session', record: s, unfinished: unfinishedPlans(s), bound: !!s.genesisHash && !!s.entryPoint }; } catch (e) { return bad((e as Error).message.slice(0, 200) + '.'); }
  }
  if (format === OPERATION_FORMAT) {
    const claims = peekOperation(t); if (!claims) return bad('It did not pass the strict check of the operation format (shape, hashes or fields).');
    return { kind: 'operation', claims, signed: claims.signed };
  }
  if (format === DESCRIPTOR_FORMAT) {
    try { return { kind: 'descriptor', descriptor: parseDescriptor(t) }; } catch (e) { return bad((e as Error).message.slice(0, 200) + '.'); }
  }
  const known = format ? WHERE[format] : undefined;
  if (known) return { kind: 'unsupported', format, title: `This is ${known[0]}.`, explanation: known[1] };
  return { kind: 'unsupported', format, title: format ? `This is not a file this page knows (format "${format}").` : 'This is JSON, but not a recovery file (it has no format field).', explanation: `Supported here: ${SUPPORTED_FILES_TEXT}.` };
}
