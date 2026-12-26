import { network } from 'hardhat';
import { type Address, type Hex, parseAbi } from 'viem';

// Local ACL address, from _getLocalConfig() in @fhevm/solidity/config/ZamaConfig.sol.
export const LOCAL_ACL: Address = '0x50157CFfD6bBFA2DECe204a89ec419c23ef5755D';
export const aclAbi = parseAbi([
  'function allow(bytes32 handle, address account)',
  'function persistAllowed(bytes32 handle, address account) view returns (bool)',
  'function isAllowedForDecryption(bytes32 handle) view returns (bool)',
  'error SenderNotAllowed(address sender)',
]);

export const usd = (n: number) => BigInt(n) * 1_000_000n;

export async function setup() {
  const connection = await network.create();
  const { fhevm, viem, networkHelpers } = connection;
  const publicClient = await viem.getPublicClient();
  const [lender, borrower, stranger] = await viem.getWalletClients();
  const token = await viem.deployContract('MockConfidentialUSDC');

  /** The borrower's own wallet calls the ACL contract directly: no token or covenant code is involved. */
  const grantBalance = async (holder: typeof borrower, spender: Address) => {
    const handle = await token.read.confidentialBalanceOf([holder.account.address]);
    const hash = await holder.writeContract({
      address: LOCAL_ACL,
      abi: aclAbi,
      functionName: 'allow',
      args: [handle, spender],
    });
    await publicClient.waitForTransactionReceipt({ hash });
    return handle;
  };

  const acl = {
    canRead: (handle: Hex, account: Address) =>
      publicClient.readContract({ address: LOCAL_ACL, abi: aclAbi, functionName: 'persistAllowed', args: [handle, account] }),
    isPublic: (handle: Hex) =>
      publicClient.readContract({ address: LOCAL_ACL, abi: aclAbi, functionName: 'isAllowedForDecryption', args: [handle] }),
  };

  return { fhevm, viem, networkHelpers, publicClient, lender, borrower, stranger, token, grantBalance, acl };
}

/** Finds a custom error name anywhere in a viem error chain. */
export function errorText(e: unknown): string {
  let text = '';
  for (let x = e as { message?: string; cause?: unknown; data?: unknown } | undefined; x; x = x.cause as typeof x) {
    text += `${x.message ?? ''} ${JSON.stringify(x.data, (_k, v: unknown) => (typeof v === 'bigint' ? String(v) : v)) ?? ''}\n`;
  }
  return text;
}
