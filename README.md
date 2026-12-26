<img src="docs/images/logo.png" alt="Logo: three bars, the middle one ticked" width="96">

# Private loan-covenant checks

Your lender learns that you are above the line. They see the number only if you fall below it.

A lender funds a loan in tranches, with an encrypted minimum-cash floor. At each check the contract compares the borrower's encrypted cUSDC balance with that floor. A pass releases the next tranche. A fail returns the undrawn money and shows the lender the balance. Built on Zama FHEVM for BSC testnet, for the Zama track of the BNB Chain Privacy Hackathon.

**[Open the live demo](https://waihungho.github.io/private-loan-covenant/)**. It shows the latest testnet loan as the public sees it, with no wallet needed. To see a whole loan from every side, [run the demo locally](#run-the-demo).

**[Watch the video](https://youtu.be/Fg9KF3Rs7WE)** (2:44, silent, with captions). It shows a loan running on BSC testnet with test money. There is also an [X thread](https://x.com/victor_howai/status/2136847713857860046) about it.

[![The demo page: anyone can open it, but the loan's numbers show only as encrypted references](docs/images/picture-1.png)](https://youtu.be/Fg9KF3Rs7WE)

| A check passes | A check fails | An outsider asks |
| --- | --- | --- |
| ![The lender sees Passed and no balance](docs/images/picture-2.png) | ![The lender sees Failed and a balance of 400, while everyone else still sees encrypted references](docs/images/picture-3.png) | ![An account outside the loan is refused when it asks to decrypt the cash floor](docs/images/picture-4.png) |

The pictures are from the video, recorded with an automated test wallet on the page version before the latest top-up fix.

> Unaudited, testnet only. It proves one wallet held enough at one moment. It does not prove solvency.

**Status:** deployed on BSC testnet at [`0x1Feef1bd3825c8Ea5F753C9f6f66F1FaA9B7D67E`](https://testnet.bscscan.com/address/0x1Feef1bd3825c8Ea5F753C9f6f66F1FaA9B7D67E). A pass and a fail have both run there with real encryption. The demo page has also run a full loan there through an automated test wallet. On 26 December 2026 one full loan, a pass and then a fail, was also completed by hand with the real Rabby extension, on the page version before the latest top-up fix. MetaMask has not been tried.

## Run the demo

You need Node.js 22.23.4 or later, and free ports 8545 and 5173.

```sh
git clone https://github.com/waihungho/private-loan-covenant.git
cd private-loan-covenant
npm ci
npm run demo
```

Open the address it prints, http://127.0.0.1:5173/, and press the green button at each step. No wallet, key or test gas is needed. Ctrl-C stops everything.

| Step | What happens |
| --- | --- |
| Propose | The lender puts 300 into the contract: 100 per tranche, cash floor 1,000 |
| Accept | The borrower reads the terms and accepts. The lender can no longer withdraw at will |
| First check | The borrower asks for a check, passes and receives 100. The lender learns "passed", not the balance |
| Cash falls | The borrower spends 1,200. The lender cannot see this |
| Second check | The lender asks, the borrower answers and fails |
| Result | The lender sees the balance, 400, and gets the undrawn 200 back |

The table shows the lender, the borrower and everyone else side by side. "Decrypt as an outsider" asks for the floor from an account that is not part of the loan, and is refused.

## What is real and what is simulated

The page says at the top which mode it is in.

| | Local demo | BSC testnet mode |
| --- | --- | --- |
| Covenant contract and access rules | Real | Real |
| Encryption and decryption | **Mocked:** Zama's cleartext mock stores plain values | Real, through Zama's live service |
| Money | Fake token | Zama's cUSDCMock, no value |
| Lender and borrower | The page acts for both, using the local node's test accounts | Your own browser wallet |

## Who can see what

| Value | Lender | Borrower | Public |
| --- | --- | --- | --- |
| Floor, tranche | Yes | Yes | No |
| Undrawn money | Yes | Yes | Encrypted, but may be guessed* |
| Pass or fail | Yes | Yes | No |
| Borrower's balance at the check | Only after a fail* | Yes | Encrypted, but may be guessed* |
| Addresses, check times, deadlines, status | Yes | Yes | Yes |

\* Turning public USDC into the confidential token is public, amount included. Amounts are encrypted only after that step. The demo does this right before each loan, so anyone, including the lender, can see the loan total and the borrower's top-up going in, and could guess from them.

A pass and a fail emit the same events and the same number of token transfers. [The spec](docs/specs/2026-12-26-covenant-checks.md) has the full rules and limitations.

## BSC testnet

These commands refuse any chain other than 97.

1. `npm run wallets` creates two throwaway keys in the git-ignored `.env`. Never put a key with real funds there.
2. Send about 0.01 tBNB to the lender address it prints. Our run used under 0.001 tBNB in fees and passed 0.003 to the borrower for gas. Test USDC is free and minted by the script.
3. `npm run run:testnet` deploys a new contract, runs a pass and a fail, and replaces the address in `deployments/97.json`. Skip steps 1 to 3 to use the contract already deployed.
4. `npm run web:build` builds the page into `web/dist`. It reads that address and works on any static host, at the root or in a subfolder. The live demo is this output, on the `gh-pages` branch.

Without a wallet, the page shows the latest testnet loan as the public sees it. To act on testnet you need a browser wallet with two accounts, both holding a little test BNB. Connect one, then switch accounts in the wallet when a step needs the other. If several wallets are installed, the page asks which to use. One full loan has been completed with the real Rabby extension, on the page version before the latest top-up fix. The current version has run only with automated test wallets, which imitate MetaMask and Rabby. **The real MetaMask has not been tried.** The borrower can mint free test money with the top-up button. Encrypting the loan terms took about 15 seconds in our test.

`npm run simulate:live` runs the contract flow against the live chain 97 contracts without broadcasting. It needs no gas.

## Testnet evidence

Run on 2026-12-26 by `npm run run:testnet` with two throwaway wallets. The lender's results were decrypted through Zama's live testnet service.

| Step | Transaction | Result |
| --- | --- | --- |
| Deploy the contract | [`0xfe4bfda7…`](https://testnet.bscscan.com/tx/0xfe4bfda7853310d457d1adcc7291108c7baab6b09f3800606710197c29ae0187) |  |
| Lender proposes and funds 300 | [`0x2cdb2345…`](https://testnet.bscscan.com/tx/0x2cdb23458c773f6ea2fe29f978cdbb7bea67b9391a2ea5dd0920ad347aff785b) |  |
| Borrower accepts | [`0xed77b93c…`](https://testnet.bscscan.com/tx/0xed77b93c000d7d27dd880e039a656444c26db68c952c417218eee1d7685693db) |  |
| Borrower lets the contract compare their balance | [`0x176451ae…`](https://testnet.bscscan.com/tx/0x176451ae82199d743c796249063e6b5ca062cfee2229e028ba4883e8b61987a9) |  |
| First check | [`0xad24d7a9…`](https://testnet.bscscan.com/tx/0xad24d7a9da69446e8bfefe7ca14d16890b14de88769ec516b2994ebb76b76ccb) | Passed. The lender decrypted "passed" and no balance. 100 moved to the borrower |
| Borrower spends 1,200 | [`0x7865421f…`](https://testnet.bscscan.com/tx/0x7865421f3412d8a7996269216b0dcc8b0b2535429aef2dea35fc2e4d77c6f398) |  |
| Lender requests a check | [`0x83e21c13…`](https://testnet.bscscan.com/tx/0x83e21c1320e1c02b30567cdc116674c23a8b60ad1be98868ffed574aae09647c) |  |
| Borrower grants access to the new balance | [`0x65e29d82…`](https://testnet.bscscan.com/tx/0x65e29d82ae58473940e4eb4ad1dd6b7b1bdc870fa07a73b8b388237a307780b5) |  |
| Second check | [`0x241cb31d…`](https://testnet.bscscan.com/tx/0x241cb31dd93455906b64c445e5981b87c06cc4cd228e1bb716231cb5b3761434) | Failed. The lender decrypted "failed" and the balance, 400. The undrawn 200 went back |

The lender's attempt to decrypt the borrower's raw balance was refused after both checks. All transactions, including funding and the [balance-access spike](https://testnet.bscscan.com/address/0x73E6c18C13A296182e13ff2c8E9A92F46E15387D), are in [`deployments/`](deployments/). The two linked checks have the same event pattern, except that the first starts with a request event because the borrower asked for it in the same transaction.

The web page then ran loan 3 on the same contract through a test wallet: [passing check](https://testnet.bscscan.com/tx/0x82433effe000349c692f3fb31c88f6c46f707f2d8221d88f02d60de5a0c30701), [failing check](https://testnet.bscscan.com/tx/0x5bcde856201685edc28cb00aeb1ef78792379276d1fa63844ad8624b4243d818).

## Tests

`npm run check` builds, type-checks and runs the contract tests. They use the same cleartext mock, so they check logic and permissions, not encryption.

Two browser tests drive the page. Both need a Playwright Chromium (`npx playwright-core install chromium-headless-shell`), or set `E2E_BROWSER` to the path of one you have.

| Command | What it does |
| --- | --- |
| `npm run e2e:local` | Clicks through the local demo: a new loan started from a running one, then two full loans. Start `npm run demo` first |
| `npm run e2e:wallet` | Checks connecting, choosing between two wallets, switching accounts, wrong networks, declined requests, unlocking and refusal on BSC testnet. Sends nothing |
| `npm run e2e:wallet -- --flow` | Also runs two real testnet loans, one of them accepted before the borrower had any cash. Uses about 0.001 tBNB |

The wallet tests imitate wallets like MetaMask and Rabby; they do not run the real extensions. They use the keys in `.env`. Signing happens in the test process, never in the page, and the test stops if any wallet test code is found in the production build.

## Layout

| Path | Contents |
| --- | --- |
| `contracts/CovenantFacility.sol` | The product |
| `contracts/spike/` | Smallest proof that a holder can share a balance with a contract |
| `contracts/mocks/` | Test token for local use only |
| `test/`, `test-support/` | Contract tests and their helpers |
| `e2e/` | Browser tests and the test-only wallet |
| `web/` | The demo page (Vite, React, `@zama-fhe/sdk`) |
| `scripts/` | Local demo, wallets, live simulation, deployment and testnet run |
| `deployments/` | Testnet addresses and the transaction list |
| `docs/specs/` | Rules, design choices and limitations |
| `docs/images/` | Logo and pictures for this page |

## Before mainnet

This is a prototype. Mainnet use would need at least an independent audit, a smart-wallet flow that grants access and answers in one transaction, limits on how often a lender may ask, and legal review of the loan terms.

## Prior work

All code here was written for this hackathon, starting on 26 December 2026. No earlier project was reused. This repository starts from a single commit, so the steps in between are not shown.

It builds on open-source packages, all listed in `package.json`. The main ones are Zama's FHEVM library and SDK, OpenZeppelin's contracts and confidential contracts, Hardhat, viem, React and Vite. On testnet it uses Zama's own contracts, decryption service and test token.

## AI assistance

AI coding agents (Anthropic's Claude) wrote the contract, tests, scripts, web demo and documentation in this repository, including this README. The project owner set the task and made the decisions marked "owner" in the spec. The agents ran the tests and browser checks. No independent person has audited the code.

## Licence

No licence has been chosen yet, so no permission to reuse this project's own code is given. Third-party packages keep their own licences. The web build includes the licence texts of the packages bundled into it, in `third-party-licenses.md`.
