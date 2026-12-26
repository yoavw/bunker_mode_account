// prepare(): Prepare → Estimate → (Review) of the normal workflow. Produces a complete, immutable, UNSIGNED operation. No signer and no signature
// are involved, nothing is sent to a bundler, and the key-outcome safety check (lock-out, exposure, authoritative state) is mandatory: a non-empty
// problem list makes prepare() throw; there is no override flag in the library API.
import { formatEther, formatGwei } from 'viem';
import type { Provenance } from './addressbook.ts';
import type { Address, Hex } from 'viem';
import { checkKeyOutcome, decodeAddKeys, decodeRetireKeys, decodeRotateAndExecute, digestToSign, encodeRotateAndExecute, ENTRYPOINT_V09, IMPL_MINIMAL, bunkerPathString, type BunkerKeyId, type Call, type GasSchedule, type Implementation, type KeyOutcome } from '@bunker/core';
import { readFunding, readKeyStates, readNonce, type Client } from './chain.ts';
import { readImplementation, type ImplementationPolicy } from './implementation.ts';
import { buildEstimationOp, bundlerEstimate, computeFees, estimateCallGas, preVerificationGasBound, verificationGas, type CallGasEstimate, type ExecutionSimulation, type FeePolicy } from './estimate/index.ts';
import { decodeNonce, signedSet, type ExposureJournal } from './exposure.ts';
import { asUnsigned, fieldsOf, type UnsignedUserOp } from './types.ts';
import { opHash } from './userop.ts';
import { appendV2 } from './authority.ts';

export class PrepareError extends Error {
  constructor(readonly problems: string[]) { super(`operation not prepared:\n - ${problems.join('\n - ')}`); this.name = 'PrepareError'; }
}
/** `id` is absent for an authority this wallet did not derive (an externally supplied address): it has no derivation path */
export interface KeyRef { id?: BunkerKeyId; address: Address }
export const NO_PATH = '(no derivation path: external authority)';
export interface PrepareInput {
  client: Client;
  journal: ExposureJournal;
  account: Address;
  chainId: number;
  entryPoint?: Address;
  implementation?: Implementation;
  /** REQUIRED: there is no default gas schedule (docs/GAS_ESTIMATION.md) */
  schedule: GasSchedule;
  /** REQUIRED: the known bunker implementations (addresses and/or runtime code hashes). Key states are interpreted only under one of them. */
  implementations: ImplementationPolicy;
  signer: KeyRef;
  next: KeyRef;
  /** addresses this wallet can derive and use, for the lock-out check */
  controlled: readonly Address[];
  calls: readonly Call[];
  lane?: bigint;
  fees?: FeePolicy;
  /** explicit limits override the computed ones (never lowered below the verification bound) */
  gas?: { callGasLimit?: bigint; preVerificationGas?: bigint; verificationGasLimit?: bigint };
  /** optional: a bundler estimate with a DUMMY signature may only raise the local values */
  bundlerUrl?: string;
  /** derivation path → address of the keys this wallet derived (used to label addKeys/retireKeys targets); anything not listed is shown as externally supplied */
  knownKeys?: Readonly<Record<string, Address>>;
  /** where each known association came from: 'live' = derived on the device in THIS command (acceptable for a new authorisation); anything else is a record that was NOT re-derived now */
  provenanceOf?: (a: Address) => Provenance | undefined;
  /** addresses the wallet knows as EXTERNAL authorities (lower-case address → label), for labelling addKeys/retireKeys targets */
  knownExternal?: Readonly<Record<string, string | undefined>>;
  /** extra addresses known (from outside this journal) to have signed */
  exposed?: readonly Address[];
  /** fee-only replacement of an unresolved operation: keep this nonce and these calls */
  replaces?: { userOpHash: Hex; nonce: bigint; fees: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint } };
}

export interface Review {
  chainId: number;
  entryPoint: Address;
  sender: Address;
  nonce: bigint;
  lane: bigint;
  sequence: bigint;
  userOpHash: Hex;
  /** what a device signs: the EIP-191 digest of the 32 raw bytes (v = 31/32); the screen shows the raw hash, NOT the operation */
  eip191Digest: Hex;
  signer: { path: string; address: Address; provenance?: Provenance };
  replacement: { path: string; address: Address; provenance?: Provenance };
  calls: string[];
  gas: { verificationGasLimit: bigint; callGasLimit: bigint; preVerificationGas: bigint; callGasBasis: CallGasEstimate['basis']; callGasNote: string };
  fees: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; baseFee: bigint };
  /** upper bound of what this operation can cost: (verification + call + preVerification gas) × maxFeePerGas */
  maxPossibleFee: bigint;
  /** approximation at the current base fee + tip using the simulated call gas (NOT a bound and not authorised spending); present only when the simulation succeeded */
  estimatedFee?: { gas: bigint; pricePerGas: bigint; fee: bigint; basis: string };
  /** predicted application outcome: validation (the rotation) and execution are separate */
  execution: ExecutionSimulation;
  funding: { deposit: bigint; accountBalance: bigint; sufficient: boolean };
  warnings: string[];
}
export interface PreparedOperation {
  readonly unsigned: UnsignedUserOp;
  readonly userOpHash: Hex;
  readonly chainId: number;
  readonly entryPoint: Address;
  readonly account: Address;
  readonly signer: KeyRef;
  readonly next: KeyRef;
  readonly calls: readonly Call[];
  readonly outcome: KeyOutcome;
  readonly review: Review;
  readonly controlled: readonly Address[];
  readonly exposed: readonly Address[];
  readonly schedule: GasSchedule;
  readonly implementations: ImplementationPolicy;
  readonly variantOf?: Hex;
}
const PREPARED = new WeakSet<object>();
/** signing.ts accepts only objects created here */
export const isPrepared = (p: unknown): p is PreparedOperation => typeof p === 'object' && p !== null && PREPARED.has(p);

const roleWord = (path: string): string => (/\/0'\/\d+'$/.test(path) ? 'role 0, emergency' : /\/1'\/\d+'$/.test(path) ? 'role 1, normal' : 'role ?');
export function describeCall(account: Address, c: Call, known: Readonly<Record<string, Address>> = {}, provenanceOf?: (a: Address) => Provenance | undefined, external: Readonly<Record<string, string | undefined>> = {}): string {
  const add = decodeAddKeys(c.data); const ret = decodeRetireKeys(c.data);
  const self = c.target.toLowerCase() === account.toLowerCase();
  const byAddr = new Map(Object.entries(known).map(([path, a]) => [a.toLowerCase(), path]));
  const label = (a: Address): string => {
    const path = byAddr.get(a.toLowerCase());
    if (!path && Object.prototype.hasOwnProperty.call(external, a.toLowerCase())) { const l = external[a.toLowerCase()]; return `${a}  [KNOWN EXTERNAL AUTHORITY${l ? ` "${l}"` : ''}: not derived by this wallet, no derivation path; its origin and secrecy are NOT verified here]`; }
    if (!path) return `${a}  [EXTERNALLY SUPPLIED: not derived by this wallet, its origin is NOT verified here]`;
    const pv = provenanceOf?.(a) ?? 'recorded';
    const how = pv === 'live' ? 'derived live on the device in this command' : pv === 'prederived' ? 'prepared in advance by this wallet; NOT re-derived in this command and NOT verified' : 'locally recorded association; NOT re-derived in this command';
    return `${a}  ${path}  [${how}: ${roleWord(path)}]`;
  };
  if (self && add) return `SECURITY: addKeys → authorises ${add.length} new signing key(s):\n                    ${add.map(label).join('\n                    ')}`;
  if (self && ret) return `SECURITY: retireKeys → permanently retires ${ret.length} key(s):\n                    ${ret.map(label).join('\n                    ')}`;
  if (self && c.data.length > 2) return `SECURITY: call to the account itself, selector ${c.data.slice(0, 10)} (${(c.data.length - 2) / 2} bytes)`;
  return `${c.value > 0n ? `send ${formatEther(c.value)} native` : 'call'} to ${c.target}${c.data.length > 2 ? `, ${(c.data.length - 2) / 2} bytes of data, selector ${c.data.slice(0, 10)}` : ''}`;
}

const baseFeeOf = (base: bigint, maxFee: bigint, tip: bigint): bigint => { const p = base + tip; return p < maxFee ? p : maxFee; };

export async function prepare(i: PrepareInput): Promise<PreparedOperation> {
  const entryPoint = i.entryPoint ?? ENTRYPOINT_V09;
  // a stale view must never decide: re-read the journal, remember how many entries this decision is based on, and make the writes below conditional on it
  await i.journal.sync();
  const base = i.journal.length();
  const ledger = i.journal.ledger();
  const exposedAddrs = [...new Set([...signedSet(ledger), ...(i.exposed ?? [])].map((a) => a.toLowerCase() as Address))];
  const problems: string[] = [];

  // replacement signer must not be reserved for another unresolved operation, and must not have signed
  const resv = ledger.reservations.get(i.next.address.toLowerCase());
  if (resv?.forOp && !(i.replaces && ledger.ops.get(i.replaces.userOpHash)?.next.toLowerCase() === i.next.address.toLowerCase())) {
    const other = ledger.ops.get(resv.forOp);
    if (other && ['prepared', 'signing_unresolved', 'signed', 'submitted', 'reorged', 'bundle_reverted'].includes(other.status)) problems.push(`replacement key ${i.next.address} is reserved for another unresolved operation ${resv.forOp}`);
  }

  const impl = await readImplementation(i.client, i.account, i.implementations);
  if (!impl.recognized) throw new PrepareError([impl.reason ?? 'the account implementation is not recognized']);

  // authoritative key states for EVERY address involved (decision: missing state is never state 0)
  const involved: Address[] = [i.signer.address, i.next.address, ...i.controlled];
  for (const c of i.calls) { const add = decodeAddKeys(c.data); const ret = decodeRetireKeys(c.data); if (c.target.toLowerCase() === i.account.toLowerCase()) involved.push(...(add ?? []), ...(ret ?? [])); }
  let states;
  try { states = await readKeyStates(i.client, i.account, involved); } catch (e) { throw new PrepareError([`could not read authoritative key states: ${(e as Error).message}`]); }

  const callData = encodeRotateAndExecute(i.next.address, i.calls);
  const outcome = checkKeyOutcome({ account: i.account, signer: i.signer.address, next: i.next.address, states, controlled: i.controlled, exposed: exposedAddrs, calls: i.calls });
  problems.push(...outcome.problems);
  if (problems.length) throw new PrepareError(problems);

  const nonce = i.replaces ? i.replaces.nonce : await readNonce(i.client, i.account, i.lane ?? 0n, entryPoint);
  if (i.replaces) {
    const onChain = await readNonce(i.client, i.account, i.lane ?? 0n, entryPoint);
    if (onChain !== nonce) throw new PrepareError([`the nonce ${nonce} of the operation to replace is no longer the next nonce (chain says ${onChain}): it or another operation was included`]);
  }
  const f = await computeFees(i.client, i.fees);
  let maxFeePerGas = f.maxFeePerGas; let maxPriorityFeePerGas = f.maxPriorityFeePerGas;
  if (i.replaces) { maxFeePerGas = maxFeePerGas > i.replaces.fees.maxFeePerGas ? maxFeePerGas : i.replaces.fees.maxFeePerGas; maxPriorityFeePerGas = maxPriorityFeePerGas > i.replaces.fees.maxPriorityFeePerGas ? maxPriorityFeePerGas : i.replaces.fees.maxPriorityFeePerGas; }

  const cg = await estimateCallGas(i.client, { account: i.account, callData, calls: i.calls, signer: i.signer.address, next: i.next.address, entryPoint, explicit: i.gas?.callGasLimit });
  let verificationGasLimit = i.gas?.verificationGasLimit ?? verificationGas({ implementation: i.implementation ?? IMPL_MINIMAL, schedule: i.schedule });
  const floorV = verificationGas({ implementation: i.implementation ?? IMPL_MINIMAL, schedule: i.schedule });
  if (verificationGasLimit < floorV) verificationGasLimit = floorV; // never below the validated bound
  let callGasLimit = cg.callGasLimit;
  const draft = { sender: i.account, nonce, callData, callGasLimit, verificationGasLimit, preVerificationGas: 0n, maxFeePerGas, maxPriorityFeePerGas };
  let preVerificationGas = i.gas?.preVerificationGas ?? preVerificationGasBound(draft);

  if (i.bundlerUrl) { // optional, RAISE-ONLY, dummy signature only (type-enforced and re-checked at the transport)
    const { op, dummy } = await buildEstimationOp({ ...draft, preVerificationGas, callGasLimit, verificationGasLimit }, i.chainId, entryPoint);
    try {
      const e = await bundlerEstimate({ url: i.bundlerUrl, op, chainId: i.chainId, dummy: dummy.address, account: i.account, next: i.next.address, entryPoint });
      if (e.callGasLimit !== undefined && e.callGasLimit > callGasLimit) callGasLimit = e.callGasLimit;
      if (e.preVerificationGas !== undefined && e.preVerificationGas > preVerificationGas) preVerificationGas = e.preVerificationGas;
      if (e.verificationGasLimit !== undefined && e.verificationGasLimit > verificationGasLimit) verificationGasLimit = e.verificationGasLimit;
    } catch (e) { outcome.warnings.push(`bundler estimate unavailable (${(e as Error).message.split('\n')[0]}); using the local conservative values`); }
  }

  const fields = { ...draft, callGasLimit, verificationGasLimit, preVerificationGas };
  const unsigned = asUnsigned(fields);
  const userOpHash = opHash(unsigned, i.chainId, entryPoint);
  const maxPossibleFee = (verificationGasLimit + callGasLimit + preVerificationGas) * maxFeePerGas;
  const funding = await readFunding(i.client, i.account, entryPoint);
  const sufficient = funding.deposit + funding.balance >= maxPossibleFee;
  const warnings = [...outcome.warnings];
  if (!sufficient) problems.push(`prefund: the account has ${formatEther(funding.deposit)} deposited in the EntryPoint and ${formatEther(funding.balance)} native balance but this operation can cost up to ${formatEther(maxPossibleFee)} (maxFeePerGas ${formatGwei(maxFeePerGas)} gwei × ${verificationGasLimit + callGasLimit + preVerificationGas} gas)`);
  if (problems.length) throw new PrepareError(problems);
  const lanes = decodeNonce(nonce);
  const estPrice = baseFeeOf(f.baseFee, maxFeePerGas, maxPriorityFeePerGas);
  const estimatedFee = cg.execution.status === 'succeeds' && cg.basis !== 'inner-calls' ? { gas: preVerificationGas + verificationGasLimit + cg.raw, pricePerGas: estPrice, fee: (preVerificationGas + verificationGasLimit + cg.raw) * estPrice, basis: 'preVerificationGas + verification gas LIMIT + simulated execution gas, at the current base fee plus the priority fee (the verification limit is above what validation will really use, so the real cost is usually lower)' } : undefined;
  if (cg.execution.status === 'reverts') warnings.unshift(`THE APPLICATION CALL REVERTS IN SIMULATION (${cg.execution.reason}).`);
  const review: Review = {
    chainId: i.chainId, entryPoint, sender: i.account, nonce, lane: lanes.lane, sequence: lanes.seq,
    userOpHash, eip191Digest: digestToSign(userOpHash, 'personal'),
    signer: { path: i.signer.id ? bunkerPathString(i.signer.id) : NO_PATH, address: i.signer.address, provenance: i.provenanceOf?.(i.signer.address) },
    replacement: { path: i.next.id ? bunkerPathString(i.next.id) : NO_PATH, address: i.next.address, provenance: i.provenanceOf?.(i.next.address) },
    calls: i.calls.map((c) => describeCall(i.account, c, i.knownKeys, i.provenanceOf, i.knownExternal)),
    gas: { verificationGasLimit, callGasLimit, preVerificationGas, callGasBasis: cg.basis, callGasNote: cg.note },
    fees: { maxFeePerGas, maxPriorityFeePerGas, baseFee: f.baseFee },
    maxPossibleFee, estimatedFee, execution: cg.execution, funding: { deposit: funding.deposit, accountBalance: funding.balance, sufficient }, warnings,
  };
  const prepared: PreparedOperation = Object.freeze({
    unsigned, userOpHash, chainId: i.chainId, entryPoint, account: i.account, signer: i.signer, next: i.next, calls: i.calls, outcome, review,
    controlled: i.controlled, exposed: exposedAddrs, schedule: i.schedule, implementations: i.implementations, ...(i.replaces ? { variantOf: i.replaces.userOpHash } : {}),
  });
  PREPARED.add(prepared);

  const block = await i.client.getBlockNumber();
  await i.journal.append('op.prepared', {
    userOpHash, sender: i.account, nonce, chainId: i.chainId, signer: i.signer.address, signerId: i.signer.id, next: i.next.address, nextId: i.next.id,
    calls: i.calls, fields: fieldsOf(unsigned), blockNumber: block, variantOf: i.replaces?.userOpHash, schedule: i.schedule, entryPoint, controlled: i.controlled,
  }, { expectedLength: base });
  if (!ledger.reservations.has(i.next.address.toLowerCase())) {
    if (i.next.id) await i.journal.append('key.reserved', { address: i.next.address, ...i.next.id, forOp: userOpHash }, { expectedLength: base + 1 });
    else await appendV2(i.journal, 'key.reserved', { address: i.next.address, external: true, forOp: userOpHash }, { expectedLength: base + 1 }); // an id-less replacement: journal format 2
  }
  return prepared;
}

export interface ReviewOptions {
  /** 'software' | a hardware device kind | undefined; decides the wording of the signing lines (no "look at the device" for a software signer) */
  signerKind?: string;
  /** how the signed operation will be submitted, e.g. "bundler http://…" or "directly by the submission EOA (no bundler is contacted)" */
  submission?: string;
}
export function formatReview(r: Review, o: ReviewOptions = {}): string {
  const L: string[] = [];
  const software = o.signerKind === 'software';
  if (r.execution.status === 'reverts') {
    L.push('!!! THE APPLICATION CALL REVERTS IN SIMULATION !!!');
    L.push(`!!! reason: ${r.execution.reason}`);
    L.push('!!! If this operation is included, validation still succeeds: the signing key is RETIRED and the replacement ACTIVATED, fees are charged,');
    L.push('!!! and the intended application action does NOT happen. Sign only if that is acceptable.');
  }
  L.push(`chain             ${r.chainId}`);
  L.push(`EntryPoint        ${r.entryPoint}`);
  L.push(`sender account    ${r.sender}`);
  L.push(`nonce             lane ${r.lane}, sequence ${r.sequence}   (raw ${r.nonce})`);
  if (o.submission) L.push(`submission        ${o.submission}`);
  L.push(`userOpHash        ${r.userOpHash}   (the canonical ERC-4337 hash of the whole operation)`);
  L.push(`signed message    the 32 raw bytes of the userOpHash, signed with personal_sign (EIP-191); NOT the operation itself`);
  L.push(`EIP-191 digest    ${r.eip191Digest}   (keccak256("\\x19Ethereum Signed Message:\\n32" ‖ userOpHash): what the key's signature is actually over, v = 31/32)`);
  L.push(software ? 'signing           software signer: nothing is displayed anywhere else, so this review IS the check (the independent verifier can re-check it offline)' : 'signing           a hardware device shows only the raw 32-byte hash, NOT the operation: review it HERE or in the independent verifier. How the hash is rendered depends on the device model and its Ethereum app version: compare it only if it appears as a readable 0x… hexadecimal string; if it is shown as mixed text and escapes, update the app first');
  L.push(`signing key       ${r.signer.address}  ${r.signer.path}   (will be retired by this operation)${r.signer.provenance === 'live' ? '' : r.signer.provenance ? '   [address from a local record, not re-derived now: the signature must recover to it, or nothing is submitted]' : ''}`);
  L.push(`REPLACEMENT KEY   ${r.replacement.address}  ${r.replacement.path}   (security-critical: confirm it is the key you intend)${r.replacement.provenance === 'live' ? '   [derived live on the device in this command]' : r.replacement.provenance ? `   [WARNING: from a ${r.replacement.provenance} record, NOT derived live in this command]` : ''}`);
  r.calls.forEach((c, n) => L.push(`call ${n}            ${c}`));
  if (r.calls.length === 0) L.push('calls             none (rotation only)');
  L.push(`validation        succeeds when the account checks the signature at inclusion: the signing key is then retired and the replacement activated,`);
  L.push(`                  independently of whether the application execution below succeeds`);
  L.push(`execution         ${r.execution.status === 'succeeds' ? `simulated: succeeds (${r.execution.basis === 'plain' ? 'without the post-rotation key states' : 'with the post-rotation key states'}); a simulation is not a guarantee` : r.execution.status === 'reverts' ? 'simulated: REVERTS (see the warning above)' : `NOT simulated (${r.execution.reason ?? 'unknown'}): the outcome is unknown`}`);
  L.push(`gas limits        verification ${r.gas.verificationGasLimit}, call ${r.gas.callGasLimit} (${r.gas.callGasBasis}), preVerification ${r.gas.preVerificationGas}`);
  L.push(`fees              maxFeePerGas ${formatGwei(r.fees.maxFeePerGas)} gwei (base fee now ${formatGwei(r.fees.baseFee)}), priority ${formatGwei(r.fees.maxPriorityFeePerGas)} gwei`);
  if (r.estimatedFee) L.push(`estimated fee     about ${formatEther(r.estimatedFee.fee)} native (an estimate, NOT a limit; ${r.estimatedFee.basis})`);
  L.push(`MAXIMUM fee       ${formatEther(r.maxPossibleFee)} native = the most this operation can authorise (prefund requirement); the account can pay ${formatEther(r.funding.deposit + r.funding.accountBalance)} (${r.funding.sufficient ? 'sufficient' : 'INSUFFICIENT'})`);
  L.push(`funding           EntryPoint deposit ${formatEther(r.funding.deposit)} pays the gas; the account's own balance ${formatEther(r.funding.accountBalance)} is what calls can spend (two separate destinations; the EntryPoint draws the missing prefund from the balance)`);
  for (const w of r.warnings) L.push(`warning           ${w}`);
  return L.join('\n');
}
export { decodeRotateAndExecute };
