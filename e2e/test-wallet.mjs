// TEST ONLY. An injected EIP-1193 wallet for browser tests. Never imported by web/.
// The page gets a thin relay. Keys and signing stay in this Node process.
import { createWalletClient, http } from 'viem';
import { bscTestnet } from 'viem/chains';

const rpcError = (code, message) => Object.assign(new Error(message), { code });

/** Runs inside the page: forwards requests to Node and lets Node emit wallet events. */
function inject({ rabby }) {
  const handlers = {};
  const wallet = {
    async request({ method, params }) {
      const { result, error } = await window.__covenantTestWallet({ method, params });
      if (error) throw Object.assign(new Error(error.message), { code: error.code });
      return result;
    },
    on: (name, fn) => void (handlers[name] ??= new Set()).add(fn),
    removeListener: (name, fn) => void handlers[name]?.delete(fn),
  };
  if (rabby) {
    // As with Rabby and MetaMask side by side: both announce themselves, and the wrong one holds window.ethereum.
    const other = {
      request: async ({ method }) => window.__covenantTestWallet({ method: `other wallet: ${method}` }),
      on() {}, removeListener() {},
    };
    window.ethereum = other;
    const announce = () => [['Rabby Wallet', 'io.rabby', wallet], ['MetaMask', 'io.metamask', other]].forEach(([name, rdns, provider]) =>
      window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: Object.freeze({ info: { uuid: rdns, name, rdns, icon: 'data:,' }, provider }) })));
    window.addEventListener('eip6963:requestProvider', announce);
    announce();
  } else {
    window.ethereum = wallet;
  }
  window.__covenantTestWalletEmit = (name, value) => handlers[name]?.forEach((fn) => fn(value));
}

export class TestWallet {
  connected = false;
  chainId = 1; // Starts on the wrong network. Nothing is ever signed there.
  knowsBscTestnet = false;
  rejectNext = undefined; // Method name the "user" will decline once.
  prompts = []; // Every approval a person would see, without the payload.
  problems = []; // Anything a real wallet would have refused.

  /**
   * @param accounts viem local accounts by role. Like Rabby, the wallet shows a site only the selected one.
   * @param allowedTo contracts this wallet may call
   * @param rabby follow Rabby's published source where it differs from MetaMask: lowercase addresses, no prompt
   *   to switch to a known network, its own error for the wrong account, and a second wallet installed beside it
   */
  constructor({ accounts, rpcUrl, publicClient, allowedTo, rabby = false }) {
    Object.assign(this, { accounts, rpcUrl, publicClient, rabby });
    this.allowedTo = new Set(allowedTo.map((a) => a.toLowerCase()));
    this.active = accounts.lender;
  }

  async attach(page) {
    this.page = page;
    await page.exposeFunction('__covenantTestWallet', async (request) => {
      try {
        return { result: await this.#handle(request) };
      } catch (e) {
        return { error: { code: e.code ?? -32603, message: e.shortMessage ?? e.message } };
      }
    });
    await page.addInitScript(inject, { rabby: this.rabby });
  }

  get #address() {
    return this.rabby ? this.active.address.toLowerCase() : this.active.address;
  }
  #emit(name, value) {
    return this.page.evaluate(([n, v]) => window.__covenantTestWalletEmit(n, v), [name, value]);
  }
  async use(role) {
    this.active = this.accounts[role];
    if (this.connected) await this.#emit('accountsChanged', [this.#address]);
  }
  async setChain(id) {
    this.chainId = id;
    await this.#emit('chainChanged', `0x${id.toString(16)}`);
  }

  #prompt(method) {
    this.prompts.push(method);
    if (this.rejectNext === method) {
      this.rejectNext = undefined;
      throw rpcError(4001, 'User rejected the request.');
    }
  }
  #refuse(message, code = 4100) {
    this.problems.push(message);
    throw rpcError(code, message);
  }
  #mustBeActive(address) {
    if (address?.toLowerCase() !== this.active.address.toLowerCase()) {
      if (this.rabby) this.#refuse('from should be same as current address', -32602);
      this.#refuse('Request for an account that is not selected');
    }
    if (!this.connected) this.#refuse('Request before connecting');
  }

  async #handle({ method, params = [] }) {
    switch (method) {
      case 'eth_chainId':
        return `0x${this.chainId.toString(16)}`;
      case 'eth_accounts':
        return this.connected ? [this.#address] : [];
      case 'eth_requestAccounts':
        if (!this.connected) this.#prompt(method);
        this.connected = true;
        return [this.#address];
      case 'wallet_switchEthereumChain': {
        const id = Number(params[0].chainId);
        if (id !== bscTestnet.id) this.#refuse(`Asked to switch to chain ${id}`);
        if (!this.knowsBscTestnet) throw rpcError(4902, 'Unrecognized chain ID.');
        if (!this.rabby) this.#prompt(method);
        await this.setChain(id);
        return null;
      }
      case 'wallet_addEthereumChain':
        if (Number(params[0].chainId) !== bscTestnet.id) this.#refuse(`Asked to add chain ${params[0].chainId}`);
        this.#prompt(method);
        this.knowsBscTestnet = true;
        await this.setChain(bscTestnet.id);
        return null;
      case 'eth_signTypedData_v4': {
        this.#mustBeActive(params[0]);
        const data = typeof params[1] === 'string' ? JSON.parse(params[1]) : params[1];
        // MetaMask refuses typed data for a network other than the selected one.
        if (Number(data.domain.chainId) !== this.chainId) this.#refuse(`Typed data for chain ${data.domain.chainId} while on ${this.chainId}`);
        this.#prompt(method);
        return this.active.signTypedData(data);
      }
      case 'eth_sendTransaction': {
        const [{ from, to, data, value }] = params;
        this.#mustBeActive(from);
        if (this.chainId !== bscTestnet.id) this.#refuse(`Transaction while on chain ${this.chainId}`);
        if (!this.allowedTo.has(to?.toLowerCase()) || BigInt(value ?? 0) !== 0n) this.#refuse('Unexpected transaction target or value');
        this.#prompt(method);
        // viem also checks that the RPC itself is chain 97 before it signs.
        return createWalletClient({ account: this.active, chain: bscTestnet, transport: http(this.rpcUrl) }).sendTransaction({ to, data });
      }
      default:
        if (method.startsWith('other wallet')) this.#refuse(`The page used the ${method}`);
        if (!/^(eth_(call|get|estimateGas|blockNumber|gasPrice|maxPriority|feeHistory)|net_version)/.test(method)) {
          // viem retries a refused transaction as wallet_sendTransaction, and this code decides which error it reports.
          throw rpcError(this.rabby ? -32601 : 4200, `Unsupported method ${method}`);
        }
        return this.publicClient.request({ method, params });
    }
  }
}
