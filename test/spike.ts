import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { toFunctionSelector } from 'viem';

import { aclAbi, errorText, LOCAL_ACL, setup, usd } from '../test-support/helpers.js';

const { fhevm, viem, borrower, stranger, token, grantBalance } = await setup();

// The executor's ACLNotAllowed(bytes32,address), which is not in the spike's ABI, so match its selector.
const isAclRefusal = (e: unknown) => errorText(e).includes(toFunctionSelector('ACLNotAllowed(bytes32,address)'));

void describe('spike: can a holder let another contract compare their token balance?', async () => {
  const spike = await viem.deployContract('BalanceAccessSpike', [token.address]);
  await token.write.mint([borrower.account.address, usd(500)]);
  const asBorrower = { account: borrower.account };

  void it('refuses to compare before the holder grants access', async () => {
    await assert.rejects(spike.write.checkAtLeast([usd(100)], asBorrower), isAclRefusal);
  });

  void it('does not let a stranger grant access to the holder balance', async () => {
    const handle = await token.read.confidentialBalanceOf([borrower.account.address]);
    await assert.rejects(
      stranger.writeContract({ address: LOCAL_ACL, abi: aclAbi, functionName: 'allow', args: [handle, spike.address] }),
      (e) => errorText(e).includes('SenderNotAllowed'),
    );
  });

  void it('compares correctly after the holder wallet calls ACL.allow directly', async () => {
    await grantBalance(borrower, spike.address);
    for (const [floor, expected] of [[usd(100), true], [usd(500), true], [usd(501), false]] as const) {
      await spike.write.checkAtLeast([floor], asBorrower);
      const result = await fhevm.helpers.decryptBool({
        ebool: await spike.read.lastResult(),
        contractAddress: spike.address,
        userAddress: borrower.account.address,
      });
      assert.equal(result, expected, `floor ${floor}`);
    }
  });

  void it('loses access as soon as the balance changes, because the handle changes', async () => {
    await token.write.mint([borrower.account.address, 1n]);
    await assert.rejects(spike.write.checkAtLeast([usd(100)], asBorrower), isAclRefusal);
  });
});
