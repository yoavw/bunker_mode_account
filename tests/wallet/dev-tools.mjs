#!/usr/bin/env node
// Dev-chain helpers for the interactive procedures (docs/SOFTWARE_E2E.md, docs/HARDWARE_E2E.md, docs/DEV_ENVIRONMENT.md). The dev funder key is PUBLIC.
//   register                       record the CREATE2-deployed implementation + factory and deploy the test assets (reverter, ERC-20/721/1155)
//   chain                          chain id, block, block-1 hash, whether EntryPoint / factory / assets exist (did chain state survive a restart?)
//   fund ADDR [ETH]                send test ETH from the dev funder
//   balances ACCOUNT [EOA]         account native balance, its EntryPoint deposit, EOA balance
//   keystate ACCOUNT ADDR          the account's keys(ADDR) (0 unused, 1 active, 2 retired) and its ERC-1967 implementation, read directly from the chain
//   mint erc20|erc721|erc1155 TO N|ID [AMOUNT]    mint test assets;   holdings TO [ID ...]   show them (ERC-721 ids default 1 2 3)
//   txpool | tx HASH               pending/queued transactions; state of one transaction (mined, pending, replaced/unknown)
//   sig "boom()"                   4-byte selector of a function signature
import { readFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { concat, encodeAbiParameters, getContractAddress, keccak256, parseEther, formatEther, stringToHex, toFunctionSelector, getAddress } from 'viem';
import * as L from '../bundler/e2e/lib.mjs';
import { ENTRYPOINT_V09 } from '@bunker/core';

const DIR = new URL('../../.bunker-dev/', import.meta.url);
const file = (n) => new URL(n, DIR);
const read = (n) => (existsSync(file(n)) ? readFileSync(file(n), 'utf8').trim() : null);
const save = (n, v) => { mkdirSync(DIR, { recursive: true }); writeFileSync(file(n), v); };
const CREATE2 = '0x4e59b44847b379578588920cA78FbF26c0B4956C';
const create2 = (salt, initCode) => getContractAddress({ opcode: 'CREATE2', from: CREATE2, salt, bytecode: initCode });
const [cmd, a, b, c, d] = process.argv.slice(2);
const code = async (addr) => { const x = await L.pub.getCode({ address: addr }); return !!x && x !== '0x'; };
import { parseAbi } from 'viem';
const mintAbi = parseAbi(['function mint(address,uint256)', 'function mint(address,uint256,uint256)', 'function balanceOf(address) view returns (uint256)', 'function balanceOf(address,uint256) view returns (uint256)', 'function ownerOf(uint256) view returns (address)']);

if (cmd === 'register') {
  const impArt = L.art('SimpleBunkerModeAccount.sol', 'SimpleBunkerModeAccount'); const facArt = L.art('BunkerAccountFactory.sol', 'BunkerAccountFactory');
  const encEp = encodeAbiParameters([{ type: 'address' }], [ENTRYPOINT_V09]);
  const impl = create2(keccak256(stringToHex('bunker-mode/SimpleBunkerModeAccount/v1')), concat([impArt.bytecode.object, encEp]));
  const factory = create2(keccak256(stringToHex('bunker-mode/BunkerAccountFactory/v1')), concat([facArt.bytecode.object, encodeAbiParameters([{ type: 'address' }], [impl])]));
  if (!(await code(impl)) || !(await code(factory))) { console.error(`the CREATE2 deployment is missing on this chain (implementation ${impl}, factory ${factory}): run tests/wallet/dev-setup.sh`); process.exit(1); }
  save('implementation.txt', impl); save('factory.txt', factory);
  const assets = {};
  for (const [name, art] of [['reverter', ['TestAccounts.sol', 'Reverter']], ['token', ['TestAccounts.sol', 'TestToken']], ['nft', ['TestAccounts.sol', 'TestNft']], ['multi', ['TestAccounts.sol', 'TestMulti']]]) {
    const prev = read(`${name}.txt`);
    if (prev && (await code(prev))) { assets[name] = prev; continue; }
    assets[name] = await L.deploy(L.art(...art), []); save(`${name}.txt`, assets[name]);
  }
  await L.wallet.sendTransaction({ to: '0x000000000000000000000000000000000000cafe', value: 1n }); // the sink exists
  console.log(JSON.stringify({ implementation: impl, factory, ...assets, chainId: L.CHAIN_ID, savedTo: '.bunker-dev/*.txt' }, null, 2));
} else if (cmd === 'chain') {
  const id = await L.pub.getChainId(); const n = await L.pub.getBlockNumber(); const b1 = n >= 1n ? (await L.pub.getBlock({ blockNumber: 1n })).hash : '(none)';
  const f = read('factory.txt');
  console.log(`chain id ${id}  block ${n}  block-1 ${b1}`);
  console.log(`EntryPoint v0.9.0 code: ${await code(ENTRYPOINT_V09) ? 'present' : 'MISSING'}`);
  console.log(`CREATE2 deployer: ${await code(CREATE2) ? 'present' : 'MISSING'}`);
  console.log(`factory ${f ?? '(not registered)'}: ${f ? ((await code(f)) ? 'code present (chain state survived)' : 'NO CODE: this chain was reset; run tests/wallet/dev-setup.sh and start new wallet state') : '-'}`);
  for (const nme of ['reverter', 'token', 'nft', 'multi']) { const x = read(`${nme}.txt`); console.log(`${nme}: ${x ?? '-'} ${x ? ((await code(x)) ? 'present' : 'MISSING') : ''}`); }
} else if (cmd === 'fund') {
  const h = await L.wallet.sendTransaction({ to: getAddress(a), value: parseEther(b ?? '1') });
  await L.pub.waitForTransactionReceipt({ hash: h });
  console.log(`sent ${b ?? '1'} ETH to ${a} in ${h}`);
} else if (cmd === 'balances') {
  const dep = await L.pub.readContract({ address: ENTRYPOINT_V09, abi: L.epAbi, functionName: 'balanceOf', args: [a] });
  console.log(`account ${a}\n  native balance (spendable by its calls) ${formatEther(await L.pub.getBalance({ address: a }))}\n  EntryPoint deposit (pays UserOperation gas) ${formatEther(dep)}`);
  if (b) console.log(`submission EOA ${b}\n  native balance ${formatEther(await L.pub.getBalance({ address: b }))}`);
} else if (cmd === 'keystate') {
  const slot = await L.pub.getStorageAt({ address: a, slot: '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc' });
  const st = Number(await L.pub.readContract({ address: a, abi: L.accAbi, functionName: 'keys', args: [b] }));
  console.log(`keys(${getAddress(b)}) = ${st} (${['never authorised', 'ACTIVE', 'RETIRED (permanent)'][st]})   implementation ${getAddress(`0x${slot.slice(-40)}`)}`);
} else if (cmd === 'mint') {
  const to = getAddress(b); const t = read({ erc20: 'token.txt', erc721: 'nft.txt', erc1155: 'multi.txt' }[a]);
  const args = a === 'erc1155' ? [to, BigInt(c), BigInt(d ?? 1)] : [to, a === 'erc20' ? parseEther(c) : BigInt(c)];
  await L.pub.waitForTransactionReceipt({ hash: await L.wallet.writeContract({ address: t, abi: mintAbi, functionName: 'mint', args }) });
  console.log(`minted ${a} to ${to} (contract ${t})`);
} else if (cmd === 'holdings') {
  const to = getAddress(a);
  const tok = read('token.txt'), nft = read('nft.txt'), multi = read('multi.txt');
  console.log(`ERC-20  ${tok}: ${formatEther(await L.pub.readContract({ address: tok, abi: mintAbi, functionName: 'balanceOf', args: [to] }))}`);
  for (const id of (process.argv.length > 4 ? process.argv.slice(4).map(BigInt) : [1n, 2n, 3n])) { try { const o = await L.pub.readContract({ address: nft, abi: mintAbi, functionName: 'ownerOf', args: [id] }); console.log(`ERC-721 ${nft} #${id}: owner ${o}${o === to ? '  <- this address' : ''}`); } catch { /* not minted */ } }
  console.log(`ERC-1155 ${multi} id 1: ${await L.pub.readContract({ address: multi, abi: mintAbi, functionName: 'balanceOf', args: [to, 1n] })}`);
} else if (cmd === 'txpool') {
  const r = await (await fetch(L.GETH, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'txpool_status', params: [] }) })).json();
  console.log(`transaction pool: pending ${Number(r.result.pending)}, queued ${Number(r.result.queued)}`);
} else if (cmd === 'tx') {
  try { const r = await L.pub.getTransactionReceipt({ hash: a }); console.log(`${a}: mined in block ${r.blockNumber}, status ${r.status}, gas used ${r.gasUsed}`); }
  catch { try { const t = await L.pub.getTransaction({ hash: a }); console.log(`${a}: PENDING in the pool (nonce ${t.nonce}, maxFeePerGas ${t.maxFeePerGas} wei)`); } catch { console.log(`${a}: unknown to the node (never seen, or replaced and dropped)`); } }
} else if (cmd === 'sig') console.log(toFunctionSelector(a));
else console.log('usage: dev-tools.mjs register | chain | fund ADDR [ETH] | balances ACCOUNT [EOA] | keystate ACCOUNT ADDR | mint erc20|erc721|erc1155 TO N [AMOUNT] | holdings ADDR | sig "f()"');
