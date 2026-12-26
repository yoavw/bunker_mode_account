// R3 completion verification: independent of the bundler and of the RPC's claims where it matters. READ-ONLY (no signature, no submission). It establishes, from the chain:
//   1. the operation was INCLUDED: a UserOperationEvent for its userOpHash at the canonical EntryPoint, in a transaction addressed to that EntryPoint whose calldata carries exactly this signed operation;
//   2. the OUTER transaction's receipt status (a reverted outer transaction executed nothing);
//   3. the UserOperation OUTCOME: success flag of the event, and the revert reason event if the execution reverted AFTER validation;
//   4. key states at a fresh canonical block: authenticator permanently retired (state 2; the contract never reactivates a retired key), the mandatory replacement active, every intended addition/retirement done;
//   5. remaining KNOWN active authorities (from the discovery result given by the caller) and the discovery limitations: exclusive control is NEVER claimed;
//   6. confirmation depth, and (separately) the finality the node reports through its finalized/safe tags - reported, never assumed, and a depth is never called finality.
// R4a: chain id / genesis / EntryPoint runtime are re-verified with the shared verifier; ALL packed fields and the receipt/event are compared; the PRESENT key states are asserted only under a RECOGNIZED current
// implementation (historical inclusion is reported separately); every state read is at one pinned head and the canonicality of head, inclusion block and receipt is re-checked AFTER the last read.
// An execution revert after validation is INCOMPLETE even though the authenticator rotated: the continuation INPUT (a plan to be built, reviewed and signed by the user through a still-active authority) is
// provided, never signed or submitted automatically.
import { decodeEventLog, decodeFunctionData, getAddress, parseAbi } from 'viem';
import type { Address, Hex } from 'viem';
import { entryPointAbi } from '../abi.ts';
import { classifyExecution, continuationInput } from '../plan/classify.ts';
import type { ExecutionClassification } from '../plan/classify.ts';
import { readKeyStates } from '../plan/eligibility.ts';
import { toPacked } from '../plan/operation.ts';
import type { ChainReader, LogEntry, TxReceipt } from '../rpc.ts';
import { sameAddress } from '../hex.ts';
import { RecoveryError } from '../errors.ts';
import { verifyChainIdentity } from '../chainIdentity.ts';
import { classifyImplementation } from '../implementation.ts';
import type { SignedOperation } from './prepare.ts';

const evAbi = parseAbi(['event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)', 'event UserOperationRevertReason(bytes32 indexed userOpHash, address indexed sender, uint256 nonce, bytes revertReason)']);
const TOPIC_UOE: Hex = '0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f';   // keccak256("UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)")

/** `implementation-unknown-or-changed` (R4b): the operation WAS included, but the account runs an unrecognized/changed implementation now, so the PRESENT authorization state is not asserted (history is reported separately) */
export type CompletionStatus = 'complete' | 'complete-awaiting-confirmations' | 'incomplete' | 'not-included' | 'inconsistent' | 'unresolved' | 'implementation-unknown-or-changed';
export interface DiscoveryLimits { completeness: 'incomplete' | 'conditional'; canonicality?: string; conditions?: readonly string[]; incompleteReasons?: readonly string[] }
export interface CompletionInput {
  reader: ChainReader; op: SignedOperation;
  /** where to look: the outer transaction (direct submission, or a bundler's report: a HINT, verified) and the first block to scan (default: the operation's pinned block) */
  hints?: { txHash?: Hex; fromBlock?: bigint };
  /** the authorities the discovery enumerated (their CURRENT states are read) and its limitations */
  knownAuthorities?: readonly Address[]; discovery?: DiscoveryLimits;
  /** confirmation depth required for `confirmationDepth.satisfied` (default 12). A depth is NOT finality: the node's finalized/safe tags are reported separately in `protocolFinality`. */
  requiredConfirmations?: number;
  scanChunk?: bigint; maxScanBlocks?: bigint;
}
export interface InclusionFacts {
  transactionHash: Hex; blockNumber: bigint; blockHash: Hex;
  /** at the END of the verification (after every state read) the inclusion block still had this hash and the receipt was unchanged */
  blockStillCanonical: boolean;
  outer: { status: 'success' | 'reverted'; from: Address; to: Address | null };
  /** the transaction's calldata is handleOps carrying exactly this signed operation (EVERY packed field, incl. initCode and paymasterAndData; alone or with others) */
  carriesOperation: boolean; opsInBundle: number;
  /** the receipt's event/log agrees with the operation (sender, nonce, paymaster, hash topic) and with the receipt/transaction (block hash, transaction hash) */
  eventConsistent: boolean;
  execution: { success: boolean; actualGasCost: bigint; actualGasUsed: bigint; revertReason?: Hex };
}
/** the node's own finality tags, compared with the inclusion block: reported, never assumed, never derived from a confirmation count */
export interface TagFinality { available: boolean; blockNumber?: bigint; /** the inclusion block is at or below the tagged block AND still canonical (undefined: not established) */ inclusionAtOrBelow?: boolean }
export interface ProtocolFinality { finalized: TagFinality; safe: TagFinality; note: string }
export interface PresentState {
  /** true only when the account runs a RECOGNIZED implementation at the pinned head: only then are the key-state readings below asserted as the PRESENT authorization state */
  asserted: boolean;
  implementation: { classification: string; address: string | null; block: bigint };
  /** the implementation address at the inclusion block (undefined: not readable, e.g. pruned state) and whether it differs from the present one */
  implementationAtInclusion?: { address: string | null; classification: string }; changedSinceInclusion?: boolean;
  reason: string;
}
export interface CompletionResult {
  status: CompletionStatus; head: { number: bigint; hash: Hex }; inclusion?: InclusionFacts;
  /** (a) HISTORICAL execution observed (inclusion, outer receipt, event success, calldata carries this operation) AND the intended key states hold at the pinned head under a recognized current implementation, in one consistent canonical snapshot. Not finality; not exclusive control. */
  executionObservedAndKeyStatesVerified: boolean;
  /** (b) confirmation depth: a threshold of blocks on top of the inclusion block, nothing more */
  confirmationDepth: { required: number; reached: bigint | undefined; satisfied: boolean };
  /** (c) what the node reports through its finalized/safe tags */
  protocolFinality: ProtocolFinality;
  /** the present authorization state is asserted only under a recognized current implementation */
  presentState: PresentState;
  /** problems that stop the observations from forming ONE consistent canonical snapshot (reorganization, chain/EntryPoint identity, event/receipt disagreement) */
  snapshotProblems: string[];
  /** @deprecated use confirmationDepth.reached */ confirmations?: bigint; /** @deprecated use confirmationDepth.required */ requiredConfirmations: number;
  classification: ExecutionClassification;
  authenticatorRetired: boolean; replacementActive: boolean; intendedChangesDone: boolean;
  /** known (discovered) authorities that are ACTIVE now, beyond the plan's own replacement and additions */
  otherKnownActive: Address[]; knownAuthoritiesUnreadable: Address[];
  limitations: string[]; /** always false */ exclusiveControlClaimed: false; statement: string;
  continuation?: { kind: 'incomplete-execution'; authenticators: Address[]; input: ReturnType<typeof continuationInput>; /** always false: the continuation is built, reviewed and signed by the user */ autoSigned: false; note: string };
  notes: string[];
}

export async function findInclusion(reader: ChainReader, op: SignedOperation, head: bigint, o: { hints?: CompletionInput['hints']; scanChunk?: bigint; maxScanBlocks?: bigint } = {}): Promise<{ log: LogEntry | null; scanned: { from: bigint; to: bigint } | null; complete: boolean; note?: string }> {
  const ep = op.binding.entryPoint;
  if (o.hints?.txHash) {
    const rc = await reader.getTransactionReceipt(o.hints.txHash);
    const log = rc?.logs.find((l) => sameAddress(l.address, ep) && l.topics[0]?.toLowerCase() === TOPIC_UOE && l.topics[1]?.toLowerCase() === op.userOpHash.toLowerCase());
    if (log) return { log, scanned: null, complete: true };
  }
  const chunk = o.scanChunk ?? 2000n; const maxBlocks = o.maxScanBlocks ?? 200_000n;
  const from = o.hints?.fromBlock ?? op.pinnedBlock; let lo = from; let scanned = 0n;
  while (lo <= head && scanned < maxBlocks) {
    const hi = lo + chunk - 1n > head ? head : lo + chunk - 1n;
    const logs = await reader.getLogs({ address: ep, topics: [TOPIC_UOE, op.userOpHash], fromBlock: lo, toBlock: hi });
    const l = logs.find((x) => !x.removed && x.topics[1]?.toLowerCase() === op.userOpHash.toLowerCase());
    if (l) return { log: l, scanned: { from, to: hi }, complete: true };
    scanned += hi - lo + 1n; lo = hi + 1n;
  }
  return { log: null, scanned: { from, to: lo - 1n }, complete: lo > head, ...(lo > head ? {} : { note: `the log scan stopped after ${scanned} blocks (limit): the operation may be included later than the scanned range` }) };
}

const lc = (x: string): string => x.toLowerCase();
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
type PackedOp = { sender: Address; nonce: bigint; initCode: Hex; callData: Hex; accountGasLimits: Hex; preVerificationGas: bigint; gasFees: Hex; paymasterAndData: Hex; signature: Hex };
/** EVERY field of the PackedUserOperation carried in the calldata equals the signed operation's (initCode and paymasterAndData included) */
export function packedEquals(x: PackedOp, mine: PackedOp): boolean {
  return sameAddress(x.sender, mine.sender) && x.nonce === mine.nonce && lc(x.initCode) === lc(mine.initCode) && lc(x.callData) === lc(mine.callData) && lc(x.accountGasLimits) === lc(mine.accountGasLimits)
    && x.preVerificationGas === mine.preVerificationGas && lc(x.gasFees) === lc(mine.gasFees) && lc(x.paymasterAndData) === lc(mine.paymasterAndData) && lc(x.signature) === lc(mine.signature);
}
const errText = (e: unknown): string => (e instanceof Error ? e.message.slice(0, 120) : 'error');

export async function verifyCompletion(i: CompletionInput): Promise<CompletionResult> {
  const { reader, op } = i; const required = i.requiredConfirmations ?? 12; const notes: string[] = []; const limitations: string[] = []; const snapshotProblems: string[] = []; const unreadable: string[] = [];
  const unavailable: TagFinality = { available: false };
  const emptyClass = (block: bigint, why: string): ExecutionClassification => ({ block, status: 'unreadable', rotation: 'unreadable', additional: 'unreadable', authorities: [], remainingAdditions: [], remainingRetirements: [], uncertainties: [why], statement: why });
  const finish = (r: Omit<CompletionResult, 'statement' | 'exclusiveControlClaimed' | 'limitations' | 'notes' | 'snapshotProblems' | 'requiredConfirmations' | 'confirmations'> & { statement?: string }): CompletionResult => {
    const out: CompletionResult = { ...r, requiredConfirmations: required, ...(r.confirmationDepth.reached !== undefined ? { confirmations: r.confirmationDepth.reached } : {}),
      snapshotProblems, limitations, notes, exclusiveControlClaimed: false, statement: r.statement ?? '' };
    return out;
  };
  // 0. one pinned head: every state read below is made AT this block number, and its hash is re-read at the very end
  let hb; try { hb = await reader.getBlock('latest'); } catch (e) { throw new RecoveryError('head-unreadable', `the latest block could not be read (${errText(e)}): nothing can be concluded`); }
  let head = { number: hb.number, hash: hb.hash };
  const noPresent = (why: string, impl = 'unknown'): PresentState => ({ asserted: false, implementation: { classification: impl, address: null, block: head.number }, reason: why });
  const noFinality: ProtocolFinality = { finalized: unavailable, safe: unavailable, note: 'not evaluated' };
  // 1. chain id, genesis hash and the canonical EntryPoint RUNTIME identity, by the same verifier the planner and the submission use (a different RPC / chain must never be read as this account's history)
  let identityOk = true;
  try {
    const idr = await verifyChainIdentity(reader, { expectedChainId: op.binding.chainId, genesisHash: op.binding.genesisHash, entryPoint: op.binding.entryPoint, block: head.number });
    for (const c of idr.checks) { if (c.id === 'chain-id' || c.id === 'genesis-hash' || c.id === 'entrypoint-code') { if (c.status !== 'pass') { identityOk = false; snapshotProblems.push(`chain identity (${c.id}): ${c.detail}`); } } }
  } catch (e) { identityOk = false; snapshotProblems.push(`chain identity could not be verified (${errText(e)})`); }
  if (!identityOk) {
    return finish({ status: 'inconsistent', head, executionObservedAndKeyStatesVerified: false, confirmationDepth: { required, reached: undefined, satisfied: false }, protocolFinality: noFinality, presentState: noPresent('the chain identity could not be verified'),
      classification: emptyClass(head.number, 'not evaluated: the chain identity (chain id, genesis, EntryPoint runtime) does not match the operation\'s binding'), authenticatorRetired: false, replacementActive: false, intendedChangesDone: false, otherKnownActive: [], knownAuthoritiesUnreadable: [],
      statement: 'The RPC does not present the chain, genesis or EntryPoint this operation is bound to (another chain or endpoint?): nothing was read from it and nothing is concluded. This does NOT claim that the account is secured or that you have exclusive control.' });
  }
  const inc = await findInclusion(reader, op, head.number, { ...(i.hints ? { hints: i.hints } : {}), ...(i.scanChunk ? { scanChunk: i.scanChunk } : {}), ...(i.maxScanBlocks ? { maxScanBlocks: i.maxScanBlocks } : {}) });
  if (inc.note) limitations.push(inc.note);
  // R4b: the event scan can take long; the STATE reads below must not use a head that is now far behind (a node that keeps only recent state would refuse them): take a fresh head, scan the blocks that
  // arrived meanwhile when nothing was found yet, and verify the state at the new head
  { let nh = head; try { const x = await reader.getBlock('latest'); if (x.number > head.number) nh = { number: x.number, hash: x.hash }; } catch { /* keep the earlier head */ }
    if (nh.number > head.number) {
      if (!inc.log) { const more = await findInclusion(reader, op, nh.number, { hints: { fromBlock: head.number + 1n, ...(i.hints?.txHash ? { txHash: i.hints.txHash } : {}) }, ...(i.scanChunk ? { scanChunk: i.scanChunk } : {}) }); if (more.log) Object.assign(inc, more); else if (more.note) limitations.push(more.note); }
      head = nh; } }
  let inclusion: InclusionFacts | undefined; let receipt: TxReceipt | null = null; let eventLogIndex = -1;
  if (inc.log) {
    const ev = decodeEventLog({ abi: evAbi, data: inc.log.data, topics: inc.log.topics as [Hex, ...Hex[]] });
    receipt = await reader.getTransactionReceipt(inc.log.transactionHash);
    const tx = await reader.getTransaction(inc.log.transactionHash);
    let carries = false; let opsInBundle = 0;
    if (tx && tx.to && sameAddress(tx.to, op.binding.entryPoint)) {
      try {
        const d = decodeFunctionData({ abi: entryPointAbi, data: tx.input }); if (d.functionName === 'handleOps') {
          const ops = (d.args as readonly [readonly PackedOp[], Address])[0]; opsInBundle = ops.length;
          const mine = toPacked(op.operation, op.signature);
          carries = ops.some((x) => packedEquals(x, mine));
        }
      } catch { carries = false; }
    } else if (tx) notes.push('the including transaction is not addressed to the EntryPoint directly (a wrapper or an unusual path): the operation is NOT shown to be carried by a plain handleOps');
    let revertReason: Hex | undefined;
    for (const l of receipt?.logs ?? []) if (sameAddress(l.address, op.binding.entryPoint) && l.topics[0] && l.topics[1]?.toLowerCase() === op.userOpHash.toLowerCase() && l.logIndex !== inc.log.logIndex) { try { const r = decodeEventLog({ abi: evAbi, data: l.data, topics: l.topics as [Hex, ...Hex[]] }); if (r.eventName === 'UserOperationRevertReason') revertReason = (r.args as { revertReason: Hex }).revertReason; } catch { /* another event */ } }
    if (ev.eventName === 'UserOperationEvent' && receipt) {
      const a = ev.args as { success: boolean; actualGasCost: bigint; actualGasUsed: bigint; sender: Address; nonce: bigint; paymaster: Address; userOpHash: Hex };
      // receipt/event consistency: the event log IS in this receipt (same index and data), the log, receipt and transaction agree on block and transaction hash, and the event names this operation
      const inReceipt = receipt.logs.some((l) => l.logIndex === inc.log!.logIndex && sameAddress(l.address, inc.log!.address) && lc(l.data) === lc(inc.log!.data) && lc(l.topics.join()) === lc(inc.log!.topics.join()));
      const problems: string[] = [];
      if (!sameAddress(a.sender, op.binding.account) || a.nonce !== op.operation.nonce) problems.push('the event names another sender or nonce than the operation');
      if (lc(a.userOpHash) !== lc(op.userOpHash)) problems.push('the event names another userOpHash');
      if (!sameAddress(a.paymaster, ZERO_ADDRESS)) problems.push('the event names a paymaster although the operation has none');
      if (!inReceipt) problems.push('the event log is not part of the transaction receipt');
      if (lc(inc.log.blockHash) !== lc(receipt.blockHash) || inc.log.blockNumber !== receipt.blockNumber) problems.push('the event log and the receipt disagree on the block');
      if (lc(inc.log.transactionHash) !== lc(receipt.transactionHash)) problems.push('the event log and the receipt disagree on the transaction');
      if (tx && tx.blockHash && lc(tx.blockHash) !== lc(receipt.blockHash)) problems.push('the transaction and the receipt disagree on the block');
      if (receipt.blockNumber > head.number) problems.push(`the inclusion block ${receipt.blockNumber} is above the pinned head ${head.number}`);
      if (problems.length) for (const m of problems) snapshotProblems.push(m);
      if (!sameAddress(a.sender, op.binding.account) || a.nonce !== op.operation.nonce || lc(a.userOpHash) !== lc(op.userOpHash)) notes.push('the event names another sender, nonce or hash than the operation: not accepted as this operation\'s inclusion');
      else { eventLogIndex = inc.log.logIndex; inclusion = { transactionHash: receipt.transactionHash, blockNumber: receipt.blockNumber, blockHash: receipt.blockHash, blockStillCanonical: false, outer: { status: receipt.status === 1 ? 'success' : 'reverted', from: receipt.from, to: receipt.to }, carriesOperation: carries, opsInBundle, eventConsistent: problems.length === 0,
        execution: { success: a.success, actualGasCost: a.actualGasCost, actualGasUsed: a.actualGasUsed, ...(revertReason ? { revertReason } : {}) } }; }
    }
  }
  // 2. the account's implementation at the pinned head (and at the inclusion block): the PRESENT authorization state is asserted only under a recognized current implementation
  let present: PresentState;
  try {
    const impl = await classifyImplementation(reader, op.binding.account, head.number);
    present = { asserted: impl.classification === 'trusted-current', implementation: { classification: impl.classification, address: impl.implementation, block: head.number }, reason: impl.classification === 'trusted-current' ? 'the account runs a recognized implementation at the pinned head' : `the account implementation is classified "${impl.classification}" at the pinned head: the present authorization state is NOT asserted` };
    if (inclusion && inclusion.blockNumber <= head.number) {
      try { const at = await classifyImplementation(reader, op.binding.account, inclusion.blockNumber); present.implementationAtInclusion = { address: at.implementation, classification: at.classification };
        if (at.classification === 'unreadable') limitations.push(`the implementation at the inclusion block could not be read (a node that keeps only recent state does not serve it: ${at.reasons.join('; ').slice(0, 200)}): only the present implementation was judged`);
        if (at.implementation && impl.implementation) { present.changedSinceInclusion = !sameAddress(at.implementation, impl.implementation); if (present.changedSinceInclusion) notes.push(`the account implementation changed after inclusion (${at.implementation} at block ${inclusion.blockNumber}, ${impl.implementation} now)`); } }
      catch { limitations.push('the implementation at the inclusion block could not be read (pruned state?): only the present implementation was judged'); }
    }
    if (!present.asserted) present.reason += '; the historical execution is reported separately and is not evidence of the present state';
  } catch (e) { present = noPresent(`the implementation could not be read (${errText(e)})`, 'unreadable'); unreadable.push('implementation'); }
  // 3. key states at the SAME pinned head (reported; asserted only under a recognized implementation)
  const classification = await classifyExecution({ binding: op.binding, authenticator: { address: op.authenticator }, replacement: { address: op.replacement }, additions: op.additions.map((address) => ({ address })), retirements: op.retirements }, reader, head.number);
  const planned = new Set([op.replacement, ...op.additions].map((a) => a.toLowerCase()));
  const known = [...new Map((i.knownAuthorities ?? []).map((a) => [a.toLowerCase(), getAddress(a)])).values()];
  let otherKnownActive: Address[] = []; const unreadableKnown: Address[] = [];
  if (known.length) { try { const st = await readKeyStates(reader, op.binding.account, known, head.number); for (const a of known) { const s = st.get(a.toLowerCase()) ?? null; if (s === null) unreadableKnown.push(a); else if (s === 1 && !planned.has(a.toLowerCase())) otherKnownActive.push(a); } } catch { unreadableKnown.push(...known); } }
  otherKnownActive = otherKnownActive.filter((a) => !sameAddress(a, op.authenticator));
  if (!i.discovery) limitations.push('no discovery result was supplied: authorities that were never enumerated are unknown');
  else { if (i.discovery.completeness === 'incomplete') limitations.push('discovery was INCOMPLETE'); for (const c of i.discovery.incompleteReasons ?? []) limitations.push(c); for (const c of i.discovery.conditions ?? []) limitations.push(c); if (i.discovery.canonicality && i.discovery.canonicality !== 'verified-at-time') limitations.push(`discovery canonicality: ${i.discovery.canonicality}`); }
  limitations.push('discovery is conditional on log completeness: authorities that were never enumerated cannot be ruled out');
  // 4. the node's finality tags (compared with the inclusion block only after the canonicality check below)
  const tag = async (t: 'finalized' | 'safe'): Promise<TagFinality> => { try { const f = await reader.getBlock(t); return { available: true, blockNumber: f.number }; } catch { return unavailable; } };
  const finalized = await tag('finalized'); const safe = await tag('safe');
  if (!finalized.available) limitations.push('the node does not report a finalized block: protocol finality is not established (the confirmation depth is not finality)');
  // 5. FINAL canonicality check, AFTER every state read: the pinned head, the inclusion block and the receipt must be what they were; the inclusion block must not be above the head
  let headStable = false; try { headStable = lc((await reader.getBlock(head.number)).hash) === lc(head.hash); } catch { unreadable.push('head re-read'); }
  if (!headStable && !unreadable.includes('head re-read')) snapshotProblems.push('the pinned head block changed while the completion was being verified (reorganization): everything read from it is void; verify again');
  if (inclusion) {
    let canon = false;
    try {
      const again = await reader.getBlock(inclusion.blockNumber); const rc2 = await reader.getTransactionReceipt(inclusion.transactionHash);
      canon = lc(again.hash) === lc(inclusion.blockHash) && !!rc2 && lc(rc2.blockHash) === lc(inclusion.blockHash) && rc2.blockNumber === inclusion.blockNumber && rc2.status === receipt!.status;
      if (!canon) snapshotProblems.push('the inclusion block or the receipt is no longer the one observed (reorganization): the operation may not be included on the canonical chain');
    } catch (e) { unreadable.push(`inclusion re-read (${errText(e)})`); }
    inclusion.blockStillCanonical = canon && headStable && inclusion.blockNumber <= head.number;
    if (inclusion.blockNumber > head.number) snapshotProblems.push(`the inclusion block ${inclusion.blockNumber} is above the pinned head ${head.number}`);
    for (const f of [finalized, safe]) if (f.available) f.inclusionAtOrBelow = inclusion.blockStillCanonical && f.blockNumber! >= inclusion.blockNumber;
  }
  const protocolFinality: ProtocolFinality = { finalized, safe, note: 'what the node reports through its finalized/safe block tags, compared with the canonical inclusion block; a confirmation depth is never reported as finality' };
  const confirmations = inclusion && inclusion.blockNumber <= head.number ? head.number - inclusion.blockNumber + 1n : undefined;
  const depthOk = confirmations !== undefined && confirmations >= BigInt(required);
  const asserted = present.asserted;
  const authRetired = asserted && classification.authorities.find((a) => a.role === 'authenticator')?.state === 2; const repActive = asserted && classification.authorities.find((a) => a.role === 'replacement')?.state === 1;
  const changes = asserted && (classification.additional === 'confirmed' || classification.additional === 'none-planned');
  const consistent = snapshotProblems.length === 0 && unreadable.length === 0;
  // status
  let status: CompletionStatus;
  if (classification.status === 'unreadable' || unreadable.length) status = 'unresolved';
  else if (!inclusion) status = snapshotProblems.length ? 'inconsistent' : classification.status === 'not-executed' ? 'not-included' : 'inconsistent';
  else if (!inclusion.blockStillCanonical || !inclusion.carriesOperation || inclusion.outer.status !== 'success' || !inclusion.eventConsistent || snapshotProblems.length) status = 'inconsistent';
  else if (!asserted) status = 'implementation-unknown-or-changed';   // historical execution can be reported, the present state cannot be asserted
  else if (!inclusion.execution.success) status = classification.rotation === 'confirmed' ? 'incomplete' : 'inconsistent';
  else if (classification.status === 'complete') status = depthOk ? 'complete' : 'complete-awaiting-confirmations';
  else status = classification.status === 'incomplete' ? 'incomplete' : 'inconsistent';
  if (status === 'not-included' && inc.complete === false) status = 'unresolved';
  const verified = !!inclusion && consistent && asserted && inclusion.execution.success && inclusion.outer.status === 'success' && inclusion.carriesOperation && inclusion.eventConsistent && inclusion.blockStillCanonical && classification.status === 'complete';
  void eventLogIndex;
  const out = finish({ status, head, ...(inclusion ? { inclusion } : {}), executionObservedAndKeyStatesVerified: verified, confirmationDepth: { required, reached: confirmations, satisfied: depthOk }, protocolFinality, presentState: present, classification, authenticatorRetired: authRetired, replacementActive: repActive, intendedChangesDone: changes,
    otherKnownActive, knownAuthoritiesUnreadable: unreadableKnown });
  const lines: string[] = [];
  const histOk = !!inclusion && inclusion.execution.success && inclusion.outer.status === 'success' && inclusion.carriesOperation;
  lines.push(status === 'complete' ? 'The operation executed successfully and the planned key states hold at the pinned head under a recognized account implementation (execution observed and key states verified); the required confirmation depth is reached. This is not protocol finality unless the node reports it separately.'
    : status === 'complete-awaiting-confirmations' ? `The operation executed and the planned key states hold, but only ${confirmations} of ${required} confirmations are reached (a depth threshold, not finality).`
    : status === 'incomplete' ? 'INCOMPLETE: the operation was included and the authenticator was rotated in VALIDATION, but its execution did not complete (a revert after validation, or part of the intended changes is missing).'
    : status === 'not-included' ? 'The operation is not included on the chain at this block (pending, dropped or never delivered).'
    : status === 'implementation-unknown-or-changed' ? (histOk ? `The operation was INCLUDED and executed successfully at block ${inclusion!.blockNumber} (historical), but the account does not run a recognized implementation now, so its PRESENT authorization state is NOT asserted.` : `The operation was included at block ${inclusion!.blockNumber}, but the account does not run a recognized implementation now, so its PRESENT authorization state is NOT asserted (and the historical execution is not shown to have succeeded).`)
    : status === 'unresolved' ? 'The outcome cannot be established (unreadable state or an incomplete log scan).'
    : 'The chain data are inconsistent with this operation or do not form one canonical snapshot: read the notes; nothing is concluded.');
  if (snapshotProblems.length) lines.push(`Snapshot problems: ${snapshotProblems.join('; ')}.`);
  if (otherKnownActive.length) lines.push(`Known authorities STILL ACTIVE besides the planned ones: ${otherKnownActive.join(', ')}.`);
  lines.push('This does NOT claim that the account is secured or that you have exclusive control: authorities that were never discovered cannot be ruled out, and retiring a key does not undo earlier exposure elsewhere.');
  out.statement = lines.join(' ');
  if (status === 'incomplete') {
    const planLike = { binding: op.binding, authenticator: { address: op.authenticator }, replacement: { address: op.replacement, control: { kind: 'user-statement' as const, detail: 'a continuation after an interrupted recovery: control of the replacement is the user\'s statement until verified again' } },
      additions: op.additions.map((address) => { const r = op.replacementRecords.find((x) => sameAddress(x.address, address)); return { address, method: (r?.method ?? 'pasted') as 'pasted' | 'generated' | 'hardware', ...(r?.path ? { path: r.path } : {}), control: { kind: 'user-statement' as const } }; }), retirements: op.retirements };
    const authenticators = [op.replacement, ...otherKnownActive];
    out.continuation = { kind: 'incomplete-execution', authenticators, input: continuationInput(planLike, classification), autoSigned: false, note: 'This is INPUT for a new plan. It must be reviewed and signed by the user through a still-active authority (the replacement or another active authority) and is never signed or submitted automatically; a new replacement is required.' };
  }
  return out;
}
