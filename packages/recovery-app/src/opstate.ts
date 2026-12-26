// R5b: ONE unambiguous statement of where the operation stands: prepared / signed / submitted / included / executed (never "signed" before a signature exists, never "executed" before the chain says so).
// Pure reading of the page's own state (plan, signed operations, submission log, completion result); decides nothing.
import { P } from './plan-state.ts';
import { selectedSubject } from './submission.ts';

export type OpPhase = 'none' | 'prepared' | 'signed' | 'submitted' | 'uncertain' | 'included' | 'executed' | 'incomplete';
export interface OpState { phase: OpPhase; label: string; detail: string }

export function operationState(): OpState {
  const s = selectedSubject();
  if (s) {
    const c = s.completion;
    if (c?.status === 'incomplete') return { phase: 'incomplete', label: 'Executed, but the recovery is INCOMPLETE', detail: 'The operation ran but not everything intended took effect. See the confirmation stage for the next action.' };
    if (c?.executionObservedAndKeyStatesVerified) return { phase: 'executed', label: 'Executed and verified on-chain', detail: 'Execution was observed and the intended key states were verified by this page.' };
    if (s.status?.inclusion.found) return { phase: 'included', label: 'Included in a block', detail: 'The operation was found in a block. It is verified in the confirmation stage; inclusion alone is not the result.' };
    const uncertain = s.bundlerLog.some((e) => e.result.state === 'uncertain') || s.directLog.some((e) => e.result.state === 'unknown') || s.extLog.some((e) => e.result.state === 'ambiguous') || s.extRecon?.state === 'ambiguous';
    if (uncertain) return { phase: 'uncertain', label: 'Submitted, outcome uncertain', detail: 'The operation may or may not have reached the network. Save the signed operation and send the identical operation again.' };
    if (s.bundlerLog.some((e) => e.result.state === 'accepted') || s.directLog.some((e) => e.result.state === 'accepted') || s.extLog.some((e) => e.result.state === 'submitted')) return { phase: 'submitted', label: 'Submitted, not yet executed', detail: 'It was accepted for processing. That is not execution: wait for inclusion, then verify.' };
    return { phase: 'signed', label: 'Signed, not yet submitted', detail: 'A valid signature exists. Nothing has been sent to any network yet.' };
  }
  if (P.current) return { phase: 'prepared', label: 'Prepared, not signed', detail: 'The operation is prepared and checked. It has not been signed and nothing has been sent.' };
  return { phase: 'none', label: 'No operation prepared yet', detail: 'Nothing has been prepared, signed or sent.' };
}
