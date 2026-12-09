// verifyOperation(): everything the verifier can say about an operation, offline unless an RPC is given. No wallet, no core imports.
import { decodeFunctionData, formatEther, formatGwei, getAddress, parseAbi, slice, concat, size } from 'viem';
import type { Address, Hex } from 'viem';
import { decodeCallData, type DecodedCall, type Finding } from './decode.ts';
import { DEFAULT_ENTRYPOINT, isEip7702InitCode, parseOperation, unpackGas, userOpHash, type HashResult, type PackedOp } from './hash.ts';
import { matchReplacement, parseExpectedList, type ExpectedList } from './addresslist.ts';
import { analyseSignature, type SignatureAnalysis } from './signature.ts';

export interface VerifyInput {
  operation: Record<string, unknown>;
  chainId: number;
  entryPoint?: Address;
  /** signature to analyse; defaults to the operation's own */
  signature?: Hex;
  /** the signing key the user expects (e.g. derived on a second device) */
  expectedSigner?: Address;
  /** the replacement key the user expects, obtained independently of the wallet that built the operation */
  expectedNext?: Address;
  /** an expected-address list (parsed JSON or its text), obtained independently of the wallet: the replacement address is matched against its entries. The explicit `expectedNext` keeps working beside it. */
  expectedList?: unknown;
  /** optional online checks */
  rpc?: string;
  fetchImpl?: typeof fetch;
}
/** What was and was NOT established. Parsing, hashing and recovery are computations; only the items marked "matches" were compared with something the USER obtained independently. */
export interface Verification {
  parsing: 'ok';
  digest: 'computed (two independent computations agree)' | 'DISAGREE';
  signature: 'not present (unsigned operation)' | 'malformed' | 'recovered';
  signer: 'matches the expected signer' | 'DOES NOT MATCH the expected signer' | 'NOT VERIFIED: no expected signer supplied' | 'n/a (no valid signature)';
  /** the replacement against an expected-address list; a match is NOT a statement that the list is authentic or independently generated */
  replacementList: 'not supplied' | 'n/a (no rotation decoded)' | `matches ${string}` | 'NOT IN the supplied list' | `list REJECTED: ${string}`;
  replacement: 'matches the expected replacement' | 'NOT compared with an --expected-next; compared only with the supplied address list (a list match does not prove the list is authentic or independent)' | 'DOES NOT MATCH the expected replacement' | 'NOT VERIFIED: decoded only, no expected replacement supplied' | 'n/a (no rotation decoded)';
}
export interface Report {
  chainId: number;
  entryPoint: Address;
  verification: Verification;
  hash: HashResult;
  sender: Address;
  nonce: { full: bigint; lane: bigint; sequence: bigint };
  deployment: string | null;
  gas: { verificationGasLimit: bigint; callGasLimit: bigint; preVerificationGas: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; maxPossibleFee: bigint };
  rotation: { next: Address; calls: DecodedCall[] } | null;
  signature: SignatureAnalysis;
  findings: Finding[];
  online?: { checks: string[] };
}

export async function verifyOperation(i: VerifyInput): Promise<Report> {
  const entryPoint = i.entryPoint ?? DEFAULT_ENTRYPOINT;
  const op: PackedOp = parseOperation(i.operation);
  const findings: Finding[] = [];
  const hash = userOpHash(op, i.chainId, entryPoint);
  if (!hash.agree) findings.push({ level: 'critical', blocking: true, text: `the two independent userOpHash computations DISAGREE (${hash.viaTypedData} vs ${hash.viaManual}): do not sign` });
  if (isEip7702InitCode(op.initCode)) findings.push({ level: 'warning', text: 'initCode is an EIP-7702 marker: the real hash depends on the sender\'s current delegate, which this offline tool cannot read; the hash shown may not match the EntryPoint\'s' });
  const dec = decodeCallData(op.sender, op.callData);
  let rotation: Report['rotation'] = null;
  let replacementCheck: Verification['replacement'] = 'n/a (no rotation decoded)';
  if (!dec.ok) findings.push({ level: 'critical', blocking: true, text: dec.error });
  else {
    rotation = { next: dec.value.next, calls: dec.value.calls };
    findings.push(...dec.value.findings, ...dec.value.calls.flatMap((c) => c.findings));
    if (i.expectedNext) {
      if (getAddress(i.expectedNext) === getAddress(dec.value.next)) { replacementCheck = 'matches the expected replacement'; findings.push({ level: 'info', text: 'the replacement signer MATCHES the address you supplied (checked against your independent expectation)' }); }
      else { replacementCheck = 'DOES NOT MATCH the expected replacement'; findings.push({ level: 'critical', blocking: true, text: `the replacement signer ${getAddress(dec.value.next)} DOES NOT MATCH the expected ${getAddress(i.expectedNext)}: do not sign` }); }
    } else { replacementCheck = 'NOT VERIFIED: decoded only, no expected replacement supplied'; findings.push({ level: 'warning', text: 'REPLACEMENT NOT VERIFIED: the replacement signer was only decoded from the operation. No --expected-next was supplied, so it was not compared with an address you obtained independently (for example derived on a second device). Whoever built this operation chose it.' }); }
  }
  let listStatus: Verification['replacementList'] = i.expectedList === undefined ? 'not supplied' : 'n/a (no rotation decoded)';
  let listOrigin: ExpectedList['origin'];
  if (i.expectedList !== undefined) {
    try {
      const list = parseExpectedList(i.expectedList); listOrigin = list.origin;
      if (listOrigin) findings.push({ level: 'info', text: `the list's origin block CLAIMS: ${Object.entries(listOrigin).map(([k, v]) => `${k}=${v}`).join(', ')}. This is informational text written by whoever made the file, not proof of anything.` });
      if (rotation) {
        const m = matchReplacement(list, { account: op.sender, chainId: i.chainId, replacement: rotation.next });
        if (m.status === 'match') { listStatus = `matches entry role ${m.entry.role} (${m.entry.role === 1 ? 'normal' : 'emergency'}) key ${m.entry.key}, ${m.entry.path}`; findings.push({ level: 'info', text: `the replacement signer equals an entry of the supplied address list (${m.entry.path}). This shows only that it equals what is IN THAT LIST: nothing here establishes that the list is authentic or was generated independently of the wallet. Its origin block is the file author's claim, not proof.` }); }
        else if (m.status === 'not_in_list') { listStatus = 'NOT IN the supplied list'; findings.push({ level: 'critical', blocking: true, text: `the replacement signer ${getAddress(rotation.next)} is NOT in the supplied address list (${list.entries.length} entries): do not sign unless you can explain why. (The list is bounded: it may simply not extend that far.)` }); }
        else { listStatus = `list REJECTED: ${m.reason}`; findings.push({ level: 'critical', blocking: true, text: `the supplied address list was rejected: ${m.reason}` }); }
      }
    } catch (e) { listStatus = `list REJECTED: ${(e as Error).message}`; findings.push({ level: 'critical', blocking: true, text: `the supplied address list was rejected: ${(e as Error).message}` }); }
  }
  if (!i.expectedNext && listStatus.startsWith('matches')) {
    // two DIFFERENT comparisons exist: an address the user typed (--expected-next) and a supplied list. Only the second was done, and it is reported as such, not as "not verified".
    replacementCheck = 'NOT compared with an --expected-next; compared only with the supplied address list (a list match does not prove the list is authentic or independent)';
    const k = findings.findIndex((f) => f.text.startsWith('REPLACEMENT NOT VERIFIED'));
    if (k >= 0) findings.splice(k, 1, { level: 'info', text: 'the replacement was compared only with the supplied address list (no --expected-next was given). That shows it equals a list entry, nothing more: the list may not be authentic or independent. Supply --expected-next (an address you obtained yourself) for a direct comparison.' });
  }
  const gl = unpackGas(op.accountGasLimits); const gf = unpackGas(op.gasFees);
  const gas = { verificationGasLimit: gl.high, callGasLimit: gl.low, preVerificationGas: op.preVerificationGas, maxPriorityFeePerGas: gf.high, maxFeePerGas: gf.low, maxPossibleFee: (gl.high + gl.low + op.preVerificationGas) * gf.low };
  const sig = await analyseSignature(hash.userOpHash, i.signature ?? op.signature);
  let signerCheck: Verification['signer'] = 'n/a (no valid signature)';
  if (sig.wellFormed && sig.recovered) {
    if (i.expectedSigner) {
      if (getAddress(sig.recovered) === getAddress(i.expectedSigner)) { signerCheck = 'matches the expected signer'; findings.push({ level: 'info', text: 'the signature recovers to the expected signer (checked against your independent expectation, for this chain id and EntryPoint)' }); }
      else { signerCheck = 'DOES NOT MATCH the expected signer'; findings.push({ level: 'critical', blocking: true, text: `the signature recovers to ${getAddress(sig.recovered)}, NOT the expected signer ${getAddress(i.expectedSigner)}. (A wrong chain id or EntryPoint also changes the recovered address.)` }); }
    } else { signerCheck = 'NOT VERIFIED: no expected signer supplied'; findings.push({ level: 'warning', text: `SIGNER IDENTITY NOT VERIFIED: the signature recovers to ${getAddress(sig.recovered)}, but no expected signer was supplied. Recovering some address is NOT authentication: any signature recovers to some address (a wrong chain id or EntryPoint just gives a different one). Supply the signer you expect, derived independently.` }); }
  } else if (i.signature || op.signature) findings.push({ level: 'critical', blocking: true, text: `signature problem: ${sig.problem}` });
  const nonceSeq = op.nonce & ((1n << 64n) - 1n);
  const verification: Verification = { parsing: 'ok', digest: hash.agree ? 'computed (two independent computations agree)' : 'DISAGREE', signature: sig.wellFormed ? 'recovered' : (i.signature || op.signature) && (i.signature ?? op.signature) !== '0x' ? 'malformed' : 'not present (unsigned operation)', signer: signerCheck, replacementList: listStatus, replacement: replacementCheck };
  const report: Report = {
    chainId: i.chainId, entryPoint, verification,
    hash, sender: op.sender, nonce: { full: op.nonce, lane: op.nonce >> 64n, sequence: nonceSeq },
    deployment: size(op.initCode) > 0 ? `this operation DEPLOYS the account through ${size(op.initCode) >= 20 ? getAddress(slice(op.initCode, 0, 20)) : 'initCode'}` : null,
    gas, rotation, signature: sig, findings,
  };
  if (report.deployment) findings.push({ level: 'info', text: report.deployment });
  if (i.rpc) report.online = { checks: await onlineChecks(i, op, rotation, sig, findings) };
  return report;
}

async function rpc<T>(i: VerifyInput, method: string, params: unknown[]): Promise<T> {
  const r = await (i.fetchImpl ?? fetch)(i.rpc!, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = (await r.json()) as { result?: T; error?: { message: string } };
  if (j.error) throw new Error(j.error.message);
  return j.result as T;
}
async function onlineChecks(i: VerifyInput, op: PackedOp, rotation: Report['rotation'], sig: SignatureAnalysis, findings: Finding[]): Promise<string[]> {
  const out: string[] = []; const ep = i.entryPoint ?? DEFAULT_ENTRYPOINT;
  const call = async (to: Address, data: Hex) => rpc<Hex>(i, 'eth_call', [{ to, data }, 'latest']);
  try {
    const chain = Number(BigInt(await rpc<Hex>(i, 'eth_chainId', [])));
    if (chain !== i.chainId) { findings.push({ level: 'critical', blocking: true, text: `the RPC is on chain ${chain} but the operation is signed for chain ${i.chainId}` }); out.push(`chain id MISMATCH (${chain})`); } else out.push(`chain id ${chain} matches`);
    const code = await rpc<Hex>(i, 'eth_getCode', [op.sender, 'latest']);
    out.push(code === '0x' ? 'sender has no code (not deployed)' : `sender code present (${(code.length - 2) / 2} bytes)`);
    const nonceData = ('0x35567e1a' + op.sender.slice(2).padStart(64, '0') + (op.nonce >> 64n).toString(16).padStart(64, '0')) as Hex; // getNonce(address,uint192)
    const onChain = BigInt(await call(ep, nonceData));
    out.push(`EntryPoint nonce for this lane: ${onChain} (operation nonce ${op.nonce})`);
    if (onChain !== op.nonce) findings.push({ level: 'warning', text: `the operation nonce ${op.nonce} is not the account's next nonce ${onChain} for this lane` });
    const keys = async (a: Address) => Number(BigInt(await call(op.sender, ('0x' + keysSelector + a.slice(2).padStart(64, '0')) as Hex)));
    if (sig.recovered && code !== '0x') { const s = await keys(sig.recovered); out.push(`keys(signer) = ${s} (${['not authorised', 'ACTIVE', 'retired'][s]})`); if (s !== 1) findings.push({ level: 'critical', blocking: true, text: `the signer is not an active key of the account (state ${s})` }); }
    if (rotation && code !== '0x') { const s = await keys(rotation.next); out.push(`keys(replacement) = ${s}`); if (s !== 0) findings.push({ level: 'critical', blocking: true, text: `the replacement signer is not in state 0 (state ${s}): the account will refuse the operation` }); }
    const dep = BigInt(await call(ep, ('0x70a08231' + op.sender.slice(2).padStart(64, '0')) as Hex)); // balanceOf(address)
    out.push(`EntryPoint deposit ${formatEther(dep)}; worst-case cost ${formatEther((unpackGas(op.accountGasLimits).high + unpackGas(op.accountGasLimits).low + op.preVerificationGas) * unpackGas(op.gasFees).low)} at ${formatGwei(unpackGas(op.gasFees).low)} gwei`);
  } catch (e) { out.push(`online check failed: ${(e as Error).message}`); findings.push({ level: 'warning', text: `online checks could not complete: ${(e as Error).message}` }); }
  return out;
}
// selector of keys(address) computed once with plain keccak
import { keccak256, stringToHex } from 'viem';
const keysSelector = keccak256(stringToHex('keys(address)')).slice(2, 10);

/** unpack the operations of a `handleOps(ops, beneficiary)` calldata (a bundle seen in a block explorer or built by a wallet) */
export function operationsFromHandleOps(calldata: Hex): Record<string, unknown>[] {
  const abi = parseAbi(['function handleOps((address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData,bytes signature)[] ops, address beneficiary)']);
  const d = decodeFunctionData({ abi, data: calldata });
  return (d.args![0] as readonly Record<string, unknown>[]).map((o) => ({ ...o }));
}

export function formatReport(r: Report): string {
  const L: string[] = [];
  const ln = (s = '') => L.push(s);
  ln(`CHAIN ID ${r.chainId}   ENTRYPOINT ${getAddress(r.entryPoint)}   (both are part of the signed digest: a different chain id or EntryPoint gives a different hash and a different recovered address)`);
  ln('\n== What was checked (and what was not) ==');
  ln(`parsing            ${r.verification.parsing}`);
  ln(`digest             ${r.verification.digest}`);
  ln(`signature          ${r.verification.signature}${r.signature.wellFormed && r.signature.recovered ? ` → recovered ${getAddress(r.signature.recovered)}` : ''}`);
  ln(`signer identity    ${r.verification.signer}`);
  ln(`replacement        ${r.verification.replacement}${r.rotation ? ` (${getAddress(r.rotation.next)})` : ''}`);
  ln(`replacement list   ${r.verification.replacementList}${r.verification.replacementList !== 'not supplied' ? '   [a match compares with the list YOU supplied; it does not prove the list is authentic or independent]' : ''}`);
  ln('Only "matches" lines were compared with something you supplied independently. "Recovered" and "decoded" are computations, not authentication.');
  ln('\n== Operation ==');
  ln(`sender            ${getAddress(r.sender)}`);
  ln(`nonce             ${r.nonce.full} (lane ${r.nonce.lane}, sequence ${r.nonce.sequence})`);
  if (r.deployment) ln(`deployment        ${r.deployment}`);
  ln(`gas               verification ${r.gas.verificationGasLimit}, call ${r.gas.callGasLimit}, preVerification ${r.gas.preVerificationGas}`);
  ln(`fees              maxFeePerGas ${formatGwei(r.gas.maxFeePerGas)} gwei, priority ${formatGwei(r.gas.maxPriorityFeePerGas)} gwei; worst-case cost ${formatEther(r.gas.maxPossibleFee)}`);
  ln('\n== Four different values (do not confuse them) ==');
  ln(`(a) canonical userOpHash (EIP-712, EntryPoint v0.9)   ${r.hash.userOpHash}`);
  ln(`      domain separator ${r.hash.domainSeparator}`);
  ln(`      struct hash      ${r.hash.structHash}`);
  ln(`      two independent computations ${r.hash.agree ? 'AGREE' : 'DISAGREE !!'}`);
  ln(`(b) message handed to personal_sign (what a hardware wallet displays: 32 raw bytes, NOT the operation)  ${r.signature.personalSignMessage}`);
  ln(`(c) resulting EIP-191 digest that is actually signed for v 31/32   ${r.signature.eip191Digest}`);
  ln(`(d) recovered signer   ${r.signature.wellFormed ? `${r.signature.recovered ? getAddress(r.signature.recovered) : '(unrecoverable)'}  [${r.signature.type}]` : `n/a (${r.signature.problem})`}`);
  if (r.rotation) {
    ln('\n== Execution ==');
    ln(`REPLACEMENT SIGNING KEY  ${getAddress(r.rotation.next)}   [${r.verification.replacement}]`);
    ln('ROTATION: if validation succeeds and the enclosing transaction commits, the signing key is retired and the replacement activated, EVEN IF the application calls below revert. Signing this operation therefore always costs the signing key.');
    r.rotation.calls.forEach((c, n) => ln(`call ${n}  ${c.description}`));
    if (!r.rotation.calls.length) ln('no application calls (rotation only)');
  }
  if (r.online) { ln('\n== Online checks ==');  r.online.checks.forEach((c) => ln(c)); }
  ln('\n== Findings ==');
  const order = { critical: 0, warning: 1, info: 2 } as const;
  for (const f of [...r.findings].sort((a, b) => order[a.level] - order[b.level])) ln(`${f.level.toUpperCase().padEnd(8)} ${f.text}`);
  return L.join('\n');
}
export { concat };
