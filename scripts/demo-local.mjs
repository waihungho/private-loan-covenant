// Runs the web demo against a local Hardhat node with Zama's cleartext mock.
// Starts the node, deploys, funds the borrower with test money, then serves the page.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  CLEARTEXT_DECRYPTION_ADDRESS, CLEARTEXT_GATEWAY_CHAIN_ID, CLEARTEXT_INPUT_VERIFICATION_ADDRESS,
} from '@fhevm/host-contracts-cleartext/ts';
import { createPublicClient, createWalletClient, http } from 'viem';
import { hardhat } from 'viem/chains';
import { createServer } from 'vite';

import { artifact } from './artifact.mjs';

const RPC = 'http://127.0.0.1:8545';
const client = createPublicClient({ chain: hardhat, transport: http(RPC, { retryCount: 0 }) });
const isUp = () => client.getChainId().then(() => true, () => false);

if (await isUp()) {
  console.error('Something already uses port 8545. Stop it first.');
  process.exit(1);
}
const root = fileURLToPath(new URL('..', import.meta.url));
const node = spawn(process.execPath, ['node_modules/hardhat/dist/src/cli.js', 'node'], { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] });
let output = '';
node.stdout.on('data', (d) => (output += d));
let server;
const stop = async (code = 0) => {
  node.kill();
  await server?.close();
  process.exit(code);
};
process.on('SIGINT', () => stop());
process.on('SIGTERM', () => stop());
node.on('exit', () => {
  console.error(`The Hardhat node stopped.\n${output}`);
  process.exit(1);
});

try {
  // The plugin deploys the FHEVM mock after the RPC opens, so wait for the ACL contract, not just the port.
  const acl = '0x50157CFfD6bBFA2DECe204a89ec419c23ef5755D';
  const until = Date.now() + 60_000;
  while (!(await client.getCode({ address: acl }).catch(() => undefined))) {
    if (Date.now() > until) throw new Error(`The Hardhat node did not start in time.\n${output}`);
    await new Promise((r) => setTimeout(r, 500));
  }
  const [deployer, borrower] = await client.request({ method: 'eth_accounts' });
  const wallet = createWalletClient({ account: deployer, chain: hardhat, transport: http(RPC) });
  const deploy = async (name, folder, args) => {
    const { abi, bytecode } = artifact(name, folder);
    const hash = await wallet.deployContract({ abi, bytecode, args });
    return { abi, address: (await client.waitForTransactionReceipt({ hash })).contractAddress };
  };
  const token = await deploy('MockConfidentialUSDC', 'mocks/', []);
  const covenant = await deploy('CovenantFacility', '', [token.address]);
  const hash = await wallet.writeContract({ ...token, functionName: 'mint', args: [borrower, 1_500_000_000n] });
  await client.waitForTransactionReceipt({ hash });

  // Keep the chain clock a little ahead, so decryption permits signed "now" are never in its future.
  await client.request({ method: 'evm_increaseTime', params: [60] });
  await client.request({ method: 'evm_mine' });

  process.env.VITE_LOCAL = JSON.stringify({
    token: token.address,
    covenant: covenant.address,
    // The SDK's hardhat preset lists other gateway addresses than Zama's v0.14 mock, and signatures cover them.
    gateway: {
      gatewayChainId: Number(CLEARTEXT_GATEWAY_CHAIN_ID),
      verifyingContractAddressDecryption: CLEARTEXT_DECRYPTION_ADDRESS,
      verifyingContractAddressInputVerification: CLEARTEXT_INPUT_VERIFICATION_ADDRESS,
    },
  });
  server = await createServer({ configFile: `${root}web/vite.config.ts`, server: { host: '127.0.0.1', port: 5173 } });
  await server.listen();
  console.log(`Demo ready at ${server.resolvedUrls.local[0]}  (Ctrl-C stops the page and the node)`);
} catch (e) {
  console.error(e.message);
  await stop(1);
}
