#!/usr/bin/env node
// Minimal example for an EXTERNAL wallet developer: derive, build, hash, sign and submit ONE Bunker UserOperation with @bunker/core and viem only.
//
// UNSAFE FOR PRODUCTION. This shows the signature primitive, not a wallet. A safe Bunker wallet must also own a durable exposure journal: durably record the intent
// (signing key and replacement) BEFORE signing, durably record the signature BEFORE disclosing it, refuse to sign with a key that has an unresolved attempt, never reuse a
// replacement reserved for another operation, and treat the key as exposed until its retirement is included AND confirmed (PROJECT_SPEC.md §10, docs/INTEGRATORS.md).
// It uses the PUBLIC Hardhat test mnemonic and the public Hardhat funder key, so it REFUSES to run on any chain other than a local development chain (1337 or 31337).
//
//   1. node examples/external-wallet.mjs setup  --factory 0x… [--rpc http://127.0.0.1:8545]      # creates + funds the example account on the LOCAL chain (public dev funder key)
//   2. node examples/external-wallet.mjs run    --factory 0x… [--rpc …] [--bundler http://127.0.0.1:3000] [--submit]
//
// `run` always prints the unsigned operation, its hash (cross-checked against EntryPoint.getUserOpHash), the signature and the signed operation. It sends nothing unless --submit is
// given. With --submit it reports whether the bundler ACCEPTED or REJECTED the operation (acceptance is not inclusion), then watches for inclusion and for the signing key to read as
// RETIRED (state 2), and prints the independent commands to check the same facts without this script.
import { createPublicClient, createWalletClient, http, toHex, parseAbi, parseEther, getAddress, keccak256, toBytes, defineChain } from 'viem';
import { mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';
import {
  Role, bunkerPathString, accountSaltPreimage, ENTRYPOINT_V09, getUserOpHash, packAccountGasLimits, packGasFees,
  encodeRotateAndExecute, signUserOpHash, recoverSigner,
} from '@bunker/core';

const cmd = ['setup', 'run'].includes(process.argv[2]) ? process.argv[2] : 'run';
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i < 0 ? d : process.argv[i + 1]; };
const json = (o) => JSON.stringify(o, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2);

const MNEMONIC = 'test test test test test test test test test test test junk'; // PUBLIC test fixture: never use with real funds
const FUNDER = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'; // PUBLIC Hardhat account #0 key
const LOCAL_CHAINS = new Set([1337, 31337]);
const chainId = Number(arg('chain-id', '1337'));
const rpc = arg('rpc', 'http://127.0.0.1:8545'); const bundler = arg('bundler', 'http://127.0.0.1:3000');
const family = Number(arg('family', '0')); const index = Number(arg('index', '900')); // account index 900: unlikely to collide with the CLI's default account 0
if (!LOCAL_CHAINS.has(chainId)) throw new Error(`refusing to run: chain id ${chainId} is not a local development chain (this example uses a PUBLIC test mnemonic)`);
const factory = getAddress(arg('factory') ?? (() => { throw new Error('--factory 0x… is required (tests/wallet/dev-setup.sh prints it; .bunker-dev/factory.txt)'); })());

const chain = defineChain({ id: chainId, name: 'local', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
const pub = createPublicClient({ chain, transport: http(rpc) });
if ((await pub.getChainId()) !== chainId) throw new Error(`the RPC serves chain ${await pub.getChainId()}, not ${chainId}: refusing`);

const factoryAbi = parseAbi(['function createAccount(address[] keys, bytes32 salt) returns (address)', 'function getAddress(address[] keys, bytes32 salt) view returns (address)']);
const epAbi = parseAbi(['function getNonce(address,uint192) view returns (uint256)', 'function balanceOf(address) view returns (uint256)', 'function depositTo(address) payable',
  'function getUserOpHash((address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData,bytes signature)) view returns (bytes32)']);
const accountAbi = parseAbi(['function keys(address) view returns (uint8)']);

// 1. Derive keys. The path comes from @bunker/core (docs/KEY_DERIVATION.md); a hardware wallet would be asked for the ADDRESS of the same path instead.
const id = (role, key) => ({ family, chainId, index, role, key });
const derive = (role, key) => mnemonicToAccount(MNEMONIC, { path: bunkerPathString(id(role, key)) });
const initialKeys = [derive(Role.rotating, 0).address, derive(Role.emergency, 0).address]; // convention: [rotating(0), emergency(0)]
const salt = keccak256(toBytes(accountSaltPreimage(family, index)));
const account = await pub.readContract({ address: factory, abi: factoryAbi, functionName: 'getAddress', args: [initialKeys, salt] });

if (cmd === 'setup') {
  // Reproducible setup of the example account on the local chain: deploy through the factory, fund its native balance and its EntryPoint deposit (a counterfactual,
  // ETH-only start is also possible: PROJECT_SPEC.md §5). Idempotent.
  const w = createWalletClient({ account: privateKeyToAccount(FUNDER), chain, transport: http(rpc) });
  if ((await pub.getCode({ address: account })) === undefined) {
    await pub.waitForTransactionReceipt({ hash: await w.writeContract({ address: factory, abi: factoryAbi, functionName: 'createAccount', args: [initialKeys, salt] }) });
  }
  if ((await pub.getBalance({ address: account })) < parseEther('0.01')) await pub.waitForTransactionReceipt({ hash: await w.sendTransaction({ to: account, value: parseEther('0.05') }) });
  if ((await pub.readContract({ address: ENTRYPOINT_V09, abi: epAbi, functionName: 'balanceOf', args: [account] })) < parseEther('0.01')) await pub.waitForTransactionReceipt({ hash: await w.writeContract({ address: ENTRYPOINT_V09, abi: epAbi, functionName: 'depositTo', args: [account], value: parseEther('0.1') }) });
  console.log(`example account ${account} (index ${index}) deployed and funded; initial keys ${initialKeys.join(', ')}`);
  process.exit(0);
}

if ((await pub.getCode({ address: account })) === undefined) throw new Error(`the example account ${account} does not exist: run the setup subcommand first`);

// Find the ACTIVE rotating key of this account (key counter k): the lowest k whose state is 1. A real wallet takes this from its journal, not by scanning.
let k = 0; while ((await pub.readContract({ address: account, abi: accountAbi, functionName: 'keys', args: [derive(Role.rotating, k).address] })) === 2) k++;
const current = derive(Role.rotating, k), next = derive(Role.rotating, k + 1);
if ((await pub.readContract({ address: account, abi: accountAbi, functionName: 'keys', args: [current.address] })) !== 1) throw new Error(`rotating key ${k} is not active: this example account has no usable rotating key`);
console.log(`account      ${account}\nsigning key  ${current.address}  ${bunkerPathString(id(Role.rotating, k))}\nreplacement  ${next.address}  ${bunkerPathString(id(Role.rotating, k + 1))}`);

// 2. Encode the execution: rotateAndExecute(next, calls). The replacement is authorized IN THE SAME operation that retires the signer; userOpHash covers callData, hence `next`.
const to = getAddress(arg('to', '0x000000000000000000000000000000000000cafe'));
const callData = encodeRotateAndExecute(next.address, [{ target: to, value: BigInt(arg('value-wei', '1')), data: '0x' }]);

// 3. Assemble the PackedUserOperation (EntryPoint v0.9). FIXED DEMONSTRATION gas values for a local chain; see docs/GAS_ESTIMATION.md for real estimation.
const nonce = await pub.readContract({ address: ENTRYPOINT_V09, abi: epAbi, functionName: 'getNonce', args: [account, 0n] });
const GAS = { verification: 400_000n, call: 200_000n, preVerification: 120_000n, priority: 1_000_000_000n, maxFee: 3_000_000_000n };
const op = { sender: account, nonce, initCode: '0x', callData, accountGasLimits: packAccountGasLimits(GAS.verification, GAS.call), preVerificationGas: GAS.preVerification, gasFees: packGasFees(GAS.priority, GAS.maxFee), paymasterAndData: '0x' };
console.log(`\nUNSIGNED operation (nothing is signed or sent yet):\n${json(op)}`);

// 4. Hash with the STANDARD EntryPoint v0.9 userOpHash and cross-check against the EntryPoint itself.
const hash = getUserOpHash({ userOp: op, entryPoint: ENTRYPOINT_V09, chainId });
const onChain = await pub.readContract({ address: ENTRYPOINT_V09, abi: epAbi, functionName: 'getUserOpHash', args: [{ ...op, signature: '0x' }] });
if (onChain !== hash) throw new Error(`hash mismatch: local ${hash}, EntryPoint ${onChain}`);
console.log(`\nuserOpHash   ${hash}   (matches EntryPoint.getUserOpHash)`);

// 5. >>> A safe wallet persists the signing INTENT (key, replacement, hash) HERE, then signs, then persists the SIGNATURE before disclosing it. <<<
//    'personal' = ECDSA over the EIP-191 personal_sign wrapping of the 32-byte hash (v = 31/32): what hardware wallets can produce (PROJECT_SPEC.md §4).
//    A device shows this hash, not the operation: verify independently (packages/verifier) before approving on a device.
const signature = await signUserOpHash(toHex(current.getHdKey().privateKey), hash, 'personal');
if ((await recoverSigner(hash, signature))?.toLowerCase() !== current.address.toLowerCase()) throw new Error('the recovered signer is not the intended key');
console.log(`signature    ${signature}   (recovers to the signing key)\nSIGNED operation:\n${json({ ...op, signature })}`);

// 6. Submit through a bundler (EntryPoint v0.9 unpacked RPC form).
if (!process.argv.includes('--submit')) { console.log('\n(not submitted: pass --submit to send it to the bundler)'); process.exit(0); }
const rpcOp = { sender: op.sender, nonce: toHex(op.nonce), callData: op.callData, callGasLimit: toHex(GAS.call), verificationGasLimit: toHex(GAS.verification), preVerificationGas: toHex(GAS.preVerification), maxFeePerGas: toHex(GAS.maxFee), maxPriorityFeePerGas: toHex(GAS.priority), signature };
let res;
try { res = await (await fetch(bundler, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_sendUserOperation', params: [rpcOp, ENTRYPOINT_V09] }) })).json(); }
catch (e) { console.log(`\nbundler UNREACHABLE (${e.message}): UNKNOWN whether it saw the signature. Treat the key as possibly exposed.`); process.exit(2); }
if (res.error) { console.log(`\nbundler REJECTED the operation: ${JSON.stringify(res.error)}\n(the signature was still SENT to the bundler: a wallet must keep treating ${current.address} as possibly exposed)`); process.exit(1); }
console.log(`\nbundler ACCEPTED the operation (${res.result}). Acceptance is NOT inclusion: the signing key is still ACTIVE and exposed.`);

// 7. Watch for inclusion and for the signing key to read as RETIRED (2). Inclusion without retirement would be a bug; retirement observed at the chain tip may still reorganize.
const deadline = Date.now() + 60_000; let receipt;
while (Date.now() < deadline && !receipt) {
  receipt = (await (await fetch(bundler, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'eth_getUserOperationReceipt', params: [hash] }) })).json()).result;
  if (!receipt) await new Promise((r) => setTimeout(r, 1000));
}
if (!receipt) { console.log('not included within 60 s: still pending; the key stays ACTIVE and exposed. Re-check later with the commands below.'); }
else {
  const st = await pub.readContract({ address: account, abi: accountAbi, functionName: 'keys', args: [current.address] });
  console.log(`INCLUDED in block ${BigInt(receipt.receipt.blockNumber)}; application execution ${receipt.success ? 'succeeded' : 'REVERTED (the rotation still happened)'}; signing key state = ${st} (${st === 2 ? 'RETIRED at the chain tip: not yet confirmed/final' : 'NOT retired: investigate'})`);
}
console.log(`\nIndependent checks (no code of this repository):
  cast call ${account} "keys(address)(uint8)" ${current.address} --rpc-url ${rpc}     # 2 = retired
  cast call ${account} "keys(address)(uint8)" ${next.address} --rpc-url ${rpc}        # 1 = active
  curl -s ${bundler} -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_getUserOperationReceipt","params":["${hash}"]}'`);
