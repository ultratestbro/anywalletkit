import type {RemotePins} from "@anywalletkit/protocol-swap2-core/types";
import {Swap2StatusError, httpRefusal, refusal, refusalNotes, refusalOf, withReason, type Swap2RefusalReason} from "@anywalletkit/protocol-swap2-core/errors";
import {createPublicClient, decodeFunctionData, encodeFunctionData, getAddress, http, isAddress, pad, parseAbi, zeroHash, type Hex} from "viem";
import {describeCctpActivity} from "./activity.js";
import {ccAsset} from "@anywalletkit/swap2-assets";
import {anySignal, timeoutSignal} from "@anywalletkit/protocol-swap2-core/util";
import type {Asset, CrossChainProvider, IntentRef, IntentStatus, Quote, QuoteParams, UnsignedTx} from "@anywalletkit/protocol-swap2-core/types";
import {
  CCTP_API, CCTP_BY_DOMAIN, CCTP_DOMAINS, CCTP_SOLANA, FAST_ATTESTATION_SECONDS, FINALITY_FAST, FINALITY_STANDARD, SOLANA_MAINNET, STANDARD_ATTESTATION_SECONDS,
  cctp as cctpCfg, cctpEndpoint, isSolanaEndpoint, type CctpDomain, type CctpEndpoint,
} from "./config.js";
import {bigintToNumber} from "@anywalletkit/core";
import {
  ACCOUNT_DISCRIMINATORS, ASSOCIATED_TOKEN_PROGRAM, BURN_COMPUTE_UNITS, CLAIM_COMPUTE_UNITS, COMPUTE_BUDGET_PROGRAM, DEFAULT_COMPUTE_UNIT_PRICE,
  MAX_COMPUTE_UNIT_PRICE, MESSAGE_SENT_SPACE, SYSTEM_PROGRAM, TOKEN_ACCOUNT_SPACE, TOKEN_PROGRAM, USED_NONCE_SPACE, associatedTokenAddress, bytesOfHex,
  cctpSolanaAccounts, compile, createAtaIdempotent, depositForBurn as solanaDepositForBurn, evmBytes32, eventKeypair, fromBase64, hexOf, isSolanaAddress,
  parseCctpMessage, pubkeyBytes, pubkeyString, receiveMessage as solanaReceiveMessage, rentCeiling, setComputeUnitLimit, setComputeUnitPrice, signWith,
  usedNoncePda, wireOf, type Lifetime,
} from "./solana.js";
import {EVM_PLACEHOLDER as SOLANA_ROUTE_EVM_PLACEHOLDER, SOLANA_PLACEHOLDER, messageRefusal, parseSolanaIntent, solanaIntentId, verifySolanaClaim, verifySolanaQuote, type SolanaIntent} from "./solana-verify.js";

/**
 * Circle CCTP V2 — native USDC between chains by burn-and-mint, no spread, no
 * aggregator fee. TWO-PHASE: `depositForBurn` on the source burns the USDC and
 * emits the message; Circle's attestation service (Iris) signs it once the
 * source reached the requested finality; `receiveMessage(message, attestation)`
 * on the destination mints. That second transaction is the user's: the engine
 * exposes it through `buildClaim` / `claimSwap2` (status "action-required").
 *
 *  - Fast Transfer (finality 1000, confirmed, ~seconds–minutes) costs a fee in
 *    bps that Circle publishes per pair; Standard (2000, finalized) is free and
 *    waits for the source's hard finality: 15–19 min from Ethereum and its L2s,
 *    ~30 min from Ink and Morph, hours from Linea, seconds from chains with fast
 *    finality (which offer no Fast Transfer as a source). Two routes,
 *    `routeId: "fast"` and `"standard"`: `getQuotes` returns both where the pair
 *    has both, so a route list shows the free, slower one next to the fast one.
 *    Without a `routeId`, `mode: "auto"` takes Fast when the pair offers it and
 *    the Fast allowance covers the amount, else Standard.
 *  - `maxFee` sent on-chain is the published fee (plus a small buffer) and is
 *    the only thing that can be deducted: the guaranteed output is
 *    amount − maxFee. `preflightDeposit` re-reads Circle's published fee right
 *    before the burn (the deployed TokenMessengerV2 has no on-chain
 *    `getMinFeeAmount`/`minFee` — both revert on Ethereum, Base, Arbitrum,
 *    2026-10-12) and, with an RPC for the source chain, the transmitter's
 *    `localDomain()` on the very contract the calldata targets.
 *  - Everything is bound to Circle's documented contract addresses and the
 *    native USDC of each domain; a catalog USDC that is not the native one
 *    refuses the route (USDC.e cannot be burnt).
 *  - Solana (domain 5), with `rpcUrls["solana:mainnet"]`: EVM → Solana burns
 *    on EVM to the recipient's USDC associated token account and claims with
 *    `receive_message` on Solana (the claiming wallet pays the rent of the
 *    used-nonce account and, if missing, of that USDC account); Solana → EVM
 *    burns with `deposit_for_burn` built here (a fresh event account co-signs)
 *    and claims with `receiveMessage` on EVM. The intent id of these routes
 *    names the recipient and the amount, and every claim is checked against
 *    them (`cctpVerifyClaim`).
 */

const TOKEN_MESSENGER_ABI = parseAbi([
  "function depositForBurn(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold)",
  "function localMessageTransmitter() view returns (address)",
]);
const MESSAGE_TRANSMITTER_ABI = parseAbi([
  "function receiveMessage(bytes message, bytes attestation) returns (bool)",
  "function localDomain() view returns (uint32)",
  "function usedNonces(bytes32 nonce) view returns (uint256)",
]);

const EVM_PLACEHOLDER = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045";
const DEFAULT_QUOTE_TTL_MS = 60_000;
/** A Solana burn carries a recent blockhash (~60–90 s of life): its quote must be signed well inside it. */
const SOLANA_QUOTE_TTL_MS = 45_000;
/** Claiming takes the user a moment after the attestation; the ETA adds it on every route. */
const CLAIM_SECONDS = 40;
/** Fallback gas limit: a depositForBurn runs ~110–150k, receiveMessage ~150–200k. */
const GAS_DEPOSIT = "200000";
const GAS_CLAIM = "260000";

export type CctpMode = "auto" | "fast" | "standard";
/** A CCTP route: Fast Transfer (fee, seconds to minutes) or Standard (free, waits for the source's finality). */
export type CctpRoute = "fast" | "standard";

/** Seconds from the burn to the mint: Circle's attestation plus the user's claim on the destination. */
function etaSeconds(src: CctpDomain, threshold: number): number {
  if (threshold === FINALITY_FAST) return src.domain === 0 ? 180 : 45;
  return (STANDARD_ATTESTATION_SECONDS[src.domain] ?? 1140) + 40;
}

export interface CctpProviderConfig {
  enabled?: boolean;
  /** Circle attestation API base (default https://iris-api.circle.com). */
  apiUrl?: string;
  /**
   * Which routes the provider offers: both (`"auto"`, default — without a `routeId` it quotes Fast when offered and
   * within the allowance, else Standard), or only one of them.
   */
  mode?: CctpMode;
  /** Extra headroom on the published Fast fee, in percent of the fee (default 10). The excess is never charged. */
  feeBufferPct?: number;
  /**
   * JSON-RPC URLs per CAIP-2 chain. Optional, but with them the provider
   * verifies the contracts before the burn and detects the mint on the
   * destination (`usedNonces`). Without the destination chain's URL the status
   * reaches "completed" only through the id `claimSwap2` returns for a claim the
   * account saw succeed; a bare claim hash stays "pending" (hash kept).
   */
  rpcUrls?: Readonly<Record<string, string>>;
  /** Local lifetime of a quote (fees are stable; default 60 s; a burn from Solana: at most 45 s, its blockhash ages). */
  quoteTtlMs?: number;
  /**
   * Priority price of the Solana transactions this provider builds (the burn from Solana, the claim on Solana), in
   * micro-lamports per compute unit: default 100 000 (0.00003 SOL on a 300 000-unit claim), at most 2 000 000.
   * The Solana routes need `rpcUrls["solana:mainnet"]`: blockhashes, the recipient check, the program state, the claim's
   * simulation and the used-nonce status are read there. Without it the provider offers no Solana route.
   */
  solanaComputeUnitPrice?: bigint;
  /** Injectable for tests. */
  fetchImpl?: typeof fetch;
}

interface FeeRow { finalityThreshold: number; minimumFee: number }
interface ApiMessage {
  message?: string;
  eventNonce?: string;
  attestation?: string | null;
  status?: string;
  delayReason?: string | null;
  cctpVersion?: number;
  decodedMessage?: {
    sourceDomain?: string; destinationDomain?: string; nonce?: string; mintRecipient?: string;
    decodedMessageBody?: {amount?: string; maxFee?: string; feeExecuted?: string; expirationBlock?: string; mintRecipient?: string; burnToken?: string};
  };
}

const isHexData = (v: unknown): v is Hex => typeof v === "string" && /^0x(?:[0-9a-fA-F]{2})+$/.test(v);

/**
 * Tags a failed read with what it means and hands back the same error: a network failure, our own timeout or an
 * answer that is not JSON is `upstream_unavailable`; the caller's own abort stays unclassified.
 */
function unreachable<E>(error: E, signal?: AbortSignal): E {
  if (!signal?.aborted && error instanceof Error) withReason(error, "upstream_unavailable");
  return error;
}

/** A contract read on the caller's RPC that failed: an `eth_call` that reverted or found no code, else the node's failure. */
function rpcFailure<E>(error: E): E {
  if (!(error instanceof Error)) return error;
  let reverted = false;
  for (let e: unknown = error, i = 0; e instanceof Error && i < 8; e = e.cause, i++) {
    if (e.name === "ContractFunctionRevertedError" || e.name === "ContractFunctionZeroDataError" || e.name === "ExecutionRevertedError") reverted = true;
  }
  return withReason(error, reverted ? "simulation_failed" : "upstream_unavailable");
}
const same = (a: string | undefined, b: string) => !!a && a.toLowerCase() === b.toLowerCase();

/** `amount × bps` rounded up; `bps` may be fractional (Circle publishes 1.3). */
function feeFor(amount: bigint, bps: number, bufferPct: number): bigint {
  const hundredths = BigInt(Math.round(bps * 100)); // 1.3 bps → 130
  const fee = (amount * hundredths + 999_999n) / 1_000_000n;
  if (fee === 0n) return 0n;
  return fee + (fee * BigInt(Math.round(bufferPct * 100)) + 9_999n) / 10_000n;
}

/**
 * The contracts a CCTP claim may call on `chain`: its MessageTransmitter (`receiveMessage`). Pass it
 * as `claimTargets` to a remote provider stub so the app, not the server, decides (round 3, M24).
 * On Solana the programs a claim may involve: MessageTransmitterV2 (`receive_message`), TokenMessengerMinterV2 (its
 * receiver), the Associated Token program (the recipient's USDC account), System and Compute Budget.
 */
export function cctpClaimTargets(chain: string): readonly string[] {
  if (chain === SOLANA_MAINNET) return [CCTP_SOLANA.messageTransmitter, CCTP_SOLANA.tokenMessengerMinter, ASSOCIATED_TOKEN_PROGRAM, SYSTEM_PROGRAM, COMPUTE_BUDGET_PROGRAM];
  const d = Object.prototype.hasOwnProperty.call(CCTP_DOMAINS, chain) ? CCTP_DOMAINS[chain] : undefined;
  return d ? [d.messageTransmitter] : [];
}

export function cctpProvider(config: CctpProviderConfig = {}): CrossChainProvider {
  config = Object.freeze({...config});
  const api = (config.apiUrl ?? CCTP_API).replace(/\/+$/, "");
  if (!/^https?:\/\//.test(api)) throw new Error("cctp: apiUrl must use http or https");
  const mode: CctpMode = config.mode ?? "auto";
  if (!["auto", "fast", "standard"].includes(mode)) throw new Error("cctp: mode must be auto | fast | standard");
  const bufferPct = config.feeBufferPct ?? 10;
  if (!Number.isFinite(bufferPct) || bufferPct < 0 || bufferPct > 100) throw new Error("cctp: feeBufferPct must be between 0 and 100");
  const quoteTtlMs = config.quoteTtlMs ?? DEFAULT_QUOTE_TTL_MS;
  if (!Number.isInteger(quoteTtlMs) || quoteTtlMs <= 0 || quoteTtlMs > 300_000) throw new Error("cctp: quoteTtlMs must be an integer between 1 and 300000");
  const doFetch = config.fetchImpl ?? fetch;
  const rpcUrls = Object.freeze({...(config.rpcUrls ?? {})});
  const solanaRpcUrl = Object.prototype.hasOwnProperty.call(rpcUrls, SOLANA_MAINNET) ? rpcUrls[SOLANA_MAINNET] : undefined;
  if (solanaRpcUrl !== undefined && (typeof solanaRpcUrl !== "string" || !/^https?:\/\//.test(solanaRpcUrl))) throw new Error("cctp: rpcUrls['solana:mainnet'] must be an http(s) URL");
  /** Solana routes are offered only with a Solana RPC: every Solana leg reads the chain. */
  const solanaOn = solanaRpcUrl !== undefined;
  const cuPrice = config.solanaComputeUnitPrice ?? DEFAULT_COMPUTE_UNIT_PRICE;
  if (typeof cuPrice !== "bigint" || cuPrice < 0n || cuPrice > MAX_COMPUTE_UNIT_PRICE) throw new Error(`cctp: solanaComputeUnitPrice must be a bigint between 0 and ${MAX_COMPUTE_UNIT_PRICE}`);

  const client = (caip2: string) => {
    const url = rpcUrls[caip2];
    return url ? createPublicClient({transport: http(url, {fetchOptions: {}, ...(config.fetchImpl ? {fetchFn: config.fetchImpl} : {})} as never), ccipRead: false}) : null;
  };

  async function getJson<T>(path: string, signal?: AbortSignal): Promise<T | null> {
    let res: Response;
    try {
      res = await doFetch(`${api}${path}`, {headers: {accept: "application/json"}, signal: signal ?? timeoutSignal(12_000)});
    } catch (e) {
      throw unreachable(e, signal);
    }
    if (res.status === 404) return null;
    if (!res.ok) {
      // 429 (with Retry-After), 408 / 425 / 5xx; any other status stays unclassified. Circle's API takes no key, so a
      // 401 / 403 (a block in front of it) is upstream_unavailable with its status, never key_rejected.
      const byStatus = httpRefusal(res.status, res.headers?.get?.("retry-after"));
      const info = byStatus?.reason === "key_rejected" ? {reason: "upstream_unavailable" as const, httpStatus: res.status} : byStatus;
      const error = new Error(`cctp: ${path} → ${res.status}`);
      throw info ? withReason(error, info) : error;
    }
    try {
      return (await res.json()) as T;
    } catch (e) {
      throw unreachable(e, signal);
    }
  }

  /** Circle's published fee per finality threshold, in bps of the burnt amount. */
  const feeRows = (src: {domain: number}, dst: {domain: number}, signal?: AbortSignal) =>
    getJson<FeeRow[]>(`/v2/burn/USDC/fees/${src.domain}/${dst.domain}`, signal);

  /** The native USDC of a domain, cross-checked against the asset catalog when it knows the chain. */
  function usdcOf(dom: CctpDomain): string | null {
    const known = ccAsset(dom.caip2, "USDC");
    if (known && (!known.contract || !same(known.contract, dom.usdc))) return null; // catalog has a USDC that is not Circle's → refuse
    return dom.usdc;
  }

  function parseIntent(intentId: string): {src: CctpDomain; dst: CctpDomain; threshold: number} | null {
    const [tag, s, dd, t] = intentId.split(":");
    if (tag !== "cctp") return null;
    const src = CCTP_BY_DOMAIN[Number(s)];
    const dst = CCTP_BY_DOMAIN[Number(dd)];
    const threshold = Number(t);
    if (!src || !dst || !(threshold === FINALITY_FAST || threshold === FINALITY_STANDARD)) return null;
    return {src, dst, threshold};
  }

  async function fetchMessage(src: {domain: number}, sourceTxHash: string): Promise<ApiMessage | null> {
    const out = await getJson<{messages?: ApiMessage[]}>(`/v2/messages/${src.domain}?transactionHash=${encodeURIComponent(sourceTxHash)}`);
    const m = out?.messages?.find((x) => x.cctpVersion === undefined || x.cctpVersion === 2);
    return m ?? null;
  }

  /** The nonce's state on the destination: null without an RPC there, "unknown" when the configured RPC fails to answer. */
  async function minted(dst: CctpDomain, nonce: Hex): Promise<boolean | null | "unknown"> {
    const c = client(dst.caip2);
    if (!c) return null;
    try {
      const used = await c.readContract({address: getAddress(dst.messageTransmitter), abi: MESSAGE_TRANSMITTER_ABI, functionName: "usedNonces", args: [nonce]});
      return used !== 0n;
    } catch {
      return "unknown";
    }
  }

  // ---- Solana (domain 5) ----------------------------------------------------------------------------------------

  /** A JSON-RPC call to `rpcUrls["solana:mainnet"]`; a transport failure or an error answer is `upstream_unavailable`. */
  async function sol<T>(method: string, params: unknown[], signal?: AbortSignal): Promise<T> {
    if (!solanaRpcUrl) throw refusal("unsupported_pair", "cctp: Solana routes need a Solana RPC (rpcUrls['solana:mainnet'])");
    let res: Response;
    try {
      const timeout = timeoutSignal(12_000);
      res = await doFetch(solanaRpcUrl, {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({jsonrpc: "2.0", id: 1, method, params}), signal: signal ? anySignal([signal, timeout]) : timeout});
    } catch (e) {
      throw unreachable(e, signal);
    }
    if (!res.ok) {
      const byStatus = httpRefusal(res.status, res.headers?.get?.("retry-after"));
      throw withReason(new Error(`cctp: Solana RPC ${method} → ${res.status}`), byStatus?.reason === "key_rejected" || !byStatus ? {reason: "upstream_unavailable", httpStatus: res.status} : byStatus);
    }
    let body: {result?: T; error?: {message?: unknown}};
    try { body = await res.json() as typeof body; } catch (e) { throw unreachable(e, signal); }
    if (!body || typeof body !== "object" || body.error || !("result" in body)) {
      throw withReason(new Error(`cctp: Solana RPC ${method}: ${String(body?.error?.message ?? "no result").slice(0, 200)}`), "upstream_unavailable");
    }
    return body.result as T;
  }

  interface SolAccount { owner: string; lamports: bigint; data: Uint8Array; executable: boolean }
  async function solAccounts(list: readonly string[], signal?: AbortSignal): Promise<(SolAccount | null)[]> {
    const out = await sol<{value?: ({owner: string; lamports: number; data: [string, string]; executable?: boolean} | null)[]}>("getMultipleAccounts", [list, {encoding: "base64", commitment: "confirmed"}], signal);
    if (!Array.isArray(out?.value) || out.value.length !== list.length) throw withReason(new Error("cctp: the Solana RPC answered another account list"), "upstream_unavailable");
    return out.value.map((a) => (a ? {owner: a.owner, lamports: BigInt(String(a.lamports)), data: fromBase64(a.data[0]), executable: a.executable === true} : null));
  }

  async function latestBlockhash(signal?: AbortSignal): Promise<Lifetime> {
    const r = await sol<{value?: {blockhash?: string; lastValidBlockHeight?: number}}>("getLatestBlockhash", [{commitment: "confirmed"}], signal);
    const v = r?.value;
    if (!v || !isSolanaAddress(v.blockhash) || !Number.isSafeInteger(v.lastValidBlockHeight)) throw withReason(new Error("cctp: the Solana RPC returned no blockhash"), "upstream_unavailable");
    return {blockhash: v.blockhash, lastValidBlockHeight: BigInt(v.lastValidBlockHeight!)};
  }

  /** CCTP's state on Solana, read from its accounts (layouts in `state.rs`): who collects the fee, the minimum fee, the per-burn limit, a pause. */
  interface SolanaCctpState { feeRecipient: string; minFee: number; burnLimit: bigint; paused: boolean }
  async function solanaState(signal?: AbortSignal): Promise<SolanaCctpState> {
    const a = cctpSolanaAccounts();
    const [mt, tm, minter, local, mtProgram, tmmProgram] = await solAccounts([a.messageTransmitterState, a.tokenMessengerState, a.tokenMinter, a.localToken, CCTP_SOLANA.messageTransmitter, CCTP_SOLANA.tokenMessengerMinter], signal);
    const bad = (what: string) => refusal("vault_mismatch", `cctp: ${what} on Solana is not CCTP V2's`);
    const is = (acc: SolAccount | null | undefined, owner: string, disc: string, size: number): acc is SolAccount => !!acc && acc.owner === owner && acc.data.length >= size && hexOf(acc.data.subarray(0, 8)) === disc;
    if (!mtProgram?.executable || !tmmProgram?.executable) throw bad("a CCTP program");
    if (!is(mt, CCTP_SOLANA.messageTransmitter, ACCOUNT_DISCRIMINATORS.MessageTransmitter, 145)) throw bad("the MessageTransmitter state");
    // MessageTransmitter: owner, pending_owner, attester_manager, pauser (4 × 32), paused u8, local_domain u32, version u32.
    const mtv = new DataView(mt.data.buffer, mt.data.byteOffset, mt.data.byteLength);
    if (mtv.getUint32(137, true) !== CCTP_SOLANA.domain) throw bad("the MessageTransmitter's local domain");
    // TokenMessenger: denylister, owner, pending_owner (3 × 32), message_body_version u32, authority_bump u8, fee_recipient, min_fee_controller, min_fee u32.
    if (!is(tm, CCTP_SOLANA.tokenMessengerMinter, ACCOUNT_DISCRIMINATORS.TokenMessenger, 177)) throw bad("the TokenMessenger state");
    // TokenMinter: token_controller, pauser, paused u8. LocalToken: custody, mint, burn_limit_per_message u64.
    if (!is(minter, CCTP_SOLANA.tokenMessengerMinter, ACCOUNT_DISCRIMINATORS.TokenMinter, 74)) throw bad("the TokenMinter state");
    if (!is(local, CCTP_SOLANA.tokenMessengerMinter, ACCOUNT_DISCRIMINATORS.LocalToken, 80) || pubkeyString(local.data.slice(40, 72)) !== CCTP_SOLANA.usdc) throw bad("the USDC LocalToken");
    const tmv = new DataView(tm.data.buffer, tm.data.byteOffset, tm.data.byteLength);
    return {
      feeRecipient: pubkeyString(tm.data.slice(109, 141)),
      minFee: tmv.getUint32(173, true),
      burnLimit: new DataView(local.data.buffer, local.data.byteOffset, local.data.byteLength).getBigUint64(72, true),
      paused: mt.data[136] === 1 || minter.data[72] === 1,
    };
  }
  /** `TokenMessenger::get_min_fee_amount`: amount × min_fee / 10 000 000, at least 1 when a minimum is set. */
  const onchainMinFee = (amount: bigint, minFee: number): bigint => {
    if (minFee === 0) return 0n;
    const fee = (amount * BigInt(minFee)) / 10_000_000n;
    return fee > 0n ? fee : 1n;
  };

  /** Why a Solana recipient is not a wallet the burn can mint for (its USDC ATA is derived from it), or null. */
  async function recipientRefusal(recipient: string, signal?: AbortSignal): Promise<string | null> {
    const [acc] = await solAccounts([recipient], signal);
    if (!acc) return null; // a wallet that never held SOL
    if (acc.executable) return `${recipient} is a program, not a wallet`;
    if (acc.owner === TOKEN_PROGRAM || acc.owner === "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb") return `${recipient} is a token account, not a wallet — give the wallet that owns it (the transfer mints to the wallet's USDC account)`;
    if (acc.owner !== SYSTEM_PROGRAM) return `${recipient} is an account of program ${acc.owner}, not a wallet`;
    return null;
  }

  /** Fast or Standard for a route touching Solana: the same choice as between EVM chains (mode, picked route, the Fast allowance). */
  async function pickThreshold(params: QuoteParams, src: CctpEndpoint, dst: CctpEndpoint, want: CctpMode, amount: bigint, signal?: AbortSignal): Promise<{threshold: number; bps: number} | null> {
    const fees = await feeRows(src, dst, signal);
    if (!fees || !Array.isArray(fees) || fees.length === 0) {
      params.onRefusal?.("Circle publishes no fee for this pair", {reason: !fees || Array.isArray(fees) ? "unsupported_pair" : "upstream_unavailable"});
      return null;
    }
    const fast = fees.find((f) => f.finalityThreshold === FINALITY_FAST);
    const standard = fees.find((f) => f.finalityThreshold === FINALITY_STANDARD);
    if (want === "standard") {
      if (!standard) { params.onRefusal?.("Standard Transfer is not offered for this pair", {reason: "unsupported_pair"}); return null; }
      return {threshold: FINALITY_STANDARD, bps: standard.minimumFee};
    }
    let fastOk = !!fast;
    if (fastOk) {
      const allowance = await getJson<{allowance?: number}>("/v2/fastBurn/USDC/allowance", signal).catch(() => null);
      // The allowance is in whole USDC; refuse Fast when it cannot cover the burn.
      if (typeof allowance?.allowance === "number" && allowance.allowance * 1e6 < bigintToNumber(amount)) fastOk = false;
    }
    if (fastOk) return {threshold: FINALITY_FAST, bps: fast!.minimumFee};
    if (want === "fast") {
      params.onRefusal?.(fast ? "Fast Transfer allowance is exhausted" : "Fast Transfer is not offered for this pair", {reason: fast ? "insufficient_liquidity" : "unsupported_pair"});
      return null;
    }
    if (standard) return {threshold: FINALITY_STANDARD, bps: standard.minimumFee};
    params.onRefusal?.("neither Fast nor Standard is offered", {reason: "unsupported_pair"});
    return null;
  }

  /** Is USDC the native USDC of an endpoint, by the asset catalog (Solana: the catalog's USDC must be Circle's mint). */
  const nativeUsdc = (d: CctpEndpoint): string | null => {
    if (!isSolanaEndpoint(d)) return usdcOf(d);
    const known = ccAsset(d.caip2, "USDC");
    return known && known.contract !== d.usdc ? null : d.usdc;
  };

  /** A quote of a route touching Solana (`quoteRoute` hands them here after the route pick). */
  async function solanaQuote(params: QuoteParams, want: CctpMode, signal?: AbortSignal): Promise<Quote | null> {
    const src = cctpEndpoint(params.sourceChain);
    const dst = cctpEndpoint(params.destChain);
    if (!src || !dst || src === dst) return null;
    if (!solanaOn) { params.onRefusal?.("Solana routes need a Solana RPC (rpcUrls['solana:mainnet'])", {reason: "unsupported_pair"}); return null; }
    const fromSolana = isSolanaEndpoint(src);
    if (!(params.sourceToken.toUpperCase() === "USDC" || (fromSolana && params.sourceToken === src.usdc))) return null;
    if (!(params.destToken.toUpperCase() === "USDC" || (isSolanaEndpoint(dst) ? params.destToken === dst.usdc : same(params.destToken, dst.usdc)))) return null;
    const usdc = nativeUsdc(src);
    if (!usdc) { params.onRefusal?.("catalog USDC on the source chain is not Circle's native USDC", {reason: "unsupported_pair"}); return null; }
    if (!/^\d+$/.test(params.amountIn)) return null;
    const amount = BigInt(params.amountIn);
    if (amount <= 0n || amount >= 1n << 64n) return null;
    const live = params.dry === false;
    const recipient = params.destAddress || (params.dry !== false ? (isSolanaEndpoint(dst) ? SOLANA_PLACEHOLDER : SOLANA_ROUTE_EVM_PLACEHOLDER) : "");
    if (!recipient) { params.onRefusal?.("a live quote needs a recipient", {reason: "policy_refused"}); return null; }
    if (isSolanaEndpoint(dst) ? !isSolanaAddress(recipient) : !isAddress(recipient)) {
      params.onRefusal?.(isSolanaEndpoint(dst) ? "destination must be a Solana address (a base58 wallet address)" : "destination must be an EVM address", {reason: "policy_refused"});
      return null;
    }
    const sender = params.sender;
    if (fromSolana && live && !isSolanaAddress(sender)) { params.onRefusal?.("a live burn from Solana needs the signing account (QuoteParams.sender)", {reason: "policy_refused"}); return null; }
    try {
      // A recipient on Solana must be a wallet: the burn mints to its USDC associated token account.
      if (isSolanaEndpoint(dst) && params.destAddress) {
        let why: string | null = null;
        try { why = await recipientRefusal(recipient, signal); } catch (e) { if (live || signal?.aborted) throw e; } // a dry quote does not fail on the read
        if (why) { params.onRefusal?.(why, {reason: "recipient_mismatch"}); return null; }
      }
      // From Solana: CCTP not paused there, the amount within its per-burn limit, the fee at least its on-chain minimum.
      let state: SolanaCctpState | null = null;
      if (fromSolana) {
        try { state = await solanaState(signal); } catch (e) { if (live || signal?.aborted) throw e; }
        if (state?.paused) { params.onRefusal?.("CCTP is paused on Solana", {reason: "chain_halted"}); return null; }
        if (state && amount > state.burnLimit) { params.onRefusal?.(`the amount is above CCTP's limit of ${state.burnLimit} base units (${bigintToNumber(state.burnLimit / 1_000_000n)} USDC) per burn on Solana`, {reason: "amount_too_large"}); return null; }
      }
      const picked = await pickThreshold(params, src, dst, want, amount, signal);
      if (!picked) return null;
      const {threshold, bps} = picked;
      if (!Number.isFinite(bps) || bps < 0) return null;
      let maxFee = feeFor(amount, bps, bufferPct);
      if (state) { const floor = onchainMinFee(amount, state.minFee); if (floor > maxFee) maxFee = floor; }
      if (maxFee >= amount) { params.onRefusal?.(`amount is below the ${threshold === FINALITY_FAST ? "Fast" : "Standard"} Transfer fee`, {reason: "amount_too_small"}); return null; }
      const out = amount - maxFee;
      if (params.minAmountOut !== undefined && out < BigInt(params.minAmountOut)) return null;
      const label = threshold === FINALITY_FAST ? "Fast" : "Standard";
      const common = {
        provider: "cctp", routeId: threshold === FINALITY_FAST ? "fast" : "standard", intentId: solanaIntentId(src, dst, threshold, recipient, amount),
        depositAddress: "", depositMemo: null, sourceAmount: amount.toString(), destAmount: out.toString(), minDestAmount: out.toString(),
        feeUsd: bigintToNumber(maxFee) / 1e6, reliability: 0.99,
      };
      // The SOL a Solana leg costs is listed as "other": it is not the source token, and a network-fee cap
      // (`maxNetworkFeeBps`) applies to source-token fees only — listed as "network" it would refuse the route.
      const circleFee = maxFee > 0n ? [{type: "protocol" as const, amount: maxFee.toString(), token: usdc, included: true, description: `Circle ${label} Transfer fee (${bps} bps + ${bufferPct}% buffer, unused part is not charged)`}] : [];
      if (!fromSolana) {
        // EVM → Solana: the EVM burn, minting to the recipient's USDC ATA; the claim is a Solana transaction.
        const s = src as CctpDomain;
        const ata = associatedTokenAddress(recipient);
        const data = encodeFunctionData({abi: TOKEN_MESSENGER_ABI, functionName: "depositForBurn", args: [amount, dst.domain, `0x${hexOf(pubkeyBytes(ata))}`, getAddress(usdc), zeroHash, maxFee, threshold]});
        return {
          ...common,
          txRequest: {to: s.tokenMessenger, data, value: "0", chainId: s.chainId, gasLimit: GAS_DEPOSIT, approvalAddress: s.tokenMessenger},
          fees: [...circleFee, {type: "other", amount: (rentCeiling(USED_NONCE_SPACE) + rentCeiling(TOKEN_ACCOUNT_SPACE)).toString(), token: "SOL", included: false,
            description: "Solana claim, paid by the claiming wallet: at most this rent for the used-nonce account and, if the recipient has none yet, its USDC account, plus the network fee"}],
          etaSeconds: etaSeconds(s, threshold),
          validUntilMs: Date.now() + quoteTtlMs,
          providerData: {
            sourceDomain: String(s.domain), destinationDomain: String(dst.domain), finalityThreshold: String(threshold), maxFee: maxFee.toString(),
            mintRecipient: ata, recipient, claimChain: SOLANA_MAINNET, claimRequired: "1",
          },
        };
      }
      // Solana → EVM: deposit_for_burn built here; a fresh event account co-signs it, its key is dropped right after.
      let txRequest: Quote["txRequest"];
      let eventAccount: string | undefined;
      if (live) {
        const event = eventKeypair();
        try {
          const lifetime = await latestBlockhash(signal);
          const burn = solanaDepositForBurn({owner: sender!, eventAccount: event.address, amount, destinationDomain: dst.domain, mintRecipient: evmBytes32(recipient), maxFee, minFinalityThreshold: threshold});
          txRequest = {serializedTx: wireOf(signWith(compile(sender!, lifetime, [setComputeUnitLimit(BURN_COMPUTE_UNITS), setComputeUnitPrice(cuPrice), burn]), event)), value: "0"};
          eventAccount = event.address;
        } finally {
          event.secretKey.fill(0);
        }
      }
      const attestation = (threshold === FINALITY_FAST ? FAST_ATTESTATION_SECONDS : STANDARD_ATTESTATION_SECONDS)[src.domain] ?? 45;
      return {
        ...common,
        ...(txRequest ? {txRequest} : {}),
        fees: [...circleFee, {type: "other", amount: rentCeiling(MESSAGE_SENT_SPACE).toString(), token: "SOL", included: false,
          description: "Rent of the burn's MessageSent event account (at most), paid by the sender and refundable with reclaim_event_account 5 days after the burn"}],
        etaSeconds: attestation + CLAIM_SECONDS,
        validUntilMs: Date.now() + (live ? Math.min(quoteTtlMs, SOLANA_QUOTE_TTL_MS) : quoteTtlMs),
        providerData: {
          sourceDomain: String(src.domain), destinationDomain: String(dst.domain), finalityThreshold: String(threshold), maxFee: maxFee.toString(),
          mintRecipient: getAddress(recipient), claimChain: dst.caip2, claimRequired: "1",
          ...(live ? {burnTokenAccount: associatedTokenAddress(sender!), eventAccount: eventAccount!} : {}),
        },
      };
    } catch (e) {
      const info = refusalOf(e);
      params.onRefusal?.(e instanceof Error ? e.message : String(e), info ?? {reason: "upstream_unavailable"});
      return null;
    }
  }

  /** The used-nonce account of a message on Solana: true once it exists (the message was received), "unknown" when the RPC fails. */
  async function solanaMinted(nonce: Uint8Array): Promise<boolean | "unknown"> {
    try {
      const [acc] = await solAccounts([usedNoncePda(nonce)]);
      return !!acc && acc.owner === CCTP_SOLANA.messageTransmitter;
    } catch {
      return "unknown";
    }
  }

  /**
   * Right before the burn of a route touching Solana: Circle's current Fast fee still fits `maxFee` (as between EVM
   * chains); an EVM source as the EVM preflight checks it; a Solana source: CCTP not paused there, the amount within the
   * per-burn limit, the on-chain minimum fee within `maxFee`.
   */
  async function solanaPreflight(intent: SolanaIntent, quote: Quote, tx: UnsignedTx): Promise<void> {
    const maxFee = BigInt(quote.providerData?.maxFee ?? "0");
    if (intent.threshold === FINALITY_FAST) {
      const fast = (await feeRows(intent.src, intent.dst))?.find((f) => f.finalityThreshold === FINALITY_FAST);
      if (!fast || !Number.isFinite(fast.minimumFee) || fast.minimumFee < 0) throw refusal("quote_expired", "cctp: Circle no longer publishes a Fast Transfer fee for this pair — re-quote");
      const minFee = feeFor(BigInt(quote.sourceAmount), fast.minimumFee, 0);
      if (minFee > maxFee) throw refusal("quote_expired", `cctp: Circle's Fast Transfer fee ${minFee} (${fast.minimumFee} bps) exceeds the quoted maxFee ${maxFee} — re-quote`);
    }
    if (!isSolanaEndpoint(intent.src)) {
      const src = intent.src;
      if (!same(tx.to, src.tokenMessenger)) throw refusal("vault_mismatch", "cctp: deposit target is not the TokenMessengerV2 of the source domain");
      const c = client(src.caip2);
      if (!c) return;
      const transmitter = await c.readContract({address: getAddress(src.tokenMessenger), abi: TOKEN_MESSENGER_ABI, functionName: "localMessageTransmitter"}).catch((e: unknown) => { throw rpcFailure(e); });
      if (!same(transmitter, src.messageTransmitter)) throw refusal("vault_mismatch", "cctp: TokenMessengerV2 does not point at the expected MessageTransmitterV2");
      const domain = await c.readContract({address: getAddress(src.messageTransmitter), abi: MESSAGE_TRANSMITTER_ABI, functionName: "localDomain"}).catch((e: unknown) => { throw rpcFailure(e); });
      if (Number(domain) !== src.domain) throw refusal("vault_mismatch", `cctp: MessageTransmitterV2 reports domain ${domain}, expected ${src.domain}`);
      return;
    }
    if (tx.chain !== SOLANA_MAINNET || !tx.serializedTx) throw refusal("policy_refused", "cctp: the burn is not a Solana transaction");
    const state = await solanaState();
    if (state.paused) throw refusal("chain_halted", "cctp: CCTP is paused on Solana");
    const amount = BigInt(quote.sourceAmount);
    if (amount > state.burnLimit) throw refusal("amount_too_large", `cctp: the amount is above CCTP's limit of ${state.burnLimit} per burn on Solana`);
    if (onchainMinFee(amount, state.minFee) > maxFee) throw refusal("quote_expired", "cctp: CCTP's minimum fee on Solana is above the quoted maxFee — re-quote");
  }

  /** The status of a route touching Solana: the same lifecycle as between EVM chains, "minted" read on the destination. */
  async function solanaTrack(ref: IntentRef, intent: SolanaIntent): Promise<IntentStatus> {
    const dst = intent.dst;
    const claim = {chain: dst.caip2, ready: false};
    if (!ref.sourceTxHash) return {state: "pending", claim};
    try {
      const m = await fetchMessage(intent.src, ref.sourceTxHash);
      if (!m) return {state: "pending", depositReceived: false, claim};
      if (m.status === "complete" && isHexData(m.attestation) && isHexData(m.message)) {
        const nonce = parseCctpMessage(bytesOfHex(m.message))?.nonce;
        const readable = isSolanaEndpoint(dst) ? solanaOn : !!client(dst.caip2);
        const done = !nonce ? (readable ? "unknown" as const : null)
          : isSolanaEndpoint(dst) ? (solanaOn ? await solanaMinted(nonce) : null)
          : await minted(dst, `0x${hexOf(nonce)}`);
        if (done === true) return {state: "completed", claim: {...claim, ready: false}, ...(ref.destTxHash ? {destTxHash: ref.destTxHash} : {})};
        if (ref.destTxHash) {
          // As between EVM chains: a claim the account saw succeed is the mint unless a destination read says otherwise.
          if (ref.destTxConfirmed === true) {
            return done === false
              ? {state: "pending", depositReceived: true, destTxHash: ref.destTxHash, claim: {...claim, ready: false}}
              : {state: "completed", destTxHash: ref.destTxHash, claim: {...claim, ready: false}};
          }
          if (done !== false) return {state: "pending", depositReceived: true, destTxHash: ref.destTxHash, claim: {...claim, ready: false}};
          // wallet-solana returns at broadcast, so a Solana claim usually arrives unconfirmed: it is offered again only
          // once its signature failed, or once nothing says it can still land (its blockhash expired).
          if (isSolanaEndpoint(dst) && (await solanaClaimMayLand(ref))) return {state: "pending", depositReceived: true, destTxHash: ref.destTxHash, claim: {...claim, ready: false}};
        }
        return {state: "action-required", depositReceived: true, claim: {...claim, ready: true}};
      }
      return {state: "pending", depositReceived: true, claim};
    } catch {
      return {state: "pending", claim};
    }
  }

  /** The last block height at which a Solana claim this provider built can land, by intent and burn (bounded). */
  const solanaClaimLives = new Map<string, bigint>();
  const claimKey = (ref: IntentRef): string => `${ref.intentId}|${ref.sourceTxHash ?? ""}`;
  function rememberSolanaClaim(ref: IntentRef, lastValidBlockHeight: bigint): void {
    const key = claimKey(ref);
    solanaClaimLives.delete(key);
    solanaClaimLives.set(key, lastValidBlockHeight);
    while (solanaClaimLives.size > 256) solanaClaimLives.delete(solanaClaimLives.keys().next().value!);
  }

  /**
   * A sent Solana claim whose mint is not visible yet: true while it may still land (its signature succeeded and the
   * nonce read is behind, or it is unknown but inside the blockhash life of a claim this provider built for the
   * intent, or the RPC does not answer), false when it failed or can no longer land. A claim built by another
   * process (a server answering another instance) has no known life: an unknown signature is then offered again —
   * a second claim mints nothing twice (the used-nonce account refuses it).
   */
  async function solanaClaimMayLand(ref: IntentRef): Promise<boolean> {
    const signature = ref.destTxHash;
    if (typeof signature !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(signature)) return false;
    try {
      const r = await sol<{value?: ({err?: unknown} | null)[]}>("getSignatureStatuses", [[signature], {searchTransactionHistory: true}]);
      if (!Array.isArray(r?.value)) return true;
      const status = r.value[0];
      if (status) return status.err === null || status.err === undefined;
      const until = solanaClaimLives.get(claimKey(ref));
      if (until === undefined) return false;
      const height = await sol<number>("getBlockHeight", [{commitment: "confirmed"}]);
      return !Number.isSafeInteger(height) || BigInt(height) <= until;
    } catch {
      return true; // nothing read: a sent claim is not a failed one
    }
  }

  /**
   * The claim of a route touching Solana, once Circle attested; null while pending, or when an expired Fast message was
   * sent for re-attestation; a `Swap2StatusError` once the message was received on Solana. The attested message must be this burn
   * ({@link messageRefusal}). On EVM: `receiveMessage`. On Solana: compute budget, the idempotent creation of the
   * recipient's USDC ATA (paid by the claiming account) and `receive_message`, compressed with the pinned lookup table,
   * proven by a simulation that credits the recipient's USDC account with the amount less Circle's fee.
   */
  async function solanaClaim(ref: IntentRef, intent: SolanaIntent): Promise<UnsignedTx | null> {
    if (!ref.sourceTxHash) return null;
    const m = await fetchMessage(intent.src, ref.sourceTxHash);
    if (!m || m.status !== "complete" || !isHexData(m.attestation) || !isHexData(m.message)) return null;
    const message = bytesOfHex(m.message);
    const parsed = parseCctpMessage(message);
    const mismatch = messageRefusal(parsed, intent);
    if (mismatch) throw refusal("recipient_mismatch", `cctp: ${mismatch}`);
    const body = parsed!.body;
    const reattest = async () => {
      const nonce = m.decodedMessage?.nonce ?? m.eventNonce;
      if (nonce) await doFetch(`${api}/v2/reattest/${nonce}`, {method: "POST", signal: timeoutSignal(12_000)}).catch(() => undefined);
    };
    const dst = intent.dst;
    if (!isSolanaEndpoint(dst)) {
      // An expired Fast message needs Circle's re-attestation (the destination's block, the L1 height on Arbitrum-stack chains).
      const c = client(dst.caip2);
      if (c && body.expirationBlock > 0n) {
        const head = await c.request({method: "eth_getBlockByNumber", params: ["latest", false]})
          .then((b) => {
            const block = b as {number?: string; l1BlockNumber?: string} | null;
            const raw = block?.l1BlockNumber ?? block?.number;
            return raw ? BigInt(raw) : null;
          })
          .catch(() => null);
        if (head !== null && head >= body.expirationBlock) { await reattest(); return null; }
      }
      return {
        chain: dst.caip2, to: dst.messageTransmitter, value: "0", chainId: dst.chainId, gasLimit: GAS_CLAIM,
        data: encodeFunctionData({abi: MESSAGE_TRANSMITTER_ABI, functionName: "receiveMessage", args: [m.message, m.attestation]}),
      };
    }
    const claimer = ref.claimer;
    if (!isSolanaAddress(claimer)) throw refusal("policy_refused", "cctp: this claim is on Solana — claim with a Solana account (claimSwap2 sets IntentRef.claimer from it; the account given is not on Solana)");
    // On Solana the message expires at a slot (`handle_receive_*`: expiration_block > Clock::slot).
    if (body.expirationBlock > 0n) {
      const slot = await sol<number>("getSlot", [{commitment: "confirmed"}]);
      if (!Number.isSafeInteger(slot)) throw withReason(new Error("cctp: the Solana RPC returned no slot"), "upstream_unavailable");
      if (BigInt(slot) >= body.expirationBlock) { await reattest(); return null; }
    }
    const state = await solanaState();
    if (state.paused) throw refusal("chain_halted", "cctp: CCTP is paused on Solana");
    if ((await solanaMinted(parsed!.nonce)) === true) throw alreadyReceived();
    const recipientAta = associatedTokenAddress(intent.recipient);
    const lifetime = await latestBlockhash();
    const wire = wireOf(compile(claimer, lifetime, [
      setComputeUnitLimit(CLAIM_COMPUTE_UNITS), setComputeUnitPrice(cuPrice), createAtaIdempotent(claimer, intent.recipient),
      solanaReceiveMessage({payer: claimer, message, attestation: bytesOfHex(m.attestation), recipientTokenAccount: recipientAta, feeRecipientTokenAccount: associatedTokenAddress(state.feeRecipient)}),
    ], {lookupTable: true}));
    if ((await provesDelivery(wire, recipientAta, intent.recipient, body.amount - body.feeExecuted)) === "received") throw alreadyReceived();
    rememberSolanaClaim(ref, lifetime.lastValidBlockHeight);
    return {chain: SOLANA_MAINNET, to: CCTP_SOLANA.messageTransmitter, value: "0", serializedTx: wire};
  }

  /** The message was received on Solana already (by this claim, another wallet or an earlier attempt): nothing to claim. */
  const alreadyReceived = () => new Swap2StatusError("cctp: this transfer was already received on Solana — nothing to claim; its status reads completed");

  /** Simulate a claim on Solana: the recipient's USDC account must end up credited with at least `expected`. */
  async function provesDelivery(wire: string, ata: string, owner: string, expected: bigint): Promise<"ok" | "received"> {
    const read = (data: Uint8Array | null | undefined) => (data && data.length >= TOKEN_ACCOUNT_SPACE
      ? {mint: pubkeyString(data.slice(0, 32)), owner: pubkeyString(data.slice(32, 64)), amount: new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(64, true)}
      : null);
    const [before] = await solAccounts([ata]);
    const pre = read(before?.data)?.amount ?? 0n;
    const r = await sol<{value?: {err?: unknown; logs?: string[] | null; accounts?: ({owner: string; data: [string, string]} | null)[] | null}}>("simulateTransaction", [
      wire, {encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed", accounts: {addresses: [ata], encoding: "base64"}},
    ]);
    const v = r?.value;
    if (!v) throw withReason(new Error("cctp: the Solana RPC returned no simulation"), "upstream_unavailable");
    if (v.err) {
      const logs = v.logs ?? [];
      // Someone received this message meanwhile: the used-nonce account exists.
      if (logs.some((l) => /already in use/.test(l))) return "received";
      throw refusal("simulation_failed", `cctp: the claim fails in simulation (${JSON.stringify(v.err).slice(0, 160)}): ${logs.slice(-3).join(" | ").slice(0, 300)}`);
    }
    const post = v.accounts?.[0];
    const after = read(post ? fromBase64(post.data[0]) : null);
    if (!after || after.owner !== owner || after.mint !== CCTP_SOLANA.usdc || after.amount - pre < expected) {
      throw refusal("simulation_failed", `cctp: the claim's simulation does not credit ${expected} USDC base units to the USDC account of ${owner}`);
    }
    return "ok";
  }

  async function quoteRoute(params: QuoteParams, signal?: AbortSignal): Promise<Quote | null> {
    if (params.flex) return null; // the amount is baked into the calldata
    // A picked route is quoted or refused, never swapped for the other one: a re-quote after an approval keeps it, and
    // a user who picked Fast does not get a 20-minute transfer (nor one who picked free a fee).
    const picked = params.routeId;
    if (picked !== undefined && picked !== "fast" && picked !== "standard") { params.onRefusal?.(`unknown route '${picked}' (fast | standard)`, {reason: "policy_refused"}); return null; }
    if (picked !== undefined && mode !== "auto" && picked !== mode) { params.onRefusal?.(`the ${picked} route is turned off (mode: ${mode})`, {reason: "policy_refused"}); return null; }
    const want: CctpMode = picked ?? mode;
    if (params.sourceChain === SOLANA_MAINNET || params.destChain === SOLANA_MAINNET) return solanaQuote(params, want, signal);
    const src = CCTP_DOMAINS[params.sourceChain];
    const dst = CCTP_DOMAINS[params.destChain];
    if (!src || !dst || src === dst) return null;
    if (params.sourceToken.toUpperCase() !== "USDC") return null;
    if (!(same(params.destToken, dst.usdc) || params.destToken.toUpperCase() === "USDC")) return null;
    const usdc = usdcOf(src);
    if (!usdc) { params.onRefusal?.("catalog USDC on the source chain is not Circle's native USDC", {reason: "unsupported_pair"}); return null; }
    if (!/^\d+$/.test(params.amountIn)) return null;
    const amount = BigInt(params.amountIn);
    if (amount <= 0n) return null;
    // The placeholder prices a dry quote; a live one without a recipient would mint to it (round 3, H8).
    const recipient = params.destAddress || (params.dry !== false ? EVM_PLACEHOLDER : "");
    if (!recipient) { params.onRefusal?.("a live quote needs a recipient", {reason: "policy_refused"}); return null; }
    if (!isAddress(recipient)) { params.onRefusal?.("destination must be an EVM address"); return null; }

    try {
      const fees = await feeRows(src, dst, signal);
      if (!fees || !Array.isArray(fees) || fees.length === 0) {
        // No fee list (404) or an empty one: Circle does not serve the pair; a list of another shape is a broken answer.
        params.onRefusal?.("Circle publishes no fee for this pair", {reason: !fees || Array.isArray(fees) ? "unsupported_pair" : "upstream_unavailable"});
        return null;
      }
      const fast = fees.find((f) => f.finalityThreshold === FINALITY_FAST);
      const standard = fees.find((f) => f.finalityThreshold === FINALITY_STANDARD);
      let threshold: number;
      let bps: number;
      if (want === "standard") {
        if (!standard) { params.onRefusal?.("Standard Transfer is not offered for this pair", {reason: "unsupported_pair"}); return null; }
        threshold = FINALITY_STANDARD; bps = standard.minimumFee;
      } else {
        let fastOk = !!fast;
        if (fastOk) {
          const allowance = await getJson<{allowance?: number}>("/v2/fastBurn/USDC/allowance", signal).catch(() => null);
          // The allowance is in whole USDC; refuse Fast when it cannot cover the burn.
          if (typeof allowance?.allowance === "number" && allowance.allowance * 1e6 < bigintToNumber(amount)) fastOk = false;
        }
        if (fastOk) { threshold = FINALITY_FAST; bps = fast!.minimumFee; }
        else if (want === "fast") {
          params.onRefusal?.(fast ? "Fast Transfer allowance is exhausted" : "Fast Transfer is not offered for this pair", {reason: fast ? "insufficient_liquidity" : "unsupported_pair"});
          return null;
        }
        else if (standard) { threshold = FINALITY_STANDARD; bps = standard.minimumFee; }
        else { params.onRefusal?.("neither Fast nor Standard is offered", {reason: "unsupported_pair"}); return null; }
      }
      if (!Number.isFinite(bps) || bps < 0) return null;
      const maxFee = feeFor(amount, bps, bufferPct);
      if (maxFee >= amount) { params.onRefusal?.(`amount is below the ${threshold === FINALITY_FAST ? "Fast" : "Standard"} Transfer fee`, {reason: "amount_too_small"}); return null; }
      const out = amount - maxFee;
      if (params.minAmountOut !== undefined && out < BigInt(params.minAmountOut)) return null;

      const data = encodeFunctionData({
        abi: TOKEN_MESSENGER_ABI,
        functionName: "depositForBurn",
        args: [amount, dst.domain, pad(getAddress(recipient), {size: 32}), getAddress(usdc), zeroHash, maxFee, threshold],
      });
      return {
        provider: "cctp",
        routeId: threshold === FINALITY_FAST ? "fast" : "standard",
        intentId: `cctp:${src.domain}:${dst.domain}:${threshold}`,
        depositAddress: "",
        depositMemo: null,
        txRequest: {to: src.tokenMessenger, data, value: "0", chainId: src.chainId, gasLimit: GAS_DEPOSIT, approvalAddress: src.tokenMessenger},
        sourceAmount: amount.toString(),
        destAmount: out.toString(),
        minDestAmount: out.toString(),
        feeUsd: bigintToNumber(maxFee) / 1e6,
        fees: maxFee > 0n ? [{type: "protocol", amount: maxFee.toString(), token: usdc, included: true, description: `Circle ${threshold === FINALITY_FAST ? "Fast" : "Standard"} Transfer fee (${bps} bps + ${bufferPct}% buffer, unused part is not charged)`}] : [],
        etaSeconds: etaSeconds(src, threshold),
        reliability: 0.99,
        validUntilMs: Date.now() + quoteTtlMs,
        providerData: {
          sourceDomain: String(src.domain), destinationDomain: String(dst.domain), finalityThreshold: String(threshold),
          maxFee: maxFee.toString(), mintRecipient: getAddress(recipient), claimChain: dst.caip2, claimRequired: "1",
        },
      };
    } catch {
      return null;
    }
  }

  return {
    name: "cctp",
    claimTargets: cctpClaimTargets,
    verifyClaim: cctpVerifyClaim,
    describeActivity: describeCctpActivity,
    enabled: () => config.enabled ?? true,
    supportsChain: (chain: string) => cctpCfg.supportsChain(chain, {solana: solanaOn}),
    supportsChainPair: (from: string, to: string) => cctpCfg.supports(from, to, {solana: solanaOn}),
    supportsRoute(from: Asset, to: Asset): boolean {
      if (from.chain === SOLANA_MAINNET || to.chain === SOLANA_MAINNET) {
        const src = cctpEndpoint(from.chain);
        const dst = cctpEndpoint(to.chain);
        if (!solanaOn || !src || !dst || src === dst) return false;
        if (!(from.token.toUpperCase() === "USDC" || (isSolanaEndpoint(src) && from.token === src.usdc))) return false;
        return to.token.toUpperCase() === "USDC" || (isSolanaEndpoint(dst) ? to.token === dst.usdc : same(to.token, dst.usdc));
      }
      const src = CCTP_DOMAINS[from.chain];
      const dst = CCTP_DOMAINS[to.chain];
      if (!src || !dst || from.chain === to.chain) return false;
      if (from.token.toUpperCase() !== "USDC") return false;
      // Destination is given as an address (zero = native): only the native USDC of the destination domain.
      return same(to.token, dst.usdc) || to.token.toUpperCase() === "USDC";
    },

    getQuote: (params: QuoteParams, signal?: AbortSignal) => quoteRoute(params, signal),

    /**
     * Both routes for a route list (preview only): Fast and Standard where the pair offers both and `mode` allows
     * them, so the user can take the free, slower one. Standard is listed next to Fast only when it pays out more (a
     * source where Circle charges no Fast fee — Avalanche, 2026-11-20 — would show the same amount twice). Execution
     * re-quotes the picked `routeId`.
     */
    async getQuotes(params: QuoteParams, signal?: AbortSignal): Promise<Quote[]> {
      if (params.dry === false) return [];
      const routes: string[] = params.routeId !== undefined ? [params.routeId] : mode === "auto" ? ["fast", "standard"] : [mode];
      const quotes = (await Promise.all(routes.map((routeId) => quoteRoute({...params, routeId, dry: true}, signal)))).filter((q): q is Quote => q !== null);
      const fast = quotes.find((q) => q.routeId === "fast");
      return fast && params.routeId === undefined ? quotes.filter((q) => q === fast || BigInt(q.destAmount) > BigInt(fast.destAmount)) : quotes;
    },

    async buildDeposit(quote: Quote): Promise<UnsignedTx> {
      const tx = quote.txRequest;
      const sol = parseSolanaIntent(quote.intentId);
      if (sol) {
        if (isSolanaEndpoint(sol.src)) {
          // From Solana: the serialized burn the quote carries (a dry quote has none).
          if (!tx?.serializedTx) throw refusal("policy_refused", "cctp: the quote carries no Solana transaction (a dry quote) — re-quote live");
          return {chain: SOLANA_MAINNET, to: "", value: "0", serializedTx: tx.serializedTx};
        }
        if (!tx) throw refusal("policy_refused", "swap2: CCTP quote has no transaction request");
        return {
          chain: sol.src.caip2, to: tx.to ?? "", value: tx.value ?? "0",
          ...(tx.data ? {data: tx.data} : {}), ...(tx.chainId !== undefined ? {chainId: tx.chainId} : {}), ...(tx.gasLimit ? {gasLimit: tx.gasLimit} : {}),
          ...(tx.approvalAddress ? {approvalAddress: tx.approvalAddress} : {}),
        };
      }
      const parsed = parseIntent(quote.intentId);
      if (!tx || !parsed) throw refusal("policy_refused", "swap2: CCTP quote has no transaction request");
      return {
        chain: parsed.src.caip2,
        to: tx.to ?? "",
        value: tx.value ?? "0",
        ...(tx.data ? {data: tx.data} : {}),
        ...(tx.chainId !== undefined ? {chainId: tx.chainId} : {}),
        ...(tx.gasLimit ? {gasLimit: tx.gasLimit} : {}),
        ...(tx.approvalAddress ? {approvalAddress: tx.approvalAddress} : {}),
      };
    },

    /**
     * Fast: Circle's CURRENT fee (same source and rounding as the quote, without
     * the buffer) still fits `maxFee` — Iris would otherwise hold the burn
     * until it times out to Standard. With a source RPC: the target really is
     * CCTP for this domain.
     */
    async preflightDeposit(quote: Quote, tx: UnsignedTx): Promise<void> {
      const sol = parseSolanaIntent(quote.intentId);
      if (sol) return solanaPreflight(sol, quote, tx);
      const parsed = parseIntent(quote.intentId);
      if (!parsed) throw refusal("policy_refused", "cctp: malformed intent id");
      if (!same(tx.to, parsed.src.tokenMessenger)) throw refusal("vault_mismatch", "cctp: deposit target is not the TokenMessengerV2 of the source domain");
      if (parsed.threshold === FINALITY_FAST) {
        const fast = (await feeRows(parsed.src, parsed.dst))?.find((f) => f.finalityThreshold === FINALITY_FAST);
        if (!fast || !Number.isFinite(fast.minimumFee) || fast.minimumFee < 0) throw refusal("quote_expired", "cctp: Circle no longer publishes a Fast Transfer fee for this pair — re-quote");
        const minFee = feeFor(BigInt(quote.sourceAmount), fast.minimumFee, 0);
        const maxFee = BigInt(quote.providerData?.maxFee ?? "0");
        if (minFee > maxFee) throw refusal("quote_expired", `cctp: Circle's Fast Transfer fee ${minFee} (${fast.minimumFee} bps) exceeds the quoted maxFee ${maxFee} — re-quote`);
      }
      const c = client(parsed.src.caip2);
      if (!c) return;
      const transmitter = await c.readContract({address: getAddress(parsed.src.tokenMessenger), abi: TOKEN_MESSENGER_ABI, functionName: "localMessageTransmitter"})
        .catch((e: unknown) => { throw rpcFailure(e); });
      if (!same(transmitter, parsed.src.messageTransmitter)) throw refusal("vault_mismatch", "cctp: TokenMessengerV2 does not point at the expected MessageTransmitterV2");
      const domain = await c.readContract({address: getAddress(parsed.src.messageTransmitter), abi: MESSAGE_TRANSMITTER_ABI, functionName: "localDomain"})
        .catch((e: unknown) => { throw rpcFailure(e); });
      if (Number(domain) !== parsed.src.domain) throw refusal("vault_mismatch", `cctp: MessageTransmitterV2 reports domain ${domain}, expected ${parsed.src.domain}`);
    },

    async trackIntent(ref: IntentRef): Promise<IntentStatus> {
      const sol = parseSolanaIntent(ref.intentId);
      if (sol) return solanaTrack(ref, sol);
      const parsed = parseIntent(ref.intentId);
      if (!parsed) return {state: "failed"};
      const claim = {chain: parsed.dst.caip2, ready: false};
      if (!ref.sourceTxHash) return {state: "pending", claim};
      try {
        const m = await fetchMessage(parsed.src, ref.sourceTxHash);
        if (!m) return {state: "pending", depositReceived: false, claim};
        const nonce = m.decodedMessage?.nonce;
        if (m.status === "complete" && isHexData(m.attestation) && isHexData(m.message)) {
          // A message without a readable nonce cannot be checked on the destination even with an RPC there.
          const done = isHexData(nonce) && nonce.length === 66 ? await minted(parsed.dst, nonce) : client(parsed.dst.caip2) ? "unknown" : null;
          if (done === true) return {state: "completed", claim: {...claim, ready: false}, ...(ref.destTxHash ? {destTxHash: ref.destTxHash} : {})};
          if (ref.destTxHash) {
            // A claim the sending account saw included and succeed is the mint: receiveMessage reverts once the
            // nonce is used, so a successful one minted this message. Without a destination read that is completed;
            // a destination read that does not show it yet is a node behind the claim, not a claim to send again.
            if (ref.destTxConfirmed === true) {
              return done === false
                ? {state: "pending", depositReceived: true, destTxHash: ref.destTxHash, claim: {...claim, ready: false}}
                : {state: "completed", destTxHash: ref.destTxHash, claim: {...claim, ready: false}};
            }
            // A claim was sent, but nothing here can read whether it minted (no destination RPC, or one that did
            // not answer): the hash is kept and the swap stays pending — a hash alone is not a mint.
            if (done !== false) return {state: "pending", depositReceived: true, destTxHash: ref.destTxHash, claim: {...claim, ready: false}};
          }
          return {state: "action-required", depositReceived: true, claim: {...claim, ready: true}};
        }
        return {state: "pending", depositReceived: true, claim};
      } catch {
        return {state: "pending", claim};
      }
    },

    /** `receiveMessage(message, attestation)` on the destination once Circle attested; null while pending. */
    async buildClaim(ref: IntentRef): Promise<UnsignedTx | null> {
      const sol = parseSolanaIntent(ref.intentId);
      if (sol) return solanaClaim(ref, sol);
      const parsed = parseIntent(ref.intentId);
      if (!parsed || !ref.sourceTxHash) return null;
      const m = await fetchMessage(parsed.src, ref.sourceTxHash);
      if (!m || m.status !== "complete" || !isHexData(m.attestation) || !isHexData(m.message)) return null;
      // Bind the attested message to the route it claims to complete.
      if (m.decodedMessage?.destinationDomain !== undefined && Number(m.decodedMessage.destinationDomain) !== parsed.dst.domain) {
        throw refusal("recipient_mismatch", "cctp: attested message is for another destination domain");
      }
      if (m.decodedMessage?.sourceDomain !== undefined && Number(m.decodedMessage.sourceDomain) !== parsed.src.domain) {
        throw refusal("policy_refused", "cctp: attested message is for another source domain");
      }
      // Fast messages expire at `expirationBlock` on the destination; an expired
      // one needs Circle's re-attestation before it can be received. The
      // transmitter compares it with `block.number`, which on Arbitrum-stack
      // chains is the L1 (Ethereum) height, not the L2 height eth_blockNumber
      // returns — the RPC block carries it as `l1BlockNumber` (live
      // 2026-10-16: a Base→Arbitrum claim was held as "expired" by L2 height).
      const exp = m.decodedMessage?.decodedMessageBody?.expirationBlock;
      const c = client(parsed.dst.caip2);
      if (c && exp && /^\d+$/.test(exp) && BigInt(exp) > 0n) {
        const head = await c.request({method: "eth_getBlockByNumber", params: ["latest", false]})
          .then((b) => {
            const block = b as {number?: string; l1BlockNumber?: string} | null;
            const raw = block?.l1BlockNumber ?? block?.number;
            return raw ? BigInt(raw) : null;
          })
          .catch(() => null);
        if (head !== null && head >= BigInt(exp)) {
          const nonce = m.decodedMessage?.nonce ?? m.eventNonce;
          if (nonce) await doFetch(`${api}/v2/reattest/${nonce}`, {method: "POST", signal: timeoutSignal(12_000)}).catch(() => undefined);
          return null;
        }
      }
      return {
        chain: parsed.dst.caip2,
        to: parsed.dst.messageTransmitter,
        value: "0",
        data: encodeFunctionData({abi: MESSAGE_TRANSMITTER_ABI, functionName: "receiveMessage", args: [m.message, m.attestation]}),
        chainId: parsed.dst.chainId,
        gasLimit: GAS_CLAIM,
      };
    },
  };
}

/** The reason behind each text {@link cctpVerifyQuote} returns (`cctpPins.reasonOf`). */
const notes = refusalNotes();
const why = (text: string, reason: Swap2RefusalReason): string => notes.note(text, reason);

/**
 * A remote CCTP quote's burn, decoded on the device against the app's own request (scan 2026-10-30, F3): exactly
 * `depositForBurn` on the source TokenMessengerV2 with no value, approving it; the input amount; the destination
 * chain's domain; the recipient as `mintRecipient`; the source domain's native USDC; no destination caller; a Fast
 * or Standard threshold; and a `maxFee` that leaves at least the quoted minimum and the caller's floor. The reason
 * it fails, or null. The engine then requires the build to repeat this quote's call.
 */
export function cctpVerifyQuote(params: QuoteParams, quote: Quote): string | null {
  // A route touching Solana: its own decoding (solana-verify.ts) — the EVM burn to the recipient's USDC account, or the
  // serialized deposit_for_burn from Solana.
  if (params.sourceChain === SOLANA_MAINNET || params.destChain === SOLANA_MAINNET) return verifySolanaQuote(params, quote, why);
  const src = Object.prototype.hasOwnProperty.call(CCTP_DOMAINS, params.sourceChain) ? CCTP_DOMAINS[params.sourceChain] : undefined;
  const dst = Object.prototype.hasOwnProperty.call(CCTP_DOMAINS, params.destChain) ? CCTP_DOMAINS[params.destChain] : undefined;
  if (!src || !dst || src === dst) return why("not a CCTP route between two domains", "unsupported_pair");
  if (params.sourceToken.toUpperCase() !== "USDC" || !(same(params.destToken, dst.usdc) || params.destToken.toUpperCase() === "USDC")) return why("not USDC to USDC", "unsupported_pair");
  const tx = quote.txRequest;
  if (!tx?.data || !tx.to || tx.serializedTx !== undefined) return why("the quote carries no TokenMessenger call", "policy_refused");
  if (!same(tx.to, src.tokenMessenger)) return why(`the call targets ${tx.to}, not the TokenMessengerV2`, "vault_mismatch");
  if (BigInt(tx.value ?? "0") !== 0n) return why("a burn attaches no value", "policy_refused");
  if (!tx.approvalAddress || !same(tx.approvalAddress, src.tokenMessenger)) return why("the burn approves another spender than the TokenMessengerV2", "vault_mismatch");
  if (tx.chainId !== undefined && tx.chainId !== src.chainId) return why(`the call is for chain ${tx.chainId}, not ${src.chainId}`, "policy_refused");
  let args: readonly unknown[];
  try {
    const d = decodeFunctionData({abi: TOKEN_MESSENGER_ABI, data: tx.data as Hex});
    if (d.functionName !== "depositForBurn") return why(`${d.functionName} is not depositForBurn`, "policy_refused");
    args = d.args;
  } catch {
    return why("the call is not depositForBurn", "policy_refused");
  }
  const [amount, domain, mintRecipient, burnToken, caller, maxFee, threshold] = args as [bigint, number, Hex, string, Hex, bigint, number];
  let amountIn: bigint, floor: bigint;
  try {
    amountIn = BigInt(params.amountIn);
    floor = BigInt(quote.minDestAmount);
    if (params.minAmountOut !== undefined && BigInt(params.minAmountOut) > floor) floor = BigInt(params.minAmountOut);
  } catch {
    return why("the request does not name amounts", "upstream_unavailable");
  }
  if (amount !== amountIn || BigInt(quote.sourceAmount) !== amountIn) return why(`the burn moves ${amount}, not the ${amountIn} input`, "policy_refused");
  if (domain !== dst.domain) return why(`the burn mints on domain ${domain}, not ${dst.name} (${dst.domain})`, "recipient_mismatch");
  // A dry quote without a recipient prices the placeholder the provider uses; it is never built (the engine re-quotes live).
  if (params.destAddress || params.dry === false) {
    if (!isAddress(params.destAddress)) return "the recipient is not an EVM address";
    if (mintRecipient.toLowerCase() !== pad(getAddress(params.destAddress), {size: 32}).toLowerCase()) return why(`the burn mints to ${mintRecipient}, not the recipient`, "recipient_mismatch");
  }
  if (!same(burnToken, src.usdc)) return why(`the burn spends ${burnToken}, not the source domain's USDC`, "policy_refused");
  if (caller !== zeroHash) return why("the burn names a destination caller", "policy_refused");
  if (threshold !== FINALITY_FAST && threshold !== FINALITY_STANDARD) return why(`finality threshold ${threshold} is neither Fast nor Standard`, "policy_refused");
  // The route the user sees is the burn's: a "fast" label on a Standard burn would be a 20-minute (or 32-hour) wait.
  const route = threshold === FINALITY_FAST ? "fast" : "standard";
  if ((quote.routeId !== undefined && quote.routeId !== route) || (params.routeId !== undefined && params.routeId !== route)) return why(`the burn is a ${route} transfer, not the '${params.routeId ?? quote.routeId}' route`, "policy_refused");
  if (maxFee >= amount || amount - maxFee < floor) return why(`the burn's maxFee ${maxFee} leaves less than the ${floor} minimum`, "price_check_failed");
  // The server appends its intent token (`<id>~<tag>`); the id before it is what the server's provider tracks and claims.
  if ((/^([\s\S]+)~[0-9a-f]{32}$/.exec(quote.intentId)?.[1] ?? quote.intentId) !== `cctp:${src.domain}:${dst.domain}:${threshold}`) return why("the intent id does not name this burn", "policy_refused");
  if (quote.providerData?.maxFee !== undefined && quote.providerData.maxFee !== maxFee.toString()) return why("the quoted maxFee is not the burn's", "policy_refused");
  return null;
}

/**
 * A claim against the swap it completes — the provider's `verifyClaim`, run by `claimSwap2` before anything is signed
 * (for a remote stub, the app's, through `cctpPins`): the reason it fails, or null. Routes touching Solana carry the
 * recipient and the amount in their intent id, and the claim must be exactly CCTP's receive of that burn (see
 * `verifySolanaClaim`); an EVM ↔ EVM claim passes here and keeps the engine's checks (target, no token movement).
 */
export function cctpVerifyClaim(ref: IntentRef, tx: UnsignedTx): string | null {
  return verifySolanaClaim(ref, tx);
}

/**
 * The TokenMessenger a CCTP burn calls and approves, and the MessageTransmitter its claim calls, per
 * chain, and {@link cctpVerifyQuote} — the app's pins for `remoteProvider({name: "cctp", baseUrl, ...cctpPins})`
 * (scan 2026-10-27 modules, F8/F16; claims since round 3, M24; the burn's arguments since scan 2026-10-30, F3).
 * `reasonOf` classifies each text the verifier returns (`Swap2RefusalReason`), so a remote stub's refusal carries it.
 * `verifyClaim` ({@link cctpVerifyClaim}) holds every claim of a Solana route to its burn.
 */
export const cctpPins: RemotePins & {claimTargets(chain: string): readonly string[]; verifyClaim(ref: IntentRef, tx: UnsignedTx): string | null} = Object.freeze({
  callTargets: (chain: string): readonly string[] => cctpMessengerFor(chain),
  spenders: (chain: string): readonly string[] => cctpMessengerFor(chain),
  claimTargets: cctpClaimTargets,
  verifyQuote: cctpVerifyQuote,
  verifyClaim: cctpVerifyClaim,
  reasonOf: notes.reasonOf,
});
function cctpMessengerFor(chain: string): readonly string[] {
  const d = Object.prototype.hasOwnProperty.call(CCTP_DOMAINS, chain) ? CCTP_DOMAINS[chain] : undefined;
  return d ? [d.tokenMessenger] : [];
}
