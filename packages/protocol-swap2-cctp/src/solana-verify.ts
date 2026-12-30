/**
 * The device-side checks of the Solana routes: a quote's burn against the app's own request ({@link verifySolanaQuote},
 * part of `cctpVerifyQuote`) and a claim against the swap it completes ({@link verifySolanaClaim}, `cctpVerifyClaim`).
 * Both are pure: they decode the transaction and compare every account and argument with what this package derives
 * itself; nothing is read from the network.
 */
import {decodeFunctionData, getAddress, isAddress, parseAbi, type Hex} from "viem";
import type {Swap2RefusalReason} from "@anywalletkit/protocol-swap2-core/errors";
import type {IntentRef, Quote, QuoteParams, UnsignedTx} from "@anywalletkit/protocol-swap2-core/types";
import {
  CCTP_SOLANA, FINALITY_FAST, FINALITY_STANDARD, SOLANA_MAINNET, cctpEndpoint, cctpEndpointByDomain, isSolanaEndpoint,
  type CctpDomain, type CctpEndpoint,
} from "./config.js";
import {
  ASSOCIATED_TOKEN_PROGRAM, BURN_COMPUTE_UNITS, CLAIM_COMPUTE_UNITS, COMPUTE_BUDGET_PROGRAM, DEPOSIT_FOR_BURN, DEPOSIT_FOR_BURN_DATA_LENGTH, MAX_COMPUTE_UNIT_PRICE, RECEIVE_FEE_ACCOUNT_INDEX,
  RECEIVE_MESSAGE, SYSTEM_PROGRAM, TOKEN_PROGRAM, associatedTokenAddress, bytesEqual, bytesOfHex, decodeSolanaTx, depositForBurnAccounts, evmBytes32, hexOf,
  isSolanaAddress, parseCctpMessage, pubkeyBytes, receiveMessageAccounts, validSignature, type CctpMessage, type DecodedSolanaTx,
} from "./solana.js";

/** A dry quote without a recipient prices these (the same Solana placeholder as the LI.FI provider). */
export const SOLANA_PLACEHOLDER = "HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk";
export const EVM_PLACEHOLDER = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045";

const MESSENGER_ABI = parseAbi([
  "function depositForBurn(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold)",
]);
const TRANSMITTER_ABI = parseAbi(["function receiveMessage(bytes message, bytes attestation) returns (bool)"]);
const ZERO32 = new Uint8Array(32);
const U64_MAX = (1n << 64n) - 1n;

export type Why = (text: string, reason: Swap2RefusalReason) => string;
const same = (a: string | undefined, b: string) => !!a && a.toLowerCase() === b.toLowerCase();

/** A route touching Solana: its intent id names the recipient and the burnt amount, so a claim can be held to them. */
export interface SolanaIntent {
  src: CctpEndpoint;
  dst: CctpEndpoint;
  threshold: number;
  /** The wallet on Solana (base58) for a transfer to Solana, the EVM address for one from Solana. */
  recipient: string;
  amount: bigint;
}

/** `cctp:<src>:<dst>:<threshold>:<recipient>:<amount>`; EVM ↔ EVM routes keep the four-part id. */
export function solanaIntentId(src: CctpEndpoint, dst: CctpEndpoint, threshold: number, recipient: string, amount: bigint): string {
  return `cctp:${src.domain}:${dst.domain}:${threshold}:${isSolanaEndpoint(dst) ? recipient : getAddress(recipient)}:${amount}`;
}

/** The Solana route an intent id names (a server's `~<tag>` suffix dropped), or null for any other id. */
export function parseSolanaIntent(intentId: string): SolanaIntent | null {
  const id = /^([\s\S]+)~[0-9a-f]{32}$/.exec(intentId)?.[1] ?? intentId;
  const parts = id.split(":");
  if (parts.length !== 6 || parts[0] !== "cctp") return null;
  const [, s, d, t, recipient, amount] = parts as [string, string, string, string, string, string];
  if (!/^\d{1,3}$/.test(s) || !/^\d{1,3}$/.test(d) || !/^[1-9]\d{0,19}$/.test(amount)) return null;
  const src = cctpEndpointByDomain(Number(s));
  const dst = cctpEndpointByDomain(Number(d));
  const threshold = Number(t);
  if (!src || !dst || src === dst || (!isSolanaEndpoint(src) && !isSolanaEndpoint(dst))) return null;
  if (threshold !== FINALITY_FAST && threshold !== FINALITY_STANDARD) return null;
  if (isSolanaEndpoint(dst) ? !isSolanaAddress(recipient) : !isAddress(recipient)) return null;
  const value = BigInt(amount);
  if (value > U64_MAX) return null;
  return {src, dst, threshold, recipient, amount: value};
}

/** The 32-byte form of a domain's USDC (an EVM address left-padded, or the Solana mint). */
export const usdcBytes32 = (d: CctpEndpoint): Uint8Array => (isSolanaEndpoint(d) ? pubkeyBytes(d.usdc) : evmBytes32(d.usdc));
/** The 32-byte TokenMessenger of a domain: the message's sender on its source, recipient on its destination. */
const messengerBytes32 = (d: CctpEndpoint): Uint8Array => (isSolanaEndpoint(d) ? pubkeyBytes(d.tokenMessengerMinter) : evmBytes32(d.tokenMessenger));
/** What a burn to `intent` names as `mintRecipient`: the recipient's USDC ATA on Solana, the padded address on EVM. */
export const mintRecipientOf = (intent: Pick<SolanaIntent, "dst" | "recipient">): Uint8Array =>
  isSolanaEndpoint(intent.dst) ? pubkeyBytes(associatedTokenAddress(intent.recipient)) : evmBytes32(intent.recipient);

/**
 * Why an attested message is not the burn `intent` names, or null: its domains, the TokenMessengers it travels between,
 * no destination caller, the route's finality, the source's native USDC, the recipient (the recipient's USDC ATA on
 * Solana), the amount, a fee within `maxFee` and no hook data.
 */
export function messageRefusal(m: CctpMessage | null, intent: SolanaIntent): string | null {
  if (!m) return "the attested message is not a burn message";
  if (m.sourceDomain !== intent.src.domain || m.destinationDomain !== intent.dst.domain) return `the attested message goes ${m.sourceDomain} → ${m.destinationDomain}, not ${intent.src.domain} → ${intent.dst.domain}`;
  if (!bytesEqual(m.sender, messengerBytes32(intent.src)) || !bytesEqual(m.recipient, messengerBytes32(intent.dst))) return "the attested message is not between the two TokenMessengers";
  if (!bytesEqual(m.destinationCaller, ZERO32)) return "the attested message names a destination caller";
  if (m.minFinalityThreshold !== intent.threshold) return `the attested message asks finality ${m.minFinalityThreshold}, not the route's ${intent.threshold}`;
  if (!bytesEqual(m.body.burnToken, usdcBytes32(intent.src))) return `the attested message burnt 0x${hexOf(m.body.burnToken)}, not the source USDC`;
  if (!bytesEqual(m.body.mintRecipient, mintRecipientOf(intent))) return `the attested message mints to 0x${hexOf(m.body.mintRecipient)}, not ${isSolanaEndpoint(intent.dst) ? `the USDC account of ${intent.recipient}` : intent.recipient}`;
  if (m.body.amount !== intent.amount) return `the attested message moves ${m.body.amount}, not ${intent.amount}`;
  if (m.body.feeExecuted > m.body.maxFee || m.body.maxFee >= m.body.amount) return "the attested message charges more than its maxFee";
  if (m.body.hookData.length !== 0) return "the attested message carries hook data";
  return null;
}

/** Compute-budget instructions a CCTP transaction may carry: a limit within the runtime's, a price within {@link MAX_COMPUTE_UNIT_PRICE}. */
function budgetRefusal(ix: DecodedSolanaTx["instructions"][number] | undefined, kind: "limit" | "price", maxUnits: number): string | null {
  if (!ix || ix.program !== COMPUTE_BUDGET_PROGRAM || ix.accounts.length !== 0) return `instruction is not the compute-unit ${kind}`;
  const v = new DataView(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength);
  if (kind === "limit") return ix.data.length === 5 && ix.data[0] === 2 && v.getUint32(1, true) <= maxUnits ? null : `the compute-unit limit is malformed or above the ${maxUnits} units the provider sets`;
  return ix.data.length === 9 && ix.data[0] === 3 && v.getBigUint64(1, true) <= MAX_COMPUTE_UNIT_PRICE ? null : `the compute-unit price is malformed or above ${MAX_COMPUTE_UNIT_PRICE} micro-lamports`;
}

/** The fields of `deposit_for_burn` data. */
function burnArgs(data: Uint8Array): {amount: bigint; domain: number; mintRecipient: Uint8Array; caller: Uint8Array; maxFee: bigint; threshold: number} | null {
  if (data.length !== DEPOSIT_FOR_BURN_DATA_LENGTH || hexOf(data.subarray(0, 8)) !== DEPOSIT_FOR_BURN) return null;
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {amount: v.getBigUint64(8, true), domain: v.getUint32(16, true), mintRecipient: data.slice(20, 52), caller: data.slice(52, 84), maxFee: v.getBigUint64(84, true), threshold: v.getUint32(92, true)};
}

/** `receive_message` data: the message and the attestation, nothing after them. */
export function receiveArgs(data: Uint8Array): {message: Uint8Array; attestation: Uint8Array} | null {
  if (data.length < 16 || hexOf(data.subarray(0, 8)) !== RECEIVE_MESSAGE) return null;
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const ml = v.getUint32(8, true);
  if (12 + ml + 4 > data.length) return null;
  const al = v.getUint32(12 + ml, true);
  if (16 + ml + al !== data.length) return null;
  return {message: data.slice(12, 12 + ml), attestation: data.slice(16 + ml)};
}

const sameList = (a: readonly string[], b: readonly string[], skip?: number) => a.length === b.length && a.every((x, i) => i === skip || x === b[i]);

/**
 * A quote of a route touching Solana, decoded against the request (`cctpVerifyQuote` hands these routes here):
 * EVM → Solana: `depositForBurn` on the source TokenMessengerV2 exactly as for EVM, with domain 5 and the recipient's USDC
 * ATA as `mintRecipient`. Solana → EVM: the transaction is the sender's alone (fee payer, burner, event-rent payer) plus
 * the fresh event account's valid signature, and nothing but the compute budget and `deposit_for_burn` with the
 * accounts this package derives — the sender's USDC ATA burns exactly the input, to the EVM recipient on the destination
 * domain, with no destination caller and a `maxFee` that leaves the minimum. Null when it passes.
 */
export function verifySolanaQuote(params: QuoteParams, quote: Quote, why: Why): string | null {
  const src = cctpEndpoint(params.sourceChain);
  const dst = cctpEndpoint(params.destChain);
  if (!src || !dst || src === dst || (!isSolanaEndpoint(src) && !isSolanaEndpoint(dst))) return why("not a CCTP route between two domains", "unsupported_pair");
  const srcToken = params.sourceToken.toUpperCase() === "USDC" || (isSolanaEndpoint(src) && params.sourceToken === src.usdc);
  const dstToken = params.destToken.toUpperCase() === "USDC" || (isSolanaEndpoint(dst) ? params.destToken === dst.usdc : same(params.destToken, dst.usdc));
  if (!srcToken || !dstToken) return why("not USDC to USDC", "unsupported_pair");
  let amountIn: bigint, floor: bigint;
  try {
    amountIn = BigInt(params.amountIn);
    floor = BigInt(quote.minDestAmount);
    if (params.minAmountOut !== undefined && BigInt(params.minAmountOut) > floor) floor = BigInt(params.minAmountOut);
  } catch {
    return why("the request does not name amounts", "upstream_unavailable");
  }
  if (BigInt(quote.sourceAmount) !== amountIn) return why(`the quote moves ${quote.sourceAmount}, not the ${amountIn} input`, "policy_refused");
  const live = !!params.destAddress || params.dry === false;
  const recipient = params.destAddress || (isSolanaEndpoint(dst) ? SOLANA_PLACEHOLDER : EVM_PLACEHOLDER);
  if (isSolanaEndpoint(dst) ? !isSolanaAddress(recipient) : !isAddress(recipient)) {
    return why(isSolanaEndpoint(dst) ? "the recipient is not a Solana address" : "the recipient is not an EVM address", "recipient_mismatch");
  }
  const checkRoute = (threshold: number, maxFee: bigint, amount: bigint): string | null => {
    if (threshold !== FINALITY_FAST && threshold !== FINALITY_STANDARD) return why(`finality threshold ${threshold} is neither Fast nor Standard`, "policy_refused");
    const route = threshold === FINALITY_FAST ? "fast" : "standard";
    if ((quote.routeId !== undefined && quote.routeId !== route) || (params.routeId !== undefined && params.routeId !== route)) return why(`the burn is a ${route} transfer, not the '${params.routeId ?? quote.routeId}' route`, "policy_refused");
    if (maxFee >= amount || amount - maxFee < floor) return why(`the burn's maxFee ${maxFee} leaves less than the ${floor} minimum`, "price_check_failed");
    const id = /^([\s\S]+)~[0-9a-f]{32}$/.exec(quote.intentId)?.[1] ?? quote.intentId;
    if (id !== solanaIntentId(src, dst, threshold, recipient, amount)) return why("the intent id does not name this burn", "policy_refused");
    if (quote.providerData?.maxFee !== undefined && quote.providerData.maxFee !== maxFee.toString()) return why("the quoted maxFee is not the burn's", "policy_refused");
    return null;
  };
  const tx = quote.txRequest;

  if (isSolanaEndpoint(dst)) {
    // EVM → Solana: the same burn as between EVM chains, to domain 5 and the recipient's USDC account.
    const s = src as CctpDomain;
    if (!tx?.data || !tx.to || tx.serializedTx !== undefined) return why("the quote carries no TokenMessenger call", "policy_refused");
    if (!same(tx.to, s.tokenMessenger)) return why(`the call targets ${tx.to}, not the TokenMessengerV2`, "vault_mismatch");
    if (BigInt(tx.value ?? "0") !== 0n) return why("a burn attaches no value", "policy_refused");
    if (!tx.approvalAddress || !same(tx.approvalAddress, s.tokenMessenger)) return why("the burn approves another spender than the TokenMessengerV2", "vault_mismatch");
    if (tx.chainId !== undefined && tx.chainId !== s.chainId) return why(`the call is for chain ${tx.chainId}, not ${s.chainId}`, "policy_refused");
    let args: readonly unknown[];
    try {
      const d = decodeFunctionData({abi: MESSENGER_ABI, data: tx.data as Hex});
      args = d.args;
    } catch {
      return why("the call is not depositForBurn", "policy_refused");
    }
    const [amount, domain, mintRecipient, burnToken, caller, maxFee, threshold] = args as [bigint, number, Hex, string, Hex, bigint, number];
    if (amount !== amountIn) return why(`the burn moves ${amount}, not the ${amountIn} input`, "policy_refused");
    if (domain !== dst.domain) return why(`the burn mints on domain ${domain}, not Solana (5)`, "recipient_mismatch");
    if (live && mintRecipient.toLowerCase() !== `0x${hexOf(pubkeyBytes(associatedTokenAddress(recipient)))}`) return why(`the burn mints to ${mintRecipient}, not the USDC account of ${recipient}`, "recipient_mismatch");
    if (!same(burnToken, s.usdc)) return why(`the burn spends ${burnToken}, not the source domain's USDC`, "policy_refused");
    if (BigInt(caller) !== 0n) return why("the burn names a destination caller", "policy_refused");
    return checkRoute(threshold, maxFee, amount);
  }

  // Solana → EVM. A dry quote carries no transaction, with or without the sender (it is never built: execution re-quotes live).
  if (!tx) return params.dry !== false ? checkRoute(quote.routeId === "standard" ? FINALITY_STANDARD : FINALITY_FAST, BigInt(quote.providerData?.maxFee ?? "0"), amountIn) : why("the live quote carries no Solana transaction", "policy_refused");
  if (!tx.serializedTx || tx.data !== undefined || tx.to || tx.approvalAddress !== undefined || BigInt(tx.value ?? "0") !== 0n) return why("the quote is not a serialized Solana burn", "policy_refused");
  const sender = params.sender;
  if (!isSolanaAddress(sender)) return why("the request names no Solana sender to bind the burn to", "policy_refused");
  let decoded: DecodedSolanaTx;
  try { decoded = decodeSolanaTx(tx.serializedTx); } catch (e) { return why(`the Solana transaction does not decode (${e instanceof Error ? e.message : String(e)})`, "policy_refused"); }
  if (decoded.lookupTables.length !== 0) return why("the burn uses a lookup table", "policy_refused");
  const [payer, event, ...more] = decoded.signers;
  if (!payer || !event || more.length !== 0) return why("the burn must be signed by the sender and its event account only", "policy_refused");
  if (payer.address !== sender) return why(`the burn is paid and signed by ${payer.address}, not the sender`, "policy_refused");
  if (payer.signature !== null) return why("the burn already carries a sender signature", "policy_refused");
  if (!event.signature || !validSignature(decoded.messageBytes, event.address, event.signature)) return why("the event account's signature is missing or invalid", "policy_refused");
  const [limit, price, burn, ...extra] = decoded.instructions;
  if (extra.length !== 0) return why("the burn carries instructions besides the compute budget and deposit_for_burn", "policy_refused");
  const budget = budgetRefusal(limit, "limit", BURN_COMPUTE_UNITS) ?? budgetRefusal(price, "price", 0);
  if (budget) return why(`the burn's ${budget}`, "policy_refused");
  if (!burn || burn.program !== CCTP_SOLANA.tokenMessengerMinter) return why("the burn does not call TokenMessengerMinterV2", "vault_mismatch");
  const a = burnArgs(burn.data);
  if (!a) return why("the call is not deposit_for_burn", "policy_refused");
  if (!sameList(burn.accounts, depositForBurnAccounts(sender, event.address, a.domain))) return why("deposit_for_burn names other accounts than the sender's (its USDC account, CCTP's PDAs)", "vault_mismatch");
  if (a.amount !== amountIn) return why(`the burn moves ${a.amount}, not the ${amountIn} input`, "policy_refused");
  if (a.domain !== dst.domain) return why(`the burn mints on domain ${a.domain}, not ${dst.name} (${dst.domain})`, "recipient_mismatch");
  if (live && !bytesEqual(a.mintRecipient, evmBytes32(recipient))) return why(`the burn mints to 0x${hexOf(a.mintRecipient)}, not the recipient`, "recipient_mismatch");
  if (!bytesEqual(a.caller, ZERO32)) return why("the burn names a destination caller", "policy_refused");
  return checkRoute(a.threshold, a.maxFee, a.amount);
}

/**
 * A claim of a route touching Solana, against the swap it completes (`ref.intentId` names the recipient and amount), or
 * null when it passes or the route is EVM ↔ EVM (those claims keep the engine's checks alone).
 *
 * On Solana: a transaction only the claiming account (`ref.claimer`) signs and pays, holding exactly the compute budget,
 * the idempotent creation of the recipient's USDC ATA and `receive_message` into TokenMessengerMinterV2 with the accounts
 * this package derives (the fee recipient's USDC account is pinned by the program itself), carrying a message that is
 * this burn ({@link messageRefusal}). On EVM: `receiveMessage` on the destination MessageTransmitterV2 with such a message.
 */
export function verifySolanaClaim(ref: IntentRef, tx: UnsignedTx): string | null {
  const intent = parseSolanaIntent(ref.intentId);
  // An EVM ↔ EVM route claims on its EVM destination, never on Solana; its EVM claim keeps the engine's checks alone.
  if (!intent) return typeof tx.chain === "string" && tx.chain.startsWith("solana:") ? "the claim of an EVM route is not on Solana" : null;
  if (!isSolanaEndpoint(intent.dst)) {
    const d = intent.dst;
    if (tx.chain !== d.caip2 || !same(tx.to, d.messageTransmitter) || !tx.data || tx.serializedTx !== undefined) return "the claim is not receiveMessage on the destination MessageTransmitterV2";
    let message: Hex;
    try {
      const call = decodeFunctionData({abi: TRANSMITTER_ABI, data: tx.data as Hex});
      message = call.args[0];
    } catch {
      return "the claim is not receiveMessage";
    }
    return messageRefusal(parseCctpMessage(bytesOfHex(message)), intent);
  }
  if (tx.chain !== SOLANA_MAINNET || !tx.serializedTx || tx.data !== undefined || tx.approvalAddress !== undefined || (tx.value !== undefined && tx.value !== "0")) return "the claim is not a serialized Solana transaction";
  const claimer = ref.claimer;
  if (!isSolanaAddress(claimer)) return "the claim names no claiming Solana account";
  let decoded: DecodedSolanaTx;
  try { decoded = decodeSolanaTx(tx.serializedTx); } catch (e) { return `the claim does not decode (${e instanceof Error ? e.message : String(e)})`; }
  if (decoded.signers.length !== 1 || decoded.signers[0]!.address !== claimer || decoded.signers[0]!.signature !== null) return "the claim must be signed and paid by the claiming account alone";
  const [limit, price, ata, receive, ...extra] = decoded.instructions;
  if (extra.length !== 0) return "the claim carries more than the compute budget, the USDC account creation and receive_message";
  const budget = budgetRefusal(limit, "limit", CLAIM_COMPUTE_UNITS) ?? budgetRefusal(price, "price", 0);
  if (budget) return `the claim's ${budget}`;
  const recipientAta = associatedTokenAddress(intent.recipient);
  if (!ata || ata.program !== ASSOCIATED_TOKEN_PROGRAM || ata.data.length !== 1 || ata.data[0] !== 1 ||
    !sameList(ata.accounts, [claimer, recipientAta, intent.recipient, CCTP_SOLANA.usdc, SYSTEM_PROGRAM, TOKEN_PROGRAM])) {
    return "the claim does not create exactly the recipient's USDC account (idempotent)";
  }
  if (!receive || receive.program !== CCTP_SOLANA.messageTransmitter) return "the claim does not call MessageTransmitterV2";
  const args = receiveArgs(receive.data);
  if (!args) return "the claim is not receive_message";
  const m = parseCctpMessage(args.message);
  const why = messageRefusal(m, intent);
  if (why) return why;
  const expected = receiveMessageAccounts({payer: claimer, sourceDomain: intent.src.domain, burnToken: usdcBytes32(intent.src), nonce: m!.nonce, recipientTokenAccount: recipientAta, feeRecipientTokenAccount: ""});
  if (!sameList(receive.accounts, expected, RECEIVE_FEE_ACCOUNT_INDEX)) return "receive_message names other accounts than the recipient's USDC account and CCTP's PDAs";
  const fee = receive.accounts[RECEIVE_FEE_ACCOUNT_INDEX]!;
  if (fee === claimer || fee === recipientAta || fee === intent.recipient) return "receive_message pays Circle's fee to the claimer or the recipient";
  return null;
}
