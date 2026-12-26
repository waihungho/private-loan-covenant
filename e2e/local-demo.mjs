// Clicks through the local demo that `npm run demo` serves. Start that first. Needs no wallet or gas.
import assert from 'node:assert/strict';

import { chromium } from 'playwright-core';

const browser = await chromium.launch({ executablePath: process.env.E2E_BROWSER });
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(30_000);
  await page.goto('http://127.0.0.1:5173/');
  const last = () => page.locator('tbody tr', { hasText: 'Last check' }).locator('td[data-viewer="Lender"]').innerText();
  // A new loan can start while the current one is still running.
  const button = (name) => page.getByRole('button', { name, exact: true });
  await button('Propose the loan').click();
  await button('Accept the loan').click();
  await page.locator('.now h2', { hasText: 'The borrower asks for the first tranche' }).waitFor();
  await button('Start another loan').click();
  await button('Back to loan 1').click();
  await page.locator('.now h2', { hasText: 'The borrower asks for the first tranche' }).waitFor();
  assert.match(page.url(), /loan=1$/, 'going back keeps the current loan');
  await button('Start another loan').click();
  await button('Start a new loan').click();
  await button('Accept the loan').waitFor();
  assert.match(page.url(), /loan=2$/);
  await page.goto('http://127.0.0.1:5173/?loan=1');
  await page.locator('.now h2', { hasText: 'The borrower asks for the first tranche' }).waitFor(); // Untouched.
  await button('Start another loan').click();

  // Twice, because the second loan starts with the cash the first one left behind.
  for (const first of ['Start a new loan', 'Start a new loan']) {
    for (const [name, heading] of [
      [first, 'The borrower reads the terms and accepts'],
      ['Accept the loan', 'The borrower asks for the first tranche'],
      ['Request and answer a check', 'Passed. 100 moved to the borrower'],
      ['Spend 1,200', 'The lender asks for a surprise check'],
      ['Request a check', 'The lender asked. The borrower must answer'],
      ['Answer the check', 'Failed. No tranche was paid'],
    ]) {
      await page.getByRole('button', { name, exact: true }).click();
      await page.locator('.now h2', { hasText: heading }).waitFor();
      await page.locator('.busy').waitFor({ state: 'detached' });
    }
    assert.equal(await last(), 'Failed');
    assert.match(await page.locator('.now').innerText(), /sees the balance: 400\./);
  }
  await page.getByRole('button', { name: 'Decrypt as an outsider' }).click();
  await page.locator('.probe', { hasText: 'Refused: this account has no permission' }).waitFor();
  console.log('Local demo passed: a new loan started from a running one, two loans each with a pass and a fail, and an outsider refused.');
} finally {
  await browser.close();
}
