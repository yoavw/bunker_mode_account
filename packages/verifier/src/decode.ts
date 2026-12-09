// Own decoding of the Bunker Mode execution calldata and call classification (security-sensitive operations are shown prominently).
import { decodeAbiParameters, keccak256, slice, stringToHex, size, getAddress, formatEther } from 'viem';
import type { Address, Hex } from 'viem';

const sel = (sig: string): Hex => slice(keccak256(stringToHex(sig)), 0, 4);
export const SEL = {
  rotateAndExecute: sel('rotateAndExecute(address,(address,uint256,bytes)[])'),
  addKeys: sel('addKeys(address[])'), retireKeys: sel('retireKeys(address[])'), upgradeToAndCall: sel('upgradeToAndCall(address,bytes)'),
  addSignedHash: sel('addSignedHash(bytes32)'), execute: sel('execute(address,uint256,bytes)'), executeBatch: sel('executeBatch((address,uint256,bytes)[])'),
  approve: sel('approve(address,uint256)'), setApprovalForAll: sel('setApprovalForAll(address,bool)'), transfer: sel('transfer(address,uint256)'), transferFrom: sel('transferFrom(address,address,uint256)'),
  safeTransferFrom3: sel('safeTransferFrom(address,address,uint256)'), safeTransferFrom4: sel('safeTransferFrom(address,address,uint256,bytes)'), safeTransferFrom1155: sel('safeTransferFrom(address,address,uint256,uint256,bytes)'),
  addDeposit: sel('addDeposit()'),
};
export type Level = 'critical' | 'warning' | 'info';
/** `blocking`: the operation is wrong or unsafe to sign as it stands (mismatch, malformed, refused by the account); other critical findings are security-sensitive operations to read carefully */
export interface Finding { level: Level; text: string; blocking?: true }
export interface DecodedCall { target: Address; value: bigint; data: Hex; selector: Hex | null; description: string; findings: Finding[]; selfCall: boolean }
export interface Rotation { next: Address; calls: DecodedCall[]; findings: Finding[] }

const ZERO: Address = '0x0000000000000000000000000000000000000000';

export function decodeCallData(account: Address, callData: Hex): { ok: true; value: Rotation } | { ok: false; error: string } {
  if (size(callData) < 4 + 64) return { ok: false, error: 'callData too short for rotateAndExecute' };
  if (slice(callData, 0, 4).toLowerCase() !== SEL.rotateAndExecute) return { ok: false, error: `callData selector ${slice(callData, 0, 4)} is not rotateAndExecute(address,(address,uint256,bytes)[]): the account will refuse this operation (validation reverts)` };
  // the head's first word must be a clean address (the account reverts on dirty bits)
  const word = slice(callData, 4, 36);
  if (BigInt(word) >> 160n !== 0n) return { ok: false, error: 'the replacement-signer word has non-zero upper bits (malformed: the account reverts)' };
  let next: Address; let calls: readonly { target: Address; value: bigint; data: Hex }[];
  try { const r = decodeAbiParameters([{ type: 'address' }, { type: 'tuple[]', components: [{ name: 'target', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'data', type: 'bytes' }] }], slice(callData, 4)); next = r[0] as Address; calls = r[1] as typeof calls; }
  catch (e) { return { ok: false, error: `calls are malformed (${(e as Error).message.split('\n')[0]}): the execution would revert after the key rotation persisted` }; }
  const findings: Finding[] = [{ level: 'critical', text: `REPLACEMENT SIGNING KEY: ${getAddress(next)} will become the active key and the authenticating key will be retired. Confirm this address independently.` }];
  if (next.toLowerCase() === ZERO) findings.push({ level: 'critical', blocking: true, text: 'replacement signer is the zero address (the account refuses it)' });
  const decoded = calls.map((c, n) => classify(account, n, c));
  return { ok: true, value: { next, calls: decoded, findings } };
}

function addrs(data: Hex): Address[] | null { try { return [...(decodeAbiParameters([{ type: 'address[]' }], slice(data, 4))[0] as readonly Address[])]; } catch { return null; } }

function classify(account: Address, n: number, c: { target: Address; value: bigint; data: Hex }): DecodedCall {
  const self = c.target.toLowerCase() === account.toLowerCase();
  const selector = size(c.data) >= 4 ? (slice(c.data, 0, 4).toLowerCase() as Hex) : null;
  const f: Finding[] = [];
  let description = `${c.value > 0n ? `send ${formatEther(c.value)} native to ` : 'call '}${getAddress(c.target)}${selector ? ` selector ${selector}` : ''}${size(c.data) > 4 ? ` (${size(c.data)} bytes of data)` : ''}`;
  if (self) {
    if (selector === SEL.addKeys) { const a = addrs(c.data); description = `SECURITY: addKeys authorises ${a ? a.map((x) => getAddress(x)).join(', ') : '(undecodable list)'}`; f.push({ level: 'critical', text: `call ${n}: addKeys authorises additional signing authorities with FULL authority over the account: ${a?.map((x) => getAddress(x)).join(', ') ?? 'undecodable'}` }); }
    else if (selector === SEL.retireKeys) { const a = addrs(c.data); description = `SECURITY: retireKeys permanently retires ${a ? a.map((x) => getAddress(x)).join(', ') : '(undecodable list)'}`; f.push({ level: 'critical', text: `call ${n}: retireKeys permanently retires ${a?.map((x) => getAddress(x)).join(', ') ?? 'undecodable'}; if it retires the replacement signer or every key you control the account is locked out` }); }
    else if (selector === SEL.upgradeToAndCall) { description = 'SECURITY: upgradeToAndCall replaces the account implementation'; f.push({ level: 'critical', text: `call ${n}: IMPLEMENTATION UPGRADE: the new code decides who can control the account; everything this tool says about key rules no longer applies afterwards` }); }
    else if (selector === SEL.addSignedHash) { description = 'addSignedHash (ERC-1271 approval of a hash)'; f.push({ level: 'warning', text: `call ${n}: addSignedHash approves a message hash for ERC-1271 signature checks` }); }
    else if (selector === SEL.execute || selector === SEL.executeBatch) f.push({ level: 'critical', text: `call ${n}: nested execution through the account itself is not analysed by this tool` });
    else if (size(c.data) > 0 && selector !== SEL.addDeposit) f.push({ level: 'critical', text: `call ${n}: UNKNOWN call to the account itself (selector ${selector ?? 'none'}); it may change signing authority and is not understood by this tool` });
  } else {
    if (selector === SEL.approve) f.push({ level: 'warning', text: `call ${n}: token approval (approve) on ${getAddress(c.target)}: grants a spender an allowance` });
    if (selector === SEL.setApprovalForAll) f.push({ level: 'warning', text: `call ${n}: setApprovalForAll on ${getAddress(c.target)}: grants an operator control of a whole collection` });
    if ([SEL.transfer, SEL.transferFrom, SEL.safeTransferFrom3, SEL.safeTransferFrom4, SEL.safeTransferFrom1155].includes(selector as Hex)) f.push({ level: 'info', text: `call ${n}: token transfer through ${getAddress(c.target)} (arguments not decoded here)` });
    if (c.value > 0n) f.push({ level: 'info', text: `call ${n}: native transfer of ${formatEther(c.value)} to ${getAddress(c.target)}` });
  }
  return { target: c.target, value: c.value, data: c.data, selector, description, findings: f, selfCall: self };
}
