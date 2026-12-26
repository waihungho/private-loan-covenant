// Deploys to BSC testnet (chain 97) only and records the address in deployments/97.json.
// Usage: node scripts/deploy.mjs [CovenantFacility|BalanceAccessSpike]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

import { encodeDeployData, formatEther } from 'viem';

import { account, artifact, assertTestnet, CUSDC, publicClient, txUrl, wallet } from './lib.mjs';

const FOLDERS = { CovenantFacility: '', BalanceAccessSpike: 'spike/' };

export async function deploy(name) {
  if (!(name in FOLDERS)) throw new Error(`Unknown contract ${name}. Use one of: ${Object.keys(FOLDERS).join(', ')}`);
  await assertTestnet();
  const deployer = account('LENDER_PRIVATE_KEY');
  const { abi, bytecode } = artifact(name, FOLDERS[name]);

  const [gas, gasPrice, balance] = await Promise.all([
    publicClient.estimateGas({
      account: deployer.address,
      data: encodeDeployData({ abi, bytecode, args: [CUSDC] }),
      stateOverride: [{ address: deployer.address, balance: 10n ** 18n }],
    }),
    publicClient.getGasPrice(),
    publicClient.getBalance({ address: deployer.address }),
  ]);
  if (balance < gas * gasPrice) {
    throw new Error(`${deployer.address} has ${formatEther(balance)} tBNB but needs about ${formatEther(gas * gasPrice)}. Fund it from a BSC testnet faucet.`);
  }

  const hash = await wallet(deployer).deployContract({ abi, bytecode, args: [CUSDC] });
  console.log(`${name} deploy ${txUrl(hash)}`);
  const receipt = await publicClient.waitForTransactionReceipt({ hash, confirmations: 3 });
  if (receipt.status !== 'success') throw new Error(`${name} deployment reverted`);

  const file = new URL('../deployments/97.json', import.meta.url);
  mkdirSync(new URL('.', file), { recursive: true });
  const all = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  all[name] = { address: receipt.contractAddress, tx: hash, block: Number(receipt.blockNumber), token: CUSDC };
  writeFileSync(file, `${JSON.stringify(all, null, 2)}\n`);
  console.log(`${name} address ${receipt.contractAddress}`);
  return receipt.contractAddress;
}

if (import.meta.main ?? process.argv[1]?.endsWith('deploy.mjs')) {
  await deploy(process.argv[2] ?? 'CovenantFacility').catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
