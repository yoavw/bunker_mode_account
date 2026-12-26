// Dev-chain harness (own copy of what is needed from tests/bundler/e2e/lib.mjs). THE HARNESS MAY SIGN (test keys only); the library under test may not.
// Chain: own geth container bunker-geth-rec on 127.0.0.1:8646 (tests/recovery/env/up.sh).
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { createPublicClient, createWalletClient, http as viemHttp, defineChain, parseAbi, encodeAbiParameters, concat, encodeFunctionData, keccak256, toHex, pad, getAddress, decodeEventLog } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { getUserOpHash, signUserOpHash, encodeRotateAndExecute, encodeRetireKeysCall, encodeAddKeysCall, pack128 } from '@bunker/core';

export const RPC = process.env.BUNKER_REC_RPC ?? 'http://127.0.0.1:8646';   // override to run next to another checkout
export const CHAIN_ID = 1337;
export const ENTRY_POINT = '0x433709009B8330FDa32311DF1C2AFA402eD8D009';
export const chain = defineChain({ id: CHAIN_ID, name: 'dev', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
export const pub = createPublicClient({ chain, transport: viemHttp(RPC) });
const funder = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'); // public dev key, genesis-funded
export const wallet = createWalletClient({ account: funder, chain, transport: viemHttp(RPC) });
export const artifact = (file, name) => JSON.parse(readFileSync(new URL(`../../../contracts/out/${file}/${name}.json`, import.meta.url), 'utf8'));
export const factoryAbi = parseAbi(['function createAccount(address[] initialKeys, bytes32 salt) returns (address)', 'function getAddress(address[] initialKeys, bytes32 salt) view returns (address)', 'function ACCOUNT_IMPLEMENTATION() view returns (address)', 'event AccountCreated(address indexed account, address indexed implementation)']);
export const accountAbi = parseAbi(['function keys(address) view returns (uint8)', 'function upgradeToAndCall(address newImplementation, bytes data) payable']);
export const epAbi = parseAbi(['function getNonce(address sender, uint192 key) view returns (uint256)', 'function handleOps((address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData,bytes signature)[] ops, address beneficiary)']);

let nonceCursor = null;
async function send(tx) {
  const nonce = nonceCursor ?? await pub.getTransactionCount({ address: funder.address, blockTag: 'pending' });
  nonceCursor = nonce + 1;
  const hash = await wallet.sendTransaction({ gas: 8_000_000n, nonce, maxPriorityFeePerGas: 1_000_000_000n, ...tx });   // R5a: an explicit 1 gwei tip: a node started with a minimum miner tip (BUNKER_GETH_MINER_GASPRICE) never mines the node-suggested 1 wei tip
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`transaction failed: ${hash}`);
  return r;
}
export async function deploy(art, args = []) {
  const ctor = art.abi.find((x) => x.type === 'constructor');
  const data = args.length ? concat([art.bytecode.object, encodeAbiParameters(ctor.inputs, args)]) : art.bytecode.object;
  const r = await send({ data });
  return r.contractAddress;
}
export const transfer = (to, value) => send({ to, value });
/** R4a: an EIP-7702 set-code (type 4) transaction sent by the funded dev account (the sponsor); shares the nonce cursor of `send` */
export const sendAuthorized = (authorizationList, to) => send({ authorizationList, to, value: 0n, gas: 200_000n });
export async function createAccount(factory, keys, salt) {
  const predicted = await pub.readContract({ address: factory, abi: factoryAbi, functionName: 'getAddress', args: [keys, salt] });
  const r = await send({ to: factory, data: encodeFunctionData({ abi: factoryAbi, functionName: 'createAccount', args: [keys, salt] }) });
  return { account: predicted, block: r.blockNumber };
}
export const saltOf = (label) => keccak256(toHex(`bunker-recovery-devchain/${label}`));
export const keyOf = (label) => keccak256(toHex(`bunker-recovery-devchain/key/${label}`));
export const acct = (label) => { const pk = keyOf(label); return { ...privateKeyToAccount(pk), pk }; };

/** One operation, built and SIGNED BY THE HARNESS (typed v 27/28 or personal v 31/32), submitted through EntryPoint.handleOps from the plain funded EOA. Returns the receipt block. */
export async function rotate({ account, signer, next, calls = [], kind = 'typed' }) {
  const nonce = await pub.readContract({ address: ENTRY_POINT, abi: epAbi, functionName: 'getNonce', args: [account, 0n] });
  const base = (await pub.getBlock()).baseFeePerGas ?? 1_000_000_000n;
  const op = { sender: account, nonce, initCode: '0x', callData: encodeRotateAndExecute(next, calls), accountGasLimits: pack128(600_000n, 600_000n), preVerificationGas: 100_000n, gasFees: pack128(1_000_000_000n, base * 2n + 1_000_000_000n), paymasterAndData: '0x' };
  const hash = getUserOpHash({ userOp: op, chainId: CHAIN_ID, entryPoint: ENTRY_POINT });
  const signature = await signUserOpHash(signer.pk, hash, kind);
  const r = await send({ to: ENTRY_POINT, data: encodeFunctionData({ abi: epAbi, functionName: 'handleOps', args: [[{ ...op, signature }], funder.address] }) });
  return { block: r.blockNumber, userOpHash: hash };
}
/** R4a: a rotation operation built and SIGNED BY THE HARNESS (test key), NOT submitted: for the tests that choose the submitter (e.g. an EIP-7702-delegated EOA). */
export async function signedRotateOp({ account, signer, next, calls = [], kind = 'personal' }) {
  const nonce = await pub.readContract({ address: ENTRY_POINT, abi: epAbi, functionName: 'getNonce', args: [account, 0n] });
  const base = (await pub.getBlock()).baseFeePerGas ?? 1_000_000_000n;
  const op = { sender: account, nonce, initCode: '0x', callData: encodeRotateAndExecute(next, calls), accountGasLimits: pack128(600_000n, 600_000n), preVerificationGas: 100_000n, gasFees: pack128(1_000_000_000n, base * 2n + 1_000_000_000n), paymasterAndData: '0x' };
  const hash = getUserOpHash({ userOp: op, chainId: CHAIN_ID, entryPoint: ENTRY_POINT });
  return { op: { ...op, signature: await signUserOpHash(signer.pk, hash, kind) }, userOpHash: hash };
}
export const handleOpsData = (ops, beneficiary) => encodeFunctionData({ abi: epAbi, functionName: 'handleOps', args: [ops, beneficiary] });
export { funder, wallet as funderWallet };

/** R2a: submit already-signed operations (built and signed by the LIBRARY UNDER TEST or by the harness) through handleOps from the plain funded EOA. THE LIBRARY NEVER SUBMITS; only this harness does. */
export const packOp = (op, signature) => ({ sender: op.sender, nonce: op.nonce, initCode: '0x', callData: op.callData, accountGasLimits: pack128(op.verificationGasLimit, op.callGasLimit), preVerificationGas: op.preVerificationGas, gasFees: pack128(op.maxPriorityFeePerGas, op.maxFeePerGas), paymasterAndData: '0x', signature });
const evAbi = parseAbi(['event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)', 'event UserOperationRevertReason(bytes32 indexed userOpHash, address indexed sender, uint256 nonce, bytes revertReason)']);
export async function submitOps(ops) {
  const r = await send({ to: ENTRY_POINT, data: encodeFunctionData({ abi: epAbi, functionName: 'handleOps', args: [ops, funder.address] }) });
  const events = r.logs.filter((l) => l.address.toLowerCase() === ENTRY_POINT.toLowerCase()).map((l) => { try { return decodeEventLog({ abi: evAbi, data: l.data, topics: l.topics }); } catch { return null; } }).filter(Boolean);
  return { block: r.blockNumber, events, ops: events.filter((e) => e.eventName === 'UserOperationEvent').map((e) => ({ hash: e.args.userOpHash, success: e.args.success, gasUsed: e.args.actualGasUsed })), reverted: events.filter((e) => e.eventName === 'UserOperationRevertReason').length };
}
/** the harness's OWN rotation on an alternative nonce lane (so it can run "concurrently" with a plan built on lane 0): signed with a test key */
export async function rotateOnLane({ account, signer, next, calls = [], lane = 1n }) {
  const seq = await pub.readContract({ address: ENTRY_POINT, abi: epAbi, functionName: 'getNonce', args: [account, lane] });
  const base = (await pub.getBlock()).baseFeePerGas ?? 1_000_000_000n;
  const op = { sender: account, nonce: seq, initCode: '0x', callData: encodeRotateAndExecute(next, calls), accountGasLimits: pack128(600_000n, 600_000n), preVerificationGas: 100_000n, gasFees: pack128(1_000_000_000n, base * 2n + 1_000_000_000n), paymasterAndData: '0x' };
  const hash = getUserOpHash({ userOp: op, chainId: CHAIN_ID, entryPoint: ENTRY_POINT });
  return submitOps([{ ...op, signature: await signUserOpHash(signer.pk, hash, 'personal') }]);
}
export const retireCall = encodeRetireKeysCall;
export const addCall = encodeAddKeysCall;
export const upgradeCall = (account, impl) => ({ target: account, value: 0n, data: encodeFunctionData({ abi: accountAbi, functionName: 'upgradeToAndCall', args: [impl, '0x'] }) });
export const keyState = (account, key, blockNumber) => pub.readContract({ address: account, abi: accountAbi, functionName: 'keys', args: [key], ...(blockNumber ? { blockNumber } : {}) });
export const head = () => pub.getBlockNumber();
export async function mine(n = 1) { for (let i = 0; i < n; i++) await transfer('0x000000000000000000000000000000000000dEaD', 1n); }

/** fetch for the library under test (the library takes an injected fetch) */
export const nodeFetch = (url, init) => fetch(url, init);

/** A small wrapping HTTP proxy in front of the chain. `behave(req)` may rewrite a JSON-RPC request or answer it; every request is recorded. */
export function startProxy(behave = () => undefined) {
  const log = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      const handle = async (r) => {
        log.push(r);
        const ans = await behave(r);
        if (ans?.error) return { jsonrpc: '2.0', id: r.id, error: ans.error };
        if (ans && 'result' in ans) return { jsonrpc: '2.0', id: r.id, result: ans.result };
        const up = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(r) });
        return up.json();
      };
      const j = JSON.parse(body);
      const out = Array.isArray(j) ? await Promise.all(j.map(handle)) : await handle(j);
      res.setHeader('content-type', 'application/json'); res.setHeader('access-control-allow-origin', '*'); res.end(JSON.stringify(out));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, log, close: () => new Promise((r) => server.close(r)) })));
}
export { getAddress, pad, toHex, decodeEventLog, keccak256, encodeFunctionData };
