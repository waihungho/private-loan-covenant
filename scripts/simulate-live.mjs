// Runs the whole flow against the LIVE chain 97 contracts (Zama's ACL, executor, input verifier and
// cUSDCMock) with eth_simulateV1. Nothing is signed or broadcast and no gas is needed.
//
// Proves: the on-chain logic, permissions and token behaviour work with the deployed contracts.
// Does NOT prove: that the coprocessor computes the values or that the lender can decrypt them.
// Those need real transactions: see testnet-run.mjs.
import assert from 'node:assert/strict';

import { decodeErrorResult, decodeFunctionResult, encodeDeployData, encodeFunctionData, getContractAddress } from 'viem';

import {
  account, ACL, aclAbi, artifact, assertTestnet, CUSDC, erc20Abi, FAR_FUTURE, publicClient, TERMS, tokenAbi, USDC, usd, zama,
} from './lib.mjs';

await assertTestnet();
const lender = account('LENDER_PRIVATE_KEY').address;
const borrower = account('BORROWER_PRIVATE_KEY').address;
const { abi, bytecode } = artifact('CovenantFacility');

const startNonce = await publicClient.getTransactionCount({ address: lender });
const covenant = getContractAddress({ from: lender, nonce: BigInt(startNonce) });

console.log('Encrypting terms with the live relayer...');
const sdk = zama(account('LENDER_PRIVATE_KEY'));
const { encryptedValues, inputProof } = await sdk.encrypt({
  values: [usd(300), usd(100), usd(1000)].map((value) => ({ value, type: 'euint64' })),
  contractAddress: covenant,
  userAddress: lender,
});
sdk.terminate();

const call = (from, to, callAbi, functionName, args) => ({
  label: functionName, from, to, abi: callAbi, functionName, data: encodeFunctionData({ abi: callAbi, functionName, args }),
});
const shield = (who, amount) => [
  call(who, USDC, erc20Abi, 'mint', [who, amount]),
  call(who, USDC, erc20Abi, 'approve', [CUSDC, amount]),
  call(who, CUSDC, tokenAbi, 'wrap', [who, amount]),
];
const upToCheck = [
  // Deployment comes first so the contract address matches the one the inputs were encrypted for.
  { label: 'deploy CovenantFacility', from: lender, data: encodeDeployData({ abi, bytecode, args: [CUSDC] }) },
  ...shield(lender, usd(300)),
  ...shield(borrower, usd(1500)),
  call(lender, CUSDC, tokenAbi, 'setOperator', [covenant, FAR_FUTURE]),
  call(lender, covenant, abi, 'propose', [borrower, TERMS, ...encryptedValues, inputProof]),
  call(borrower, covenant, abi, 'accept', [1n]),
  call(lender, covenant, abi, 'requestCheck', [1n]),
  call(lender, CUSDC, tokenAbi, 'confidentialBalanceOf', [borrower]),
];

// Handles depend on the block, so pin one block and one timestamp for both simulations.
const base = await publicClient.getBlock();
async function simulate(calls) {
  const [block] = await publicClient.request({
    method: 'eth_simulateV1',
    params: [
      {
        blockStateCalls: [
          {
            blockOverrides: { time: `0x${(base.timestamp + 1n).toString(16)}` },
            stateOverrides: Object.fromEntries([lender, borrower].map((a) => [a, { balance: '0xde0b6b3a7640000' }])),
            calls: calls.map(({ from, to, data }) => ({ from, to, data })),
          },
        ],
      },
      `0x${base.number.toString(16)}`,
    ],
  });
  return block.calls.map((r, i) => {
    const c = calls[i];
    const ok = r.status === '0x1';
    const raw = r.error?.data ?? r.returnData;
    let error;
    if (!ok) {
      try {
        error = decodeErrorResult({ abi: [...abi, ...aclAbi], data: raw }).errorName;
      } catch {
        error = `${r.error?.message} ${raw}`;
      }
    }
    const value = ok && c.functionName ? decodeFunctionResult({ abi: c.abi, functionName: c.functionName, data: r.returnData }) : undefined;
    return { label: c.label, ok, error, value, gas: Number(r.gasUsed) };
  });
}

const first = await simulate(upToCheck);
const failed = first.find((r) => !r.ok);
if (failed) throw new Error(`${failed.label} failed: ${failed.error}`);
const balanceHandle = first.at(-1).value;

const stranger = '0x000000000000000000000000000000000000c0fe';
const isAllowed = (handle, who) => call(lender, ACL, aclAbi, 'persistAllowed', [handle, who]);
const withCheck = [
  ...upToCheck,
  call(borrower, covenant, abi, 'submitCheck', [1n, 1]), // before the grant: must fail
  call(lender, ACL, aclAbi, 'allow', [balanceHandle, covenant]), // lender granting itself access: must fail
  call(borrower, ACL, aclAbi, 'allow', [balanceHandle, covenant]), // the borrower's own wallet: must work
  call(borrower, covenant, abi, 'submitCheck', [1n, 1]),
  call(borrower, covenant, abi, 'submitCheck', [1n, 1]), // repeat: must fail
  call(lender, covenant, abi, 'getCheckResult', [1n, 1]),
  isAllowed(balanceHandle, covenant),
  isAllowed(balanceHandle, lender),
];
const second = await simulate(withCheck);
const n = upToCheck.length;
assert.equal(second[n - 1].value, balanceHandle, 'the balance handle must be the same in both simulations');
const result = second[n + 5].value;
const third = await simulate([
  ...withCheck,
  ...[result.passed, result.disclosedBalance].flatMap((h) => [lender, borrower, stranger].map((who) => isAllowed(h, who))),
]);

for (const r of third.slice(0, withCheck.length)) {
  const value = typeof r.value === 'boolean' ? r.value : '';
  console.log(`${r.ok ? 'ok    ' : 'REVERT'} ${r.label.padEnd(24)} gas ${String(r.gas).padStart(8)} ${r.error ?? value}`);
}

assert.equal(third[n].error, 'BalanceAccessNotGranted');
assert.equal(third[n + 1].error, 'SenderNotAllowed');
assert.equal(third[n + 2].ok, true, 'borrower wallet grants access');
assert.equal(third[n + 3].ok, true, 'check submitted');
assert.equal(third[n + 4].error, 'WrongStatus');
assert.equal(third[n + 6].value, true, 'contract can use the balance');
assert.equal(third[n + 7].value, false, 'lender cannot read the balance');
assert.deepEqual(third.slice(withCheck.length).map((r) => r.value), [true, true, false, true, true, false]);
console.log(`\nAll simulated checks passed on chain 97 at block ${base.number}. Nothing was broadcast.`);

// The SDK keeps a worker alive after terminate(), so end the process explicitly.
process.exit(0);
