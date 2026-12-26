// Generates two throwaway testnet wallets into .env. Prints public addresses only.
import { writeFileSync } from 'node:fs';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';

const path = new URL('../.env', import.meta.url);
const lender = generatePrivateKey();
const borrower = generatePrivateKey();
try {
  // wx: never overwrite existing keys.
  writeFileSync(path, `LENDER_PRIVATE_KEY=${lender}\nBORROWER_PRIVATE_KEY=${borrower}\n`, { flag: 'wx', mode: 0o600 });
} catch (e) {
  if (e.code !== 'EEXIST') throw e;
  console.error('.env already exists, so nothing was changed.');
  process.exit(1);
}
console.log(`lender   ${privateKeyToAddress(lender)}  (fund this one)\nborrower ${privateKeyToAddress(borrower)}`);
