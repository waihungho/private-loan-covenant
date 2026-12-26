// Clicks through the local demo that `npm run demo` serves. Start that first. Needs no wallet or gas.
import assert from 'node:assert/strict';

import { chromium } from 'playwright-core';

const browser = await chromium.launch({ executablePath: process.env.E2E_BROWSER });
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(30_000);
  await page.goto('http://127.0.0.1:5173/');
  const last = () => page.locator('tbody tr', { hasText: 'Last check' }).locator('td[data-viewer="Lender"]').innerText();
  // Twice, because the second loan starts with the cash the first one left behind.
  for (const first of ['Propose the loan', 'Start a new loan']) {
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
  console.log('Local demo passed: two loans, each with a pass and a fail, and an outsider refused.');
} finally {
  await browser.close();
}
