/**
 * What the module reads from the chain, over the app's own RPCs: the router's code hash, whether the executor a quote
 * names is a contract, and the swap itself run from the account without being sent.
 */
import {decodeErrorResult, encodeFunctionData, keccak256, parseAbi, type Hex} from "viem";
import {timeoutSignal} from "@anywalletkit/protocol-swap2-core/util";
import {httpRefusal, refusalOf, withReason} from "@anywalletkit/protocol-swap2-core/errors";
import {NORDSTERN_ROUTER_BUILDS, nordsternChain} from "./pins.js";
import {NordsternRefusal} from "./refusal.js";

export type NordsternRpcUrls = Readonly<Record<number, readonly string[]>>;

/** The chain ran the call and it stopped: the contract's answer, not the node's. */
export class NordsternRevert extends Error {
  constructor(message: string, readonly data?: string) {
    super(message);
    this.name = "NordsternRevert";
  }
}

/**
 * A JSON-RPC error that is the EVM's answer: geth's and reth's code 3, Nethermind's -32015, or a message that says the
 * execution reverted. "insufficient funds", "method not found" or a rate limit are the node's own and are not this.
 */
function isRevert(error: {code?: unknown; message?: unknown}): boolean {
  if (error.code === 3 || error.code === -32015) return true;
  return typeof error.message === "string" && /^(?:execution reverted|vm execution error|revert)/i.test(error.message.trim());
}

const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function allowance(address, address) view returns (uint256)", "function approve(address, uint256) returns (bool)"]);
const word = (v: unknown): bigint | null => (typeof v === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(v) ? BigInt(v) : null);
/** The router's `IceCreamSwap()` returns one word, the recipient's gain. */
const amountOutOf = (v: unknown): bigint | null => (typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v) ? BigInt(v) : null);
const hex = (n: bigint): string => `0x${n.toString(16)}`;
/** A text from a node or a contract as it may appear in a refusal: one line, at most 120 characters. */
export const short = (s: unknown): string => String(s ?? "").replace(/\s+/g, " ").slice(0, 120);

/** `Error(string)` of a revert, from its data or from the node's message; null when it carries none. */
export function revertString(e: unknown): string | null {
  const data = e instanceof NordsternRevert ? e.data : undefined;
  if (typeof data === "string" && /^0x(?:[0-9a-fA-F]{2}){4,4096}$/.test(data)) {
    try {
      // viem knows Error(string) and Panic(uint256) without an ABI.
      const r = decodeErrorResult({abi: [], data: data as Hex});
      if (r.errorName === "Error" && typeof r.args?.[0] === "string") return r.args[0].slice(0, 200);
    } catch {
      // not a plain revert string
    }
  }
  const m = e instanceof Error ? /execution reverted:?\s*([^\n]{1,160})/.exec(e.message) : null;
  return m ? m[1]! : null;
}

export interface NordsternSimulation {
  /** What the router returned: the recipient's gain of the output token. */
  out: bigint;
  /** What was run: the call alone, or the approval and the call as one simulated block. */
  simulated: "swap" | "approve+swap";
}

export function nordsternOnChain(rpcUrls: NordsternRpcUrls | undefined) {
  async function rpc(chainId: number, method: string, params: unknown[]): Promise<unknown> {
    let lastErr: unknown;
    for (const url of rpcUrls?.[chainId] ?? []) {
      try {
        const res = await fetch(url, {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({jsonrpc: "2.0", id: 1, method, params}), signal: timeoutSignal(12_000)});
        if (!res.ok) {
          const error = new Error(`HTTP ${res.status}`);
          const info = httpRefusal(res.status, res.headers?.get?.("retry-after"));
          throw info ? withReason(error, info) : error;
        }
        const body = (await res.json()) as {result?: unknown; error?: {code?: unknown; message?: unknown; data?: unknown}};
        if (body.error) {
          // A revert is the chain's answer and no other endpoint is asked; anything else is this node's, and the next one is tried.
          const data = typeof body.error.data === "string" ? body.error.data : undefined;
          if (isRevert(body.error)) throw new NordsternRevert(typeof body.error.message === "string" ? body.error.message.slice(0, 400) : "execution reverted", data);
          throw new Error(`RPC error ${typeof body.error.code === "number" ? body.error.code : ""}`.trim());
        }
        return body.result ?? null;
      } catch (e) {
        if (e instanceof NordsternRevert) throw e;
        lastErr = e;
      }
    }
    // Never the endpoint itself: a keyed RPC carries its key in the URL.
    const why = lastErr instanceof Error ? (lastErr.name === "Error" ? lastErr.message : lastErr.name) : String(lastErr ?? "none configured");
    throw new NordsternRefusal("rpc-unavailable", `no RPC answered on chain ${chainId} (${short(why)})`, refusalOf(lastErr)?.reason ?? "upstream_unavailable");
  }

  /** Refuses unless the pinned router's runtime code on `chainId` hashes to its pinned build. */
  async function assertRouterCode(chainId: number): Promise<void> {
    const chain = nordsternChain(chainId);
    if (!chain) throw new NordsternRefusal("chain-unpinned", `chain ${chainId} has no pinned Nordstern router`, "unsupported_pair");
    const code = await rpc(chainId, "eth_getCode", [chain.router, "latest"]);
    const hash = typeof code === "string" && /^0x(?:[0-9a-fA-F]{2})+$/.test(code) ? keccak256(code as Hex) : null;
    if (hash !== NORDSTERN_ROUTER_BUILDS[chain.build].codeHash) throw new NordsternRefusal("router-code", `the code at the Nordstern router on ${chain.name} is not the pinned build`, "vault_mismatch");
  }

  /**
   * Refuses unless `executor` is a contract on `chainId`: an address without code would take a native input and do
   * nothing, and an account whose "code" is an EIP-7702 delegation (0xef0100 + an address) is a key holder that can
   * point it elsewhere at any time.
   */
  async function assertExecutorCode(chainId: number, executor: string): Promise<void> {
    const code = await rpc(chainId, "eth_getCode", [executor, "latest"]);
    const bytes = typeof code === "string" && /^0x(?:[0-9a-fA-F]{2})*$/.test(code) ? (code.length - 2) / 2 : 0;
    if (bytes === 0 || (typeof code === "string" && /^0xef0100/i.test(code))) throw new NordsternRefusal("executor-code", `the executor ${executor} the quote names is not a contract`, "policy_refused");
  }

  /**
   * The swap run from `sender` at the latest block, not sent. `fund`: the sender is given the input and gas for the
   * run (a state override), so a native-coin route is judged on its own, whatever the wallet holds right now.
   * @throws {@link NordsternRevert} when the chain reverts it; a {@link NordsternRefusal} when no RPC answers.
   */
  async function callSwap(chainId: number, sender: string, router: string, data: string, value: bigint, fund: boolean): Promise<bigint> {
    const call = {from: sender, to: router, data, value: hex(value)};
    const result = await rpc(chainId, "eth_call", fund ? [call, "latest", {[sender]: {balance: hex(value + 10n ** 18n)}}] : [call, "latest"]);
    const out = amountOutOf(result);
    if (out === null) throw new NordsternRefusal("simulation-output", "the router answered the simulated swap in another shape than its one amount", "simulation_failed");
    return out;
  }

  /** The sender's balance of `token` and its allowance to `spender`; null where the node's answer is not a number. */
  async function tokenState(chainId: number, token: string, sender: string, spender: string): Promise<{balance: bigint | null; allowance: bigint | null}> {
    const read = (call: Hex) => rpc(chainId, "eth_call", [{to: token, data: call}, "latest"]);
    const [balance, allowance] = (await Promise.all([
      read(encodeFunctionData({abi: ERC20, functionName: "balanceOf", args: [sender as Hex]})),
      read(encodeFunctionData({abi: ERC20, functionName: "allowance", args: [sender as Hex, spender as Hex]})),
    ])).map(word);
    return {balance: balance ?? null, allowance: allowance ?? null};
  }

  /**
   * A token sale checked before the user pays for an approval: with the allowance already in place the exact call runs
   * against the latest block; without it the approval and the swap run as one simulated block (`eth_simulateV1`), so a
   * route that reverts never asks for an approval. Null — nothing could be run — for a wallet without the input, a
   * token whose balance or allowance the node does not answer, or an RPC that cannot simulate a block; the swap is
   * simulated from the account before it is signed either way.
   * @throws {@link NordsternRevert} when the swap itself reverts.
   */
  async function simulateTokenSwap(chainId: number, sender: string, token: string, amount: bigint, router: string, data: string): Promise<NordsternSimulation | null> {
    const {balance, allowance} = await tokenState(chainId, token, sender, router);
    if (balance === null || allowance === null || balance < amount) return null;
    if (allowance >= amount) return {out: await callSwap(chainId, sender, router, data, 0n, false), simulated: "swap"};
    const approve = (n: bigint) => ({from: sender, to: token, data: encodeFunctionData({abi: ERC20, functionName: "approve", args: [router as Hex, n]})});
    // A token that refuses to change a non-zero allowance (USDT) is reset first, as the wallet's own approval does.
    const calls = [...(allowance > 0n ? [approve(0n)] : []), approve(amount), {from: sender, to: router, data, value: "0x0"}];
    // The simulated block is the next one, one second after the head — not a node's default of twelve: a route through
    // an oracle-priced pool (metric_pmm_v2) runs only while its price is seconds old, and reverted in a block dated
    // 12 s on although the same call ran at the head (Arbitrum and Base, 2026-12-09).
    const simulate = async (): Promise<unknown> => {
      const head = (await rpc(chainId, "eth_getBlockByNumber", ["latest", false]).catch(() => null)) as {timestamp?: unknown} | null;
      const time = word(head?.timestamp);
      return rpc(chainId, "eth_simulateV1", [{blockStateCalls: [{...(time !== null ? {blockOverrides: {time: hex(time + 1n)}} : {}), calls}], validation: false}, "latest"]);
    };
    let result: unknown;
    try {
      result = await simulate();
    } catch (e) {
      // -38021: the head moved past the time just read ("block timestamps must be in order"); asked once more.
      if (!(e instanceof Error) || !/-38021/.test(e.message)) return null;
      try {
        result = await simulate();
      } catch {
        return null;
      }
    }
    type Call = {status?: unknown; returnData?: unknown; error?: {message?: unknown; data?: unknown}};
    const ran = (Array.isArray(result) ? (result[0] as {calls?: Call[]} | undefined)?.calls : undefined) ?? [];
    if (ran.length !== calls.length || ran.slice(0, -1).some((c) => c.status !== "0x1")) return null;
    const swap = ran[ran.length - 1]!;
    if (swap.status !== "0x1") {
      const revertData = swap.error?.data ?? swap.returnData;
      throw new NordsternRevert(typeof swap.error?.message === "string" ? swap.error.message.slice(0, 400) : "execution reverted", typeof revertData === "string" ? revertData : undefined);
    }
    const out = amountOutOf(swap.returnData);
    if (out === null) throw new NordsternRefusal("simulation-output", "the router answered the simulated swap in another shape than its one amount", "simulation_failed");
    return {out, simulated: "approve+swap"};
  }

  /** Why a swap of `amount` from `sender` cannot run for lack of input: the balance, or an approval not visible yet. Null when neither. */
  async function inputShortfall(chainId: number, sender: string, token: string | null, amount: bigint, router: string): Promise<string | null> {
    if (token === null) {
      const balance = word(await rpc(chainId, "eth_getBalance", [sender, "latest"]));
      return balance !== null && balance < amount ? `the wallet's balance is below the amount (${balance} < ${amount})` : null;
    }
    const {balance, allowance} = await tokenState(chainId, token, sender, router);
    if (balance !== null && balance < amount) return `the wallet's balance is below the amount (${balance} < ${amount})`;
    if (allowance !== null && allowance < amount) return "the token approval is not visible on-chain yet; try again in a moment";
    return null;
  }

  return {rpc, assertRouterCode, assertExecutorCode, callSwap, simulateTokenSwap, inputShortfall};
}
