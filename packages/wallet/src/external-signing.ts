// EXPLICIT EXTERNAL SIGNING for an authority the user chooses to authenticate with (docs/recovery/R0_DESIGN.md §6D, R1b item G). The wallet never talks to that authority: it exports the complete unsigned
// operation with review information, and later imports a signature the user obtained elsewhere.
//   export:  the SIGNING INTENT (`sign.intent`, device "external") is made durable BEFORE the request leaves the wallet, because the wallet cannot know whether a signature gets produced. From then on the
//            authority is "possibly exposed" exactly like a key whose device was asked; the replacement reservation was written by prepare().
//   import:  the canonical hash is recomputed from the journalled operation, the signature must be 65 bytes (v 0/1/27/28/31/32 accepted and converted to 31/32, high-s normalised, same key),
//            must recover to the expected ACTIVE authority, the operation must be unchanged, and the signature is made durable (`op.signed`) before anything may be submitted.
// The external authority is never asked to sign during deployment or ordinary operation: nothing here is reachable from those paths.
import type { Address, Hex } from 'viem';
import { digestToSign } from '@bunker/core';
import { readKeyState, readNonce, type Client } from './chain.ts';
import { canonical } from './journal.ts';
import { readImplementation, type ImplementationPolicy } from './implementation.ts';
import { signedSet, type ExposureJournal } from './exposure.ts';
import { preflight, signingLockName, SignaturePersistError } from './signing.ts';
import { isPrepared, type PreparedOperation } from './prepare.ts';
import { SignatureMismatch, toAccountSignature } from './signer.ts';
import { asSigned, fieldsOf, type OpFields, type SignedUserOp } from './types.ts';
import { opHash, rpcForm } from './userop.ts';
import type { LockPort } from './locks.ts';

export const SIGNING_REQUEST_FORMAT = 'bunker-external-signing-request/1';
export class ExternalSigningError extends Error { constructor(readonly reasons: string[]) { super(`external signature not accepted:\n - ${reasons.join('\n - ')}`); this.name = 'ExternalSigningError'; } }

export interface ExternalSigningRequest {
  format: typeof SIGNING_REQUEST_FORMAT; createdAt: string; chainId: number; entryPoint: Address; account: Address; userOpHash: Hex;
  /** what the key must sign: personal_sign (EIP-191) over the 32 raw bytes of userOpHash; `eip191Digest` is what the signature is actually over */
  signMethod: string; eip191Digest: Hex;
  expectedSigner: Address; replacement: Address; calls: string[]; warnings: string[];
  /** the complete unsigned operation (EntryPoint v0.9 unpacked JSON form, no signature) */
  operation: Record<string, string>;
  instructions: string[];
}

/**
 * Record the signing intent durably (compare-and-append, preflight on a fresh view, under the signing lock), THEN return the request document. The caller writes it to a file only after this
 * resolves. Throws (nothing exported, nothing recorded as intent) if any check fails.
 */
export async function beginExternalSigning(client: Client, journal: ExposureJournal, p: PreparedOperation, ctx: { locks?: LockPort; createdAt?: Date } = {}): Promise<ExternalSigningRequest> {
  if (!isPrepared(p)) throw new TypeError('beginExternalSigning accepts only an operation produced by prepare()');
  const run = async (): Promise<ExternalSigningRequest> => {
    await journal.assertReady(); await journal.sync(); const base = journal.length();
    await preflight(client, journal, p, { external: true });
    await journal.appendDurable('sign.intent', { userOpHash: p.userOpHash, signer: p.signer.address, signerId: p.signer.id, kind: 'personal', device: 'external', external: true }, { expectedLength: base });
    journal.assertWitness();
    return requestOf(p, ctx.createdAt ?? new Date());
  };
  return ctx.locks ? ctx.locks.runExclusive(signingLockName(p.chainId, p.account), run) : run();
}

/** the request document of a prepared operation (pure; contains no signature and requests none from this wallet) */
export function requestOf(p: PreparedOperation, at: Date): ExternalSigningRequest {
  const r = p.review;
  return {
    format: SIGNING_REQUEST_FORMAT, createdAt: at.toISOString(), chainId: p.chainId, entryPoint: p.entryPoint, account: p.account, userOpHash: p.userOpHash,
    signMethod: 'personal_sign (EIP-191) over the 32 raw bytes of userOpHash, i.e. over keccak256("\\x19Ethereum Signed Message:\\n32" || userOpHash); NOT over the operation text', eip191Digest: digestToSign(p.userOpHash, 'personal'),
    expectedSigner: p.signer.address, replacement: p.next.address, calls: r.calls, warnings: r.warnings,
    operation: (() => { const j = { ...rpcForm(fieldsOf(p.unsigned), '0x') } as Record<string, string>; delete j.signature; return j; })(),
    instructions: [
      `Sign the 32-byte hash ${p.userOpHash} with the key of ${p.signer.address} using personal_sign (raw bytes, not text).`,
      'Review the operation yourself (this file lists the calls; the independent verifier can re-check it offline): the signature authorises it, and this key will be RETIRED by it and replaced by the replacement key.',
      'Then import the 65-byte signature with `bunker import-signature <hash> --signature 0x…`. Do not change the operation: any change gives a different hash.',
      'The wallet recorded that a signature MAY now exist: the authority is treated as possibly exposed until it is retired.',
    ],
  };
}

/** parse the operation JSON (rpc form) back into fields; throws on anything malformed */
export function fieldsFromRpcForm(j: unknown): OpFields {
  const o = j as Record<string, unknown>; if (!o || typeof o !== 'object') throw new Error('the operation is not an object');
  const hx = (k: string): Hex => { const v = o[k]; if (typeof v !== 'string' || !/^0x[0-9a-fA-F]*$/.test(v)) throw new Error(`operation field ${k} is not hex`); return v as Hex; };
  const bn = (k: string): bigint => BigInt(hx(k));
  const f: OpFields = { sender: hx('sender') as Address, nonce: bn('nonce'), callData: hx('callData'), callGasLimit: bn('callGasLimit'), verificationGasLimit: bn('verificationGasLimit'), preVerificationGas: bn('preVerificationGas'), maxFeePerGas: bn('maxFeePerGas'), maxPriorityFeePerGas: bn('maxPriorityFeePerGas'), ...(o.factory ? { factory: hx('factory') as Address, factoryData: hx('factoryData') } : {}) };
  for (const k of Object.keys(o)) if (!['sender', 'nonce', 'factory', 'factoryData', 'callData', 'callGasLimit', 'verificationGasLimit', 'preVerificationGas', 'maxFeePerGas', 'maxPriorityFeePerGas', 'signature'].includes(k)) throw new Error(`unexpected operation field ${k}`);
  return f;
}

/** Normalise a 65-byte signature given with v 0/1/27/28/31/32 to {r,s,recovery}. Anything else is refused. */
export function splitSignature(sig: string): { r: Hex; s: Hex; v: number } {
  const t = sig.trim(); if (!/^0x[0-9a-fA-F]{130}$/.test(t)) throw new ExternalSigningError(['a signature is exactly 65 bytes: 0x followed by 130 hexadecimal digits (r ‖ s ‖ v)']);
  const v = parseInt(t.slice(130), 16); const rec = v === 0 || v === 1 ? v : v === 27 || v === 28 ? v - 27 : v === 31 || v === 32 ? v - 31 : -1;
  if (rec < 0) throw new ExternalSigningError([`the recovery byte v=${v} is not one of 0, 1, 27, 28, 31, 32`]);
  return { r: `0x${t.slice(2, 66)}` as Hex, s: `0x${t.slice(66, 130)}` as Hex, v: rec };
}
/** a signature input: bare hex, or JSON {signature, userOpHash?, chainId?, operation?} */
export interface SignatureInput { signature: string; userOpHash?: string; chainId?: number; operation?: unknown }
export function parseSignatureInput(text: string): SignatureInput {
  const t = text.trim();
  if (t.startsWith('{')) { let j: Record<string, unknown>; try { j = JSON.parse(t) as Record<string, unknown>; } catch { throw new ExternalSigningError(['the signature file is not valid JSON']); } if (typeof j.signature !== 'string') throw new ExternalSigningError(['the JSON has no "signature" field']); return { signature: j.signature, userOpHash: typeof j.userOpHash === 'string' ? j.userOpHash : undefined, chainId: typeof j.chainId === 'number' ? j.chainId : undefined, operation: j.operation }; }
  return { signature: t };
}

/**
 * Import an externally produced signature for a journalled operation. Verifies everything listed at the top of this file, then persists `op.signed` (durable) and returns the SignedUserOp.
 * Nothing is written when a check fails (the signing intent recorded at export time stays: the authority remains possibly exposed). Never submits anything.
 */
export async function importExternalSignature(client: Client, journal: ExposureJournal, hash: Hex, input: SignatureInput, ctx: { chainId: number; account: Address; entryPoint: Address; implementations: ImplementationPolicy; locks?: LockPort }): Promise<SignedUserOp> {
  const run = async (): Promise<SignedUserOp> => {
    await journal.assertReady(); await journal.sync();
    const bad: string[] = [];
    const rec = journal.ledger().ops.get(hash);
    if (!rec) throw new ExternalSigningError([`operation ${hash} is not in this wallet's journal`]);
    const f = rec.prepared.fields as OpFields | undefined; if (!f) throw new ExternalSigningError(['the journal holds no operation fields for this operation']);
    if (rec.chainId !== ctx.chainId) bad.push(`the operation was prepared for chain ${rec.chainId}, this wallet is on ${ctx.chainId}`);
    if (input.chainId !== undefined && input.chainId !== ctx.chainId) bad.push(`the signature file is for chain ${input.chainId}, this wallet is on ${ctx.chainId}`);
    const recomputed = opHash(f, ctx.chainId, ctx.entryPoint);
    if (recomputed.toLowerCase() !== hash.toLowerCase()) bad.push('the canonical hash recomputed from the journalled operation differs from the requested hash');
    if (input.userOpHash && input.userOpHash.toLowerCase() !== hash.toLowerCase()) bad.push(`the signature file names operation ${input.userOpHash}, not ${hash}`);
    if (input.operation !== undefined) { try { if (canonical(fieldsOf(fieldsFromRpcForm(input.operation))) !== canonical(fieldsOf(f))) bad.push('the operation in the file is NOT the operation recorded in the journal (it was altered)'); } catch (e) { bad.push(`the operation in the file is malformed (${(e as Error).message})`); } }
    if (rec.signature) bad.push('this operation already has a signature in the journal: resubmit it instead of importing another');
    if (!rec.signingAttempts.some((a) => a.device === 'external')) bad.push('no external-signing intent is recorded for this operation: export it for external signing first (the intent must be recorded before a signature can exist)');
    const signer = rec.signer;
    const resv = journal.ledger().reservations.get(rec.next.toLowerCase());
    if (!resv) bad.push(`the replacement ${rec.next} is not reserved in the journal`); else if (resv.forOp && resv.forOp !== hash && rec.variantOf !== resv.forOp) bad.push(`the replacement ${rec.next} is reserved for another operation ${resv.forOp}`);
    if (signedSet(journal.ledger()).some((a) => a.toLowerCase() === rec.next.toLowerCase())) bad.push(`the replacement ${rec.next} has already signed something`);
    if (bad.length) throw new ExternalSigningError(bad);
    // the signature: 65 bytes, any accepted v, high-s normalised (same key), recovering to the expected authority
    const raw = splitSignature(input.signature);
    let signature: Hex;
    try { signature = await toAccountSignature(raw, hash, signer); }
    catch (e) { if (e instanceof SignatureMismatch) throw new ExternalSigningError([`the signature recovers to ${e.recovered ?? 'no address'}, not to the expected authority ${signer} (wrong key, wrong hash or wrong chain)`]); throw e; }
    // chain state: the authority must still be ACTIVE, the nonce unchanged, the replacement unused, the implementation recognised
    const reasons: string[] = [];
    const impl = await readImplementation(client, rec.sender, ctx.implementations); if (!impl.recognized) reasons.push(impl.reason ?? 'the account implementation is not recognized');
    const st = await readKeyState(client, rec.sender, signer); if (st !== 1) reasons.push(`the authority ${signer} is no longer active (state ${st})`);
    const n = await readNonce(client, rec.sender, f.nonce >> 64n, ctx.entryPoint); if (n !== f.nonce) reasons.push(`the nonce is now ${n}, the operation was prepared for ${f.nonce}`);
    const ns = await readKeyState(client, rec.sender, rec.next); if (ns !== 0) reasons.push(`the replacement ${rec.next} is no longer in state 0 (state ${ns})`);
    if (reasons.length) throw new ExternalSigningError(reasons);
    try { await journal.appendDurable('op.signed', { userOpHash: hash, signer, signature, fields: fieldsOf(f), external: true }); }
    catch (e) { throw new SignaturePersistError(hash, signature, e); }
    return asSigned(fieldsOf(f), signature);
  };
  return ctx.locks ? ctx.locks.runExclusive(signingLockName(ctx.chainId, ctx.account), run) : run();
}
