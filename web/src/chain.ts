import {
  createPublicClient,
  createWalletClient,
  custom,
  formatEther,
  http,
  parseEther,
  type Address,
  type Hex,
  type WalletClient,
} from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { hardhat, sepolia as sepoliaChain } from "viem/chains";
import abi from "./abi.json";
import deployment from "./deployment.json";

export const ABI = abi as typeof abi;
export const CONTRACT = (import.meta.env.VITE_CONTRACT_ADDRESS || deployment.address) as Address;
export const DEPLOY_BLOCK = BigInt(deployment.deployBlock || 0);
export const RPC_URL = import.meta.env.VITE_SEPOLIA_RPC || "https://ethereum-sepolia-rpc.publicnode.com";
export const EXPLORER = "https://sepolia.etherscan.io";
export const SESSION_FUND = "0.002";
/**
 * Gas limits for session-key transactions, from Sepolia measurements with headroom: an unknown-row jump used up to
 * 1.12M, a resolve up to 0.83M, a scout 1.33M. Only gas used is paid.
 */
const GAS_LIMIT: Record<string, bigint> = {
  jump: 1_500_000n,
  resolve: 1_200_000n,
  scout: 1_800_000n,
  walkKnown: 800_000n,
  respawn: 200_000n,
  setName: 300_000n,
};
const MAX_TX_GAS = 1_800_000n;

/** Dev only: point VITE_SEPOLIA_RPC at a local Hardhat node running the FHEVM mock. */
export const LOCAL = /localhost|127\.0\.0\.1/.test(RPC_URL);
const sepolia = LOCAL ? hardhat : sepoliaChain;
export const publicClient = createPublicClient({ chain: sepolia, transport: http(RPC_URL), batch: { multicall: !LOCAL } });

export type BridgeState = {
  id: bigint;
  revealedMask: number;
  safeBits: number;
  closed: boolean;
  verified: boolean;
  firstCrosser: Address;
  crossers: number;
  falls: number;
  runnerCount: number;
};

export type Runner = {
  player: Address;
  row: number;
  alive: boolean;
  pending: boolean;
  pendingSide: number;
  points: number;
};

export type RunState = {
  joined: boolean;
  alive: boolean;
  pending: boolean;
  row: number;
  pendingSide: number;
  points: number;
  pendingHandle: Hex;
  paidRows: number;
};

export type Fall = { player: Address; row: number; side: number };
export type Scout = { scouted: boolean; row: number; handle: Hex };

// Public RPCs are load-balanced, so a read right after our own transaction can land on a node that hasn't seen it
// yet. Every read is pinned to a block at least as new as the last receipt we got.
let minBlock = 0n;
export const noteBlock = (b: bigint) => {
  if (b > minBlock) minBlock = b;
};
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function freshBlock(): Promise<bigint> {
  for (let i = 0; i < 20; i++) {
    const bn = await publicClient.getBlockNumber({ cacheTime: 0 });
    if (bn >= minBlock) return bn;
    await pause(1000);
  }
  throw new Error("The RPC node is behind. Try again in a moment.");
}

async function read<T>(functionName: string, args: unknown[] = [], blockNumber?: bigint): Promise<T> {
  const bn = blockNumber ?? (await freshBlock());
  for (let i = 0; ; i++) {
    try {
      return (await publicClient.readContract({ address: CONTRACT, abi: ABI, functionName, args, blockNumber: bn } as never)) as T;
    } catch (e) {
      if (i >= 4) throw e;
      await pause(800);
    }
  }
}

export async function readBridge(id: bigint, bn?: bigint): Promise<BridgeState> {
  const b = await read<{
    revealedMask: number;
    safeBits: number;
    closed: boolean;
    verified: boolean;
    firstCrosser: Address;
    crossers: number;
    falls: number;
    runnerCount: bigint;
  }>("getBridge", [id], bn);
  return {
    id,
    revealedMask: Number(b.revealedMask),
    safeBits: Number(b.safeBits),
    closed: b.closed,
    verified: b.verified,
    firstCrosser: b.firstCrosser,
    crossers: Number(b.crossers),
    falls: Number(b.falls),
    runnerCount: Number(b.runnerCount),
  };
}

export async function readSnapshot(me?: Address) {
  const bn = await freshBlock();
  const id = await read<bigint>("currentBridge", [], bn);
  const [bridge, runners, board, run, fallsRaw, scoutRaw] = await Promise.all([
    readBridge(id, bn),
    read<[Address[], number[], boolean[], boolean[], number[], number[]]>("getRunners", [id], bn),
    read<[Address[], bigint[]]>("getLeaderboard", [], bn),
    me ? readRun(id, me, bn) : Promise.resolve(undefined),
    read<[Address[], number[], number[]]>("getFalls", [id], bn),
    me ? read<[boolean, number, Hex]>("getScout", [id, me], bn) : Promise.resolve(undefined),
  ]);
  const [players, rows, alive, pending, pendingSide, points] = runners;
  const everyone = [...new Set([...players, ...board[0], ...(me ? [me] : [])].map((a) => a.toLowerCase()))] as Address[];
  const list = everyone.length ? await read<string[]>("getNames", [everyone], bn) : [];
  const names = new Map<string, string>();
  everyone.forEach((a, i) => list[i] && names.set(a, list[i]));
  return {
    names,
    bridge,
    runners: players.map(
      (p, i): Runner => ({
        player: p,
        row: Number(rows[i]),
        alive: alive[i],
        pending: pending[i],
        pendingSide: Number(pendingSide[i]),
        points: Number(points[i]),
      }),
    ),
    leaderboard: board[0]
      .map((p, i) => ({ player: p, points: Number(board[1][i]) }))
      .sort((a, b) => b.points - a.points),
    run,
    falls: fallsRaw[0].map((p, i): Fall => ({ player: p, row: Number(fallsRaw[1][i]), side: Number(fallsRaw[2][i]) })),
    scout: scoutRaw ? ({ scouted: scoutRaw[0], row: Number(scoutRaw[1]), handle: scoutRaw[2] } as Scout) : undefined,
  };
}

export async function readRun(id: bigint, player: Address, bn?: bigint): Promise<RunState> {
  const r = await read<[boolean, boolean, boolean, number, number, number, Hex, number]>("getRun", [id, player], bn);
  return {
    joined: r[0],
    alive: r[1],
    pending: r[2],
    row: Number(r[3]),
    pendingSide: Number(r[4]),
    points: Number(r[5]),
    pendingHandle: r[6],
    paidRows: Number(r[7]),
  };
}

export const readPathHandle = (id: bigint) => read<Hex>("getPathHandle", [id]);

// ---------------------------------------------------------------- wallet + session

type Eip1193 = { request: (a: { method: string; params?: unknown[] }) => Promise<unknown>; on?: (e: string, f: (...a: unknown[]) => void) => void };
const eth = () => (window as unknown as { ethereum?: Eip1193 }).ethereum;

export const hasWallet = () => !!eth();

export class Session {
  owner?: Address;
  private main?: WalletClient;
  burner?: PrivateKeyAccount;
  private burnerClient?: WalletClient;
  registered = false;
  burnerBalance = 0n;
  /** Below this the session key cannot pay for one more game transaction; set from the live gas price. */
  lowBalance = parseEther("0.0002");

  async connect(): Promise<Address> {
    const provider = eth();
    if (!provider) throw new Error("No wallet found. Install MetaMask to play.");
    const [addr] = (await provider.request({ method: "eth_requestAccounts" })) as Address[];
    await this.ensureSepolia();
    this.attach(addr);
    return addr;
  }

  async tryReconnect(): Promise<Address | undefined> {
    const provider = eth();
    if (!provider) return;
    const [addr] = (await provider.request({ method: "eth_accounts" })) as Address[];
    if (addr) this.attach(addr);
    return addr;
  }

  onAccountChange(cb: () => void) {
    eth()?.on?.("accountsChanged", () => cb());
    eth()?.on?.("chainChanged", () => cb());
  }

  private attach(addr: Address) {
    this.owner = addr;
    this.main = createWalletClient({ account: addr, chain: sepolia, transport: custom(eth()!) });
    const key = `shatter:burner:${addr.toLowerCase()}`;
    let pk = localStorage.getItem(key) as Hex | null;
    if (!pk) {
      pk = generatePrivateKey();
      localStorage.setItem(key, pk);
    }
    this.burner = privateKeyToAccount(pk);
    this.burnerClient = createWalletClient({ account: this.burner, chain: sepolia, transport: http(RPC_URL) });
  }

  async ensureSepolia() {
    if (LOCAL) return;
    const provider = eth()!;
    const chainId = (await provider.request({ method: "eth_chainId" })) as string;
    if (parseInt(chainId, 16) === sepolia.id) return;
    try {
      await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0xaa36a7" }] });
    } catch {
      await provider.request({
        method: "wallet_addEthereumChain",
        params: [
          {
            chainId: "0xaa36a7",
            chainName: "Sepolia",
            nativeCurrency: { name: "Sepolia ETH", symbol: "ETH", decimals: 18 },
            rpcUrls: [RPC_URL],
            blockExplorerUrls: [EXPLORER],
          },
        ],
      });
    }
  }

  async refresh() {
    if (!this.owner || !this.burner) return;
    const bn = await freshBlock();
    const [owner, bal, fees] = await Promise.all([
      read<Address>("sessionOwner", [this.burner.address], bn),
      publicClient.getBalance({ address: this.burner.address, blockNumber: bn }),
      publicClient.estimateFeesPerGas().catch(() => undefined),
    ]);
    this.registered = owner.toLowerCase() === this.owner.toLowerCase();
    this.burnerBalance = bal;
    if (fees?.maxFeePerGas) this.lowBalance = fees.maxFeePerGas * MAX_TX_GAS;
  }

  get ready() {
    return this.registered && this.burnerBalance >= this.lowBalance;
  }

  /** What to send the session key: the default, or enough for about 30 of the biggest moves at today's gas price. */
  get suggestedFund() {
    const wanted = Number(formatEther(this.lowBalance * 30n));
    return wanted > Number(SESSION_FUND) ? wanted.toPrecision(2) : SESSION_FUND;
  }

  get balanceLabel() {
    const eth = Number(formatEther(this.burnerBalance));
    return eth >= 0.001 || eth === 0 ? eth.toFixed(4) : eth.toPrecision(2);
  }

  async ownerBalance() {
    return this.owner ? publicClient.getBalance({ address: this.owner }) : 0n;
  }

  /** One MetaMask popup: register the burner and send it gas. */
  async start(amountEth = SESSION_FUND) {
    await this.ensureSepolia();
    const hash = await this.main!.writeContract({
      address: CONTRACT,
      abi: ABI,
      functionName: "startSession",
      args: [this.burner!.address],
      value: parseEther(amountEth),
      chain: sepolia,
      account: this.owner!,
    } as never);
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    noteBlock(receipt.blockNumber);
    await this.refresh();
  }

  /** Who signs a private-decryption request: the session key if it sent the tx, else the wallet. */
  signer(useBurner = this.registered) {
    if (useBurner && this.burner) {
      const b = this.burner;
      return { address: b.address, signTypedData: (d: never) => b.signTypedData(d) };
    }
    const main = this.main!;
    const owner = this.owner!;
    return { address: owner, signTypedData: (d: never) => main.signTypedData({ ...(d as object), account: owner } as never) };
  }

  /** True when the next game transaction will be signed by the session key. */
  get usesBurner() {
    return this.ready;
  }

  private queue: Promise<unknown> = Promise.resolve();
  private nonce?: number;
  private minNonce = 0;

  /**
   * Send a game tx from the burner when the session is live, otherwise from the main wallet. Transactions go out in
   * order. The burner doesn't wait for the previous one to be mined: it signs with a fixed gas limit and its own
   * nonce, so a few quick moves can land in the same block. The returned promise resolves once this one is mined.
   */
  send(functionName: string, args: unknown[]): Promise<Hex> {
    const step = this.queue.then(() => this.broadcast(functionName, args));
    this.queue = step.catch(() => undefined);
    return step.then((s) => s.mined);
  }

  private async broadcast(functionName: string, args: unknown[]): Promise<{ mined: Promise<Hex> }> {
    const useBurner = this.ready;
    if (!useBurner) await this.ensureSepolia();
    const client = useBurner ? this.burnerClient! : this.main!;
    const account = useBurner ? this.burner! : this.owner!;
    const gas = useBurner ? GAS_LIMIT[functionName] : undefined;
    let hash: Hex;
    for (let attempt = 0; ; attempt++) {
      try {
        if (gas !== undefined && this.nonce === undefined) {
          const pending = await publicClient.getTransactionCount({ address: this.burner!.address, blockTag: "pending" });
          this.nonce = Math.max(pending, this.minNonce);
        }
        const fixed = gas !== undefined ? { gas, nonce: this.nonce } : {};
        hash = await client.writeContract({ address: CONTRACT, abi: ABI, functionName, args, chain: sepolia, account, ...fixed } as never);
        if (gas !== undefined) this.minNonce = this.nonce = this.nonce! + 1;
        break;
      } catch (e) {
        // The RPC is load-balanced: a node that hasn't seen our previous transaction (or the session funding) yet
        // can revert the gas estimate, report no funds, or hand out a stale nonce. The burner signs locally, so
        // retrying is silent; give the network a few seconds to catch up.
        const msg = String((e as Error)?.message ?? e);
        if (/nonce/i.test(msg)) this.nonce = undefined;
        if (!useBurner || attempt >= 6 || !/revert|insufficient funds|nonce|underpriced/i.test(msg)) throw e;
        await pause(2000);
      }
    }
    const mined = (async () => {
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      noteBlock(receipt.blockNumber);
      if (receipt.status !== "success") throw new Error(`Transaction reverted: ${hash}`);
      if (useBurner) this.refresh();
      return hash;
    })();
    // Wallet transactions are estimated against the latest state, so they still wait for the one before.
    if (gas === undefined) await mined;
    else mined.catch(() => undefined);
    return { mined };
  }
}

export const short = (a?: string) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "");

export function errorText(e: unknown): string {
  const err = e as { shortMessage?: string; message?: string; details?: string };
  const msg = err?.shortMessage || err?.details || err?.message || String(e);
  if (/User rejected|denied/i.test(msg)) return "You cancelled the request in your wallet.";
  if (/insufficient funds/i.test(msg)) return "Not enough Sepolia ETH for gas. Top up and try again.";
  return msg.length > 180 ? msg.slice(0, 180) + "…" : msg;
}
