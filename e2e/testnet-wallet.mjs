// Drives the production testnet build in an isolated browser with the test wallet. Chain 97 only.
//   npm run e2e:wallet            connection and network checks, sends nothing
//   npm run e2e:wallet -- --flow  also runs two real loans (about 0.001 tBNB)
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright-core';
import { formatEther, parseEther } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { preview } from 'vite';

import { account, ACL, artifact, assertTestnet, CUSDC, publicClient, RPC_URL, USDC, wallet as signer } from '../scripts/lib.mjs';
import { TestWallet } from './test-wallet.mjs';

const flow = process.argv.includes('--flow');
const root = fileURLToPath(new URL('..', import.meta.url));
const shots = process.env.E2E_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const covenant = JSON.parse(readFileSync(`${root}deployments/97.json`, 'utf8')).CovenantFacility.address;

await assertTestnet();
const accounts = {
  lender: account('LENDER_PRIVATE_KEY'),
  borrower: account('BORROWER_PRIVATE_KEY'),
  outsider: privateKeyToAccount(generatePrivateKey()), // Only signs a decryption request, so it needs no gas.
};
const payers = [accounts.lender, accounts.borrower];
const balances = () => Promise.all(payers.map((a) => publicClient.getBalance({ address: a.address })));
const before = await balances();
// The flow needs borrowers who never held the token, so it makes two and lends them gas. They return what is left.
const GAS = parseEther('0.0006');
const fresh = flow ? [1, 2].map(() => privateKeyToAccount(generatePrivateKey())) : [];
if (flow) assert(before[0] > parseEther('0.002'), `Lender has only ${formatEther(before[0])} tBNB, needs 0.002`);
const settle = async (hash) => {
  const receipt = await publicClient.waitForTransactionReceipt({ hash, confirmations: 3 });
  assert.equal(receipt.status, 'success');
};

for (const file of readdirSync(`${root}web/dist`, { recursive: true, withFileTypes: true }).filter((f) => f.isFile())) {
  const text = readFileSync(`${file.parentPath}/${file.name}`, 'latin1');
  assert(!/covenantTestWallet|_PRIVATE_KEY/.test(text), `Test-only code found in the build: ${file.name}`);
}

const server = await preview({ configFile: `${root}web/vite.config.ts`, preview: { host: '127.0.0.1', port: 5174, strictPort: true } });
const browser = await chromium.launch({ executablePath: process.env.E2E_BROWSER });
// Loan 5 belongs to these accounts. The newest loan may be anyone's.
const url = 'http://127.0.0.1:5174/?loan=5';
const start = Date.now();
const pass = (text) => console.log(`${String(Math.round((Date.now() - start) / 1000)).padStart(4)}s  ok  ${text}`);
let page;
const shot = (name) => shots && page.screenshot({ path: `${shots}/${name}.png`, fullPage: true });

try {
  const pageErrors = [];
  const openPage = async () => {
    page = await browser.newPage({ viewport: { width: 1280, height: 900 } }); // A fresh, empty profile.
    page.setDefaultTimeout(20_000);
    page.on('pageerror', (e) => pageErrors.push(e.message));
  };
  await openPage();

  const button = (name) => page.getByRole('button', { name, exact: true });
  const heading = (name) => page.locator('.now h2', { hasText: name });
  const alert = () => page.locator('.now [role=alert]');
  const says = async (locator, text, timeout) => {
    await locator.filter({ hasText: text }).waitFor({ timeout });
  };
  const idle = async (timeout = 150_000) => {
    await page.locator('.busy').waitFor({ state: 'detached', timeout });
  };
  const cell = (row, viewer) =>
    page.locator('tbody tr').filter({ has: page.locator('th', { hasText: row }) }).locator(`td[data-viewer="${viewer}"]`);
  const expectCell = (row, viewer, text) => says(cell(row, viewer).locator('.value'), text);
  const expectHidden = async (row, viewer) => {
    await cell(row, viewer).locator('.redacted').waitFor();
    assert.equal(await cell(row, viewer).locator('.value').count(), 0, `${viewer} must not see "${row}"`);
  };
  /** Presses a button and waits for the page to finish. Any on-screen error fails the test. */
  const press = async (name) => {
    const promptsBefore = wallet.prompts.length;
    await button(name).click();
    await page.waitForTimeout(100);
    await idle();
    if (await alert().count()) throw new Error(`"${name}" showed: ${await alert().innerText()}`);
    pass(`${name} (${wallet.prompts.length - promptsBefore} wallet prompts)`);
  };

  // ------------------------------------------------------------- connecting
  await page.goto(url);
  await button('Connect wallet').click();
  await says(alert(), 'No browser wallet found');
  pass('without a wallet the page explains what is missing');

  const walletOptions = { accounts, rpcUrl: RPC_URL, publicClient, allowedTo: [covenant, CUSDC, USDC, ACL] };
  let wallet = new TestWallet(walletOptions);
  await wallet.attach(page);
  await page.goto(url);

  wallet.rejectNext = 'eth_requestAccounts';
  await button('Connect wallet').click();
  await says(alert(), 'You cancelled the request');
  pass('declining to connect is explained');

  wallet.knowsBscTestnet = true;
  wallet.rejectNext = 'wallet_switchEthereumChain';
  await button('Connect wallet').click();
  await idle();
  const afterDecline = wallet.prompts.at(-1);
  assert.equal(afterDecline, 'wallet_switchEthereumChain', 'declining the switch must not trigger another prompt');
  await says(alert(), 'You cancelled the request');
  assert.equal(await button('Start a new loan').count(), 0, 'a wallet on the wrong network must not count as connected');
  pass('declining the network switch is explained and asks nothing else');

  wallet.knowsBscTestnet = false;
  await press('Connect wallet');
  assert.equal(wallet.chainId, 97);
  assert.equal(wallet.prompts.at(-1), 'wallet_addEthereumChain');
  await button('Start a new loan').waitFor();
  pass('a wallet without BSC testnet is offered it, then connects');

  // Permissions on the latest loan follow the selected account.
  await wallet.use('outsider');
  await button('Unlock my view').waitFor({ state: 'detached' });
  await press('Decrypt as an outsider');
  await says(page.locator('.probe'), 'Refused: this account has no permission', 60_000);
  pass('an outsider is refused by the live decryption service');
  await shot('outsider');

  await wallet.use('lender');
  assert(await button('Decrypt as an outsider').isDisabled(), 'the lender is not an outsider');
  await wallet.setChain(1);
  await press('Unlock my view');
  assert.equal(wallet.chainId, 97);
  await expectCell('Cash floor', 'Lender', '1,000');
  await expectHidden('Borrower’s cash now', 'Lender');
  pass('unlocking on the wrong network first switches the wallet back');
  assert.deepEqual(wallet.problems, [], 'the page asked for something a real wallet would refuse');
  const earlier = wallet;
  await page.close();

  // --------------------------------------------- Rabby with MetaMask beside it
  await openPage();
  wallet = new TestWallet({ ...walletOptions, rabby: true });
  await wallet.attach(page);
  await page.goto(url);
  await button('Connect MetaMask').waitFor();
  await button('Connect Rabby Wallet').waitFor();
  assert.equal(await button('Connect wallet').count(), 0);
  wallet.rejectNext = 'wallet_addEthereumChain';
  await button('Connect Rabby Wallet').click();
  await says(alert(), 'You cancelled the request');
  assert.equal(await button('Start a new loan').count(), 0, 'declining the new network must not count as connected');
  await press('Connect Rabby Wallet');
  assert.deepEqual(wallet.prompts, ['eth_requestAccounts', 'wallet_addEthereumChain', 'wallet_addEthereumChain']);
  assert.equal(wallet.chainId, 97);
  await says(page.locator('.now .account'), 'the lender of loan');
  pass('with two wallets installed, only the chosen one is used');

  await press('Unlock my view');
  await expectCell('Cash floor', 'Lender', '1,000');
  await wallet.use('borrower');
  await says(page.locator('.now .account'), 'the borrower of loan');
  await press('Unlock my view');
  await expectCell('Cash floor', 'Borrower', '1,000');
  await expectHidden('Borrower’s cash now', 'Lender');
  await wallet.use('outsider');
  await says(page.locator('.now .account'), 'not part of loan');
  await press('Decrypt as an outsider');
  await says(page.locator('.probe'), 'Refused: this account has no permission', 60_000);
  pass('one account at a time: each switch is followed without connecting again');

  // Rabby refuses a request for any account but the selected one. Here the page has not heard of the switch yet.
  wallet.active = accounts.lender;
  const typed = page.getByLabel('Borrower’s address');
  await typed.fill(accounts.borrower.address);
  await button('Start a new loan').click();
  await says(alert(), 'Your wallet is on a different account', 60_000);
  assert.deepEqual(wallet.problems.splice(0), ['from should be same as current address']);
  pass('a switch in the middle of a step is explained and sends nothing');
  await wallet.use('lender');
  await wallet.setChain(1);

  if (flow) {
    const sent = [];
    const collect = async () => {
      for (const li of (await page.locator('.record li').all()).reverse()) {
        const tx = await li.locator('a').getAttribute('href');
        if (!sent.some((s) => s.tx === tx)) sent.push({ step: await li.locator('span').first().innerText(), tx });
      }
    };

    // ------------------------------- a loan accepted without cash can recover
    for (const a of fresh) await settle(await signer(accounts.lender).sendTransaction({ to: a.address, value: GAS }));
    const input = page.getByLabel('Borrower’s address');
    const topUp = 'Top up to 1,500 test cUSDC';
    const reason = page.locator('.now .actions .note', { hasText: 'Top up first. This account has never held test cUSDC' });
    const topUpIsMain = async () => !(await button(topUp).getAttribute('class'))?.includes('secondary');
    accounts.borrower = fresh[0];
    await input.fill(fresh[0].address);
    await press('Start a new loan');
    await heading('The borrower reads the terms and accepts').waitFor();
    const stuck = new URL(page.url()).searchParams.get('loan');
    await wallet.use('borrower');
    await reason.waitFor();
    assert(await button('Accept the loan').isDisabled(), 'accept is blocked before the first top-up');
    assert(await topUpIsMain());
    await shot('unfunded-accept');
    // The page no longer allows this, so accept directly, as a visitor could before.
    await settle(await signer(fresh[0]).writeContract({ address: covenant, abi: artifact('CovenantFacility').abi, functionName: 'accept', args: [BigInt(stuck)] }));
    await page.reload();
    await press('Connect Rabby Wallet');
    await heading('The borrower asks for the first tranche').waitFor();
    await reason.waitFor();
    assert(await button('Request and answer a check').isDisabled(), 'a check is blocked before the first top-up');
    assert(await topUpIsMain());
    await shot('unfunded-active');
    await press(topUp);
    await reason.waitFor({ state: 'detached' });
    assert(await button('Request and answer a check').isEnabled(), 'the top-up unblocks the check');
    assert(!(await topUpIsMain()), 'the check is the main action again');
    await press('Request and answer a check');
    await press('Unlock my view');
    await expectCell('Last check', 'Borrower', 'Passed');
    pass(`loan ${stuck}, accepted without cash, recovered and passed its check`);

    // -------------------------- propose from the active loan, then accept
    await wallet.use('lender');
    await button('Start another loan').click();
    await says(page.locator('.now'), `Loan ${stuck} stays as it is`);
    await shot('another-loan');
    accounts.borrower = fresh[1];
    await input.fill(accounts.lender.address);
    assert(await button('Start a new loan').isDisabled(), 'the lender cannot be the borrower');
    await input.fill(accounts.borrower.address);
    const oldUrl = page.url();
    wallet.rejectNext = 'eth_sendTransaction';
    await button('Start a new loan').click();
    await says(alert(), 'You cancelled the request', 60_000);
    assert.equal(page.url(), oldUrl);
    pass('declining a transaction is explained and changes nothing');

    await wallet.setChain(1);
    await press('Start a new loan');
    await heading('The borrower reads the terms and accepts').waitFor();
    assert.notEqual(page.url(), oldUrl);
    const loan = new URL(page.url()).searchParams.get('loan');
    pass(`proposed loan ${loan}, starting from the wrong network`);
    assert(await button('Accept the loan').isDisabled(), 'the lender cannot accept');
    await says(page.locator('.now .note'), 'Switch your wallet to the borrower');
    await shot('proposed');

    await wallet.use('borrower');
    await reason.waitFor();
    assert(await button('Accept the loan').isDisabled(), 'accept is blocked before the first top-up');
    await press('Unlock my view');
    await expectCell('Cash floor', 'Borrower', '1,000');
    await expectCell('Next tranche', 'Borrower', '100');
    await expectCell('Undrawn loan money', 'Borrower', '300');
    await press(topUp);
    await reason.waitFor({ state: 'detached' });
    assert(!(await topUpIsMain()));
    pass('accepting is blocked until the first top-up finishes');
    await press('Unlock my view');
    await expectCell('Borrower’s cash now', 'Borrower', '1,500');
    await press('Accept the loan');
    await collect();
    assert(sent.some((s) => s.step === 'Borrower: wrap into confidential cUSDC'), 'token names keep their capitals');

    // ------------------------------------------------------------- pass
    await page.reload();
    await button('Connect Rabby Wallet').waitFor();
    assert.equal(new URL(page.url()).searchParams.get('loan'), loan);
    await press('Connect Rabby Wallet');
    pass('a reload keeps the loan, and connecting again needs no approval');
    await press('Request and answer a check');
    await heading('The first check is done').waitFor();
    await press('Unlock my view');
    await expectCell('Last check', 'Borrower', 'Passed');
    await expectCell('Borrower’s cash now', 'Borrower', '1,600');
    await wallet.use('lender');
    await expectHidden('Last check', 'Lender');
    await press('Unlock my view');
    await expectCell('Last check', 'Lender', 'Passed');
    await expectCell('Balance shown to the lender', 'Lender', 'Nothing');
    await expectCell('Undrawn loan money', 'Lender', '200');
    await expectHidden('Borrower’s cash now', 'Lender');
    await heading('Passed. 100 moved to the borrower').waitFor();
    pass('first check: the lender sees "Passed" and no balance');
    await shot('passed');

    // ------------------------------------------------------------- fail
    await wallet.use('borrower');
    await press('Spend 1,200');
    await wallet.use('lender');
    await press('Request a check');
    assert(await button('Answer the check').isDisabled(), 'the lender cannot answer');
    await wallet.use('borrower');
    await press('Answer the check');
    await heading('The second check is done').waitFor();
    await wallet.use('lender');
    await press('Unlock my view');
    await expectCell('Last check', 'Lender', 'Failed');
    await expectCell('Balance shown to the lender', 'Lender', '400');
    await expectCell('Undrawn loan money', 'Lender', '0');
    await expectHidden('Borrower’s cash now', 'Lender');
    await heading('Failed. No tranche was paid').waitFor();
    await says(page.locator('.now'), '400');
    pass('second check: the lender sees "Failed" and the balance, 400');
    for (const row of ['Cash floor', 'Next tranche', 'Undrawn loan money', 'Borrower’s cash now', 'Last check', 'Balance shown to the lender']) {
      await expectHidden(row, 'Everyone else');
    }
    await shot('failed');
    await collect();

    await wallet.use('outsider');
    await press('Decrypt as an outsider');
    await says(page.locator('.probe'), 'Refused: this account has no permission', 60_000);
    pass('an outsider is refused on this loan too');
    writeFileSync(`${root}deployments/97-wallet-run.json`, `${JSON.stringify({ loan: Number(loan), transactions: sent }, null, 2)}\n`);
  }

  assert.deepEqual(wallet.problems, [], 'the page asked for something a real wallet would refuse');
  assert.deepEqual(pageErrors, []);
  const count = (m) => [...earlier.prompts, ...wallet.prompts].filter((p) => p === m).length;
  console.log(`\nAll passed. Prompts: ${count('eth_sendTransaction')} transactions, ${count('eth_signTypedData_v4')} signatures.`);
} catch (e) {
  console.error(`\nFAILED: ${e.message}`);
  if (page) console.error('Page says:', (await page.locator('.now').innerText().catch(() => '(nothing)')).replace(/\n+/g, ' | '));
  if (page && shots) await shot('failure').catch(() => {});
  process.exitCode = 1;
} finally {
  await browser.close();
  await server.close();
  for (const a of fresh) {
    try {
      const [balance, gasPrice] = await Promise.all([publicClient.getBalance({ address: a.address }), publicClient.getGasPrice()]);
      const value = balance - 21_000n * gasPrice;
      if (value > 0n) await settle(await signer(a).sendTransaction({ to: accounts.lender.address, value, gas: 21_000n, gasPrice }));
    } catch (e) {
      console.error(`Could not return the gas left in ${a.address}: ${e.shortMessage ?? e.message}`);
    }
  }
  const after = await balances();
  console.log(`tBNB left: lender ${formatEther(after[0])}, borrower ${formatEther(after[1])}. Used: ${formatEther(before[0] + before[1] - after[0] - after[1])}`);
}
process.exit();
