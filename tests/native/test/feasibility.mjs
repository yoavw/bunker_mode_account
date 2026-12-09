#!/usr/bin/env node
// Native-client feasibility (EIP-8141 revision f1bcca1b, reth bogota-devnet-2). Observations are recorded as data first; the checks at the end encode the
// semantics the account design needs. Software dev keys only.
import { writeFileSync, mkdirSync } from 'node:fs';
import { execSync } from 'node:child_process';
import * as C from '../lib/chain.mjs';
import { encodeFrameTx, MODE, FLAG } from '../lib/frametx.mjs';
import { encodeFunctionData, parseAbi, toHex, hexToBigInt } from 'viem';

const abi = parseAbi(['function verifyProbe(uint256)', 'function verifyProbeReturns(uint256)', 'function verifyProbeViaCall(uint256)', 'function record()', 'function recordAndRevert()', 'function burnGas()', 'function bump()', 'function probeTx(uint256) returns (uint256)', 'function probeFrame(uint256,uint256) returns (uint256)', 'function probeApprove(uint256)', 'function probeSafe(uint256,uint8,uint256,uint256)', 'function rec(uint256) view returns (uint256)', 'function counter() view returns (uint256)']);
const data = (fn, args = []) => encodeFunctionData({ abi, functionName: fn, args });
const out = { env: {}, results: [] };
const log = (id, title, rec) => { out.results.push({ id, title, ...rec }); console.log(`${(rec.verdict ?? 'OBS').padEnd(5)} ${id} ${title}${rec.note ? '  :: ' + String(rec.note).slice(0, 160) : ''}`); };

out.env.client = execSync("docker ps --format '{{.Image}}' --filter name=bunker-reth8141", { encoding: 'utf8' }).trim();
out.env.clientVersion = await C.rpc('web3_clientVersion', []).catch(() => 'n/a');
out.env.chainId = await C.pub.getChainId();
console.log('env', JSON.stringify(out.env));

// ---- deploy: helper, implementation, proxy (the intended structure) ---------------------------------------------------------------
const helper = await C.deployRaw(C.helperInit());
const impl = await C.deployArt(C.art('NativeProbe.sol', 'NativeProbe'), [{ type: 'address' }], [helper]);
const proxy = await C.deployArt(C.art('ERC1967Proxy.sol', 'ERC1967Proxy'), [{ type: 'address' }, { type: 'bytes' }], [impl, '0x']);
out.env.contracts = { helper, impl, proxy };
await C.pub.waitForTransactionReceipt({ hash: await C.wallet.sendTransaction({ to: proxy, value: 10n ** 18n }) });
console.log('contracts', JSON.stringify(out.env.contracts));

const block = await C.pub.getBlock();
const baseFee = block.baseFeePerGas ?? 1_000_000_000n;
async function sendFrameTx(frames, { label, expectInvalid = false } = {}) {
  const nonce = await C.pub.getTransactionCount({ address: proxy });
  const total = frames.reduce((s, f) => s + BigInt(f.execution) + BigInt(f.state ?? 0), 0n) + 200_000n;
  const raw = encodeFrameTx({ chainId: 1337, nonce, sender: proxy, frames, maxFee: total * baseFee * 4n, maxPriorityFee: 1_000_000_000n });
  let hash, error;
  try { hash = await C.rpc('eth_sendRawTransaction', [raw]); } catch (e) { error = `${e.code ?? ''} ${e.message}`; }
  if (error) return { accepted: false, error };
  const receipt = await C.waitReceipt(hash);
  return { accepted: true, hash, included: !!receipt, receipt };
}
const frames = (verifyFn, senderFn, vgas = 300_000n, sgas = 400_000n, sstate = 300_000n) => [
  { mode: MODE.VERIFY, flags: FLAG.EXECUTION_AND_PAYMENT, target: null, execution: vgas, state: 0n, data: verifyFn },
  { mode: MODE.SENDER, flags: 0, target: proxy, execution: sgas, state: sstate, data: senderFn },
];
const rec = async (i) => hexToBigInt(await C.pub.readContract({ address: proxy, abi, functionName: 'rec', args: [BigInt(i)] }).then((x) => toHex(x)));
const counter = async () => Number(await C.pub.readContract({ address: proxy, abi, functionName: 'counter' }));

// F0: ordinary call outside any frame transaction: the introspection helper must halt (fail closed in a NON-frame transaction after activation)
for (const [name, call] of [['TXPARAM', data('probeTx', [2n])], ['FRAMEPARAM', data('probeFrame', [2n, 0n])], ['APPROVE', data('probeApprove', [3n])]]) {
  let reverted = false, err = '';
  try { await C.pub.call({ account: C.funder.address, to: proxy, data: call }); } catch (e) { reverted = true; err = e.shortMessage ?? e.message; }
  // also as a real (mined) ordinary transaction
  let mined = 'n/a';
  try { const h = await C.wallet.sendTransaction({ to: proxy, data: call, gas: 500_000n }); const r = await C.pub.waitForTransactionReceipt({ hash: h }); mined = r.status; } catch (e) { mined = 'send error: ' + (e.shortMessage ?? e.message).slice(0, 80); }
  log(`F0-${name}`, `${name} opcode outside a frame transaction (eth_call and mined legacy tx)`, { ethCallReverted: reverted, minedStatus: mined, verdict: reverted && mined === 'reverted' ? 'PASS' : 'FAIL', note: err });
}

// F1: the intended structure, approve returns normally; SENDER(record) then reads the frame context through the same helper
let r = await sendFrameTx(frames(data('verifyProbeReturns', [3n]), data('record'), 300_000n, 600_000n, 800_000n));
let recorded = {};
if (r.included) for (const i of [0, 1, 2, 3, 4, 5]) recorded[i] = (await rec(i)).toString();
const p2 = BigInt(recorded[2] ?? 0), p3 = BigInt(recorded[3] ?? 0);
const decoded = r.included ? { sender: toHex(BigInt(recorded[0]), { size: 20 }), nonce: recorded[1], frameCount: Number(p2 & 0xffn), currentIndex: Number((p2 >> 8n) & 0xffn), blobCount: Number((p2 >> 16n) & 0xffn), txType: Number((p2 >> 24n) & 0xffn), flags0: Number(p3 & 0xffn), flags1: Number((p3 >> 8n) & 0xffn), mode0: Number((p3 >> 16n) & 0xffn), mode1: Number((p3 >> 24n) & 0xffn), status0: Number((p3 >> 32n) & 0xffn), exec0: recorded[4], stateLimit1: recorded[5] } : null;
const okF1 = r.included && decoded.sender.toLowerCase() === proxy.toLowerCase() && decoded.frameCount === 2 && decoded.currentIndex === 1 && decoded.txType === 6 && decoded.mode0 === 1 && decoded.mode1 === 2 && decoded.flags0 === 3 && decoded.flags1 === 0 && decoded.status0 === 1 && decoded.exec0 === '300000' && decoded.stateLimit1 === '800000';
log('F1', 'VERIFY(proxy.verifyProbeReturns -> delegatecall helper -> APPROVE(3)) accepted by the node public-mempool policy and included; SENDER(record) read the frame context through the same helper', { accepted: r.accepted, included: r.included, error: r.error, frameReceipts: r.receipt?.frameReceipts, payer: r.receipt?.payer, decoded, verdict: okF1 ? 'PASS' : 'FAIL' });

// F2: code AFTER the helper's APPROVE in the enclosing implementation: does execution continue there?
r = await sendFrameTx(frames(data('verifyProbe', [3n]), data('bump')));
log('F2', 'VERIFY whose implementation REVERTS after the helper returned from APPROVE: included => APPROVE ended the whole VERIFY frame; refused => execution continued in the enclosing implementation and its revert discarded the approval', { accepted: r.accepted, included: r.included, error: r.error, finding: r.included ? 'APPROVE ends the whole VERIFY frame' : 'APPROVE exits only the delegatecall sub-frame; the enclosing code continues; a later revert in the VERIFY frame discards the approval and invalidates the transaction', verdict: !r.included && /validation prefix execution failed/.test(r.error ?? '') ? 'PASS' : 'FAIL' });

// F3: APPROVE through a plain CALL to the helper (ADDRESS != resolved target): must not approve
r = await sendFrameTx(frames(data('verifyProbeViaCall', [3n]), data('bump')));
log('F3', 'APPROVE via CALL (not DELEGATECALL) must not approve: transaction must be refused or not included', { accepted: r.accepted, included: r.included, error: r.error, verdict: !r.included && /validation prefix execution failed/.test(r.error ?? '') ? 'PASS' : 'FAIL' });

// F4: application frame reverts AFTER approval: transaction is valid, receipt shows the failure, payment taken
const c0 = await counter();
r = await sendFrameTx(frames(data('verifyProbeReturns', [3n]), data('recordAndRevert')));
log('F4', 'SENDER frame reverts after approval: transaction included, counter unchanged', { accepted: r.accepted, included: r.included, error: r.error, frameReceipts: r.receipt?.frameReceipts, counterUnchanged: (await counter()) === c0, verdict: r.included && (await counter()) === c0 ? 'PASS' : 'FAIL' });

// F5: SENDER frame runs out of gas
r = await sendFrameTx(frames(data('verifyProbeReturns', [3n]), data('burnGas'), 300_000n, 150_000n));
log('F5', 'SENDER frame out of gas: transaction still valid and included; frame status 0', { accepted: r.accepted, included: r.included, error: r.error, frameReceipts: r.receipt?.frameReceipts, verdict: r.included && r.receipt.frameReceipts[0].status === '0x1' && r.receipt.frameReceipts[1].status === '0x0' ? 'PASS' : 'FAIL' });

// F6: a VERIFY frame that does not APPROVE (plain call to bump from VERIFY would be static anyway): transaction must be invalid
r = await sendFrameTx([{ mode: MODE.VERIFY, flags: FLAG.EXECUTION_AND_PAYMENT, target: null, execution: 100_000n, state: 0n, data: data('bump') }, { mode: MODE.SENDER, flags: 0, target: proxy, execution: 100_000n, state: 0n, data: data('bump') }]);
log('F6', 'VERIFY frame without APPROVE: transaction must not be included', { accepted: r.accepted, included: r.included, error: r.error, verdict: !r.included && /validation prefix execution failed/.test(r.error ?? '') ? 'PASS' : 'FAIL' });

// F7: SENDER frame before approval (frame order): must be invalid
r = await sendFrameTx([{ mode: MODE.SENDER, flags: 0, target: proxy, execution: 100_000n, state: 0n, data: data('bump') }, { mode: MODE.VERIFY, flags: FLAG.EXECUTION_AND_PAYMENT, target: null, execution: 200_000n, state: 0n, data: data('verifyProbeReturns', [3n]) }]);
log('F7', 'SENDER frame before the VERIFY frame: transaction must not be included', { accepted: r.accepted, included: r.included, error: r.error, verdict: !r.included && /unrecognized validation prefix/.test(r.error ?? '') ? 'PASS' : 'FAIL' });

// F8: state-gas facts that bound the rotation frame (measured, not assumed): a NEW storage slot vs an overwrite; a frame whose state limit is below the cost halts and burns all its execution gas
async function stateGas(label, limit, fn = 'probeNew', slot) {
  const rr = await sendFrameTx(frames(data('verifyProbeReturns', [3n]), data('probeSafe', [BigInt(slot), 1, 2n, 0n]), 300_000n, 200_000n, limit));
  const f = rr.receipt?.frameReceipts?.[1];
  return { label, limit: limit.toString(), status: f?.status, executionGasUsed: f && parseInt(f.executionGasUsed, 16), stateGasUsed: f && parseInt(f.stateGasUsed, 16) };
}
const s1 = await stateGas('new slot, generous limit', 1_000_000n, 'x', 900);
const s2 = await stateGas('same slot again (overwrite)', 1_000_000n, 'x', 900);
const s3 = await stateGas('new slot, limit 97,919 (one gas short)', 97_919n, 'x', 901);
const s4 = await stateGas('new slot, limit 97,920 (exact)', 97_920n, 'x', 902);
log('F8', 'state gas: a new storage slot costs exactly 97,920 state gas (64 bytes x 1530); an overwrite costs none; one gas short => the frame halts and burns (almost) all its execution gas', { rows: [s1, s2, s3, s4], verdict: s1.stateGasUsed === 97920 && s2.stateGasUsed === 0 && s3.status === '0x0' && s3.executionGasUsed > 190000 && s4.status === '0x1' && s4.stateGasUsed === 97920 ? 'PASS' : 'FAIL' });

mkdirSync(new URL('../reports', import.meta.url), { recursive: true });
const file = new URL(`../reports/native-feasibility-${new Date().toISOString().replace(/[:.]/g, '-')}.json`, import.meta.url);
writeFileSync(file, JSON.stringify(out, (k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
console.log('report:', file.pathname);
