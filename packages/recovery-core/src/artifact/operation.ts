// `bunker-recovery-operation/1` (R2_SPEC section 9, docs/recovery/FORMATS.md section 6): the portable unsigned package and signed operation of a recovery plan, with a STRICT parser,
// an exporter and an IMPORTER. The format never contains secrets. The importer keeps three questions strictly SEPARATE:
//   * `signatureValid`        - cryptography: a 65-byte signature that recovers (over the RECOMPUTED userOpHash) to `plan.authenticator`,
//   * `exposureRecorded`      - a signature that recovers over the operation hash is ALWAYS recorded as exposure evidence for the signer it recovers to (also when stale, foreign,
//                               ineligible or shape-refused): exposure is monotone and global; imports only ever ADD,
//   * `submissionEligibility` - whether the operation may be submitted NOW (R3): binding, shape, implementation, authenticator active, nonce, replacement.
// A failure to import for submission is NEVER evidence that no signature exists. Imported claims never become observed state; a mismatching binding makes the artifact FOREIGN
// evidence (kept, never applied to this account's state, never lowering anything).
import { concat, hexToBigInt, numberToHex, pad, recoverAddress, size, slice, toHex } from 'viem';
import type { Address, Hex } from 'viem';
import { decodeKeyState, encodeKeys } from '../abi.ts';
import { ParseError } from '../errors.ts';
import { hexBytes, isHexBytes, sameAddress, strictAddress } from '../hex.ts';
import { classifyImplementation } from '../implementation.ts';
import { checkNodes, decodeInput, prescan } from '../jsonlimits.ts';
import type { JsonLimits } from '../jsonlimits.ts';
import { digestToRecover, SECP256K1_HALF_N, SECP256K1_N } from '../signature.ts';
import type { ChainReader } from '../rpc.ts';
import { bindingMismatches, exposureByAddress, importSession, newSession, recordExposure, reservations } from '../session.ts';
import type { ChainBinding, ExposureEvidence, PlanRecord, SessionState } from '../session.ts';
import { computePlanHash, quantityHex, REPLACEMENT_METHODS } from '../plan/canonical.ts';
import type { PlanBody, ReplacementMethod, UnsignedOperation } from '../plan/canonical.ts';
import { decodeRecoveryCallData, operationUserOpHash, readNonce } from '../plan/operation.ts';
import type { KeyState } from '../plan/types.ts';
import type { Plan } from '../plan/types.ts';

export const OPERATION_FORMAT = 'bunker-recovery-operation/1';
export const OPERATION_LIMITS = { maxBytes: 128 * 1024, maxDepth: 6, /** a hex field (callData up to 4096 bytes) may be this long; every other string is at most `maxText` */ maxString: 8300, maxText: 1024, maxCallDataBytes: 4096, maxList: 32, maxNodes: 2_000, maxExtensionsBytes: 16 * 1024 } as const;
const LIMITS: JsonLimits = { maxBytes: OPERATION_LIMITS.maxBytes, maxDepth: OPERATION_LIMITS.maxDepth, maxString: OPERATION_LIMITS.maxString, maxNodes: OPERATION_LIMITS.maxNodes };

export interface OperationArtifact {
  format: typeof OPERATION_FORMAT; createdAt?: string; origin: { tool: string; version: string };
  binding: ChainBinding;
  operation: UnsignedOperation & { signature?: Hex };
  userOpHash: Hex;
  plan: { planHash: Hex; authenticator: Address; replacements: { address: Address; method: ReplacementMethod; path?: string }[]; additions: Address[]; retirements: Address[]; pinnedBlock: bigint; pinnedBlockHash: Hex };
  extensions?: Record<string, unknown>;
}
const lc = (s: string): string => s.toLowerCase();

// ---- writer -----------------------------------------------------------------------------------------------------------------------
export interface BuildOptions { signature?: Hex; createdAt?: string; origin?: { tool: string; version: string }; extensions?: Record<string, unknown> }
export function buildOperationArtifact(plan: Plan, o: BuildOptions = {}): OperationArtifact {
  return {
    format: OPERATION_FORMAT, ...(o.createdAt ? { createdAt: o.createdAt } : {}), origin: o.origin ?? { tool: 'bunker-recovery-core', version: '0.0.1' },
    binding: { ...plan.binding },
    operation: { ...plan.operation, ...(o.signature ? { signature: o.signature } : {}) },
    userOpHash: plan.userOpHash,
    plan: { planHash: plan.planHash, authenticator: plan.authenticator.address, replacements: [plan.replacement, ...plan.additions].map((r) => ({ address: r.address, method: r.method, ...(r.path !== undefined ? { path: r.path } : {}) })),
      additions: plan.additions.map((a) => a.address), retirements: [...plan.retirements], pinnedBlock: plan.pinnedBlock.number, pinnedBlockHash: plan.pinnedBlock.hash },
    ...(o.extensions ? { extensions: o.extensions } : {}),
  };
}
/** JSON text of the artifact (members in the documented order; quantities as 0x hex; addresses checksummed) */
export function serializeOperationArtifact(a: OperationArtifact): string {
  const op = a.operation;
  return JSON.stringify({
    format: a.format, ...(a.createdAt ? { createdAt: a.createdAt } : {}), origin: a.origin,
    binding: { chainId: a.binding.chainId, genesisHash: a.binding.genesisHash, entryPoint: a.binding.entryPoint, account: a.binding.account, ...(a.binding.factory ? { factory: a.binding.factory } : {}) },
    operation: { sender: op.sender, nonce: quantityHex(op.nonce), callData: op.callData, callGasLimit: quantityHex(op.callGasLimit), verificationGasLimit: quantityHex(op.verificationGasLimit), preVerificationGas: quantityHex(op.preVerificationGas),
      maxFeePerGas: quantityHex(op.maxFeePerGas), maxPriorityFeePerGas: quantityHex(op.maxPriorityFeePerGas), initCode: '0x', paymasterAndData: '0x', ...(op.signature ? { signature: op.signature } : {}) },
    userOpHash: a.userOpHash,
    plan: { planHash: a.plan.planHash, authenticator: a.plan.authenticator, replacements: a.plan.replacements.map((r) => ({ address: r.address, method: r.method, ...(r.path !== undefined ? { path: r.path } : {}) })),
      additions: a.plan.additions, retirements: a.plan.retirements, pinnedBlock: quantityHex(a.plan.pinnedBlock), pinnedBlockHash: a.plan.pinnedBlockHash },
    ...(a.extensions ? { extensions: a.extensions } : {}),
  }, null, 2);
}

// ---- strict parser ----------------------------------------------------------------------------------------------------------------
const obj = (v: unknown, w: string): Record<string, unknown> => { if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new ParseError('bad-shape', `${w} must be an object`); return v as Record<string, unknown>; };
const only = (o: Record<string, unknown>, ok: readonly string[], w: string) => { for (const k of Object.keys(o)) if (!ok.includes(k)) throw new ParseError('unknown-field', `${w}: unknown field "${k.slice(0, 40)}"`); };
const need = (o: Record<string, unknown>, ks: readonly string[], w: string) => { for (const k of ks) if (!Object.hasOwn(o, k) || o[k] === undefined) throw new ParseError('missing-field', `${w}: missing field ${k}`); };
const text = (v: unknown, max: number, w: string): string => { if (typeof v !== 'string' || v.length === 0 || v.length > max) throw new ParseError('bad-string', `${w} must be a string of 1 to ${max} characters`); return v; };
const QTY = /^0x[0-9a-fA-F]{1,64}$/;
const qty = (v: unknown, w: string, max = (1n << 256n) - 1n): bigint => { if (typeof v !== 'string' || !QTY.test(v)) throw new ParseError('bad-number', `${w} must be a 0x hex quantity`); const n = BigInt(v); if (n > max) throw new ParseError('bad-number', `${w} is too large`); return n; };
const addrList = (v: unknown, w: string): Address[] => { if (!Array.isArray(v) || v.length > OPERATION_LIMITS.maxList) throw new ParseError('bad-list', `${w} must be an array of at most ${OPERATION_LIMITS.maxList}`); return v.map((x, i) => strictAddress(x, `${w}[${i}]`)); };
const SECRET_KEY = /(private.?key|secret|mnemonic|seed|xprv|xpub|chain.?code|keystore|password|passphrase)/i;
const U128M = (1n << 128n) - 1n;

/** Strict parse: unknown members, missing members, malformed hex/quantities/addresses, oversize fields and secret-named extension keys are refused. No semantic judgement (see `inspectOperationArtifact`). */
export function parseOperationArtifact(input: string | Uint8Array): OperationArtifact {
  const t = decodeInput(input, OPERATION_LIMITS.maxBytes); prescan(t, LIMITS);
  let raw: unknown; try { raw = JSON.parse(t); } catch { throw new ParseError('bad-json', 'the operation artifact is not valid JSON'); }
  checkNodes(raw, LIMITS);
  const o = obj(raw, 'artifact'); only(o, ['format', 'createdAt', 'origin', 'binding', 'operation', 'userOpHash', 'plan', 'extensions'], 'artifact');
  if (o.format !== OPERATION_FORMAT) throw new ParseError('bad-format', `format must be "${OPERATION_FORMAT}"`);
  need(o, ['origin', 'binding', 'operation', 'userOpHash', 'plan'], 'artifact');
  const og = obj(o.origin, 'origin'); only(og, ['tool', 'version'], 'origin'); need(og, ['tool', 'version'], 'origin');
  const bd = obj(o.binding, 'binding'); only(bd, ['chainId', 'genesisHash', 'entryPoint', 'account', 'factory'], 'binding'); need(bd, ['chainId', 'genesisHash', 'entryPoint', 'account'], 'binding');
  if (typeof bd.chainId !== 'number' || !Number.isSafeInteger(bd.chainId) || bd.chainId < 1) throw new ParseError('bad-number', 'binding.chainId must be a positive integer');
  const op = obj(o.operation, 'operation'); only(op, ['sender', 'nonce', 'callData', 'callGasLimit', 'verificationGasLimit', 'preVerificationGas', 'maxFeePerGas', 'maxPriorityFeePerGas', 'initCode', 'paymasterAndData', 'signature'], 'operation');
  need(op, ['sender', 'nonce', 'callData', 'callGasLimit', 'verificationGasLimit', 'preVerificationGas', 'maxFeePerGas', 'maxPriorityFeePerGas', 'initCode', 'paymasterAndData'], 'operation');
  if (op.initCode !== '0x' || op.paymasterAndData !== '0x') throw new ParseError('bad-operation', 'initCode and paymasterAndData must be empty (0x): a recovery operation has neither');
  const pl = obj(o.plan, 'plan'); only(pl, ['planHash', 'authenticator', 'replacements', 'additions', 'retirements', 'pinnedBlock', 'pinnedBlockHash'], 'plan'); need(pl, ['planHash', 'authenticator', 'replacements', 'additions', 'retirements', 'pinnedBlock', 'pinnedBlockHash'], 'plan');
  if (!Array.isArray(pl.replacements) || pl.replacements.length < 1 || pl.replacements.length > OPERATION_LIMITS.maxList + 1) throw new ParseError('bad-list', 'plan.replacements must hold the replacement and the additions');
  const replacements = pl.replacements.map((x, i) => {
    const r = obj(x, `plan.replacements[${i}]`); only(r, ['address', 'method', 'path'], `plan.replacements[${i}]`); need(r, ['address', 'method'], `plan.replacements[${i}]`);
    if (!REPLACEMENT_METHODS.includes(r.method as ReplacementMethod)) throw new ParseError('bad-method', `plan.replacements[${i}].method is not valid`);
    return { address: strictAddress(r.address, `plan.replacements[${i}].address`), method: r.method as ReplacementMethod, ...(r.path !== undefined ? { path: text(r.path, 200, `plan.replacements[${i}].path`) } : {}) };
  });
  if (o.extensions !== undefined) {
    const ex = obj(o.extensions, 'extensions'); if (JSON.stringify(ex).length > OPERATION_LIMITS.maxExtensionsBytes) throw new ParseError('too-large', 'extensions are too large');
    const walk = (v: unknown): void => { if (v && typeof v === 'object') for (const [k, x] of Object.entries(v as Record<string, unknown>)) { if (SECRET_KEY.test(k)) throw new ParseError('secret-material', 'extensions name secret material: an operation artifact is public information only'); walk(x); } };
    walk(ex);
  }
  const sig = op.signature === undefined ? undefined : hexBytes(op.signature, 'operation.signature', 128);
  const out: OperationArtifact = {
    format: OPERATION_FORMAT, ...(o.createdAt !== undefined ? { createdAt: text(o.createdAt, 40, 'createdAt') } : {}), origin: { tool: text(og.tool, 64, 'origin.tool'), version: text(og.version, 32, 'origin.version') },
    binding: { chainId: bd.chainId, genesisHash: hexBytes(bd.genesisHash, 'binding.genesisHash', 32, 32), entryPoint: strictAddress(bd.entryPoint, 'binding.entryPoint'), account: strictAddress(bd.account, 'binding.account'), ...(bd.factory !== undefined ? { factory: strictAddress(bd.factory, 'binding.factory') } : {}) },
    operation: { sender: strictAddress(op.sender, 'operation.sender'), nonce: qty(op.nonce, 'operation.nonce'), callData: hexBytes(op.callData, 'operation.callData', OPERATION_LIMITS.maxCallDataBytes),
      callGasLimit: qty(op.callGasLimit, 'operation.callGasLimit', U128M), verificationGasLimit: qty(op.verificationGasLimit, 'operation.verificationGasLimit', U128M), preVerificationGas: qty(op.preVerificationGas, 'operation.preVerificationGas'),
      maxFeePerGas: qty(op.maxFeePerGas, 'operation.maxFeePerGas', U128M), maxPriorityFeePerGas: qty(op.maxPriorityFeePerGas, 'operation.maxPriorityFeePerGas', U128M), ...(sig ? { signature: sig } : {}) },
    userOpHash: hexBytes(o.userOpHash, 'userOpHash', 32, 32),
    plan: { planHash: hexBytes(pl.planHash, 'plan.planHash', 32, 32), authenticator: strictAddress(pl.authenticator, 'plan.authenticator'), replacements, additions: addrList(pl.additions, 'plan.additions'), retirements: addrList(pl.retirements, 'plan.retirements'),
      pinnedBlock: qty(pl.pinnedBlock, 'plan.pinnedBlock', (1n << 64n) - 1n), pinnedBlockHash: hexBytes(pl.pinnedBlockHash, 'plan.pinnedBlockHash', 32, 32) },
    ...(o.extensions !== undefined ? { extensions: o.extensions as Record<string, unknown> } : {}),
  };
  return out;
}

// ---- signature inspection ---------------------------------------------------------------------------------------------------------
export type SignatureProblem = 'absent' | 'not-hex' | 'not-65-bytes' | 'bad-v' | 'zero-component' | 'unrecoverable' | 'wrong-signer';
export interface SignatureInspection {
  present: boolean; valid: boolean; problem?: SignatureProblem;
  /** the signer the 65 bytes recover to over the RECOMPUTED hash (personal interpretation), when they recover at all */
  recoveredSigner?: Address;
  /** account format (v 31/32 or typed 27/28, low s) of a VALID signature */
  normalized?: Hex; kind?: 'personal' | 'typed'; normalizedHighS?: boolean;
  /** every address a structurally valid signature recovers to over the recomputed hash (and over the artifact's claimed hash): all become exposure evidence */
  signers: Address[];
  /** the same signers CLASSIFIED (R3 review section 1): `verified-authentication` (matches the recomputed hash and the stated authority), `recoverable-unknown-provenance` (a key that structurally valid values recover to over the
   *  recomputed hash: no proof that its holder signed), `alternative-digest` (recovered only under another digest interpretation). `unparseable` (no conclusion) is the class of material from which nothing recovers. */
  evidence: { address: Address; class: Exclude<EvidenceClass, 'unparseable'> }[];
  evidenceClass: EvidenceClass;
}
export type EvidenceClass = 'verified-authentication' | 'recoverable-unknown-provenance' | 'alternative-digest' | 'unparseable';
export const EVIDENCE_KIND = { 'verified-authentication': 'signed', 'recoverable-unknown-provenance': 'recoverable-unknown-provenance', 'alternative-digest': 'alternative-digest' } as const;
const RANK: Record<Exclude<EvidenceClass, 'unparseable'>, number> = { 'verified-authentication': 0, 'recoverable-unknown-provenance': 1, 'alternative-digest': 2 };
async function recover(digest: Hex, r: bigint, s: bigint, parity: number): Promise<Address | null> { try { return await recoverAddress({ hash: digest, signature: { r: toHex(r, { size: 32 }), s: toHex(s, { size: 32 }), yParity: parity } }); } catch { return null; } }
/** Cryptographic inspection of `signature` against `expected` over `hash` (the recomputed userOpHash). v 0/1/27/28/31/32 are accepted; high-s is normalised (the same key); 27/28 are first read as personal-sign output (converted to 31/32), then as typed signatures. */
export async function inspectSignature(signature: unknown, hash: Hex, expected: Address, alsoHashes: readonly Hex[] = []): Promise<SignatureInspection> {
  const none = (present: boolean, problem: SignatureProblem): SignatureInspection => ({ present, valid: false, problem, signers: [], evidence: [], evidenceClass: 'unparseable' });
  if (signature === undefined) return { ...none(false, 'absent') };
  if (!isHexBytes(signature)) return none(true, 'not-hex');
  if (size(signature) !== 65) return none(true, 'not-65-bytes');
  const r = hexToBigInt(slice(signature, 0, 32)); let s = hexToBigInt(slice(signature, 32, 64)); const v = Number(hexToBigInt(slice(signature, 64, 65)));
  if (![0, 1, 27, 28, 31, 32].includes(v)) return none(true, 'bad-v');
  if (r === 0n || s === 0n || r >= SECP256K1_N || s >= SECP256K1_N) return none(true, 'zero-component');
  let parity = v >= 31 ? v - 31 : v >= 27 ? v - 27 : v; let high = false;
  if (s > SECP256K1_HALF_N) { s = SECP256K1_N - s; parity ^= 1; high = true; }
  const signers: Address[] = []; const evidence: SignatureInspection['evidence'] = [];
  const note = (a: Address | null, cls: Exclude<EvidenceClass, 'unparseable'>) => {
    if (!a) return;
    if (!signers.some((x) => sameAddress(x, a))) signers.push(a);
    const i = evidence.findIndex((x) => sameAddress(x.address, a));
    if (i < 0) evidence.push({ address: a, class: cls }); else if (RANK[cls] < RANK[evidence[i]!.class]) evidence[i] = { address: a, class: cls };
  };
  const personal = await recover(digestToRecover(hash, 'personal'), r, s, parity);
  const typed = v === 27 || v === 28 ? await recover(digestToRecover(hash, 'typed'), r, s, parity) : null;
  const matchesP = personal !== null && sameAddress(personal, expected), matchesT = typed !== null && sameAddress(typed, expected);
  note(personal, matchesP ? 'verified-authentication' : 'recoverable-unknown-provenance');
  for (const h of alsoHashes) if (lc(h) !== lc(hash)) note(await recover(digestToRecover(h, 'personal'), r, s, parity), 'alternative-digest');
  note(typed, matchesT ? 'verified-authentication' : 'alternative-digest');
  const fmt = (vv: number): Hex => concat([pad(toHex(r), { size: 32 }), pad(toHex(s), { size: 32 }), numberToHex(vv, { size: 1 })]);
  if (personal === null && typed === null) return { ...none(true, 'unrecoverable'), signers };
  const best: EvidenceClass = evidence.length ? evidence.reduce((m, e) => (RANK[e.class] < RANK[m] ? e.class : m), 'alternative-digest' as Exclude<EvidenceClass, 'unparseable'>) : 'unparseable';
  if (matchesP) return { present: true, valid: true, recoveredSigner: personal!, normalized: fmt(31 + parity), kind: 'personal', normalizedHighS: high, signers, evidence, evidenceClass: best };
  if (matchesT) return { present: true, valid: true, recoveredSigner: typed!, normalized: fmt(27 + parity), kind: 'typed', normalizedHighS: high, signers, evidence, evidenceClass: best };
  return { present: true, valid: false, problem: 'wrong-signer', ...(personal ? { recoveredSigner: personal } : {}), signers, evidence, evidenceClass: best };
}

// ---- semantic inspection (offline) ----------------------------------------------------------------------------------------------------
export type Eligibility = 'eligible' | 'stale-nonce' | 'authenticator-not-active' | 'replacement-ineligible' | 'implementation-untrusted' | 'binding-mismatch' | 'shape-refused';
export interface Reason { code: string; detail: string }
export interface Inspection {
  recomputedUserOpHash: Hex | null; recomputedPlanHash: Hex | null;
  hashMatches: boolean; planHashMatches: boolean;
  shape: { ok: boolean; reasons: Reason[] };
  decoded?: { replacement: Address; additions: Address[]; retirements: Address[] };
  signature: SignatureInspection;
}
/** Offline checks of a parsed artifact: recomputed hashes, shape (R2_SPEC section 1) and consistency of the plan block with the decoded calldata, signature. No chain access. */
export async function inspectOperationArtifact(a: OperationArtifact): Promise<Inspection> {
  const reasons: Reason[] = []; const bad = (code: string, detail: string) => reasons.push({ code, detail });
  const b = a.binding; let h: Hex | null = null, ph: Hex | null = null; let decoded: Inspection['decoded'];
  try { h = operationUserOpHash(a.operation, b); } catch (e) { bad('hash-uncomputable', e instanceof Error ? e.message.slice(0, 100) : 'error'); }
  const hashMatches = h !== null && lc(h) === lc(a.userOpHash); if (h !== null && !hashMatches) bad('hash-mismatch', 'the userOpHash of the artifact is not the hash of its operation');
  if (!sameAddress(a.operation.sender, b.account)) bad('sender-mismatch', 'the operation sender is not the bound account');
  const d = decodeRecoveryCallData(a.operation.callData, b.account);
  if (!d.ok) bad('call-shape', d.reason);
  else {
    decoded = { replacement: d.replacement, additions: d.additions, retirements: d.retirements };
    const reps = a.plan.replacements;
    if (!sameAddress(reps[0]!.address, d.replacement)) bad('replacement-mismatch', 'plan.replacements[0] is not the replacement of the calldata');
    if (reps.length - 1 !== d.additions.length || !d.additions.every((x, i) => sameAddress(x, reps[i + 1]!.address))) bad('additions-mismatch', 'plan.replacements[1..] are not the additions of the calldata');
    if (d.additions.length !== a.plan.additions.length || !d.additions.every((x, i) => sameAddress(x, a.plan.additions[i]!))) bad('additions-mismatch', 'plan.additions is not the addKeys list of the calldata');
    if (d.retirements.length !== a.plan.retirements.length || !d.retirements.every((x, i) => sameAddress(x, a.plan.retirements[i]!))) bad('retirements-mismatch', 'plan.retirements is not the retireKeys list of the calldata');
  }
  const body: PlanBody = { binding: b, operation: a.operation, userOpHash: a.userOpHash, replacements: a.plan.replacements, authenticator: a.plan.authenticator, additions: a.plan.additions, retirements: a.plan.retirements, pinnedBlock: a.plan.pinnedBlock, pinnedBlockHash: a.plan.pinnedBlockHash };
  try { ph = computePlanHash(body); } catch { bad('plan-hash-uncomputable', 'the plan hash could not be recomputed'); }
  const planHashMatches = ph !== null && lc(ph) === lc(a.plan.planHash); if (ph !== null && !planHashMatches) bad('plan-hash-mismatch', 'the plan hash is not the hash of the plan body');
  const sig: SignatureInspection = h === null ? { present: a.operation.signature !== undefined, valid: false, problem: 'unrecoverable', signers: [], evidence: [], evidenceClass: 'unparseable' } : await inspectSignature(a.operation.signature, h, a.plan.authenticator, [a.userOpHash]);
  return { recomputedUserOpHash: h, recomputedPlanHash: ph, hashMatches, planHashMatches, shape: { ok: reasons.length === 0, reasons }, ...(decoded ? { decoded } : {}), signature: sig };
}

// ---- chain checks for submission eligibility ----------------------------------------------------------------------------------------
export interface SubmissionChecker {
  head(): Promise<{ number: bigint; hash: Hex }>;
  implementationTrusted(block: bigint): Promise<boolean>;
  keyState(address: Address, block: bigint): Promise<KeyState | null>;
  nonce(block: bigint): Promise<bigint>;
}
export function checkerFromReader(reader: ChainReader, b: ChainBinding): SubmissionChecker {
  return {
    async head() { const h = await reader.getBlock('latest'); return { number: h.number, hash: h.hash }; },
    async implementationTrusted(block) { return (await classifyImplementation(reader, b.account, block)).classification === 'trusted-current'; },
    async keyState(address, block) { return decodeKeyState(await reader.call(b.account, encodeKeys(address), block)); },
    async nonce(block) { return readNonce(reader, b.entryPoint, b.account, block); },
  };
}

export interface ImportOptions {
  /** the application's session (immutable value; the caller applies `result.session`) */
  session: SessionState;
  /** the verified context binding the artifact must match */
  context: ChainBinding;
  /** where the artifact came from (a file name): shown in the session, never trusted */
  source: string; time?: string;
  /** chain access for `submissionEligibility`; without it the eligibility is `unchecked` (never `eligible`) */
  checker?: SubmissionChecker;
}
export interface ImportResult {
  status: 'parsed' | 'unparseable';
  parseError?: { code: string; message: string };
  artifact?: OperationArtifact;
  bindingMatches: boolean; bindingMismatches: string[]; foreign: boolean;
  inspection?: Inspection;
  signatureValid: boolean;
  /** true when at least one exposure record was written for a signature that recovers over the operation hash */
  exposureRecorded: boolean; exposure: ExposureEvidence[];
  /** per recovered address: how it is classified (verified authentication / recoverable with unknown provenance / alternative digest) and the class of the whole signature material (`unparseable`: no conclusion) */
  evidence: { address: Address; class: Exclude<EvidenceClass, 'unparseable'>; statement: string }[]; evidenceClass: EvidenceClass;
  submissionEligibility: Eligibility | 'unchecked';
  reasons: Reason[];
  /** the artifact with the signature in account format (v 31/32, low s) when the signature is valid */
  signedOperation?: OperationArtifact;
  session: SessionState;
  note: string;
}
const EVIDENCE_STATEMENT: Record<Exclude<EvidenceClass, 'unparseable'>, string> = {
  'verified-authentication': 'a verified authentication signature over the reviewed operation by the stated authority: its public key is exposed',
  'recoverable-unknown-provenance': 'a public key recoverable from the imported material over the operation hash, provenance UNKNOWN (recovery yields a key from any structurally valid values; no proof that its holder signed): kept conservatively as possible exposure',
  'alternative-digest': 'a public key recoverable only under an alternative digest interpretation of the imported material: kept conservatively as possible exposure',
};
const PRECEDENCE: Eligibility[] = ['implementation-untrusted', 'stale-nonce', 'authenticator-not-active', 'replacement-ineligible'];
const NOTE = 'Failing to import an artifact for submission is NOT evidence that no signature exists: a valid signature is recorded as exposure evidence for its signer even when the operation is stale, foreign or ineligible.';

/** Imports an operation artifact (see the header). Never throws on hostile input: an unparseable file is reported as such (and says nothing about signatures). */
export async function importOperationArtifact(input: string | Uint8Array | OperationArtifact, o: ImportOptions): Promise<ImportResult> {
  let a: OperationArtifact;
  if (typeof input === 'object' && !(input instanceof Uint8Array)) a = input;
  else {
    try { a = parseOperationArtifact(input); }
    catch (e) { return { status: 'unparseable', parseError: { code: (e as { code?: string }).code ?? 'bad-artifact', message: e instanceof Error ? e.message.slice(0, 200) : 'error' }, bindingMatches: false, bindingMismatches: [], foreign: false, signatureValid: false, exposureRecorded: false, exposure: [], evidence: [], evidenceClass: 'unparseable', submissionEligibility: 'shape-refused', reasons: [{ code: 'unparseable', detail: 'the file is not a valid operation artifact; nothing can be concluded about signatures it may contain' }], session: o.session, note: NOTE }; }
  }
  const mism = bindingMismatches({ chainId: a.binding.chainId, account: a.binding.account, genesisHash: a.binding.genesisHash, entryPoint: a.binding.entryPoint, ...(a.binding.factory ? { factory: a.binding.factory } : {}) }, o.context);
  const bindingOk = mism.length === 0;
  const ins = await inspectOperationArtifact(a);
  const reasons: Reason[] = [...ins.shape.reasons];
  const sig = ins.signature;
  if (!sig.present) reasons.push({ code: 'unsigned', detail: 'the artifact carries no signature: it is an unsigned package (it cannot be submitted)' });
  else if (!sig.valid) reasons.push({ code: 'signature-invalid', detail: `the signature is not valid for the stated authenticator (${sig.problem})` });
  // ---- exposure: EVERY signature that recovers over the operation hash is recorded for the signer it recovers to ------------------------
  let session = o.session; const exposure: ExposureEvidence[] = [];
  // R3 evidence classes: only a signature that verifies against the stated authority over the recomputed hash is `signed`; any other recoverable key is kept CONSERVATIVELY under a weaker, precisely worded kind
  if (ins.recomputedUserOpHash && sig.present) for (const ev of sig.evidence) {
    const e: ExposureEvidence = { address: ev.address, account: a.binding.account, chainId: a.binding.chainId, planHash: ins.recomputedUserOpHash, kind: EVIDENCE_KIND[ev.class], source: `operation-artifact:${o.source}`.slice(0, 200) };
    session = recordExposure(session, e); exposure.push(e);
  }
  // ---- the plan itself (only when the artifact is internally consistent: hashes, shape, plan block) -----------------------------------
  const consistent = ins.shape.ok && ins.hashMatches && ins.planHashMatches && ins.decoded !== undefined;
  let planId: string | undefined;
  if (consistent) {
    planId = `p-${lc(ins.recomputedPlanHash!).slice(2, 14)}`;
    const rec: PlanRecord = { planId, authenticator: a.plan.authenticator, replacement: ins.decoded!.replacement, additions: ins.decoded!.additions, retirements: ins.decoded!.retirements, userOpHash: ins.recomputedUserOpHash!,
      status: sig.valid ? 'signed' : 'intent-recorded', outcome: sig.valid ? 'signed' : 'uncertain', abandoned: false, note: `imported from ${o.source}`.slice(0, 256) };
    const art = { ...newSession(a.binding.account, a.binding.chainId, { genesisHash: a.binding.genesisHash, entryPoint: a.binding.entryPoint, ...(a.binding.factory ? { factory: a.binding.factory } : {}) }), plans: [rec] };
    session = importSession(session, art, { source: o.source, ...(o.time ? { time: o.time } : {}) }).session;
  }
  // ---- eligibility -------------------------------------------------------------------------------------------------------------------
  let elig: Eligibility | 'unchecked';
  if (!bindingOk) { elig = 'binding-mismatch'; reasons.unshift({ code: 'binding-mismatch', detail: `the artifact is bound to a different chain identity (${mism.join(', ')}): kept as foreign evidence, never applied` }); }
  else if (!consistent || !sig.valid) elig = 'shape-refused';
  else if (!o.checker) elig = 'unchecked';
  else {
    const found = new Set<Eligibility>();
    try {
      const head = await o.checker.head(); const n = head.number;
      if (!(await o.checker.implementationTrusted(n))) { found.add('implementation-untrusted'); reasons.push({ code: 'implementation-untrusted', detail: `the account implementation is not a recognized build at block ${n}` }); }
      const cur = await o.checker.nonce(n);
      if (cur !== a.operation.nonce) { found.add('stale-nonce'); reasons.push({ code: cur > a.operation.nonce ? 'nonce-consumed' : 'nonce-ahead', detail: `the EntryPoint nonce is ${cur}, the operation has ${a.operation.nonce}` }); }
      const st = await o.checker.keyState(a.plan.authenticator, n);
      if (st !== 1) { found.add('authenticator-not-active'); reasons.push({ code: 'authenticator-not-active', detail: `the authenticator ${a.plan.authenticator} is not active at block ${n} (state ${st ?? 'unreadable'})` }); }
      const fresh = [ins.decoded!.replacement, ...ins.decoded!.additions];
      for (const f of fresh) { const s = await o.checker.keyState(f, n); if (s !== 0) { found.add('replacement-ineligible'); reasons.push({ code: 'replacement-not-fresh', detail: `${f} is not in state 0 at block ${n} (state ${s ?? 'unreadable'})` }); } }
      const held = reservations(o.session); const ev = exposureByAddress(o.session);
      for (const f of fresh) {
        const r = held.get(lc(f)); if (r && planId && r.planId !== planId) { found.add('replacement-ineligible'); reasons.push({ code: 'reserved-by-other-plan', detail: `${f} is reserved by plan ${r.planId}` }); }
        if ((ev.get(lc(f)) ?? []).length) { found.add('replacement-ineligible'); reasons.push({ code: 'exposed-elsewhere', detail: `${f} has recorded signing exposure` }); }
      }
      elig = found.size === 0 ? 'eligible' : PRECEDENCE.find((p) => found.has(p))!;
    } catch (e) { elig = 'unchecked'; reasons.push({ code: 'chain-unreadable', detail: `the chain could not be read, so the operation is NOT treated as eligible (${e instanceof Error ? e.message.slice(0, 100) : 'error'})` }); }
  }
  return { status: 'parsed', artifact: a, bindingMatches: bindingOk, bindingMismatches: mism, foreign: !bindingOk, inspection: ins, signatureValid: sig.valid, exposureRecorded: exposure.length > 0, exposure, evidence: sig.evidence.map((e) => ({ ...e, statement: EVIDENCE_STATEMENT[e.class] })), evidenceClass: sig.present ? sig.evidenceClass : 'unparseable', submissionEligibility: elig, reasons,
    ...(sig.valid && sig.normalized ? { signedOperation: { ...a, operation: { ...a.operation, signature: sig.normalized } } } : {}), session, note: NOTE };
}
