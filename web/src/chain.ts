// Everything that touches a chain: network setup, reads, transactions and decryption.
import { cleartext, MemoryStorage, ZamaSDK } from '@zama-fhe/sdk';
import { bscTestnet as zamaBscTestnet, type FheChain, hardhat as zamaHardhat } from '@zama-fhe/sdk/chains';
import { createConfig } from '@zama-fhe/sdk/viem';
import { web } from '@zama-fhe/sdk/web';
import {
  type Abi, type Address, createPublicClient, createWalletClient, custom, type EIP1193Provider, getAddress, type Hex, http,
  isAddressEqual, parseAbi, UserRejectedRequestError, type WalletClient,
} from 'viem';
import { bscTestnet, hardhat } from 'viem/chains';

import artifact from '../../artifacts/contracts/CovenantFacility.sol/CovenantFacility.json';

declare global {
  interface Window {
    ethereum?: EIP1193Provider;
  }
}

export type Party = 'lender' | 'borrower';
export const usd = (n: number) => BigInt(n) * 1_000_000n;
export const LOAN = usd(300);
export const TRANCHE = usd(100);
export const FLOOR = usd(1000);
export const START_CASH = usd(1500);
export const SPEND = usd(1200);
const TERMS = { responseWindow: 3600, borrowerInterval: 86400, duration: 30 * 86400 };
/** Stands in for a supplier the borrower pays. Nobody holds its key. */
const SUPPLIER: Address = '0x000000000000000000000000000000000000dEaD';

export const Status = { Proposed: 1, Active: 2, CheckOpen: 3, Frozen: 4, Closed: 5 } as const;

const covenantAbi = artifact.abi as Abi;
const tokenAbi = parseAbi([
  'function confidentialBalanceOf(address account) view returns (bytes32)',
  'function isOperator(address holder, address spender) view returns (bool)',
  'function setOperator(address operator, uint48 until)',
  'function confidentialTransfer(address to, bytes32 encryptedAmount, bytes inputProof) returns (bytes32)',
  'function wrap(address to, uint256 amount) returns (bytes32)',
]);
const mintAbi = parseAbi(['function mint(address to, uint64 amount)']);
const usdcAbi = parseAbi(['function mint(address to, uint256 amount)', 'function approve(address spender, uint256 amount) returns (bool)']);
const aclAbi = parseAbi([
  'function allow(bytes32 handle, address account)',
  'function persistAllowed(bytes32 handle, address account) view returns (bool)',
  'function isAllowedForDecryption(bytes32 handle) view returns (bool)',
]);

/** Set by scripts/demo-local.mjs. Absent in a hosted build, which then uses BSC testnet. */
const local = import.meta.env.VITE_LOCAL
  ? (JSON.parse(import.meta.env.VITE_LOCAL) as { covenant: Address; token: Address; gateway: Partial<FheChain> })
  : undefined;
const deployed = import.meta.glob<{ CovenantFacility?: { address: Address } }>('../../deployments/97.json', { eager: true, import: 'default' });
const testnetCovenant = Object.values(deployed)[0]?.CovenantFacility?.address;

export const mode: 'local' | 'testnet' = local ? 'local' : 'testnet';
export const covenant = local?.covenant ?? testnetCovenant;
const token: Address = local?.token ?? '0xbD875FBC6048461f703691793049Da082CeF9e78';
const USDC: Address = '0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC';
const RPC_URL = mode === 'local' ? 'http://127.0.0.1:8545' : 'https://bsc-testnet-rpc.publicnode.com';

const viemChain = mode === 'local' ? hardhat : bscTestnet;
const zamaChain: FheChain = { ...(local ? { ...zamaHardhat, ...local.gateway } : zamaBscTestnet), network: RPC_URL };
const acl = zamaChain.aclContractAddress as Address;
const publicClient = createPublicClient({ chain: viemChain, transport: http(RPC_URL) });

export const txUrl = (hash: Hex) => (mode === 'testnet' ? `https://testnet.bscscan.com/tx/${hash}` : undefined);
export const addressUrl = (a: Address) => (mode === 'testnet' ? `https://testnet.bscscan.com/address/${a}` : undefined);

// ------------------------------------------------------------------ wallets

/** Local mode uses the Hardhat node's built-in unlocked test accounts, so the page never holds a key. */
export async function localAccounts() {
  const [lender, borrower, outsider] = await publicClient.request({ method: 'eth_accounts' } as never) as Address[];
  return { lender: getAddress(lender!), borrower: getAddress(borrower!), outsider: getAddress(outsider!) };
}

/** `provider` is one wallet extension's own connection, so the page never talks to a different one by accident. */
export type BrowserWallet = { id: string; name: string; provider: EIP1193Provider };
/** The wallet the visitor connected. Every request goes to this one. */
let provider: EIP1193Provider | undefined;
let stopFollowing = () => {};

/** Lists the installed wallets that announce themselves (EIP-6963). Several can compete for `window.ethereum`. */
export function watchWallets(handler: (wallets: BrowserWallet[]) => void) {
  const found = new Map<string, BrowserWallet>();
  const listener = (event: Event) => {
    const { info, provider: announced } = (event as CustomEvent<{ info: { uuid: string; name: string }; provider: EIP1193Provider }>).detail;
    found.set(info.uuid, { id: info.uuid, name: info.name, provider: announced });
    handler([...found.values()]);
  };
  window.addEventListener('eip6963:announceProvider', listener);
  window.dispatchEvent(new Event('eip6963:requestProvider'));
  return () => window.removeEventListener('eip6963:announceProvider', listener);
}

/** Wallets can change network at any time, so this runs before every signature and transaction. */
async function ensureTestnet() {
  if (mode === 'local') return;
  const wallet = createWalletClient({ chain: bscTestnet, transport: custom(provider!) });
  if ((await wallet.getChainId()) === bscTestnet.id) return;
  await wallet.switchChain({ id: bscTestnet.id }).catch((e) => {
    // A refusal is an answer. Anything else usually means the wallet does not know the network yet.
    if (e instanceof UserRejectedRequestError) throw e;
    return wallet.addChain({ chain: bscTestnet });
  });
  if ((await wallet.getChainId()) !== bscTestnet.id) throw new Error('Switch your wallet to BSC testnet, then try again.');
}

/** Connects one account, then reports every later account change in that wallet to `onChange`. */
export async function connectWallet(choice: BrowserWallet | undefined, onChange: (address: Address | undefined) => void) {
  const next = choice?.provider ?? window.ethereum;
  if (!next) throw new Error('No browser wallet found. Install one, such as MetaMask or Rabby, then reload.');
  stopFollowing();
  if (next !== provider) sdks.clear(); // They sign through the previous wallet.
  provider = next;
  const wallet = createWalletClient({ chain: bscTestnet, transport: custom(next) });
  await wallet.requestAddresses();
  await ensureTestnet();
  const listener = (accounts: readonly Address[]) => onChange(accounts[0] && getAddress(accounts[0]));
  next.on('accountsChanged', listener);
  stopFollowing = () => next.removeListener('accountsChanged', listener);
  // Read it again: the account may have changed while the network was being set up.
  listener(await wallet.getAddresses());
}

const walletFor = (account: Address): WalletClient =>
  createWalletClient({ account, chain: viemChain, transport: mode === 'local' ? http(RPC_URL) : custom(provider!) });

const sdks = new Map<Address, ZamaSDK>();
function sdkFor(account: Address) {
  let sdk = sdks.get(account);
  if (!sdk) {
    sdk = new ZamaSDK(
      createConfig({
        chains: [zamaChain],
        publicClient,
        walletClient: walletFor(account),
        storage: new MemoryStorage(),
        relayers: { [zamaChain.id]: mode === 'local' ? cleartext() : web() },
      } as Parameters<typeof createConfig>[0]),
    );
    sdks.set(account, sdk);
  }
  return sdk;
}

// -------------------------------------------------------------------- reads

type Facility = {
  lender: Address; borrower: Address; status: number;
  terms: { responseWindow: number; borrowerInterval: number; duration: number };
  endsAt: bigint; deadline: bigint; lastAnsweredAt: bigint; checkCount: number;
  floor: Hex; tranche: Hex; remaining: Hex;
};
type CheckResult = { submittedAt: bigint; passed: Hex; disclosedBalance: Hex };

export type FieldName = 'floor' | 'tranche' | 'remaining' | 'cash' | 'passed' | 'disclosed';
/** `can` comes from Zama's access-control contract, not from this page. */
export type Field = { handle: Hex; contract: Address; can: { lender: boolean; borrower: boolean; public: boolean } };
export type Loan = Facility & { id: bigint; fields: Partial<Record<FieldName, Field>>; now: bigint };

const readCovenant = <T>(functionName: string, args: unknown[] = []) =>
  publicClient.readContract({ address: covenant!, abi: covenantAbi, functionName, args }) as Promise<T>;
const balanceHandle = (who: Address) =>
  publicClient.readContract({ address: token, abi: tokenAbi, functionName: 'confidentialBalanceOf', args: [who] });
const isZero = (handle: Hex) => BigInt(handle) === 0n;

export const loanCount = () => readCovenant<bigint>('facilityCount');

export async function loadLoan(id: bigint): Promise<Loan | undefined> {
  const [f, block] = await Promise.all([readCovenant<Facility>('getFacility', [id]), publicClient.getBlock()]);
  if (!f.status) return undefined;
  const [cash, result] = await Promise.all([
    balanceHandle(f.borrower),
    // The open check has no result yet, so show the one before it.
    readCovenant<CheckResult>('getCheckResult', [id, f.status === Status.CheckOpen ? f.checkCount - 1 : f.checkCount]),
  ]);
  const handles: [FieldName, Hex, Address][] = [
    ['floor', f.floor, covenant!], ['tranche', f.tranche, covenant!], ['remaining', f.remaining, covenant!],
    ['cash', cash, token], ['passed', result.passed, covenant!], ['disclosed', result.disclosedBalance, covenant!],
  ];
  const allowed = (handle: Hex, who: Address) =>
    publicClient.readContract({ address: acl, abi: aclAbi, functionName: 'persistAllowed', args: [handle, who] });
  const fields: Loan['fields'] = {};
  await Promise.all(
    handles.filter(([, h]) => !isZero(h)).map(async ([name, handle, contract]) => {
      const [lender, borrower, everyone] = await Promise.all([
        allowed(handle, f.lender),
        allowed(handle, f.borrower),
        publicClient.readContract({ address: acl, abi: aclAbi, functionName: 'isAllowedForDecryption', args: [handle] }),
      ]);
      fields[name] = { handle, contract, can: { lender, borrower, public: everyone } };
    }),
  );
  return { ...f, id, fields, now: block.timestamp };
}

export async function decrypt(who: Address, fields: { handle: Hex; contract: Address }[]) {
  if (mode === 'local') {
    // The local node's clock only moves when it mines, and a permit dated after its last block is refused.
    await publicClient.request({ method: 'evm_mine' } as never);
  }
  await ensureTestnet();
  const values = await sdkFor(who).decryption.decryptValues(
    fields.map(({ handle, contract }) => ({ encryptedValue: handle, contractAddress: contract })),
  );
  return values as Record<Hex, bigint | boolean>;
}

// ------------------------------------------------------------- transactions

export type Sent = { label: string; by: string; hash: Hex; ciphertexts: Hex[] };
type Call = { label: string; address: Address; abi: Abi; functionName: string; args: unknown[] };
type Step = Call | (() => Promise<Call | undefined>);
const TRANSFER_TOPIC = '0x67500e8d0ed826d2194f514dd0d8124f35648ab6e3fb5e6ed867134cffe661e9';

export type Progress = { onStep: (text: string) => void; onSent: (tx: Sent) => void };

async function send(who: Address, role: string, steps: Step[], { onStep, onSent }: Progress) {
  for (const [i, step] of steps.entries()) {
    onStep(`Step ${i + 1} of ${steps.length}`);
    const call = typeof step === 'function' ? await step() : step;
    if (!call) continue;
    onStep(`Step ${i + 1} of ${steps.length}: ${call.label}`);
    const { address, abi, functionName, args } = call;
    // Simulate first so a refusal has a readable reason and costs nothing.
    await publicClient.simulateContract({ account: who, address, abi, functionName, args });
    await ensureTestnet();
    const hash = await walletFor(who).writeContract({ account: who, chain: viemChain, address, abi, functionName, args });
    const receipt = await publicClient.waitForTransactionReceipt({ hash, confirmations: mode === 'local' ? 1 : 3 });
    if (receipt.status !== 'success') throw new Error(`"${call.label}" was reverted.`);
    onSent({
      label: call.label, by: role, hash,
      ciphertexts: receipt.logs.filter((l) => l.topics[0] === TRANSFER_TOPIC).map((l) => l.topics[3]!),
    });
  }
}

const encrypt = async (who: Address, contractAddress: Address, amounts: bigint[]) => {
  const { encryptedValues, inputProof } = await sdkFor(who).encrypt({
    values: amounts.map((value) => ({ value, type: 'euint64' as const })), contractAddress, userAddress: who,
  });
  return [...encryptedValues, inputProof];
};
const onCovenant = (label: string, functionName: string, args: unknown[]): Call =>
  ({ label, address: covenant!, abi: covenantAbi, functionName, args });

/** Free test money. On testnet: mint USDCMock, then wrap it into confidential cUSDCMock. */
const fundSteps = (who: Address, amount: bigint): Step[] =>
  mode === 'local'
    ? [{ label: 'Mint test money', address: token, abi: mintAbi, functionName: 'mint', args: [who, amount] }]
    : [
        { label: 'Mint test USDC', address: USDC, abi: usdcAbi, functionName: 'mint', args: [who, amount] },
        { label: 'Approve the wrapper', address: USDC, abi: usdcAbi, functionName: 'approve', args: [token, amount] },
        { label: 'Wrap into confidential cUSDC', address: token, abi: tokenAbi as Abi, functionName: 'wrap', args: [who, amount] },
      ];


export async function propose(lender: Address, borrower: Address, p: Progress) {
  await send(lender, 'Lender', [
    ...fundSteps(lender, LOAN),
    async () => {
      const ready = await publicClient.readContract({ address: token, abi: tokenAbi, functionName: 'isOperator', args: [lender, covenant!] });
      if (ready) return undefined;
      const until = Math.floor(Date.now() / 1000) + 365 * 86400;
      return { label: 'Let the contract collect the loan money', address: token, abi: tokenAbi as Abi, functionName: 'setOperator', args: [covenant!, until] };
    },
    async () => onCovenant('Propose the loan and fund it', 'propose', [borrower, TERMS, ...(await encrypt(lender, covenant!, [LOAN, TRANCHE, FLOOR]))]),
  ], p);
  // Another visitor may have proposed at the same moment, so look for our own newest loan.
  for (let id = await loanCount(); id > 0n; id--) {
    const f = await readCovenant<Facility>('getFacility', [id]);
    if (isAddressEqual(f.lender, lender) && isAddressEqual(f.borrower, borrower)) return id;
  }
  throw new Error('The new loan was not found. Reload the page.');
}

export const accept = (loan: Loan, p: Progress) =>
  send(loan.borrower, 'Borrower', [onCovenant('Accept the loan', 'accept', [loan.id])], p);
export const requestCheck = (loan: Loan, p: Progress) =>
  send(loan.lender, 'Lender', [onCovenant('Request a check', 'requestCheck', [loan.id])], p);
export const freeze = (loan: Loan, p: Progress) =>
  send(loan.lender, 'Lender', [onCovenant('Freeze after a missed deadline', 'freeze', [loan.id])], p);

const grant = (loan: Loan) => async (): Promise<Call | undefined> => {
  const handle = await balanceHandle(loan.borrower);
  if (isZero(handle)) return undefined;
  return { label: 'Let the contract compare my balance', address: acl, abi: aclAbi as Abi, functionName: 'allow', args: [handle, covenant!] };
};
export const borrowerCheck = (loan: Loan, p: Progress) =>
  send(loan.borrower, 'Borrower', [grant(loan), onCovenant('Request and answer a check', 'requestAndSubmitCheck', [loan.id])], p);
export const answerCheck = (loan: Loan, p: Progress) =>
  send(loan.borrower, 'Borrower', [grant(loan), onCovenant('Answer the check', 'submitCheck', [loan.id, loan.checkCount])], p);
export const spend = (loan: Loan, amount: bigint, p: Progress) =>
  send(loan.borrower, 'Borrower', [
    async () => ({ label: 'Pay a supplier', address: token, abi: tokenAbi as Abi, functionName: 'confidentialTransfer', args: [SUPPLIER, ...(await encrypt(loan.borrower, token, [amount]))] }),
  ], p);

/** Brings the borrower to exactly the starting cash, so the walk-through ends the same way every time. */
export async function topUp(borrower: Address, p: Progress) {
  const handle = await balanceHandle(borrower);
  p.onStep('Reading the current balance');
  const cash = isZero(handle) ? 0n : ((await decrypt(borrower, [{ handle, contract: token }]))[handle] as bigint);
  if (cash < START_CASH) await send(borrower, 'Borrower', fundSteps(borrower, START_CASH - cash), p);
}
