import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { type Address, getAddress, type Hex, parseEventLogs, zeroAddress } from 'viem';

import { errorText, setup, usd } from '../test-support/helpers.js';

const { fhevm, viem, networkHelpers, publicClient, lender, borrower, stranger, token, grantBalance, acl } =
  await setup();
const covenant = await viem.deployContract('CovenantFacility', [token.address]);

const DAY = 86400;
const TERMS = { responseWindow: 3600, borrowerInterval: 2 * DAY, duration: 90 * DAY };
const FAR_FUTURE = 2 ** 40;
const Status = { Proposed: 1, Active: 2, CheckOpen: 3, Frozen: 4, Closed: 5 } as const;
type Wallet = typeof lender;
const [, , , wallet3, wallet4] = await viem.getWalletClients();
const as = (w: Wallet) => ({ account: w.account });

const fails = (p: Promise<unknown>, error: string) =>
  assert.rejects(p, (e) => {
    assert.match(errorText(e), new RegExp(`\\b${error}\\b`));
    return true;
  });

const amount = (euint64: Hex, w: Wallet, contractAddress: Address = covenant.address) =>
  fhevm.helpers.decryptUint64({ euint64, contractAddress, userAddress: w.account.address });
const flag = (ebool: Hex, w: Wallet) =>
  fhevm.helpers.decryptBool({ ebool, contractAddress: covenant.address, userAddress: w.account.address });
const balanceOf = async (w: Wallet | Address) => {
  const handle = await token.read.confidentialBalanceOf([typeof w === 'string' ? w : w.account.address]);
  return BigInt(handle) === 0n ? 0n : fhevm.cleartextDb.readUint64({ euint64: handle });
};

type Terms = { total?: bigint; tranche?: bigint; floor?: bigint; by?: Wallet; to?: Wallet; mint?: bigint };

async function encryptTerms(total: bigint, tranche: bigint, floor: bigint, user: Wallet) {
  const { encryptedValues, inputProof } = await fhevm.client.encryptValues({
    values: [total, tranche, floor].map((value) => ({ type: 'euint64' as const, value })),
    contractAddress: covenant.address,
    userAddress: user.account.address,
  });
  return [encryptedValues[0] as Hex, encryptedValues[1] as Hex, encryptedValues[2] as Hex, inputProof as Hex] as const;
}

/** Total 300, tranche 100, floor 1,000 unless told otherwise. */
async function propose(t: Terms = {}) {
  const by = t.by ?? lender;
  const total = t.total ?? usd(300);
  await token.write.mint([by.account.address, t.mint ?? total]);
  await token.write.setOperator([covenant.address, FAR_FUTURE], as(by));
  const inputs = await encryptTerms(total, t.tranche ?? usd(100), t.floor ?? usd(1000), by);
  await covenant.write.propose([(t.to ?? borrower).account.address, TERMS, ...inputs], as(by));
  return covenant.read.facilityCount();
}

async function active(t: Terms = {}) {
  const id = await propose(t);
  await covenant.write.accept([id], as(t.to ?? borrower));
  return id;
}

async function answer(id: bigint, who: Wallet = borrower) {
  const { checkCount } = await covenant.read.getFacility([id]);
  await grantBalance(who, covenant.address);
  const hash = await covenant.write.submitCheck([id, checkCount], as(who));
  return { checkId: checkCount, receipt: await publicClient.waitForTransactionReceipt({ hash }) };
}

/** Sets a wallet to an exact token balance. */
async function setBalance(w: Wallet, target: bigint) {
  const now = await balanceOf(w);
  if (now < target) await token.write.mint([w.account.address, target - now]);
  if (now > target) {
    const { externalEuint64, inputProof } = await fhevm.helpers.encryptUint64({
      value: now - target,
      contractAddress: token.address,
      userAddress: w.account.address,
    });
    await token.write.confidentialTransfer(
      ['0x000000000000000000000000000000000000dEaD', externalEuint64, inputProof],
      as(w),
    );
  }
  assert.equal(await balanceOf(w), target);
}

void describe('CovenantFacility', async () => {
  void describe('pass and fail', async () => {
    void it('releases one tranche on a pass and does not disclose the balance', async () => {
      const id = await active();
      await setBalance(borrower, usd(1500));
      await covenant.write.requestCheck([id], as(lender));
      const { checkId } = await answer(id);
      const result = await covenant.read.getCheckResult([id, checkId]);

      assert.equal(await flag(result.passed, lender), true);
      assert.equal(await amount(result.disclosedBalance, lender), 0n);
      assert.equal(await balanceOf(borrower), usd(1600));
      const f = await covenant.read.getFacility([id]);
      assert.equal(await amount(f.remaining, lender), usd(200));
      assert.equal(f.status, Status.Active);
      assert.ok(result.submittedAt > 0n);
    });

    void it('on a fail pays no tranche, discloses the exact balance and returns the undrawn money', async () => {
      const id = await active();
      await setBalance(borrower, usd(400));
      await setBalance(lender, 0n);
      await covenant.write.requestCheck([id], as(lender));
      const { checkId } = await answer(id);
      const result = await covenant.read.getCheckResult([id, checkId]);

      assert.equal(await flag(result.passed, lender), false);
      assert.equal(await flag(result.passed, borrower), false);
      assert.equal(await amount(result.disclosedBalance, lender), usd(400));
      assert.equal(await balanceOf(borrower), usd(400));
      assert.equal(await amount((await covenant.read.getFacility([id])).remaining, lender), 0n);
      assert.equal(await balanceOf(lender), usd(300));
    });

    void it('treats a balance equal to the floor as a pass and one unit less as a fail', async () => {
      const id = await active();
      for (const [balance, expected] of [[usd(1000), true], [usd(1000) - 1n, false]] as const) {
        await setBalance(borrower, balance);
        await covenant.write.requestCheck([id], as(lender));
        const { checkId } = await answer(id);
        assert.equal(await flag((await covenant.read.getCheckResult([id, checkId])).passed, lender), expected);
      }
    });

    void it('fails a wallet that never held the token, without needing a grant', async () => {
      const id = await active({ to: wallet3 });
      assert.equal(BigInt(await token.read.confidentialBalanceOf([wallet3.account.address])), 0n);
      await covenant.write.requestCheck([id], as(lender));
      await covenant.write.submitCheck([id, 1], as(wallet3));
      const result = await covenant.read.getCheckResult([id, 1]);
      assert.equal(await flag(result.passed, lender), false);
      assert.equal(await amount(result.disclosedBalance, lender), 0n);
    });

    void it('looks the same to the public on a pass and on a fail', async () => {
      const logsFor = async (balance: bigint) => {
        const id = await active();
        await setBalance(borrower, balance);
        await covenant.write.requestCheck([id], as(lender));
        const { receipt } = await answer(id);
        const f = await covenant.read.getFacility([id]);
        return { status: f.status, checks: f.checkCount, logs: receipt.logs.map((l) => `${l.address} ${l.topics[0]}`) };
      };
      assert.deepEqual(await logsFor(usd(5000)), await logsFor(usd(1)));
    });
  });

  void describe('tranche release', async () => {
    void it('caps the last tranche at what is left, then releases nothing more', async () => {
      const id = await active({ total: usd(250) });
      await setBalance(borrower, usd(2000));
      for (const expected of [usd(2100), usd(2200), usd(2250), usd(2250)]) {
        await covenant.write.requestCheck([id], as(lender));
        await answer(id);
        assert.equal(await balanceOf(borrower), expected);
      }
      assert.equal(await amount((await covenant.read.getFacility([id])).remaining, borrower), 0n);
    });

    void it('ends funding for good after a breach, even if the borrower tops up', async () => {
      const id = await active();
      await setBalance(borrower, usd(10));
      await covenant.write.requestCheck([id], as(lender));
      await answer(id);
      await setBalance(borrower, usd(1200));
      await covenant.write.requestCheck([id], as(lender));
      const { checkId } = await answer(id);
      assert.equal(await flag((await covenant.read.getCheckResult([id, checkId])).passed, lender), true);
      assert.equal(await balanceOf(borrower), usd(1200));
    });

    void it('never spends another facility money when a lender underfunds', async () => {
      const funded = await active({ total: usd(300) });
      await setBalance(wallet3, 0n);
      const underfunded = await active({ by: wallet3, mint: usd(5), total: usd(300) });
      // The borrower can see the shortfall before accepting.
      assert.equal(await amount((await covenant.read.getFacility([underfunded])).remaining, borrower), 0n);

      await setBalance(borrower, usd(2000));
      const pool = await balanceOf(covenant.address);
      await covenant.write.requestCheck([underfunded], as(wallet3));
      await answer(underfunded);
      assert.equal(await balanceOf(borrower), usd(2000));
      await covenant.write.close([underfunded], as(borrower));
      assert.equal(await balanceOf(covenant.address), pool);
      assert.equal(await amount((await covenant.read.getFacility([funded])).remaining, lender), usd(300));
    });
  });

  void describe('who can decrypt what', async () => {
    void it('limits every encrypted field to the lender, the borrower and the contract', async () => {
      const id = await active();
      await setBalance(borrower, usd(1500));
      await covenant.write.requestCheck([id], as(lender));
      const balanceHandle = await grantBalance(borrower, covenant.address);
      await covenant.write.submitCheck([id, 1], as(borrower));
      const f = await covenant.read.getFacility([id]);
      const r = await covenant.read.getCheckResult([id, 1]);

      for (const handle of [f.floor, f.tranche, f.remaining, r.passed, r.disclosedBalance]) {
        assert.equal(await acl.canRead(handle, lender.account.address), true);
        assert.equal(await acl.canRead(handle, borrower.account.address), true);
        assert.equal(await acl.canRead(handle, stranger.account.address), false);
        assert.equal(await acl.isPublic(handle), false);
      }
      // The contract may read the checked balance, but the lender may not, even after the check.
      assert.equal(await acl.canRead(balanceHandle, covenant.address), true);
      assert.equal(await acl.canRead(balanceHandle, lender.account.address), false);
      assert.equal(await acl.isPublic(balanceHandle), false);
    });

    void it('rejects real decryption attempts by the wrong people', async () => {
      const id = await active();
      await setBalance(borrower, usd(1500));
      await covenant.write.requestCheck([id], as(lender));
      const balanceHandle = await grantBalance(borrower, covenant.address);
      await covenant.write.submitCheck([id, 1], as(borrower));
      const { floor } = await covenant.read.getFacility([id]);
      const { passed } = await covenant.read.getCheckResult([id, 1]);

      await fails(amount(floor, stranger), 'not authorized');
      await fails(flag(passed, stranger), 'not authorized');
      await fails(amount(balanceHandle, lender), 'not authorized');
      await fails(amount(balanceHandle, lender, token.address), 'not authorized');
      assert.equal(await amount(floor, borrower), usd(1000));
    });
  });

  void describe('repeat, stale and unauthorised checks', async () => {
    void it('answers each check once', async () => {
      const id = await active();
      await setBalance(borrower, usd(1500));
      await fails(covenant.write.submitCheck([id, 0], as(borrower)), 'WrongStatus');
      await covenant.write.requestCheck([id], as(lender));
      await fails(covenant.write.requestCheck([id], as(lender)), 'WrongStatus');
      await answer(id);
      await fails(covenant.write.submitCheck([id, 1], as(borrower)), 'WrongStatus');
      assert.equal(await balanceOf(borrower), usd(1600));
    });

    void it('does not let an old check id answer a new check', async () => {
      const id = await active();
      await covenant.write.requestCheck([id], as(lender));
      await answer(id);
      await covenant.write.requestCheck([id], as(lender));
      await grantBalance(borrower, covenant.address);
      await fails(covenant.write.submitCheck([id, 1], as(borrower)), 'WrongCheck');
      await covenant.write.submitCheck([id, 2], as(borrower));
    });

    void it('needs a fresh grant after the balance changes, then accepts a retry', async () => {
      const id = await active();
      await setBalance(borrower, usd(1500));
      await covenant.write.requestCheck([id], as(lender));
      await grantBalance(borrower, covenant.address);
      await token.write.mint([borrower.account.address, 1n]); // a stray transfer lands in between
      await fails(covenant.write.submitCheck([id, 1], as(borrower)), 'BalanceAccessNotGranted');
      await answer(id);
      assert.equal(await balanceOf(borrower), usd(1600) + 1n);
    });

    void it('does not let the lender or a stranger answer with a leftover grant', async () => {
      const id = await active();
      await covenant.write.requestCheck([id], as(lender));
      await grantBalance(borrower, covenant.address);
      await fails(covenant.write.submitCheck([id, 1], as(lender)), 'OnlyBorrower');
      await fails(covenant.write.submitCheck([id, 1], as(stranger)), 'OnlyBorrower');
    });

    void it('rejects a late answer, then freezes and refunds the lender', async () => {
      await setBalance(lender, 0n);
      const id = await active();
      await covenant.write.requestCheck([id], as(lender));
      await grantBalance(borrower, covenant.address);
      const { deadline } = await covenant.read.getFacility([id]);
      await fails(covenant.write.freeze([id], as(lender)), 'DeadlineNotPassed');
      await networkHelpers.time.increaseTo(deadline + 1n);
      await fails(covenant.write.submitCheck([id, 1], as(borrower)), 'DeadlinePassed');
      await fails(covenant.write.freeze([id], as(stranger)), 'OnlyLender');

      const hash = await covenant.write.freeze([id], as(lender));
      const { logs } = await publicClient.waitForTransactionReceipt({ hash });
      assert.equal(parseEventLogs({ abi: covenant.abi, logs, eventName: 'CheckMissed' }).length, 1);
      assert.equal((await covenant.read.getFacility([id])).status, Status.Frozen);
      assert.equal(await balanceOf(lender), usd(300));
      await fails(covenant.write.requestCheck([id], as(lender)), 'WrongStatus');
      await fails(covenant.write.close([id], as(lender)), 'WrongStatus');
      await fails(covenant.write.freeze([id], as(lender)), 'WrongStatus');
    });

    void it('accepts an answer exactly at the deadline', async () => {
      const id = await active();
      await covenant.write.requestCheck([id], as(lender));
      await grantBalance(borrower, covenant.address);
      const { deadline } = await covenant.read.getFacility([id]);
      await networkHelpers.time.setNextBlockTimestamp(deadline);
      await covenant.write.submitCheck([id, 1], as(borrower));
    });
  });

  void describe('checks the borrower requests', async () => {
    const selfCheck = async (id: bigint) => {
      await grantBalance(borrower, covenant.address);
      return covenant.write.requestAndSubmitCheck([id], as(borrower));
    };

    void it('releases a tranche in one step, with the same result as a lender check', async () => {
      const id = await active();
      await setBalance(borrower, usd(1500));
      const hash = await selfCheck(id);
      const { logs } = await publicClient.waitForTransactionReceipt({ hash });
      const [requested] = parseEventLogs({ abi: covenant.abi, logs, eventName: 'CheckRequested' });
      assert.equal(getAddress(requested.args.by), getAddress(borrower.account.address));
      assert.equal(await balanceOf(borrower), usd(1600));
      assert.equal(await flag((await covenant.read.getCheckResult([id, 1])).passed, lender), true);
      assert.equal((await covenant.read.getFacility([id])).status, Status.Active);
    });

    void it('allows one request per interval, counted from any answered check', async () => {
      const id = await active();
      await setBalance(borrower, usd(1500));
      await covenant.write.requestCheck([id], as(lender));
      await answer(id);
      await fails(selfCheck(id), 'TooSoon');
      const { lastAnsweredAt } = await covenant.read.getFacility([id]);
      const availableAt = lastAnsweredAt + BigInt(TERMS.borrowerInterval);
      await networkHelpers.time.increaseTo(availableAt - 10n);
      await fails(selfCheck(id), 'TooSoon');
      await networkHelpers.time.increaseTo(availableAt);
      await selfCheck(id);
      await fails(selfCheck(id), 'TooSoon');
      assert.equal(await balanceOf(borrower), usd(1700));
    });

    void it('treats a failed borrower request as a breach', async () => {
      const id = await active();
      await setBalance(borrower, usd(400));
      await setBalance(lender, 0n);
      await selfCheck(id);
      assert.equal(await amount((await covenant.read.getCheckResult([id, 1])).disclosedBalance, lender), usd(400));
      assert.equal(await balanceOf(lender), usd(300));
    });

    void it('is refused for others, without a grant, before acceptance and while a check is open', async () => {
      const id = await propose();
      await fails(selfCheck(id), 'WrongStatus');
      await covenant.write.accept([id], as(borrower));
      await fails(covenant.write.requestAndSubmitCheck([id], as(lender)), 'OnlyBorrower');
      await fails(covenant.write.requestAndSubmitCheck([id], as(stranger)), 'OnlyBorrower');
      await token.write.mint([borrower.account.address, 1n]);
      await fails(covenant.write.requestAndSubmitCheck([id], as(borrower)), 'BalanceAccessNotGranted');
      await covenant.write.requestCheck([id], as(lender));
      await fails(selfCheck(id), 'WrongStatus');
    });
  });

  void describe('proposing, accepting and closing', async () => {
    void it('lets only the right party act', async () => {
      const id = await propose();
      await fails(covenant.write.requestCheck([id], as(lender)), 'WrongStatus');
      await fails(covenant.write.accept([id], as(lender)), 'OnlyBorrower');
      await fails(covenant.write.close([id], as(stranger)), 'OnlyParty');
      await covenant.write.accept([id], as(borrower));
      await fails(covenant.write.accept([id], as(borrower)), 'WrongStatus');
      await fails(covenant.write.requestCheck([id], as(stranger)), 'OnlyLender');
      await fails(covenant.write.requestCheck([999n], as(lender)), 'OnlyLender');
    });

    void it('keeps undrawn money committed until the loan end, then refunds the lender once', async () => {
      const id = await active();
      await setBalance(borrower, usd(1500));
      await covenant.write.requestCheck([id], as(lender));
      await fails(covenant.write.close([id], as(lender)), 'WrongStatus');
      await answer(id);
      await setBalance(lender, 0n);
      await fails(covenant.write.close([id], as(lender)), 'MoneyCommitted');

      const { endsAt } = await covenant.read.getFacility([id]);
      await networkHelpers.time.setNextBlockTimestamp(endsAt - 1n);
      await fails(covenant.write.close([id], { ...as(lender), gas: 2_000_000n }), 'MoneyCommitted');
      await networkHelpers.time.increaseTo(endsAt);
      await fails(covenant.write.requestCheck([id], as(lender)), 'LoanEnded');
      await grantBalance(borrower, covenant.address);
      await fails(covenant.write.requestAndSubmitCheck([id], as(borrower)), 'LoanEnded');
      await covenant.write.close([id], as(lender));
      assert.equal(await balanceOf(lender), usd(200));
      assert.equal(await amount((await covenant.read.getFacility([id])).remaining, lender), 0n);
      await fails(covenant.write.close([id], as(lender)), 'WrongStatus');
    });

    void it('lets the borrower give up the remaining money early', async () => {
      const id = await active();
      await setBalance(lender, 0n);
      await covenant.write.close([id], as(borrower));
      assert.equal(await balanceOf(lender), usd(300));
    });

    void it('lets the lender cancel before acceptance', async () => {
      await setBalance(lender, 0n);
      const id = await propose();
      await covenant.write.close([id], as(lender));
      assert.equal(await balanceOf(lender), usd(300));
    });

    void it('still accepts an answer to a check opened just before the loan end', async () => {
      const id = await active();
      const { endsAt } = await covenant.read.getFacility([id]);
      await networkHelpers.time.increaseTo(endsAt - 60n);
      await covenant.write.requestCheck([id], as(lender));
      await networkHelpers.time.increaseTo(endsAt + 60n);
      await fails(covenant.write.close([id], as(lender)), 'WrongStatus');
      await answer(id);
      await covenant.write.close([id], as(lender));
    });

    void it('lets the borrower decline and refunds everything', async () => {
      await setBalance(lender, 0n);
      const id = await propose();
      await covenant.write.close([id], as(borrower));
      assert.equal(await balanceOf(lender), usd(300));
      await fails(covenant.write.accept([id], as(borrower)), 'WrongStatus');
    });

    void it('validates the borrower, the window and the token', async () => {
      const terms = await encryptTerms(1n, 1n, 1n, lender);
      for (const bad of [zeroAddress, lender.account.address, covenant.address]) {
        await fails(covenant.write.propose([getAddress(bad), TERMS, ...terms], as(lender)), 'InvalidBorrower');
      }
      const badTerms = [
        { responseWindow: 299 },
        { responseWindow: 30 * DAY + 1 },
        { borrowerInterval: DAY - 1 },
        { borrowerInterval: 90 * DAY + 1 },
        { duration: DAY - 1, borrowerInterval: DAY - 1 },
        { duration: 5 * 365 * DAY + 1 },
      ];
      for (const bad of badTerms) {
        await fails(
          covenant.write.propose([borrower.account.address, { ...TERMS, ...bad }, ...terms], as(lender)),
          'InvalidTerms',
        );
      }
      await fails(viem.deployContract('CovenantFacility', [zeroAddress]), 'InvalidToken');
    });

    void it('rejects encrypted terms copied from another lender', async () => {
      const terms = await encryptTerms(usd(1), usd(1), usd(1), lender);
      await token.write.setOperator([covenant.address, FAR_FUTURE], as(wallet4));
      await assert.rejects(covenant.write.propose([borrower.account.address, TERMS, ...terms], as(wallet4)));
    });
  });
});
