// R4a: completion verification regressions: chain / genesis / EntryPoint identity (RPC switching), an implementation changed after inclusion (present state NOT asserted, history still reported),
// ALL packed fields compared, receipt/event consistency, inclusion above the head, canonicality re-checked AFTER the state reads, and the three separate outcome fields (execution+states, depth, protocol finality).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keccak256, toHex } from 'viem';
import type { Hex } from 'viem';
import { LocalSigner } from '../src/sign/local.ts';
import { signPlan, userSelected } from '../src/sign/flow.ts';
import { serializeOperationArtifact } from '../src/artifact/operation.ts';
import { encodeHandleOps } from '../src/abi.ts';
import { toPacked } from '../src/plan/operation.ts';
import { ENTRYPOINT_V09 } from '../src/hash.ts';
import { ERC1967_IMPLEMENTATION_SLOT } from '../src/implementation.ts';
import * as sub from '../src/submit/index.ts';
import { ACCOUNT, binding, K, makeWorld, SKIP } from './planworld.ts';
import { keyAccess, scenario } from './signworld.ts';

const UOE = '0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f' as Hex;
const word = (n: bigint) => `0x${n.toString(16).padStart(64, '0')}` as Hex;
const done = { [K.A]: 2, [K.F1]: 1, [K.F2]: 1, [K.B]: 2 } as Record<string, 0 | 1 | 2>;
async function world(o: { blockNo?: bigint; mutatePacked?: (p: ReturnType<typeof toPacked>) => ReturnType<typeof toPacked>; paymaster?: Hex; noLogInReceipt?: boolean; hintOnly?: boolean } = {}) {
  const w = makeWorld(); const s = await scenario({ additions: [{ address: K.F2, method: 'pasted' as const, statedIndependentAccess: true }], retirements: [K.B] }, w);
  const sg = await signPlan(s.plan, userSelected(K.A), new LocalSigner({ access: keyAccess() }), s.ref, s.opts); if (sg.status !== 'signed') throw new Error('x');
  const p = await sub.prepareSubmission(serializeOperationArtifact(sg.signedOperation), { reader: w.reader, context: binding(), session: s.ref }); assert.equal(p.state, 'ready'); const r = p.ready!;
  for (const [a, st] of Object.entries(done)) w.chain.keys.set(a.toLowerCase(), st);
  const blockNo = o.blockNo ?? 1000n; const tx = keccak256(toHex(`tx-${blockNo}-0`));
  const sender = word(BigInt(r.operation.sender)); const pm = o.paymaster ? word(BigInt(o.paymaster)) : word(0n);
  w.chain.logs = [{ address: ENTRYPOINT_V09, topics: [UOE, r.userOpHash, sender, pm], data: `0x${word(r.operation.nonce).slice(2)}${word(1n).slice(2)}${word(1000n).slice(2)}${word(2000n).slice(2)}` as Hex, blockNumber: blockNo, logIndex: 3 }];
  const packed = (o.mutatePacked ?? ((x) => x))({ ...toPacked(r.operation, r.signature) });
  const input = encodeHandleOps([packed], K.F5);
  const hooks: { onRead?: (m: string, p: any[]) => unknown } = {}; const prev = w.chain.override!;
  w.chain.override = (m, params) => {
    const h = hooks.onRead?.(m, params); if (h !== undefined) return h;
    if (m === 'eth_getTransactionReceipt') return { transactionHash: tx, status: '0x1', blockNumber: toHex(blockNo), blockHash: w.chain.blockHash(blockNo), from: K.F5, to: ENTRYPOINT_V09, gasUsed: '0x100', logs: o.noLogInReceipt ? [] : w.chain.logs.map((l) => ({ address: l.address, topics: l.topics, data: l.data, blockNumber: toHex(blockNo), blockHash: w.chain.blockHash(blockNo), transactionHash: tx, logIndex: toHex(3), removed: false })) };
    if (m === 'eth_getTransactionByHash') return { hash: tx, from: K.F5, to: ENTRYPOINT_V09, nonce: '0x1', input, blockNumber: toHex(blockNo), blockHash: w.chain.blockHash(blockNo) };
    return prev(m, params);
  };
  return { w, r, hooks, blockNo, tx };
}
const verify = (x: Awaited<ReturnType<typeof world>>, o: Partial<Parameters<typeof sub.verifyCompletion>[0]> = {}) => sub.verifyCompletion({ reader: x.w.reader, op: x.r, requiredConfirmations: 1, hints: { fromBlock: 900n }, ...o });   // (the log scan starts below the operation's pinned block: the fake chain places the inclusion at an arbitrary height)

test('R4a baseline: the three outcome fields are separate; a depth threshold is not finality; exclusive control is never claimed', SKIP, async () => {
  const x = await world(); const c = await verify(x);
  assert.equal(c.status, 'complete', c.snapshotProblems.join()); assert.equal(c.executionObservedAndKeyStatesVerified, true); assert.equal(c.presentState.asserted, true); assert.equal(c.exclusiveControlClaimed, false);
  assert.deepEqual(c.confirmationDepth, { required: 1, reached: 1n, satisfied: true }); assert.equal(c.protocolFinality.finalized.available, true); assert.equal(c.protocolFinality.finalized.inclusionAtOrBelow, true);
  // depth not reached: states verified, depth separate, status awaits
  const w = await verify(x, { requiredConfirmations: 50 }); assert.equal(w.executionObservedAndKeyStatesVerified, true); assert.equal(w.confirmationDepth.satisfied, false); assert.equal(w.status, 'complete-awaiting-confirmations'); assert.match(w.statement, /not finality/);
  // finality tag unavailable: execution/states/depth are still reported, finality is "unavailable" (never inferred from the depth)
  x.hooks.onRead = (m, p) => { if (m === 'eth_getBlockByNumber' && (p[0] === 'finalized' || p[0] === 'safe')) throw { code: -32602, message: 'unknown block' }; return undefined; };
  const nf = await verify(x); assert.equal(nf.status, 'complete'); assert.equal(nf.protocolFinality.finalized.available, false); assert.equal(nf.protocolFinality.finalized.inclusionAtOrBelow, undefined); assert.equal('finalized' in nf, false); assert.ok(nf.limitations.some((l) => /not finality|finality is not established/.test(l)));
  // the finalized tag behind the inclusion block: reported as not covering it
  x.hooks.onRead = (m, p) => (m === 'eth_getBlockByNumber' && p[0] === 'finalized' ? { number: toHex(x.blockNo - 5n), hash: x.w.chain.blockHash(x.blockNo - 5n), parentHash: `0x${'00'.repeat(32)}`, timestamp: '0x1' } : undefined);
  const behind = await verify(x); assert.equal(behind.status, 'complete'); assert.equal(behind.protocolFinality.finalized.inclusionAtOrBelow, false); assert.equal('finalized' in behind, false);
});
test('R4a RPC switching: another chain id, another genesis, or a non-canonical EntryPoint runtime: nothing is read as this account\'s history (inconsistent, no inclusion)', SKIP, async () => {
  const wrongChain = await world(); wrongChain.w.chain.chainId = 5n; const a = await verify(wrongChain); assert.equal(a.status, 'inconsistent'); assert.equal(a.inclusion, undefined); assert.equal(a.executionObservedAndKeyStatesVerified, false); assert.ok(a.snapshotProblems.some((m) => /chain-id/.test(m)));
  const wrongGenesis = await world(); const prevO = wrongGenesis.w.chain.override!; wrongGenesis.w.chain.override = (m, p) => (m === 'eth_getBlockByNumber' && p[0] === '0x0' ? { number: '0x0', hash: `0x${'77'.repeat(32)}`, parentHash: `0x${'00'.repeat(32)}`, timestamp: '0x0' } : prevO(m, p));
  const b = await verify(wrongGenesis); assert.equal(b.status, 'inconsistent'); assert.equal(b.inclusion, undefined); assert.ok(b.snapshotProblems.some((m) => /genesis-hash/.test(m)));
  const wrongEp = await world(); wrongEp.w.chain.code.set(ENTRYPOINT_V09.toLowerCase(), '0x6001600155'); const c = await verify(wrongEp); assert.equal(c.status, 'inconsistent'); assert.equal(c.executionObservedAndKeyStatesVerified, false); assert.ok(c.snapshotProblems.some((m) => /entrypoint-code/.test(m)));
  const noEp = await world(); noEp.w.chain.code.delete(ENTRYPOINT_V09.toLowerCase()); assert.equal((await verify(noEp)).status, 'inconsistent');
});
test('R4a implementation upgraded after inclusion: the historical execution is reported, the PRESENT authorization state is NOT asserted (never complete)', SKIP, async () => {
  const x = await world({ blockNo: 990n }); const NEW = '0x00000000000000000000000000000000000dead1';
  x.w.chain.code.set(NEW, '0x60016001'); const before = `0x${'00'.repeat(12)}${'abc0001'.padStart(40, '0')}`; void before;
  const prevO = x.w.chain.override!; x.w.chain.override = (m, p) => (m === 'eth_getStorageAt' && p[1] === ERC1967_IMPLEMENTATION_SLOT && p[2] === toHex(1000n) ? `0x${'00'.repeat(12)}${NEW.slice(2)}` : prevO(m, p));
  const c = await verify(x); assert.equal(c.status, 'implementation-unknown-or-changed', c.snapshotProblems.join('|') + c.notes.join('|') + c.statement);
   assert.equal(c.executionObservedAndKeyStatesVerified, false); assert.equal(c.presentState.asserted, false); assert.equal(c.presentState.changedSinceInclusion, true); assert.notEqual(c.presentState.implementation.classification, 'trusted-current');
  assert.equal(c.inclusion!.execution.success, true); assert.equal(c.inclusion!.outer.status, 'success');   // history stays visible
  assert.equal(c.authenticatorRetired, false); assert.equal(c.replacementActive, false); assert.equal(c.intendedChangesDone, false);   // never asserted as present state
  assert.match(c.statement, /INCLUDED and executed successfully/); assert.match(c.statement, /NOT asserted/); assert.equal(c.exclusiveControlClaimed, false);
  // an implementation that is unrecognized from the start: same
  const y = await world(); y.w.chain.code.set('0x00000000000000000000000000000000000abc01', '0x6000'); y.w.chain.setStorage(ACCOUNT, ERC1967_IMPLEMENTATION_SLOT, `0x${'00'.repeat(12)}00000000000000000000000000000000000abc01`);
  const d = await verify(y); assert.equal(d.status, 'implementation-unknown-or-changed'); assert.equal(d.presentState.asserted, false); assert.equal(d.executionObservedAndKeyStatesVerified, false);
});
test('R4a ALL packed fields: initCode and paymasterAndData (and every other field) differing in the carried operation are not "this operation"', SKIP, async () => {
  for (const [name, mut] of [['initCode', (p: any) => ({ ...p, initCode: '0x1234' })], ['paymasterAndData', (p: any) => ({ ...p, paymasterAndData: `0x${'11'.repeat(20)}${'00'.repeat(32)}` })], ['preVerificationGas', (p: any) => ({ ...p, preVerificationGas: p.preVerificationGas + 1n })], ['signature', (p: any) => ({ ...p, signature: `0x${'00'.repeat(65)}` })]] as const) {
    const x = await world({ mutatePacked: mut }); const c = await verify(x); assert.equal(c.inclusion!.carriesOperation, false, name); assert.equal(c.status, 'inconsistent', name); assert.equal(c.executionObservedAndKeyStatesVerified, false, name);
  }
  assert.equal(sub.packedEquals({ ...toPacked((await world()).r.operation, '0x00'), initCode: '0x01' }, toPacked((await world()).r.operation, '0x00')), false);
});
test('R4a receipt/event consistency: event with a paymaster, event not in the receipt, inclusion block above the pinned head are inconsistent', SKIP, async () => {
  const pm = await world({ paymaster: '0x00000000000000000000000000000000000000aa' as Hex }); const a = await verify(pm); assert.equal(a.status, 'inconsistent'); assert.equal(a.inclusion!.eventConsistent, false); assert.equal(a.executionObservedAndKeyStatesVerified, false);
  const nl = await world({ noLogInReceipt: true }); const b = await verify(nl); assert.equal(b.status, 'inconsistent'); assert.ok(b.snapshotProblems.some((m) => /not part of the transaction receipt/.test(m)));
  // the node's latest is BEHIND the receipt's block (a lagging endpoint): the inclusion block is above the pinned head
  const hi = await world({ blockNo: 1000n }); hi.w.chain.head = 1000n; const prevO = hi.w.chain.override!;
  hi.hooks.onRead = (m, p) => (m === 'eth_getTransactionReceipt' ? { transactionHash: hi.tx, status: '0x1', blockNumber: toHex(1005n), blockHash: hi.w.chain.blockHash(1005n), from: K.F5, to: ENTRYPOINT_V09, gasUsed: '0x1', logs: [] } : undefined); void prevO;
  const c = await verify(hi); assert.notEqual(c.status, 'complete'); assert.equal(c.executionObservedAndKeyStatesVerified, false);
});
test('R4a canonicality is re-checked AFTER every state read: a reorganization during the reads (head or inclusion block) is inconsistent, never complete', SKIP, async () => {
  for (const which of ['head', 'inclusion'] as const) {
    const x = await world({ blockNo: 995n }); let afterStateReads = false;
    x.hooks.onRead = (m, p) => {
      if (m === 'eth_call') afterStateReads = true;                       // the key states are read with eth_call: from here on the block is replaced
      if (afterStateReads && m === 'eth_getBlockByNumber' && p[0] === toHex(which === 'head' ? 1000n : 995n)) return { number: p[0], hash: `0x${'ee'.repeat(32)}`, parentHash: `0x${'00'.repeat(32)}`, timestamp: '0x1' };
      return undefined;
    };
    const c = await verify(x); assert.equal(c.status, 'inconsistent', which); assert.equal(c.executionObservedAndKeyStatesVerified, false, which); assert.equal(c.inclusion!.blockStillCanonical, false, which); assert.ok(c.snapshotProblems.length > 0, which); assert.equal(c.protocolFinality.finalized.inclusionAtOrBelow === true, false);
  }
  // an unreadable re-check is unresolved, not complete
  const y = await world(); let after = false; y.hooks.onRead = (m, p) => { if (m === 'eth_call') after = true; if (after && m === 'eth_getBlockByNumber' && p[0] === toHex(1000n)) throw { code: -32000, message: 'node went away' }; return undefined; };
  const u = await verify(y); assert.equal(u.status, 'unresolved'); assert.equal(u.executionObservedAndKeyStatesVerified, false);
});
