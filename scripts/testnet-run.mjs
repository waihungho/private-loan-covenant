// Real end-to-end run on BSC testnet with the throwaway wallets: spike, pass, fail, and decryption
// by the lender through Zama's relayer. Needs about 0.01 tBNB in the lender wallet.
// Mints free USDCMock. Writes the transaction list to deployments/97-run.json.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';

import { formatEther, parseEther } from 'viem';

import { deploy } from './deploy.mjs';
import {
  account, ACL, aclAbi, artifact, assertTestnet, CUSDC, erc20Abi, FAR_FUTURE, publicClient, TERMS, tokenAbi, txUrl, USDC, usd,
  wallet, zama,
} from './lib.mjs';

await assertTestnet();
const lender = account('LENDER_PRIVATE_KEY');
const borrower = account('BORROWER_PRIVATE_KEY');
const sdks = { [lender.address]: zama(lender), [borrower.address]: zama(borrower) };
const log = [];
const record = (step, detail) => {
  log.push({ step, ...detail });
  console.log(step, detail.tx ?? JSON.stringify(detail.value));
};

async function mined(step, hash) {
  const receipt = await publicClient.waitForTransactionReceipt({ hash, confirmations: 3 });
  if (receipt.status !== 'success') throw new Error(`${step} reverted: ${txUrl(hash)}`);
  record(step, { tx: txUrl(hash), gas: Number(receipt.gasUsed) });
}
async function send(step, from, address, abi, functionName, args) {
  await publicClient.simulateContract({ account: from.address, address, abi, functionName, args }); // readable revert reasons
  await mined(step, await wallet(from).writeContract({ address, abi, functionName, args }));
}
const read = (address, abi, functionName, args = []) => publicClient.readContract({ address, abi, functionName, args });
const encrypt = (who, contractAddress, amounts) =>
  sdks[who.address].encrypt({
    values: amounts.map((value) => ({ value, type: 'euint64' })), contractAddress, userAddress: who.address,
  });
const decrypt = async (who, encryptedValue, contractAddress) =>
  (await sdks[who.address].decryption.decryptValues([{ encryptedValue, contractAddress }]))[encryptedValue];
const balanceHandle = (who) => read(CUSDC, tokenAbi, 'confidentialBalanceOf', [who.address]);
const grant = async (step, spender) =>
  send(step, borrower, ACL, aclAbi, 'allow', [await balanceHandle(borrower), spender]);

async function shield(who, amount) {
  await send('mint test USDC', who, USDC, erc20Abi, 'mint', [who.address, amount]);
  await send('approve wrapper', who, USDC, erc20Abi, 'approve', [CUSDC, amount]);
  await send('wrap to cUSDC', who, CUSDC, tokenAbi, 'wrap', [who.address, amount]);
}

const covenantAbi = artifact('CovenantFacility').abi;
const spikeAbi = artifact('BalanceAccessSpike', 'spike/').abi;

try {
  const spike = await deploy('BalanceAccessSpike');
  const covenant = await deploy('CovenantFacility');

  if ((await publicClient.getBalance({ address: borrower.address })) < parseEther('0.002')) {
    await mined('send test gas to borrower', await wallet(lender).sendTransaction({ to: borrower.address, value: parseEther('0.003') }));
  }
  await shield(lender, usd(300));
  await shield(borrower, usd(1500));

  // Spike: the borrower's wallet lets a contract compare its balance.
  await grant('spike: borrower grants balance access', spike);
  await send('spike: compare', borrower, spike, spikeAbi, 'checkAtLeast', [usd(1000)]);
  const spikeResult = await decrypt(borrower, await read(spike, spikeAbi, 'lastResult'), spike);
  record('spike: decrypted result', { value: spikeResult });
  assert.equal(spikeResult, true);

  // Facility: total 300, tranche 100, floor 1,000.
  await send('lender approves covenant as operator', lender, CUSDC, tokenAbi, 'setOperator', [covenant, FAR_FUTURE]);
  const terms = await encrypt(lender, covenant, [usd(300), usd(100), usd(1000)]);
  await send('propose', lender, covenant, covenantAbi, 'propose', [borrower.address, TERMS, ...terms.encryptedValues, terms.inputProof]);
  const id = await read(covenant, covenantAbi, 'facilityCount');
  await send('accept', borrower, covenant, covenantAbi, 'accept', [id]);

  const check = async (name, requestedBy, expected) => {
    if (requestedBy === 'lender') await send(`${name}: lender requests check`, lender, covenant, covenantAbi, 'requestCheck', [id]);
    await grant(`${name}: borrower grants balance access`, covenant);
    const checked = await balanceHandle(borrower);
    if (requestedBy === 'lender') {
      const { checkCount } = await read(covenant, covenantAbi, 'getFacility', [id]);
      await send(`${name}: borrower answers`, borrower, covenant, covenantAbi, 'submitCheck', [id, checkCount]);
    } else {
      await send(`${name}: borrower requests and answers`, borrower, covenant, covenantAbi, 'requestAndSubmitCheck', [id]);
    }
    const { checkCount, remaining } = await read(covenant, covenantAbi, 'getFacility', [id]);
    const result = await read(covenant, covenantAbi, 'getCheckResult', [id, checkCount]);
    const seen = {
      lenderSeesPassed: await decrypt(lender, result.passed, covenant),
      lenderSeesBalance: String(await decrypt(lender, result.disclosedBalance, covenant)),
      undrawnAfter: String(await decrypt(lender, remaining, covenant)),
      borrowerBalanceAfter: String(await decrypt(borrower, await balanceHandle(borrower), CUSDC)),
    };
    record(`${name}: decrypted`, { value: seen });
    assert.deepEqual(seen, expected);
    // Must be refused for lack of permission, not fail for some other reason such as a network error.
    await assert.rejects(decrypt(lender, checked, covenant), (e) => {
      let text = '';
      for (let x = e; x; x = x.cause) text += `${x.message}\n`;
      assert.match(text, /not authorized/);
      return true;
    });
    record(`${name}: lender refused the raw balance`, { value: true });
  };

  await check('pass', 'borrower', { lenderSeesPassed: true, lenderSeesBalance: '0', undrawnAfter: String(usd(200)), borrowerBalanceAfter: String(usd(1600)) });

  const spend = await encrypt(borrower, CUSDC, [usd(1200)]);
  await send('borrower spends 1,200', borrower, CUSDC, tokenAbi, 'confidentialTransfer', [lender.address, spend.encryptedValues[0], spend.inputProof]);
  await check('fail', 'lender', { lenderSeesPassed: false, lenderSeesBalance: String(usd(400)), undrawnAfter: '0', borrowerBalanceAfter: String(usd(400)) });

  console.log('\nEverything passed on BSC testnet.');
} finally {
  if (log.length) writeFileSync(new URL('../deployments/97-run.json', import.meta.url), `${JSON.stringify(log, null, 2)}\n`);
  for (const sdk of Object.values(sdks)) sdk.terminate();
  console.log(`Lender gas left: ${formatEther(await publicClient.getBalance({ address: lender.address }))} tBNB`);
}

process.exit(0);
