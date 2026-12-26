// Shared setup for scripts that talk to BSC testnet.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { MemoryStorage, ZamaSDK } from '@zama-fhe/sdk';
import { bscTestnet as zamaBscTestnet } from '@zama-fhe/sdk/chains';
import { node } from '@zama-fhe/sdk/node';
import { createConfig } from '@zama-fhe/sdk/viem';
import { createPublicClient, createWalletClient, http, parseAbi } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { bscTestnet } from 'viem/chains';

export { artifact } from './artifact.mjs';

const envPath = fileURLToPath(new URL('../.env', import.meta.url));
if (existsSync(envPath)) process.loadEnvFile(envPath);

export const RPC_URL = process.env.BSC_TESTNET_RPC_URL || 'https://bsc-testnet-rpc.publicnode.com';
export const ACL = '0x9Adac873Ae2f737AF011f0778305Cff0B220ac36';
export const CUSDC = '0xbD875FBC6048461f703691793049Da082CeF9e78';
export const USDC = '0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC';
export const FAR_FUTURE = 2 ** 40;
export const TERMS = { responseWindow: 3600, borrowerInterval: 86400, duration: 30 * 86400 };
export const usd = (n) => BigInt(n) * 1_000_000n;

export const erc20Abi = parseAbi([
  'function mint(address to, uint256 amount)',
  'function approve(address spender, uint256 amount) returns (bool)',
]);
export const tokenAbi = parseAbi([
  'function wrap(address to, uint256 amount) returns (bytes32)',
  'function setOperator(address operator, uint48 until)',
  'function confidentialBalanceOf(address account) view returns (bytes32)',
  'function confidentialTransfer(address to, bytes32 encryptedAmount, bytes inputProof) returns (bytes32)',
]);
export const aclAbi = parseAbi([
  'function allow(bytes32 handle, address account)',
  'function persistAllowed(bytes32 handle, address account) view returns (bool)',
  'error SenderNotAllowed(address sender)',
]);

export const publicClient = createPublicClient({ chain: bscTestnet, transport: http(RPC_URL, { timeout: 30_000 }) });

export async function assertTestnet() {
  const id = await publicClient.getChainId();
  if (id !== 97) throw new Error(`Refusing to run: chain id is ${id}, expected 97 (BSC testnet).`);
}

export function account(name) {
  const key = process.env[name];
  if (!key) throw new Error(`${name} is not set. Run "npm run wallets" first.`);
  return privateKeyToAccount(key);
}

export const wallet = (acct) => createWalletClient({ account: acct, chain: bscTestnet, transport: http(RPC_URL) });

export const zama = (acct) =>
  new ZamaSDK(
    createConfig({
      chains: [{ ...zamaBscTestnet, network: RPC_URL }],
      publicClient,
      walletClient: wallet(acct),
      storage: new MemoryStorage(),
      relayers: { [zamaBscTestnet.id]: node() },
    }),
  );

export const txUrl = (hash) => `https://testnet.bscscan.com/tx/${hash}`;
