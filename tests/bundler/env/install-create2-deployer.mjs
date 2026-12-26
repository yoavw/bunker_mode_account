// Installs the canonical deterministic deployment proxy (0x4e59b448...) on a dev chain with its standard keyless pre-signed transaction (Arachnid).
import { createPublicClient, createWalletClient, http, defineChain, parseEther } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
const chain = defineChain({ id: 1337, name: 'dev', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [process.env.RPC ?? 'http://127.0.0.1:8545'] } } });
const pub = createPublicClient({ chain, transport: http(process.env.RPC ?? 'http://127.0.0.1:8545') });
const ADDR = '0x4e59b44847b379578588920cA78FbF26c0B4956C';
if ((await pub.getCode({ address: ADDR })) !== undefined) { console.log('deployer already present'); process.exit(0); }
const funder = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const w = createWalletClient({ account: funder, chain, transport: http(process.env.RPC ?? 'http://127.0.0.1:8545') });
await pub.waitForTransactionReceipt({ hash: await w.sendTransaction({ to: '0x3fab184622dc19b6109349b94811493bf2a45362', value: parseEther('0.01') }) });
const RAW = '0xf8a58085174876e800830186a08080b853604580600e600039806000f350fe7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf31ba02222222222222222222222222222222222222222222222222222222222222222a02222222222222222222222222222222222222222222222222222222222222222';
const hash = await pub.sendRawTransaction({ serializedTransaction: RAW });
await pub.waitForTransactionReceipt({ hash });
const code = await pub.getCode({ address: ADDR });
console.log('deployer code length:', code ? (code.length - 2) / 2 : 0);
if (!code) process.exit(1);
