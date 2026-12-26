# Private loan-covenant checks

- Status: contracts deployed and run on BSC testnet at `0x1Feef1bd3825c8Ea5F753C9f6f66F1FaA9B7D67E`; web demo tested locally, and on testnet through an automated test wallet

## Goal

A private lender or DAO treasury wants a borrower to keep a minimum amount of cash. Today the borrower shares full books, or the lender trusts a periodic PDF. Here the lender learns only pass or fail, sees the balance only after a fail, and the next loan tranche moves only on a pass. The public sees no amounts.

## Out of scope

Interest, repayment, collateral, several wallets per borrower, mainnet, and any claim of solvency.

## How it works

1. The lender makes the contract a token operator and calls `propose` with an encrypted total, tranche and floor. The money moves into the contract.
2. The borrower decrypts the terms and the amount that actually arrived, then calls `accept`. Terms can never change after that.
3. A check starts in one of two ways:
   - The lender calls `requestCheck`. The borrower then has a response window to answer with `submitCheck`.
   - The borrower calls `requestAndSubmitCheck`, which asks and answers in one transaction.
4. Before either answer, the borrower's own wallet calls `ACL.allow(balanceHandle, covenant)` on Zama's access-control contract.
5. The contract reads the borrower's current balance from the token and compares it with the floor under encryption. On a pass the next tranche goes to the borrower. On a fail all undrawn money goes back to the lender.
6. If the borrower misses a deadline, the lender calls `freeze` and gets the undrawn money back.

Public terms, fixed in the proposal:

| Term | Allowed range |
| --- | --- |
| Response window | 5 minutes to 30 days |
| Wait before the borrower may request a check, counted from the last answered check | 1 day up to the loan length |
| Loan length, counted from acceptance | 1 day to 5 years |

When undrawn money goes back to the lender:

| Event | Who acts |
| --- | --- |
| Cancelled or declined before acceptance | Either party |
| Failed check | Automatic, inside the check |
| Missed deadline | Lender |
| Loan end | Either party |
| Borrower gives it up early | Borrower |

After acceptance the lender has no other way to withdraw.

Main design choices:

- The balance is read from the token, never passed in, so the borrower cannot submit an old or different one.
- Any transfer to or from the borrower changes the balance handle and voids the grant. The contract then asks for a new grant.
- Only the borrower can answer a check, and must name its id. Grants on a handle are permanent, so nobody else may trigger a comparison with a leftover one.
- Each facility tracks its own encrypted remaining money. An underfunded facility cannot spend another lender's funds.
- **A failed check returns the money automatically.** The result is encrypted, so a separate "withdraw after a breach" step would tell the public that the check failed. Instead every answered check makes two transfers, one to each party, and the wrong one moves an encrypted zero.
- **A breach ends funding for good.** A borrower who tops up afterwards needs a new facility. The borrower can work out the result before answering, because they know both numbers.
- A borrower's request never stays open, so it cannot be used to lock up the lender's money.
- The contract has no owner, admin function or upgrade path.

## Who can see what

| Value | Lender | Borrower | Public |
| --- | --- | --- | --- |
| Floor, tranche | Yes | Yes | No |
| Remaining money | Yes | Yes | Encrypted, but may be guessed, see "Wrapping is public" |
| Pass or fail | Yes | Yes | No |
| Borrower's balance at the check | Only after a fail, but may be guessed | Yes | Encrypted, but may be guessed |
| Addresses, check times, deadlines, freeze, close | Yes | Yes | Yes |

The contract also holds permission on each checked balance so that it can compare it. It never passes that permission on.

## Web demo

One page walks through a pass and then a fail, with the lender, the borrower and everyone else side by side. Each cell opens only if Zama's access-control contract says that party may decrypt it. A banner states whether the page runs on the local mock or on BSC testnet. Locally the page acts for both parties through the node's test accounts; on testnet the visitor uses their own wallet. The page never holds a private key.

## Limitations

- **It proves one wallet held enough at one moment. It does not prove solvency.** Debts, other wallets and off-chain liabilities are invisible to it.
- **Window dressing works.** A borrower can borrow cash, pass the check and return it, even inside one transaction. Lender-timed checks with short windows make this harder, not impossible.
- **Wrapping is public.** Turning public USDC into the confidential token shows the amount. A lender who wraps exactly the loan total just before proposing, as the demo does, lets observers guess it. In the same way, a borrower who wraps money shortly before a check reveals part of their balance to everyone, including the lender. Wrapping other amounts at other times avoids this.
- **Loan money counts as cash.** Tranches already released raise the balance used in the next check.
- **Checks leak a little.** Each pass tells the lender "at least the floor" at that time. Frequent checks tell them more.
- **The public can guess from behaviour.** Pass and fail emit the same events, but what the parties do next can be a hint, such as the borrower giving up the facility.
- **A borrower's own request is easier to prepare for** than a surprise check from the lender. The waiting time limits this to one tranche per interval.
- **Lender checks have no minimum gap.** A lender could ask often, or at a bad hour, hoping for a missed deadline. The borrower should only accept a response window they can always meet.
- **Answering can be disrupted.** Someone can send the borrower tokens between the grant and the answer, which voids the grant. The borrower can retry until the deadline. Repeating the attack costs gas each time, but a determined attacker could cause a missed deadline. Batching both calls in one transaction from a smart wallet would remove this; it is not built.
- **The token has an admin.** Zama's wrapper can be paused or block an address. Either can stop answers, tranches and refunds until it is lifted.
- **Decryption is immediate.** The lender may decrypt a failed balance before the block is final, and a reorganisation cannot undo that.
- **Unaudited, testnet only.** It depends on Zama's coprocessor, key-management network and relayer.

## Acceptance criteria

- [x] A holder's wallet can let another contract compare its token balance (local mock)
- [x] The same grant works on the live chain 97 contracts (simulated, not broadcast)
- [x] Pass, fail, permissions, repeat, stale and late checks, tranche release, committed money and borrower requests are tested locally
- [x] The web demo runs the full flow in a browser on the local mock, and an outsider's decryption is refused
- [x] The browser can encrypt loan terms through Zama's live testnet service
- [x] The web demo runs the full flow on chain 97 through an automated test wallet
- [ ] The web demo runs the full flow on chain 97 with a real wallet extension
- [x] The built page loads and reads the live testnet loan without a wallet
- [x] Pass and fail run with real transactions on chain 97
- [x] The lender decrypts pass or fail, and the balance after a fail, through Zama's live relayer

## Decisions

- 2026-12-26, owner: undrawn money stays committed until a breach, a missed deadline or the loan end.
- 2026-12-26, owner: the borrower may also request checks, with a limit.
