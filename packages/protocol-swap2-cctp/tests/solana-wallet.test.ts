// The Solana legs through a real wallet-solana account (fake RPC): the burn from Solana arrives co-signed by its fresh
// event account and passes `sendSerialized` under the engine's expectation (USDC input out, the event rent within the
// SOL ceiling) with the event signature kept; the claim on Solana (version 0, the pinned lookup table) passes it under
// claimSwap2's expectation, and more rent than `claimNativeAllowance` is refused.
import {describe, expect, it} from "vitest";
import {getTransactionDecoder} from "@solana/kit";
import type {SerializedExecutionExpectation} from "@anywalletkit/protocol-swap2-core";
import {SingleProviderSwap2} from "@anywalletkit/protocol-swap2-core/swap2/single";
import type {CrossChainProvider} from "@anywalletkit/protocol-swap2-core/types";
import {WalletManagerSolana, serializedGuardFromExecution, type SolanaRpc} from "@anywalletkit/wallet-solana";
import {CCTP_SOLANA} from "../src/config.js";
import {CctpSwap2Protocol} from "../src/protocol.js";
import {CLAIM_LOOKUP_TABLE, CLAIM_LOOKUP_TABLE_ADDRESSES, TOKEN_PROGRAM, associatedTokenAddress, cctpSolanaAccounts, decodeSolanaTx, usedNoncePda, validSignature} from "../src/solana.js";
import {BASE_USDC, EVM_RECIPIENT, NONCE, SOL_WALLET, baseToSolanaMessage, iris, makeSolana, tokenAccountData} from "./solana-fixtures.js";

const SEED = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
type State = {lamports: bigint; owner: string; data: Uint8Array} | null;
const sys = (lamports: bigint): State => ({lamports, owner: "11111111111111111111111111111111", data: new Uint8Array()});
const usdc = (owner: string, amount: bigint): State => ({lamports: 2_039_280n, owner: TOKEN_PROGRAM, data: tokenAccountData(CCTP_SOLANA.usdc, owner, amount)});
const toRpc = (s: State) => (s ? {lamports: s.lamports, owner: s.owner, data: [Buffer.from(s.data).toString("base64"), "base64"], executable: false, rentEpoch: 0n, space: BigInt(s.data.length)} : null);

/** A kit-level fake RPC: pre-state, post-state after a simulation, the lookup table, broadcasts captured. */
function fakeRpc(pre: Record<string, State>, post: Record<string, State>) {
  const sent: string[] = [];
  const h: Record<string, (...a: unknown[]) => unknown> = {
    getMultipleAccounts: (addrs, cfg) => ((cfg as {encoding?: string} | undefined)?.encoding === "base64"
      ? {value: (addrs as string[]).map((a) => toRpc(pre[a] ?? null))}
      : {value: (addrs as string[]).map((a) => ({data: {parsed: {info: {addresses: a === CLAIM_LOOKUP_TABLE ? CLAIM_LOOKUP_TABLE_ADDRESSES : []}, type: "lookupTable"}, program: "address-lookup-table"}, owner: "AddressLookupTab1e1111111111111111111111111", executable: false, lamports: 1n, rentEpoch: 0n, space: 0n}))}),
    simulateTransaction: (_w, cfg) => ({value: {err: null, unitsConsumed: 50_000n, logs: [], accounts: (cfg as {accounts: {addresses: string[]}}).accounts.addresses.map((a) => toRpc((a in post ? post[a] : pre[a]) ?? null))}}),
    getFeeForMessage: () => ({value: 5000n}),
    sendTransaction: (w) => { sent.push(w as string); return "B".repeat(87); },
  };
  const rpc = new Proxy({} as SolanaRpc, {get: (_t, m: string) => (...args: unknown[]) => ({send: async () => { const f = h[m]; if (!f) throw new Error(`unmocked ${m}`); return f(...args); }})});
  return {rpc, sent};
}

describe("wallet-solana signs the burn from Solana", () => {
  async function burnThrough(extraUsdcOut = 0n) {
    const myUsdc = associatedTokenAddress(SOL_WALLET);
    const pre: Record<string, State> = {[SOL_WALLET]: sys(1_000_000_000n), [myUsdc]: usdc(SOL_WALLET, 50_000_000n)};
    const world = makeSolana();
    const seenTx: string[] = [];
    // The event account is fresh: after the burn it holds the 428-byte MessageSent, paid by the sender.
    const post = (wire: string): Record<string, State> => {
      const event = decodeSolanaTx(wire).signers[1]!.address;
      return {[SOL_WALLET]: sys(1_000_000_000n - 1_431_700n), [myUsdc]: usdc(SOL_WALLET, 40_000_000n - extraUsdcOut), [event]: {lamports: 1_431_700n, owner: CCTP_SOLANA.messageTransmitter, data: new Uint8Array(428)}};
    };
    let f!: ReturnType<typeof fakeRpc>;
    const account = {
      chain: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
      getAddress: async () => SOL_WALLET,
      sendTransaction: async () => { throw new Error("never a plain transaction"); },
      transfer: async () => { throw new Error("never a transfer"); },
      sendSerializedTransaction: async (tx: string, e: SerializedExecutionExpectation) => {
        seenTx.push(tx);
        f = fakeRpc(pre, post(tx));
        const solana = await new WalletManagerSolana(SEED, {provider: f.rpc}).getAccount(0);
        expect(solana.address).toBe(SOL_WALLET);
        return solana.sendSerialized(tx, serializedGuardFromExecution(e));
      },
    };
    const swap2 = new CctpSwap2Protocol(account, {fromChain: "solana:mainnet", apiUrl: "https://iris.test", fetchImpl: world.fetchImpl, rpcUrls: {"eip155:8453": "http://rpc.base", "solana:mainnet": "http://rpc.solana"}});
    const outcome = await swap2.swap2({fromToken: "USDC", toToken: BASE_USDC, toChain: 8453, recipient: EVM_RECIPIENT, fromTokenAmount: 10_000_000n, minAmountOut: 10_000_000n, routeId: "standard"} as never)
      .then(() => "sent", (e: unknown) => String((e as {code?: string; cause?: {code?: string}}).cause?.code ?? (e as {code?: string}).code ?? e));
    return {outcome, f, seenTx};
  }

  it("engine → account: the event account's signature is kept, the account adds its own; USDC out = the input, the event rent within the SOL ceiling", async () => {
    const {outcome, f, seenTx} = await burnThrough();
    expect(outcome).toBe("sent");
    expect(f.sent).toHaveLength(1);
    const broadcast = getTransactionDecoder().decode(Buffer.from(f.sent[0]!, "base64"));
    const quoted = decodeSolanaTx(seenTx[0]!);
    const event = quoted.signers[1]!;
    const sigs = broadcast.signatures as unknown as Record<string, Uint8Array>;
    const messageBytes = Uint8Array.from(broadcast.messageBytes);
    expect(Buffer.from(sigs[event.address]!).equals(Buffer.from(event.signature!))).toBe(true);
    expect(validSignature(messageBytes, event.address, sigs[event.address]!)).toBe(true);
    expect(validSignature(messageBytes, SOL_WALLET, sigs[SOL_WALLET]!)).toBe(true);
  });

  it("a burn that would take one unit of USDC more than the input is refused by the account, nothing is broadcast", async () => {
    const {outcome, f} = await burnThrough(1n);
    expect(outcome).toBe("token-out");
    expect(f.sent).toHaveLength(0);
  });
});

describe("wallet-solana signs the claim on Solana", () => {
  async function claimThrough(o: {recipientHasAta: boolean; rentPaid: bigint; allowance?: bigint}) {
    const ata = associatedTokenAddress(SOL_WALLET);
    const pre: Record<string, State> = {[SOL_WALLET]: sys(1_000_000_000n), ...(o.recipientHasAta ? {[ata]: usdc(SOL_WALLET, 5n)} : {})};
    const post: Record<string, State> = {
      [SOL_WALLET]: sys(1_000_000_000n - o.rentPaid),
      [ata]: usdc(SOL_WALLET, (o.recipientHasAta ? 5n : 0n) + 9_998_700n),
      [usedNoncePda(NONCE)]: {lamports: 952_560n, owner: CCTP_SOLANA.messageTransmitter, data: new Uint8Array(9)},
    };
    const f = fakeRpc(pre, post);
    const solana = await new WalletManagerSolana(SEED, {provider: f.rpc}).getAccount(0);
    // The provider: Base → Solana to the claiming wallet itself.
    const {p} = makeSolana({message: iris(baseToSolanaMessage({owner: SOL_WALLET}))}, {simulate: {credit: 9_998_700n}, recipient: SOL_WALLET});
    const account = {
      chain: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
      getAddress: async () => SOL_WALLET,
      sendTransaction: async () => { throw new Error("a claim on Solana is serialized"); },
      sendSerializedTransaction: (tx: string, e: SerializedExecutionExpectation) => solana.sendSerialized(tx, serializedGuardFromExecution(e)),
    };
    class Engine extends SingleProviderSwap2 {
      constructor(readonly provider: CrossChainProvider) { super(undefined, {fromChain: "eip155:8453", skipAccountChainCheck: true, ...(o.allowance !== undefined ? {claimNativeAllowance: o.allowance} : {})}); }
      protected override chainSupported(): boolean { return true; }
    }
    const id = `awk1.cctp.${encodeURIComponent(`cctp:6:5:1000:${SOL_WALLET}:10000000`)}.0x${"ab".repeat(32)}`;
    const out = await new Engine(p).claimSwap2(id, account).then((r) => r, (e: unknown) => e as Error);
    return {out, sent: f.sent};
  }

  it("version 0 through the pinned table: resolved by the wallet, rent of the used nonce + the new USDC account within 0.003 SOL", async () => {
    const {out, sent} = await claimThrough({recipientHasAta: false, rentPaid: 952_560n + 2_039_280n});
    expect(out).toMatchObject({chain: "solana:mainnet"});
    expect(sent).toHaveLength(1);
    const tx = decodeSolanaTx(sent[0]!);
    expect(tx.lookupTables).toEqual([CLAIM_LOOKUP_TABLE]);
    expect(tx.instructions[3]!.accounts).toContain(cctpSolanaAccounts().custody);
  });

  it("an existing USDC account: only the used-nonce rent", async () => {
    const {out, sent} = await claimThrough({recipientHasAta: true, rentPaid: 952_560n});
    expect(out).toMatchObject({chain: "solana:mainnet"});
    expect(sent).toHaveLength(1);
  });

  it("more SOL leaving than claimNativeAllowance (+ the fee) is refused by the account, nothing is broadcast", async () => {
    const {out, sent} = await claimThrough({recipientHasAta: false, rentPaid: 952_560n + 2_039_280n, allowance: 1_000_000n});
    expect(out).toBeInstanceOf(Error);
    expect(String((out as {code?: string}).code ?? out)).toMatch(/lamports-out/);
    expect(sent).toHaveLength(0);
  });
});
