// A fake Solana JSON-RPC next to the fake Circle API + EVM RPC of fixtures.ts, and attested-message builders for the
// routes touching Solana. Account layouts follow the program's `state.rs` (offsets in solana.ts / provider.ts).
import {CCTP_SOLANA, TOKEN_MESSENGER_V2} from "../src/config.js";
import {cctpProvider, type CctpProviderConfig} from "../src/provider.js";
import {ACCOUNT_DISCRIMINATORS, associatedTokenAddress, bytesOfHex, cctpSolanaAccounts, evmBytes32, hexOf, pubkeyBytes, TOKEN_PROGRAM, usedNoncePda} from "../src/solana.js";
import {world} from "./fixtures.js";

export const SOLANA_RPC = "http://rpc.solana";
export const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
/** The abandon-seed account 0 (also the dry-quote placeholder): a wallet with SOL and USDC in the fakes. */
export const SOL_WALLET = "HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk";
/** A second wallet: the recipient of transfers to Solana. */
export const SOL_RECIPIENT = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
export const EVM_RECIPIENT = "0x3333333333333333333333333333333333333333";
export const FEE_RECIPIENT = "4BPnUzFDibVcWQ5zzixGodRUHwqDxHYpUPdPYus3Bn56";
export const BLOCKHASH = "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM";
export const NONCE = new Uint8Array(32).fill(0x11);

export type Acc = {owner: string; lamports: bigint; data: Uint8Array; executable?: boolean} | null;

const withDisc = (disc: string, size: number) => { const d = new Uint8Array(size); d.set(bytesOfHex(disc), 0); return d; };
export function tokenAccountData(mint: string, owner: string, amount: bigint): Uint8Array {
  const d = new Uint8Array(165); d.set(pubkeyBytes(mint), 0); d.set(pubkeyBytes(owner), 32); new DataView(d.buffer).setBigUint64(64, amount, true); d[108] = 1;
  return d;
}

/** CCTP's accounts on Solana as mainnet holds them (2026-12-19), with knobs. */
export function cctpAccounts(o: {paused?: boolean; minterPaused?: boolean; minFee?: number; burnLimit?: bigint; domain?: number; mint?: string} = {}): Record<string, Acc> {
  const a = cctpSolanaAccounts();
  const mt = withDisc(ACCOUNT_DISCRIMINATORS.MessageTransmitter, 200);
  mt[136] = o.paused ? 1 : 0; new DataView(mt.buffer).setUint32(137, o.domain ?? 5, true); new DataView(mt.buffer).setUint32(141, 1, true);
  const tm = withDisc(ACCOUNT_DISCRIMINATORS.TokenMessenger, 177);
  tm.set(pubkeyBytes(FEE_RECIPIENT), 109); new DataView(tm.buffer).setUint32(173, o.minFee ?? 0, true);
  const minter = withDisc(ACCOUNT_DISCRIMINATORS.TokenMinter, 74); minter[72] = o.minterPaused ? 1 : 0;
  const local = withDisc(ACCOUNT_DISCRIMINATORS.LocalToken, 130);
  local.set(pubkeyBytes(a.custody), 8); local.set(pubkeyBytes(o.mint ?? CCTP_SOLANA.usdc), 40); new DataView(local.buffer).setBigUint64(72, o.burnLimit ?? 10_000_000_000_000n, true);
  const tmm = CCTP_SOLANA.tokenMessengerMinter;
  return {
    [a.messageTransmitterState]: {owner: CCTP_SOLANA.messageTransmitter, lamports: 1n, data: mt},
    [a.tokenMessengerState]: {owner: tmm, lamports: 1n, data: tm},
    [a.tokenMinter]: {owner: tmm, lamports: 1n, data: minter},
    [a.localToken]: {owner: tmm, lamports: 1n, data: local},
    [CCTP_SOLANA.messageTransmitter]: {owner: "BPFLoaderUpgradeab1e11111111111111111111111", lamports: 1n, data: new Uint8Array(36), executable: true},
    [tmm]: {owner: "BPFLoaderUpgradeab1e11111111111111111111111", lamports: 1n, data: new Uint8Array(36), executable: true},
  };
}

export interface SolanaFake {
  accounts?: Record<string, Acc>;
  slot?: number;
  /** What a simulation does: an error (with logs), or the USDC it credits to the watched token account (default: the claim's amount less its fee). */
  simulate?: {err?: unknown; logs?: string[]; credit?: bigint};
  /** Owner of a watched token account the simulated transaction creates (default the recipient wallet). */
  recipient?: string;
  /** `getSignatureStatuses` for any signature: a status (`err` null = succeeded), null = unknown (default), "down" = an RPC error. */
  signature?: {err: unknown} | null | "down";
  /** `getBlockHeight` (default 900; a claim built here lives until 1000). */
  blockHeight?: number;
}
const toRpc = (a: Acc) => (a ? {owner: a.owner, lamports: Number(a.lamports), data: [Buffer.from(a.data).toString("base64"), "base64"], executable: a.executable === true, rentEpoch: 0, space: a.data.length} : null);

/** Fake Circle API + EVM RPCs (fixtures.ts) + a Solana RPC at {@link SOLANA_RPC}. */
export function solanaWorld(o: Parameters<typeof world>[0] = {}, s: SolanaFake = {}) {
  const evm = world(o);
  const solCalls: Array<{method: string; params: unknown[]}> = [];
  const accounts = (): Record<string, Acc> => ({...cctpAccounts(), ...(s.accounts ?? {})});
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url !== SOLANA_RPC) return evm.fetchImpl(input as never, init);
    const body = JSON.parse(String(init?.body)) as {id: number; method: string; params: unknown[]};
    solCalls.push({method: body.method, params: body.params});
    const reply = (result: unknown) => new Response(JSON.stringify({jsonrpc: "2.0", id: body.id, result}));
    const all = accounts();
    switch (body.method) {
      case "getMultipleAccounts": return reply({context: {slot: 1}, value: (body.params[0] as string[]).map((a) => toRpc(all[a] ?? null))});
      case "getLatestBlockhash": return reply({context: {slot: 1}, value: {blockhash: BLOCKHASH, lastValidBlockHeight: 1000}});
      case "getSlot": return reply(s.slot ?? 1_000);
      case "getBlockHeight": return reply(s.blockHeight ?? 900);
      case "getSignatureStatuses":
      {
        const status = s.signature;
        if (status === "down") return new Response("unavailable", {status: 503});
        return reply({context: {slot: 1}, value: (body.params[0] as string[]).map(() => (status ? {slot: 1, confirmations: null, err: status.err, confirmationStatus: "confirmed"} : null))});
      }
      case "simulateTransaction": {
        if (s.simulate?.err) return reply({context: {slot: 1}, value: {err: s.simulate.err, logs: s.simulate.logs ?? [], accounts: null, unitsConsumed: 1000}});
        const watched = (body.params[1] as {accounts: {addresses: string[]}}).accounts.addresses;
        const post = watched.map((addr) => {
          const pre = all[addr];
          const amount = (pre ? new DataView(pre.data.buffer, pre.data.byteOffset).getBigUint64(64, true) : 0n) + (s.simulate?.credit ?? 0n);
          // A watched account that does not exist yet is the recipient's ATA the claim creates.
          const data = pre ? Uint8Array.from(pre.data) : tokenAccountData(CCTP_SOLANA.usdc, s.recipient ?? SOL_RECIPIENT, 0n);
          new DataView(data.buffer).setBigUint64(64, amount, true);
          return toRpc({owner: TOKEN_PROGRAM, lamports: 2_039_280n, data});
        });
        return reply({context: {slot: 1}, value: {err: null, logs: [], accounts: post, unitsConsumed: 200_000}});
      }
      default: return new Response(JSON.stringify({jsonrpc: "2.0", id: body.id, error: {code: -32601, message: body.method}}));
    }
  }) as typeof fetch;
  return {...evm, fetchImpl, solCalls};
}

export const makeSolana = (o: Parameters<typeof world>[0] = {}, s: SolanaFake = {}, cfg: Partial<CctpProviderConfig> = {}) => {
  const w = solanaWorld(o, s);
  const p = cctpProvider({apiUrl: "https://iris.test", fetchImpl: w.fetchImpl, rpcUrls: {"eip155:8453": "http://rpc.base", "eip155:42161": "http://rpc.arb", "solana:mainnet": SOLANA_RPC}, ...cfg});
  return {...w, p};
};

/** A CCTP V2 burn message (`message.rs` + `burn_message.rs`), hex. */
export function burnMessage(o: {
  src: number; dst: number; nonce?: Uint8Array; sender: Uint8Array; recipient: Uint8Array; caller?: Uint8Array; minFinality: number; finalityExecuted?: number;
  burnToken: Uint8Array; mintRecipient: Uint8Array; amount: bigint; messageSender?: Uint8Array; maxFee: bigint; feeExecuted?: bigint; expirationBlock?: bigint; hook?: Uint8Array;
}): `0x${string}` {
  const m = new Uint8Array(148 + 228 + (o.hook?.length ?? 0));
  const v = new DataView(m.buffer);
  const u256 = (at: number, x: bigint) => { v.setBigUint64(at + 24, x, false); };
  v.setUint32(0, 1); v.setUint32(4, o.src); v.setUint32(8, o.dst);
  m.set(o.nonce ?? NONCE, 12); m.set(o.sender, 44); m.set(o.recipient, 76); m.set(o.caller ?? new Uint8Array(32), 108);
  v.setUint32(140, o.minFinality); v.setUint32(144, o.finalityExecuted ?? o.minFinality);
  v.setUint32(148, 1); m.set(o.burnToken, 152); m.set(o.mintRecipient, 184); u256(216, o.amount); m.set(o.messageSender ?? new Uint8Array(32).fill(7), 248);
  u256(280, o.maxFee); u256(312, o.feeExecuted ?? 0n); u256(344, o.expirationBlock ?? 0n);
  if (o.hook) m.set(o.hook, 376);
  return `0x${hexOf(m)}`;
}

/** Base → Solana: the attested message of a burn to `owner`'s USDC account. */
export function baseToSolanaMessage(o: {owner?: string; amount?: bigint; maxFee?: bigint; feeExecuted?: bigint; minFinality?: number; expirationBlock?: bigint; mintRecipient?: Uint8Array; burnToken?: Uint8Array; caller?: Uint8Array; recipient?: Uint8Array; hook?: Uint8Array} = {}) {
  return burnMessage({
    src: 6, dst: 5, sender: evmBytes32(TOKEN_MESSENGER_V2), recipient: o.recipient ?? pubkeyBytes(CCTP_SOLANA.tokenMessengerMinter), ...(o.caller ? {caller: o.caller} : {}), minFinality: o.minFinality ?? 1000,
    burnToken: o.burnToken ?? evmBytes32(BASE_USDC), mintRecipient: o.mintRecipient ?? pubkeyBytes(associatedTokenAddress(o.owner ?? SOL_RECIPIENT)),
    amount: o.amount ?? 10_000_000n, maxFee: o.maxFee ?? 1430n, feeExecuted: o.feeExecuted ?? 1300n, expirationBlock: o.expirationBlock ?? 0n, ...(o.hook ? {hook: o.hook} : {}),
  });
}
/** Solana → Base: the attested message of a burn to an EVM recipient. */
export function solanaToBaseMessage(o: {recipient?: string; amount?: bigint; maxFee?: bigint; minFinality?: number; burnToken?: Uint8Array; expirationBlock?: bigint} = {}) {
  return burnMessage({
    src: 5, dst: 6, sender: pubkeyBytes(CCTP_SOLANA.tokenMessengerMinter), recipient: evmBytes32(TOKEN_MESSENGER_V2), minFinality: o.minFinality ?? 2000,
    burnToken: o.burnToken ?? pubkeyBytes(CCTP_SOLANA.usdc), mintRecipient: evmBytes32(o.recipient ?? EVM_RECIPIENT), amount: o.amount ?? 10_000_000n, maxFee: o.maxFee ?? 0n,
    expirationBlock: o.expirationBlock ?? 0n,
  });
}
/** Iris's answer for an attested message. */
export const iris = (message: string, extra: Record<string, unknown> = {}) => ({
  message, attestation: `0x${"33".repeat(130)}`, status: "complete", cctpVersion: 2, eventNonce: `0x${hexOf(NONCE)}`,
  decodedMessage: {sourceDomain: String(parseInt(message.slice(10, 18), 16)), destinationDomain: String(parseInt(message.slice(18, 26), 16)), nonce: `0x${hexOf(NONCE)}`},
  ...extra,
});
export const usedNonce = (): Record<string, Acc> => ({[usedNoncePda(NONCE)]: {owner: CCTP_SOLANA.messageTransmitter, lamports: 952_560n, data: new Uint8Array(9)}});
export const usdcAccountOf = (owner: string, amount: bigint): Record<string, Acc> => ({[associatedTokenAddress(owner)]: {owner: TOKEN_PROGRAM, lamports: 2_039_280n, data: tokenAccountData(CCTP_SOLANA.usdc, owner, amount)}});
