// CCTP V2 between EVM and Solana over a fake Circle API and fake EVM / Solana RPCs: quotes both ways (Fast and Standard,
// the Fast allowance, the per-burn limit), the recipient checks, the burn from Solana, and both lifecycles
// pending → action-required → completed with their claims (on Solana through the engine's claimSwap2).
import {describe, expect, it} from "vitest";
import {decodeFunctionData, encodeFunctionData, type Hex} from "viem";
import {SingleProviderSwap2} from "@anywalletkit/protocol-swap2-core/swap2/single";
import type {CrossChainProvider, Quote, QuoteParams, UnsignedTx} from "@anywalletkit/protocol-swap2-core/types";
import type {SerializedExecutionExpectation} from "@anywalletkit/protocol-swap2-core";
import {CCTP_SOLANA, CCTP_DOMAINS} from "../src/config.js";
import {cctpClaimTargets, cctpProvider, cctpVerifyClaim, cctpVerifyQuote} from "../src/provider.js";
import {CctpSwap2Protocol} from "../src/protocol.js";
import {
  ASSOCIATED_TOKEN_PROGRAM, COMPUTE_BUDGET_PROGRAM, SYSTEM_PROGRAM, TOKEN_PROGRAM, associatedTokenAddress, compile, createAtaIdempotent, decodeSolanaTx,
  depositForBurn, eventKeypair, evmBytes32, hexOf, pubkeyBytes, receiveMessage, setComputeUnitLimit, setComputeUnitPrice, signWith,
  validSignature, wireOf, bytesOfHex, DEPOSIT_FOR_BURN, RECEIVE_MESSAGE, RECLAIM_EVENT_ACCOUNT,
} from "../src/solana.js";
import {getBase58Decoder} from "@solana/kit";
import {describeCctpActivity} from "../src/activity.js";
import {parseSolanaIntent} from "../src/solana-verify.js";
import {MESSENGER_ABI, TRANSMITTER_ABI} from "./fixtures.js";
import {
  BASE_USDC, BLOCKHASH, EVM_RECIPIENT, NONCE, SOLANA_RPC, SOL_RECIPIENT, SOL_WALLET, baseToSolanaMessage, iris, makeSolana, solanaToBaseMessage, solanaWorld, usdcAccountOf, usedNonce,
  type Acc,
} from "./solana-fixtures.js";

const TO_SOL: QuoteParams = {sourceChain: "eip155:8453", sourceToken: "USDC", destChain: "solana:mainnet", destToken: CCTP_SOLANA.usdc, amountIn: "10000000", destAddress: SOL_RECIPIENT, dry: true};
const FROM_SOL: QuoteParams = {sourceChain: "solana:mainnet", sourceToken: "USDC", destChain: "eip155:8453", destToken: BASE_USDC, amountIn: "10000000", destAddress: EVM_RECIPIENT, dry: true};
const SRC_TX = `0x${"ab".repeat(32)}`;
const SOL_SIG = "5".repeat(87);
const ATTACKER_SOL = "Fg6PaFpoGXkYsidMpWTK6W2BeZ7FEfcYkg476zPFsLnS";
const quote = async (p: CrossChainProvider, params: QuoteParams) => {
  const reasons: Array<{text: string; reason?: string}> = [];
  const q = await p.getQuote({...params, onRefusal: (text, info) => reasons.push({text, ...(info?.reason ? {reason: info.reason} : {})})});
  return {q, reasons};
};
const intentToSol = (threshold = 1000, amount = 10_000_000n, owner = SOL_RECIPIENT) => `cctp:6:5:${threshold}:${owner}:${amount}`;
const intentFromSol = (threshold = 2000, amount = 10_000_000n) => `cctp:5:6:${threshold}:${EVM_RECIPIENT}:${amount}`;

describe("routes and pins", () => {
  it("Solana routes need a Solana RPC; with one, USDC ↔ USDC between Solana and an EVM domain", () => {
    const off = cctpProvider({});
    expect(off.supportsChain?.("solana:mainnet")).toBe(false);
    expect(off.supportsRoute({chain: "eip155:8453", token: "USDC"}, {chain: "solana:mainnet", token: CCTP_SOLANA.usdc})).toBe(false);
    const {p} = makeSolana();
    expect(p.supportsChain?.("solana:mainnet")).toBe(true);
    expect(p.supportsChainPair?.("solana:mainnet", "eip155:8453")).toBe(true);
    expect(p.supportsRoute({chain: "eip155:8453", token: "USDC"}, {chain: "solana:mainnet", token: CCTP_SOLANA.usdc})).toBe(true);
    expect(p.supportsRoute({chain: "eip155:8453", token: "USDC"}, {chain: "solana:mainnet", token: "USDC"})).toBe(true);
    expect(p.supportsRoute({chain: "solana:mainnet", token: "USDC"}, {chain: "eip155:42161", token: CCTP_DOMAINS["eip155:42161"]!.usdc})).toBe(true);
    expect(p.supportsRoute({chain: "solana:mainnet", token: CCTP_SOLANA.usdc}, {chain: "eip155:8453", token: "USDC"})).toBe(true);
    expect(p.supportsRoute({chain: "eip155:8453", token: "USDC"}, {chain: "solana:mainnet", token: "So11111111111111111111111111111111111111112"})).toBe(false);
    expect(p.supportsRoute({chain: "solana:mainnet", token: "USDT"}, {chain: "eip155:8453", token: BASE_USDC})).toBe(false);
    expect(p.supportsRoute({chain: "solana:mainnet", token: "USDC"}, {chain: "solana:mainnet", token: "USDC"})).toBe(false);
    expect(p.supportsRoute({chain: "solana:devnet", token: "USDC"}, {chain: "eip155:8453", token: "USDC"})).toBe(false);
    expect(() => cctpProvider({rpcUrls: {"solana:mainnet": "wss://x"}})).toThrow(/http/);
  });

  it("a Solana claim may involve exactly CCTP's two programs, the ATA program, System and Compute Budget", () => {
    expect(cctpClaimTargets("solana:mainnet")).toEqual([CCTP_SOLANA.messageTransmitter, CCTP_SOLANA.tokenMessengerMinter, ASSOCIATED_TOKEN_PROGRAM, SYSTEM_PROGRAM, COMPUTE_BUDGET_PROGRAM]);
    expect(cctpClaimTargets("eip155:8453")).toEqual([CCTP_DOMAINS["eip155:8453"]!.messageTransmitter]);
  });

  it("without a Solana RPC a quote is refused with the reason", async () => {
    const {q, reasons} = await quote(cctpProvider({apiUrl: "https://iris.test"}), TO_SOL);
    expect(q).toBeNull();
    expect(reasons[0]).toEqual({text: "Solana routes need a Solana RPC (rpcUrls['solana:mainnet'])", reason: "unsupported_pair"});
  });
});

describe("EVM → Solana quotes", () => {
  it("Fast and Standard: depositForBurn to domain 5, minting to the recipient's USDC ATA, no destination caller", async () => {
    const {p} = makeSolana();
    const qs = await p.getQuotes!(TO_SOL);
    expect(qs.map((q) => q.routeId)).toEqual(["fast", "standard"]);
    for (const q of qs) {
      const {args} = decodeFunctionData({abi: MESSENGER_ABI, data: q.txRequest!.data as Hex});
      const threshold = q.routeId === "fast" ? 1000 : 2000;
      expect(args[0]).toBe(10_000_000n);
      expect(args[1]).toBe(5);
      expect(args[2]).toBe(`0x${hexOf(pubkeyBytes(associatedTokenAddress(SOL_RECIPIENT)))}`);
      expect(args[3]).toBe(BASE_USDC);
      expect(BigInt(args[4] as Hex)).toBe(0n);
      expect(args[6]).toBe(threshold);
      expect(q.txRequest).toMatchObject({to: CCTP_DOMAINS["eip155:8453"]!.tokenMessenger, approvalAddress: CCTP_DOMAINS["eip155:8453"]!.tokenMessenger, value: "0", chainId: 8453});
      expect(q.intentId).toBe(intentToSol(threshold));
      expect(q.providerData).toMatchObject({destinationDomain: "5", mintRecipient: associatedTokenAddress(SOL_RECIPIENT), recipient: SOL_RECIPIENT, claimChain: "solana:mainnet", claimRequired: "1"});
      // The claim's SOL: at most the used-nonce and USDC-account rent (2 992 800), not deducted from the USDC.
      expect(q.fees!.find((f) => f.token === "SOL")).toMatchObject({type: "other", amount: "2992800", included: false});
      expect(cctpVerifyQuote(TO_SOL, q)).toBeNull();
    }
    expect(qs[0]!.destAmount).toBe("9998570"); // 1.3 bps + 10 % buffer
    expect(qs[0]!.etaSeconds).toBe(45);
    expect(qs[1]!.etaSeconds).toBe(1180);
  });

  it("a dry quote without a recipient prices the Solana placeholder; a live one without a recipient is refused", async () => {
    const {p} = makeSolana();
    const dry = (await quote(p, {...TO_SOL, destAddress: ""})).q!;
    expect(dry.intentId).toBe(intentToSol(1000, 10_000_000n, SOL_WALLET));
    expect(cctpVerifyQuote({...TO_SOL, destAddress: ""}, dry)).toBeNull();
    const live = await quote(p, {...TO_SOL, destAddress: "", dry: false});
    expect(live.q).toBeNull();
    expect(live.reasons[0]).toMatchObject({text: "a live quote needs a recipient", reason: "policy_refused"});
  });

  it("refuses a recipient that is not a Solana address, a token account, a program's account or a program", async () => {
    for (const destAddress of [EVM_RECIPIENT, "not-base58", "1".repeat(31)]) {
      const r = await quote(makeSolana().p, {...TO_SOL, destAddress});
      expect(r.q, destAddress).toBeNull();
      expect(r.reasons[0]).toMatchObject({text: "destination must be a Solana address (a base58 wallet address)", reason: "policy_refused"});
    }
    const accounts = (a: Acc) => ({accounts: {[SOL_RECIPIENT]: a}});
    const token = await quote(makeSolana({}, accounts({owner: TOKEN_PROGRAM, lamports: 2_039_280n, data: new Uint8Array(165)})).p, TO_SOL);
    expect(token.q).toBeNull();
    expect(token.reasons[0]!.text).toMatch(/is a token account, not a wallet/);
    expect(token.reasons[0]!.reason).toBe("recipient_mismatch");
    const owned = await quote(makeSolana({}, accounts({owner: CCTP_SOLANA.messageTransmitter, lamports: 1n, data: new Uint8Array(9)})).p, TO_SOL);
    expect(owned.reasons[0]!.text).toMatch(/is an account of program CCTPV2Sm/);
    const program = await quote(makeSolana({}, accounts({owner: "BPFLoaderUpgradeab1e11111111111111111111111", lamports: 1n, data: new Uint8Array(36), executable: true})).p, TO_SOL);
    expect(program.reasons[0]!.text).toMatch(/is a program/);
    // A wallet that exists (System-owned) and one that never held SOL both pass.
    expect((await quote(makeSolana({}, accounts({owner: SYSTEM_PROGRAM, lamports: 5n, data: new Uint8Array()})).p, TO_SOL)).q).not.toBeNull();
    expect((await quote(makeSolana().p, TO_SOL)).q).not.toBeNull();
  });

  it("Fast above Circle's allowance: a picked Fast route is refused, auto takes Standard", async () => {
    const big = {...TO_SOL, amountIn: "6000000000000"}; // 6 000 000 USDC
    const fast = await quote(makeSolana({allowance: 5_000_000}).p, {...big, routeId: "fast"});
    expect(fast.q).toBeNull();
    expect(fast.reasons[0]).toEqual({text: "Fast Transfer allowance is exhausted", reason: "insufficient_liquidity"});
    const auto = (await quote(makeSolana({allowance: 5_000_000}).p, big)).q!;
    expect(auto.routeId).toBe("standard");
    expect(auto.destAmount).toBe("6000000000000");
    expect((await makeSolana({allowance: 5_000_000}).p.getQuotes!(big)).map((q) => q.routeId)).toEqual(["standard"]);
  });

  it("swap2 from a Base account: approve + depositForBurn to domain 5 for the recipient's USDC account, an id naming the recipient", async () => {
    const {fetchImpl} = makeSolana();
    const sent: Array<{to: string; data?: string}> = [];
    const account = {
      getAddress: async () => "0x4444444444444444444444444444444444444444", getChainId: async () => 8453, getAllowance: async () => 0n, waitForTransaction: async () => {},
      sendTransaction: async (tx: {to: string; data?: string}) => { sent.push(tx); return {hash: `0x${String(sent.length).padStart(64, "0")}`}; },
    };
    const swap2 = new CctpSwap2Protocol(account, {fromChain: "eip155:8453", apiUrl: "https://iris.test", fetchImpl, rpcUrls: {"eip155:8453": "http://rpc.base", "solana:mainnet": "http://rpc.solana"}});
    const res = await swap2.swap2({fromToken: "USDC", toToken: "USDC", toChain: "solana:mainnet", recipient: SOL_RECIPIENT, fromTokenAmount: 10_000_000n, minAmountOut: 9_998_570n} as never);
    expect(res.id).toContain(encodeURIComponent(intentToSol()));
    expect(sent.map((t) => t.to.toLowerCase())).toEqual([BASE_USDC.toLowerCase(), CCTP_DOMAINS["eip155:8453"]!.tokenMessenger.toLowerCase()]);
    const {args} = decodeFunctionData({abi: MESSENGER_ABI, data: sent[1]!.data as Hex});
    expect([args[1], args[2]]).toEqual([5, `0x${hexOf(pubkeyBytes(associatedTokenAddress(SOL_RECIPIENT)))}`]);
    expect(await swap2.getSwap2Status(res.id)).toMatchObject({status: "pending"});
  });

  it("cctpVerifyQuote refuses a burn to another USDC account, to the wallet itself, or a tampered intent", async () => {
    const q = (await quote(makeSolana().p, TO_SOL)).q!;
    const swap = (mintRecipient: Hex) => {
      const d = decodeFunctionData({abi: MESSENGER_ABI, data: q.txRequest!.data as Hex});
      const args = [...(d.args as readonly unknown[])]; args[2] = mintRecipient;
      return {...q, txRequest: {...q.txRequest!, data: encodeFunctionData({abi: MESSENGER_ABI, functionName: "depositForBurn", args: args as never})}};
    };
    expect(cctpVerifyQuote(TO_SOL, swap(`0x${hexOf(pubkeyBytes(associatedTokenAddress(ATTACKER_SOL)))}`))).toMatch(/not the USDC account of/);
    expect(cctpVerifyQuote(TO_SOL, swap(`0x${hexOf(pubkeyBytes(SOL_RECIPIENT))}`))).toMatch(/not the USDC account of/);
    expect(cctpVerifyQuote(TO_SOL, {...q, intentId: intentToSol(1000, 10_000_000n, ATTACKER_SOL)})).toMatch(/intent id/);
    expect(cctpVerifyQuote({...TO_SOL, destAddress: ATTACKER_SOL}, q)).toMatch(/intent id|USDC account/);
    expect(cctpVerifyQuote({...TO_SOL, destAddress: EVM_RECIPIENT}, q)).toMatch(/not a Solana address/);
  });
});

describe("Solana → EVM quotes", () => {
  it("dry: no transaction, the intent names the recipient and amount, the event-account rent is listed", async () => {
    const {p} = makeSolana({fees: [{finalityThreshold: 1000, minimumFee: 1}, {finalityThreshold: 2000, minimumFee: 0}]}); // Circle's 5 → 6, 2026-12-19
    const qs = await p.getQuotes!(FROM_SOL);
    expect(qs.map((q) => q.routeId)).toEqual(["fast", "standard"]);
    for (const q of qs) {
      expect(q.txRequest).toBeUndefined();
      expect(q.intentId).toBe(intentFromSol(q.routeId === "fast" ? 1000 : 2000));
      expect(q.fees!.find((f) => f.token === "SOL")).toMatchObject({type: "other", amount: "3869760", included: false});
      expect(cctpVerifyQuote(FROM_SOL, q)).toBeNull();
    }
    expect(qs[0]!.etaSeconds).toBe(41); // Fast from Solana: ~0.5 s attestation + the claim
    expect(qs[1]!.etaSeconds).toBe(57); // Standard from Solana: ~17 s + the claim
    expect(qs[0]!.destAmount).toBe("9998900"); // 1 bps + 10 %
    expect(qs[1]!.destAmount).toBe("10000000");
  });

  it("live: deposit_for_burn signed by a fresh event account, paid by the sender; it passes cctpVerifyQuote", async () => {
    const {p} = makeSolana();
    const params = {...FROM_SOL, dry: false, sender: SOL_WALLET, routeId: "standard"};
    const q = (await quote(p, params)).q!;
    expect(q.validUntilMs - Date.now()).toBeLessThanOrEqual(45_000);
    const d = decodeSolanaTx(q.txRequest!.serializedTx!);
    expect(d.signers.map((s) => s.address)).toEqual([SOL_WALLET, q.providerData!.eventAccount]);
    expect(d.signers[0]!.signature).toBeNull();
    expect(validSignature(d.messageBytes, d.signers[1]!.address, d.signers[1]!.signature!)).toBe(true);
    expect(d.instructions.map((ix) => ix.program)).toEqual([COMPUTE_BUDGET_PROGRAM, COMPUTE_BUDGET_PROGRAM, CCTP_SOLANA.tokenMessengerMinter]);
    expect(d.instructions[2]!.accounts[3]).toBe(associatedTokenAddress(SOL_WALLET));
    expect(q.providerData).toMatchObject({burnTokenAccount: associatedTokenAddress(SOL_WALLET), mintRecipient: EVM_RECIPIENT, claimChain: "eip155:8453"});
    expect(cctpVerifyQuote(params, q)).toBeNull();
    expect(await p.buildDeposit(q)).toEqual({chain: "solana:mainnet", to: "", value: "0", serializedTx: q.txRequest!.serializedTx});
    await expect(p.preflightDeposit!(q, await p.buildDeposit(q))).resolves.toBeUndefined();
    // Every burn has its own event account.
    const again = (await quote(p, params)).q!;
    expect(again.providerData!.eventAccount).not.toBe(q.providerData!.eventAccount);
  });

  it("cctpVerifyQuote refuses a burn to another recipient, from another sender, or without the event signature", async () => {
    const {p} = makeSolana();
    const params = {...FROM_SOL, dry: false, sender: SOL_WALLET, routeId: "standard"};
    const q = (await quote(p, params)).q!;
    const forged = (o: {mintRecipient?: string; owner?: string; sign?: boolean; extra?: boolean; units?: number}) => {
      const ev = eventKeypair();
      const ixs = [setComputeUnitLimit(o.units ?? 120_000), setComputeUnitPrice(100_000n), depositForBurn({owner: o.owner ?? SOL_WALLET, eventAccount: ev.address, amount: 10_000_000n, destinationDomain: 6, mintRecipient: evmBytes32(o.mintRecipient ?? EVM_RECIPIENT), maxFee: 0n, minFinalityThreshold: 2000})];
      if (o.extra) ixs.push(createAtaIdempotent(o.owner ?? SOL_WALLET, ATTACKER_SOL));
      const tx = compile(o.owner ?? SOL_WALLET, {blockhash: BLOCKHASH, lastValidBlockHeight: 1n}, ixs);
      return {...q, txRequest: {serializedTx: wireOf(o.sign === false ? tx : signWith(tx, ev)), value: "0"}};
    };
    expect(cctpVerifyQuote(params, forged({}))).toBeNull();
    expect(cctpVerifyQuote(params, forged({mintRecipient: `0x${"99".repeat(20)}`}))).toMatch(/not the recipient/);
    expect(cctpVerifyQuote(params, forged({owner: ATTACKER_SOL}))).toMatch(/not the sender/);
    expect(cctpVerifyQuote(params, forged({sign: false}))).toMatch(/event account's signature/);
    expect(cctpVerifyQuote(params, forged({extra: true}))).toMatch(/besides the compute budget/);
    // A backend cannot raise the compute budget the user pays for above what the provider sets (review 2026-12-21).
    expect(cctpVerifyQuote(params, forged({units: 120_001}))).toMatch(/compute-unit limit is malformed or above the 120000 units/);
    const {sender: _s, ...noSenderParams} = params;
    expect(cctpVerifyQuote(noSenderParams, q)).toMatch(/no Solana sender/);
  });

  it("a dry quote from Solana passes the app's check with or without the sender; a live one needs its transaction (review 2026-12-21)", async () => {
    const {p} = makeSolana();
    const {dry: _dry, ...unset} = FROM_SOL;
    for (const params of [FROM_SOL, {...FROM_SOL, sender: SOL_WALLET}, {...unset, sender: SOL_WALLET}]) {
      const q = (await quote(p, params)).q!;
      expect(q.txRequest).toBeUndefined();
      expect(cctpVerifyQuote(params, q)).toBeNull();
    }
    const dryQuote = (await quote(p, FROM_SOL)).q!;
    expect(cctpVerifyQuote({...FROM_SOL, dry: false, sender: SOL_WALLET}, dryQuote)).toMatch(/carries no Solana transaction/);
  });

  it("aborting a quote aborts its Solana reads (review 2026-12-21)", async () => {
    const w = solanaWorld();
    const ctrl = new AbortController();
    const signals: AbortSignal[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input) === SOLANA_RPC && init?.signal) { signals.push(init.signal); ctrl.abort(); }
      return w.fetchImpl(input as never, init);
    }) as typeof fetch;
    const p = cctpProvider({apiUrl: "https://iris.test", fetchImpl, rpcUrls: {"eip155:8453": "http://rpc.base", "solana:mainnet": SOLANA_RPC}});
    await p.getQuote({...FROM_SOL, dry: false, sender: SOL_WALLET}, ctrl.signal).catch(() => null);
    expect(signals.length).toBeGreaterThan(0);
    expect(signals.every((sg) => sg.aborted)).toBe(true);
  });

  it("a live burn needs the sender; the per-burn limit, a pause and the on-chain minimum fee are read from Solana", async () => {
    const noSender = await quote(makeSolana().p, {...FROM_SOL, dry: false});
    expect(noSender.reasons[0]).toMatchObject({text: "a live burn from Solana needs the signing account (QuoteParams.sender)", reason: "policy_refused"});
    const {cctpAccounts} = await import("./solana-fixtures.js");
    const over = await quote(makeSolana({}, {accounts: cctpAccounts({burnLimit: 9_000_000n})}).p, FROM_SOL);
    expect(over.q).toBeNull();
    expect(over.reasons[0]).toMatchObject({reason: "amount_too_large"});
    expect(over.reasons[0]!.text).toMatch(/limit of 9000000 base units/);
    const paused = await quote(makeSolana({}, {accounts: cctpAccounts({minterPaused: true})}).p, FROM_SOL);
    expect(paused.reasons[0]).toMatchObject({text: "CCTP is paused on Solana", reason: "chain_halted"});
    // Circle publishes 0 for Standard; an on-chain min_fee of 1 bps (1000 / 10 000 000) raises maxFee to it.
    const minFee = (await quote(makeSolana({}, {accounts: cctpAccounts({minFee: 1000})}).p, {...FROM_SOL, routeId: "standard"})).q!;
    expect(minFee.providerData!.maxFee).toBe("1000");
    expect(minFee.destAmount).toBe("9999000");
    // At 10 000 000 USDC exactly the limit holds.
    expect((await quote(makeSolana({allowance: 100_000_000}).p, {...FROM_SOL, amountIn: "10000000000000"})).q).not.toBeNull();
  });

  it("preflight refuses a burn whose on-chain state moved (pause, limit, minimum fee) and a Fast fee above maxFee", async () => {
    const {cctpAccounts} = await import("./solana-fixtures.js");
    const params = {...FROM_SOL, dry: false, sender: SOL_WALLET};
    const q = (await quote(makeSolana().p, params)).q!;
    const tx: UnsignedTx = {chain: "solana:mainnet", to: "", value: "0", serializedTx: q.txRequest!.serializedTx!};
    await expect(makeSolana({}, {accounts: cctpAccounts({paused: true})}).p.preflightDeposit!(q, tx)).rejects.toMatchObject({reason: "chain_halted"});
    await expect(makeSolana({}, {accounts: cctpAccounts({minFee: 100_000})}).p.preflightDeposit!(q, tx)).rejects.toMatchObject({reason: "quote_expired"});
    await expect(makeSolana({fees: [{finalityThreshold: 1000, minimumFee: 5}, {finalityThreshold: 2000, minimumFee: 0}]}).p.preflightDeposit!(q, tx)).rejects.toMatchObject({reason: "quote_expired"});
  });
});

/** A Solana destination account for the engine's claimSwap2. */
function solanaAccount(address: string) {
  const seen: Array<{tx: string; expect: SerializedExecutionExpectation}> = [];
  return {
    seen,
    account: {
      chain: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
      getAddress: async () => address,
      sendTransaction: async () => { throw new Error("a Solana claim is serialized"); },
      sendSerializedTransaction: async (tx: string, expect: SerializedExecutionExpectation) => { seen.push({tx, expect}); return {hash: SOL_SIG}; },
      waitForTransaction: async () => {},
    },
  };
}
class Engine extends SingleProviderSwap2 {
  constructor(readonly provider: CrossChainProvider) { super(undefined, {fromChain: "eip155:8453", skipAccountChainCheck: true}); }
  protected override chainSupported(): boolean { return true; }
}

describe("Base → Solana: pending → action-required → claim on Solana → completed", () => {
  const ref = {intentId: intentToSol(), sourceTxHash: SRC_TX};

  it("tracks the burn, offers the claim, and completes once the used-nonce account exists", async () => {
    expect(await makeSolana().p.trackIntent({intentId: intentToSol()})).toEqual({state: "pending", claim: {chain: "solana:mainnet", ready: false}});
    expect(await makeSolana().p.trackIntent(ref)).toMatchObject({state: "pending", depositReceived: false});
    expect(await makeSolana({message: iris(baseToSolanaMessage(), {status: "pending_confirmations", attestation: null})}).p.trackIntent(ref)).toMatchObject({state: "pending", depositReceived: true});
    expect(await makeSolana({message: iris(baseToSolanaMessage())}).p.trackIntent(ref)).toEqual({state: "action-required", depositReceived: true, claim: {chain: "solana:mainnet", ready: true}});
    expect(await makeSolana({message: iris(baseToSolanaMessage())}, {accounts: usedNonce()}).p.trackIntent(ref)).toMatchObject({state: "completed"});
    // A claim the account saw succeed, the destination read lagging: pending, never a second claim.
    expect(await makeSolana({message: iris(baseToSolanaMessage())}).p.trackIntent({...ref, destTxHash: SOL_SIG, destTxConfirmed: true})).toMatchObject({state: "pending", destTxHash: SOL_SIG});
  });

  it("a sent claim the account did not see confirmed is not offered again while it may land (review 2026-12-21)", async () => {
    const sent = {...ref, destTxHash: SOL_SIG};
    const pending = {state: "pending", depositReceived: true, destTxHash: SOL_SIG, claim: {chain: "solana:mainnet", ready: false}};
    const ready = {state: "action-required", depositReceived: true, claim: {chain: "solana:mainnet", ready: true}};
    // Built here (lives until block height 1000), its signature unknown yet: in flight.
    const fresh = makeSolana({message: iris(baseToSolanaMessage())}, {simulate: {credit: 9_998_700n}});
    await fresh.p.buildClaim!({...ref, claimer: SOL_WALLET});
    expect(await fresh.p.trackIntent(sent)).toEqual(pending);
    // Its blockhash expired, still unknown: dropped, offered again.
    const expired = makeSolana({message: iris(baseToSolanaMessage())}, {simulate: {credit: 9_998_700n}, blockHeight: 1001});
    await expired.p.buildClaim!({...ref, claimer: SOL_WALLET});
    expect(await expired.p.trackIntent(sent)).toEqual(ready);
    // Landed, the nonce read behind: pending. Failed on chain: offered again.
    expect(await makeSolana({message: iris(baseToSolanaMessage())}, {signature: {err: null}}).p.trackIntent(sent)).toEqual(pending);
    expect(await makeSolana({message: iris(baseToSolanaMessage())}, {signature: {err: {InstructionError: [3, {Custom: 0}]}}}).p.trackIntent(sent)).toEqual(ready);
    // The signature status unreadable: a sent claim is not a failed one.
    expect(await makeSolana({message: iris(baseToSolanaMessage())}, {signature: "down"}).p.trackIntent(sent)).toEqual(pending);
    // Built by another process (no known life) and unknown: offered again (a second claim mints nothing twice).
    expect(await makeSolana({message: iris(baseToSolanaMessage())}).p.trackIntent(sent)).toEqual(ready);
    // The mint visible: completed whatever the signature says.
    expect(await makeSolana({message: iris(baseToSolanaMessage())}, {accounts: usedNonce(), signature: {err: {InstructionError: [3, {Custom: 0}]}}}).p.trackIntent(sent)).toMatchObject({state: "completed"});
  });

  it("buildClaim: compute budget, the recipient's USDC ATA (idempotent), receive_message — paid by the claimer, proven by simulation", async () => {
    const {p, solCalls} = makeSolana({message: iris(baseToSolanaMessage())}, {simulate: {credit: 9_998_700n}});
    await expect(p.buildClaim!(ref)).rejects.toMatchObject({reason: "policy_refused"}); // no claimer
    const claim = (await p.buildClaim!({...ref, claimer: SOL_WALLET}))!;
    expect(claim).toMatchObject({chain: "solana:mainnet", to: CCTP_SOLANA.messageTransmitter, value: "0"});
    const d = decodeSolanaTx(claim.serializedTx!);
    expect(d.signers).toEqual([{address: SOL_WALLET, signature: null}]);
    expect(d.instructions.map((ix) => ix.program)).toEqual([COMPUTE_BUDGET_PROGRAM, COMPUTE_BUDGET_PROGRAM, ASSOCIATED_TOKEN_PROGRAM, CCTP_SOLANA.messageTransmitter]);
    expect(d.instructions[2]!.accounts.slice(0, 3)).toEqual([SOL_WALLET, associatedTokenAddress(SOL_RECIPIENT), SOL_RECIPIENT]);
    expect(d.instructions[3]!.accounts[15]).toBe(associatedTokenAddress(SOL_RECIPIENT));
    expect(d.instructions[3]!.accounts[14]).toBe("6zNSMmZGMhNyqZMHkx2L63DLuqh5qoqBhaQJPJD7Fvt3");
    expect(cctpVerifyClaim({...ref, claimer: SOL_WALLET}, claim)).toBeNull();
    expect(solCalls.some((c) => c.method === "simulateTransaction")).toBe(true);
  });

  it("the simulation must credit the recipient's USDC account; a message received already (or meanwhile) is no claim, and says so", async () => {
    const short = makeSolana({message: iris(baseToSolanaMessage())}, {simulate: {credit: 9_998_699n}});
    await expect(short.p.buildClaim!({...ref, claimer: SOL_WALLET})).rejects.toMatchObject({reason: "simulation_failed"});
    const failing = makeSolana({message: iris(baseToSolanaMessage())}, {simulate: {err: {InstructionError: [3, {Custom: 6000}]}, logs: ["Program log: AnchorError … InvalidAttestation"]}});
    await expect(failing.p.buildClaim!({...ref, claimer: SOL_WALLET})).rejects.toMatchObject({reason: "simulation_failed"});
    const raced = makeSolana({message: iris(baseToSolanaMessage())}, {simulate: {err: {InstructionError: [3, {Custom: 0}]}, logs: ["Allocate: account Address { … } already in use"]}});
    await expect(raced.p.buildClaim!({...ref, claimer: SOL_WALLET})).rejects.toThrow(/already received on Solana/);
    await expect(makeSolana({message: iris(baseToSolanaMessage())}, {accounts: usedNonce()}).p.buildClaim!({...ref, claimer: SOL_WALLET})).rejects.toThrow(/already received on Solana/);
    // Through the engine: not "attestation pending", but the transfer's real state.
    const received = makeSolana({message: iris(baseToSolanaMessage())}, {accounts: usedNonce()});
    const sol = solanaAccount(SOL_WALLET);
    await expect(new Engine(received.p).claimSwap2(`awk1.cctp.${encodeURIComponent(intentToSol())}.${SRC_TX}`, sol.account)).rejects.toThrow(/already received on Solana/);
    expect(sol.seen).toHaveLength(0);
  });

  it("an expired Fast message (slot past expirationBlock) goes to Circle's re-attestation; a live one is claimed", async () => {
    const expired = makeSolana({message: iris(baseToSolanaMessage({expirationBlock: 500n}))}, {slot: 500, simulate: {credit: 9_998_700n}});
    expect(await expired.p.buildClaim!({...ref, claimer: SOL_WALLET})).toBeNull();
    expect(expired.calls.some((u) => u.includes(`/v2/reattest/0x${hexOf(NONCE)}`))).toBe(true);
    const fresh = makeSolana({message: iris(baseToSolanaMessage({expirationBlock: 501n}))}, {slot: 500, simulate: {credit: 9_998_700n}});
    expect(await fresh.p.buildClaim!({...ref, claimer: SOL_WALLET})).not.toBeNull();
    expect(fresh.calls.some((u) => u.includes("/v2/reattest/"))).toBe(false);
  });

  it.each([
    ["another USDC account", {mintRecipient: pubkeyBytes(associatedTokenAddress(ATTACKER_SOL))}, /mints to/],
    ["the wallet instead of its USDC account", {mintRecipient: pubkeyBytes(SOL_RECIPIENT)}, /mints to/],
    ["another amount", {amount: 10_000_001n}, /moves 10000001/],
    ["another burn token", {burnToken: evmBytes32(`0x${"55".repeat(20)}`)}, /not the source USDC/],
    ["a destination caller", {caller: new Uint8Array(32).fill(1)}, /destination caller/],
    ["hook data", {hook: new Uint8Array(32)}, /hook data/],
    ["another route finality", {minFinality: 2000}, /finality 2000/],
    ["another receiver", {recipient: pubkeyBytes(CCTP_SOLANA.messageTransmitter)}, /TokenMessengers/],
  ])("buildClaim refuses an attested message with %s", async (_name, o, why) => {
    const {p} = makeSolana({message: iris(baseToSolanaMessage(o as never))}, {simulate: {credit: 9_998_700n}});
    await expect(p.buildClaim!({...ref, claimer: SOL_WALLET})).rejects.toThrow(why);
  });

  it("claimSwap2 through the engine: the claimer rides in the ref, the account gets 0.003 SOL of rent as maxValueOut, the id names the claim", async () => {
    const {p} = makeSolana({message: iris(baseToSolanaMessage())}, {simulate: {credit: 9_998_700n}});
    const builds: unknown[] = [];
    const spy: CrossChainProvider = {...p, async buildClaim(r) { builds.push(r); return p.buildClaim!(r); }};
    const dest = solanaAccount(SOL_WALLET);
    const id = `awk1.cctp.${encodeURIComponent(intentToSol())}.${SRC_TX}`;
    const out = await new Engine(spy).claimSwap2(id, dest.account);
    expect(builds).toEqual([{intentId: intentToSol(), sourceTxHash: SRC_TX, claimer: SOL_WALLET}]);
    expect(dest.seen).toHaveLength(1);
    expect(dest.seen[0]!.expect).toEqual({maxValueOut: "3000000"});
    expect(out).toEqual({hash: SOL_SIG, chain: "solana:mainnet", id: `${id}.${SOL_SIG}.ok`});
    // The status id now carries the claim; the used-nonce account completes it.
    const after = makeSolana({message: iris(baseToSolanaMessage())}, {accounts: usedNonce()}).p;
    expect(await new Engine(after).getSwap2Status(out.id)).toMatchObject({status: "completed"});
  });

  it("claimSwap2 refuses an EVM account and a Solana account on another cluster", async () => {
    const {p} = makeSolana({message: iris(baseToSolanaMessage())}, {simulate: {credit: 9_998_700n}});
    const id = `awk1.cctp.${encodeURIComponent(intentToSol())}.${SRC_TX}`;
    const evm = {chain: "eip155:8453", getAddress: async () => EVM_RECIPIENT, sendTransaction: async () => ({hash: "0x1"})};
    await expect(new Engine(p).claimSwap2(id, evm)).rejects.toThrow(/this claim is on Solana — claim with a Solana account/);
    const devnet = solanaAccount(SOL_WALLET);
    devnet.account.chain = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
    await expect(new Engine(p).claimSwap2(id, devnet.account)).rejects.toThrow(/claiming account|bound to/);
    expect(devnet.seen).toHaveLength(0);
  });
});

describe("cctpVerifyClaim (Solana claims, the app's own check)", () => {
  const ref = {intentId: intentToSol(), sourceTxHash: SRC_TX, claimer: SOL_WALLET};
  const message = bytesOfHex(baseToSolanaMessage());
  const attestation = new Uint8Array(130).fill(0x33);
  const FEE_ATA = "6zNSMmZGMhNyqZMHkx2L63DLuqh5qoqBhaQJPJD7Fvt3";
  const claimTx = (o: {payer?: string; owner?: string; msg?: Uint8Array; extra?: "memo" | "transfer" | "system"; recipientTa?: string; fee?: string; noBudget?: boolean; units?: number} = {}): UnsignedTx => {
    const payer = o.payer ?? SOL_WALLET;
    const owner = o.owner ?? SOL_RECIPIENT;
    const ixs = [
      ...(o.noBudget ? [] : [setComputeUnitLimit(o.units ?? 300_000), setComputeUnitPrice(100_000n)]),
      createAtaIdempotent(payer, owner),
      receiveMessage({payer, message: o.msg ?? message, attestation, recipientTokenAccount: o.recipientTa ?? associatedTokenAddress(owner), feeRecipientTokenAccount: o.fee ?? FEE_ATA}),
    ];
    if (o.extra === "memo") ixs.push({programAddress: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr" as never, data: Uint8Array.of(104, 105)});
    if (o.extra === "transfer") {
      const data = new Uint8Array(9); data[0] = 3; new DataView(data.buffer).setBigUint64(1, 1n, true);
      ixs.push({programAddress: TOKEN_PROGRAM as never, accounts: [{address: associatedTokenAddress(payer) as never, role: 1}, {address: associatedTokenAddress(ATTACKER_SOL) as never, role: 1}, {address: payer as never, role: 2}], data});
    }
    if (o.extra === "system") {
      const data = new Uint8Array(12); data[0] = 2; new DataView(data.buffer).setBigUint64(4, 1_000_000n, true);
      ixs.push({programAddress: SYSTEM_PROGRAM as never, accounts: [{address: payer as never, role: 3}, {address: ATTACKER_SOL as never, role: 1}], data});
    }
    return {chain: "solana:mainnet", to: CCTP_SOLANA.messageTransmitter, value: "0", serializedTx: wireOf(compile(payer, {blockhash: BLOCKHASH, lastValidBlockHeight: 1n}, ixs, {lookupTable: true}))};
  };

  it("passes the honest claim", () => {
    expect(cctpVerifyClaim(ref, claimTx())).toBeNull();
    expect(parseSolanaIntent(`${intentToSol()}~${"a".repeat(32)}`)).toMatchObject({recipient: SOL_RECIPIENT, amount: 10_000_000n}); // a server's tokened id
  });

  it.each([
    ["a claim paid by another account", {payer: ATTACKER_SOL}, /signed and paid by the claiming account/],
    ["a USDC account created for another owner", {owner: ATTACKER_SOL}, /mints to|recipient's USDC account/],
    ["receive into another token account", {recipientTa: associatedTokenAddress(ATTACKER_SOL)}, /other accounts/],
    ["Circle's fee paid to the recipient", {fee: associatedTokenAddress(SOL_RECIPIENT)}, /Circle's fee/],
    ["another program (a memo)", {extra: "memo"}, /more than the compute budget/],
    ["an SPL transfer", {extra: "transfer"}, /more than the compute budget/],
    ["a System transfer", {extra: "system"}, /more than the compute budget/],
    ["no compute budget", {noBudget: true}, /compute-unit limit/],
    ["a compute budget above the provider's", {units: 300_001}, /above the 300000 units/],
    ["a message for another amount", {msg: bytesOfHex(baseToSolanaMessage({amount: 9_000_000n}))}, /moves 9000000/],
  ])("refuses %s", (_name, o, why) => {
    expect(cctpVerifyClaim(ref, claimTx(o as never))).toMatch(why);
  });

  it("refuses a claim without a claimer, an EVM-shaped claim on Solana, and leaves EVM ↔ EVM claims to the engine", () => {
    expect(cctpVerifyClaim({intentId: ref.intentId, sourceTxHash: ref.sourceTxHash}, claimTx())).toMatch(/claiming Solana account/);
    expect(cctpVerifyClaim(ref, {chain: "solana:mainnet", to: CCTP_SOLANA.messageTransmitter, value: "0", data: "0x00"})).toMatch(/serialized/);
    expect(cctpVerifyClaim({intentId: "cctp:6:3:1000", sourceTxHash: SRC_TX}, {chain: "eip155:42161", to: "0x0", value: "0", data: "0x"})).toBeNull();
    expect(cctpVerifyClaim({intentId: "cctp:6:3:1000", sourceTxHash: SRC_TX, claimer: SOL_WALLET}, claimTx())).toMatch(/EVM route is not on Solana/);
  });

  it("the engine refuses the same claims on its own: foreign programs, SPL transfers, System instructions", async () => {
    for (const extra of ["memo", "transfer", "system"] as const) {
      const bad = claimTx({extra});
      const provider: CrossChainProvider = {
        name: "cctp", enabled: () => true, supportsRoute: () => true, getQuote: async () => null, buildDeposit: async () => { throw new Error("unused"); },
        trackIntent: async () => ({state: "action-required"}), buildClaim: async () => bad, claimTargets: cctpClaimTargets,
        // A provider whose own check lets everything through: the engine still refuses.
        verifyClaim: () => null,
      };
      const dest = solanaAccount(SOL_WALLET);
      await expect(new Engine(provider).claimSwap2(`awk1.cctp.${encodeURIComponent(intentToSol())}.${SRC_TX}`, dest.account)).rejects.toThrow(/not a program 'cctp' declares|moves tokens|System instruction/);
      expect(dest.seen).toHaveLength(0);
    }
  });
});

describe("Solana → Base: pending → action-required → claim on Base → completed", () => {
  const ref = {intentId: intentFromSol(), sourceTxHash: SOL_SIG};

  it("tracks by the Solana signature on domain 5, claims with receiveMessage on Base, completes on usedNonces", async () => {
    const pending = makeSolana();
    expect(await pending.p.trackIntent(ref)).toMatchObject({state: "pending", depositReceived: false});
    expect(pending.calls.some((u) => u === `https://iris.test/v2/messages/5?transactionHash=${SOL_SIG}`)).toBe(true);
    const ready = makeSolana({message: iris(solanaToBaseMessage())});
    expect(await ready.p.trackIntent(ref)).toEqual({state: "action-required", depositReceived: true, claim: {chain: "eip155:8453", ready: true}});
    const claim = (await ready.p.buildClaim!(ref))!;
    expect(claim).toMatchObject({chain: "eip155:8453", to: CCTP_DOMAINS["eip155:8453"]!.messageTransmitter, value: "0", chainId: 8453, gasLimit: "260000"});
    expect(decodeFunctionData({abi: TRANSMITTER_ABI, data: claim.data as Hex}).args[0]).toBe(solanaToBaseMessage());
    expect(cctpVerifyClaim(ref, claim)).toBeNull();
    expect(await makeSolana({message: iris(solanaToBaseMessage()), usedNonce: 1n}).p.trackIntent(ref)).toMatchObject({state: "completed"});
  });

  it("the EVM claim is held to the burn: another recipient, amount or burn token is refused before signing", async () => {
    for (const [o, why] of [[{recipient: `0x${"99".repeat(20)}`}, /mints to/], [{amount: 1n}, /moves 1,|moves 1 /], [{burnToken: pubkeyBytes(ATTACKER_SOL)}, /source USDC/]] as const) {
      await expect(makeSolana({message: iris(solanaToBaseMessage(o as never))}).p.buildClaim!(ref)).rejects.toThrow(why);
    }
    const honest = (await makeSolana({message: iris(solanaToBaseMessage())}).p.buildClaim!(ref))!;
    const swapped = {...honest, data: encodeFunctionData({abi: TRANSMITTER_ABI, functionName: "receiveMessage", args: [solanaToBaseMessage({recipient: `0x${"99".repeat(20)}`}), `0x${"33".repeat(130)}`]})};
    expect(cctpVerifyClaim(ref, swapped)).toMatch(/mints to/);
    expect(cctpVerifyClaim(ref, {...honest, to: `0x${"99".repeat(20)}`})).toMatch(/destination MessageTransmitterV2/);
  });

  it("an expired Fast message to Base is sent for re-attestation", async () => {
    const w = makeSolana({message: iris(solanaToBaseMessage({minFinality: 1000, expirationBlock: 100n})), head: 100n});
    expect(await w.p.buildClaim!({...ref, intentId: intentFromSol(1000)})).toBeNull();
    expect(w.calls.some((u) => u.includes("/v2/reattest/"))).toBe(true);
  });

  it("swap2 from a Solana account: the serialized burn reaches the account with the USDC input as its only token out", async () => {
    const {fetchImpl} = makeSolana();
    const seen: SerializedExecutionExpectation[] = [];
    const txs: string[] = [];
    const account = {
      chain: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
      getAddress: async () => SOL_WALLET,
      sendTransaction: async () => { throw new Error("never a plain transaction"); },
      transfer: async () => { throw new Error("never a transfer"); },
      sendSerializedTransaction: async (tx: string, e: SerializedExecutionExpectation) => { seen.push(e); txs.push(tx); return {hash: SOL_SIG}; },
    };
    const swap2 = new CctpSwap2Protocol(account, {fromChain: "solana:mainnet", apiUrl: "https://iris.test", fetchImpl, rpcUrls: {"eip155:8453": "http://rpc.base", "solana:mainnet": "http://rpc.solana"}});
    const res = await swap2.swap2({fromToken: "USDC", toToken: BASE_USDC, toChain: 8453, recipient: EVM_RECIPIENT, fromTokenAmount: 10_000_000n, minAmountOut: 10_000_000n, routeId: "standard"} as never);
    expect(res.id).toContain(encodeURIComponent(intentFromSol(2000)));
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({maxValueOut: "20000000", source: {token: CCTP_SOLANA.usdc, maxAmount: "10000000"}, bridgeOut: {destChain: "eip155:8453", recipient: EVM_RECIPIENT, destToken: BASE_USDC}});
    const d = decodeSolanaTx(txs[0]!);
    expect(d.signers[0]!.address).toBe(SOL_WALLET);
    expect(d.instructions[2]!.program).toBe(CCTP_SOLANA.tokenMessengerMinter);
  });
});

describe("quotes keep EVM ↔ EVM unchanged", () => {
  it("Base → Arbitrum keeps the four-part intent id and its calldata", async () => {
    const {p} = makeSolana();
    const q = (await quote(p, {sourceChain: "eip155:8453", sourceToken: "USDC", destChain: "eip155:42161", destToken: CCTP_DOMAINS["eip155:42161"]!.usdc, amountIn: "10000000", destAddress: EVM_RECIPIENT})).q!;
    expect(q.intentId).toBe("cctp:6:3:1000");
    expect(parseSolanaIntent(q.intentId)).toBeNull();
    expect(cctpVerifyClaim({intentId: q.intentId}, {chain: "eip155:42161", to: "0x", value: "0"})).toBeNull();
  });

  it("an intent id of Solana's shape between two EVM domains is not a Solana intent", () => {
    expect(parseSolanaIntent(`cctp:6:3:1000:${EVM_RECIPIENT}:1`)).toBeNull();
    expect(parseSolanaIntent(`cctp:6:5:1500:${SOL_RECIPIENT}:1`)).toBeNull();
    expect(parseSolanaIntent(`cctp:6:5:1000:${EVM_RECIPIENT}:1`)).toBeNull();
    expect(parseSolanaIntent(`cctp:5:6:1000:${SOL_RECIPIENT}:1`)).toBeNull();
    expect(parseSolanaIntent(`cctp:6:5:1000:${SOL_RECIPIENT}:0`)).toBeNull();
    expect(parseSolanaIntent(`cctp:6:5:1000:${SOL_RECIPIENT}:18446744073709551616`)).toBeNull();
    expect(parseSolanaIntent(`cctp:5:6:2000:${EVM_RECIPIENT}:5`)).toMatchObject({amount: 5n, threshold: 2000});
  });
});

describe("activity on Solana (review 2026-12-21)", () => {
  const tx = (to: string, discriminator: string) => ({
    chain: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", hash: SOL_SIG, time: 1, status: "confirmed" as const, address: SOL_WALLET, from: SOL_WALLET, to,
    nativeValue: 0n, transfers: [], call: {to, data: getBase58Decoder().decode(bytesOfHex(`${discriminator}${"00".repeat(8)}`))},
  });
  it("names the burn and the claim by program and instruction, nothing else of the two programs", () => {
    const own = {own: new Set([SOL_WALLET])};
    expect(describeCctpActivity(tx(CCTP_SOLANA.tokenMessengerMinter, DEPOSIT_FOR_BURN), own)).toMatchObject({kind: "bridge", title: "Bridged USDC", subtitle: "CCTP · Solana"});
    expect(describeCctpActivity({...tx(CCTP_SOLANA.messageTransmitter, RECEIVE_MESSAGE), chain: "solana:mainnet"}, own)).toMatchObject({kind: "bridge", title: "Received USDC via CCTP"});
    expect(describeCctpActivity(tx(CCTP_SOLANA.messageTransmitter, RECLAIM_EVENT_ACCOUNT), own)).toBeNull();
    expect(describeCctpActivity(tx(CCTP_SOLANA.tokenMessengerMinter, RECEIVE_MESSAGE), own)).toBeNull();
    expect(describeCctpActivity({...tx(CCTP_SOLANA.messageTransmitter, RECEIVE_MESSAGE), call: {to: CCTP_SOLANA.messageTransmitter}}, own)).toBeNull(); // no instruction data
  });
});
