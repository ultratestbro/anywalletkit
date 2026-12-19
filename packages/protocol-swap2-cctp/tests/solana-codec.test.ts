// The hand-built Solana side of CCTP V2 against primary sources: the IDL's discriminators (recomputed), the PDAs read on
// mainnet 2026-12-19, and two real mainnet transactions (fixtures-live/solana-mainnet-txs.json): a deposit_for_burn and a
// top-level receive_message. Our encoders must produce their exact data and account lists.
import {describe, expect, it} from "vitest";
import {readFileSync} from "node:fs";
import {createHash} from "node:crypto";
import {getCompiledTransactionMessageDecoder, getTransactionDecoder} from "@solana/kit";
import {decodeSolanaWire} from "@anywalletkit/protocol-swap2-core";
import {CCTP_SOLANA} from "../src/config.js";
import {
  ACCOUNT_DISCRIMINATORS, CLAIM_LOOKUP_TABLE, CLAIM_LOOKUP_TABLE_ADDRESSES, DEPOSIT_FOR_BURN, MESSAGE_SENT_SPACE, RECEIVE_MESSAGE, RECLAIM_EVENT_ACCOUNT,
  associatedTokenAddress, bytesOfHex, cctpSolanaAccounts, compile, createAtaIdempotent, decodeSolanaTx, denylistPda, depositForBurn, depositForBurnAccounts,
  eventKeypair, evmBytes32, findProgramAddress, hexOf, isOnCurve, isSolanaAddress, parseCctpMessage, pubkeyBytes, receiveMessage, receiveMessageAccounts,
  reclaimEventAccount, rentCeiling, setComputeUnitLimit, setComputeUnitPrice, signWith, tokenPairPda, remoteTokenMessengerPda, usedNoncePda, validSignature, wireOf,
} from "../src/solana.js";

const disc = (s: string) => createHash("sha256").update(s).digest().subarray(0, 8).toString("hex");
const real = JSON.parse(readFileSync(new URL("./fixtures-live/solana-mainnet-txs.json", import.meta.url), "utf8")) as {
  burn: {wire: string}; receive: {wire: string; loadedAddresses: {writable: string[]; readonly: string[]}};
};
const irisBase = JSON.parse(readFileSync(new URL("./fixtures-live/iris-base-to-solana-fast.json", import.meta.url), "utf8")).messages[0];
const irisSol = JSON.parse(readFileSync(new URL("./fixtures-live/iris-solana-to-base-standard.json", import.meta.url), "utf8")).messages[0];

/** A real transaction's instructions with every account resolved (static keys, then the node's loaded addresses). */
function instructions(wire: string, loaded: {writable: string[]; readonly: string[]} = {writable: [], readonly: []}) {
  const tx = getTransactionDecoder().decode(Buffer.from(wire, "base64"));
  const m = getCompiledTransactionMessageDecoder().decode(Uint8Array.from(tx.messageBytes)) as unknown as {staticAccounts: string[]; instructions: {programAddressIndex: number; accountIndices?: number[]; data?: Uint8Array}[]};
  const all = [...m.staticAccounts, ...loaded.writable, ...loaded.readonly];
  return m.instructions.map((ix) => ({program: all[ix.programAddressIndex]!, accounts: (ix.accountIndices ?? []).map((i) => all[i]!), data: Uint8Array.from(ix.data ?? [])}));
}

describe("discriminators (IDL, recomputed as sha256('global:…') / sha256('account:…'))", () => {
  it("instructions", () => {
    expect(disc("global:deposit_for_burn")).toBe(DEPOSIT_FOR_BURN);
    expect(disc("global:receive_message")).toBe(RECEIVE_MESSAGE);
    expect(disc("global:reclaim_event_account")).toBe(RECLAIM_EVENT_ACCOUNT);
  });
  it("accounts", () => {
    for (const [name, value] of Object.entries(ACCOUNT_DISCRIMINATORS)) expect(disc(`account:${name}`), name).toBe(value);
  });
});

describe("PDAs = the mainnet accounts (read 2026-12-19)", () => {
  it("program state and authorities", () => {
    expect(cctpSolanaAccounts()).toEqual({
      messageTransmitterState: "W1k5ijkaSTo5iA5zChNpfzcy796fLhkBxfmJuR8W8HU",
      tokenMessengerState: "AawthJCGRmggpfv9MMWV6Jmo9cue4gL9wUZgRBShg58W",
      tokenMinter: "E1bQJ8eMMn3zmeSewW3HQ8zmJr7KR75JonbwAtWx2bux",
      senderAuthority: "45hzrGLQ2EGo1Ln7QpXjDwb589GDQ9H2aEXXw6ds6BFE",
      localToken: "CRBBbuLCyrkQy4dCTHxqstSmDQv4ajBeUVb9qUdMVaP1",
      custody: "6xTBTqJMBr5m7BKqVxmW2x11DfqUwtD3TJsqpxELx72L",
      tokenMessengerEventAuthority: "6TCCnJ9R1m1RXFzyoH7GYH2J6NJDtZaUvfipPuLWxHNd",
      messageTransmitterEventAuthority: "2PcXTomVAbX5Es1NUZUkxwuCm8tvV4NmRk3fmQWFCWoV",
      receiverAuthority: "DsAdX23SVpTPYhKP2ua1mx8gTPqLyzx7a43cyxYjS2up",
    });
  });
  it("remote token messengers and token pairs of Base (6) and Ethereum (0), the fee recipient's USDC account", () => {
    expect(remoteTokenMessengerPda(6)).toBe("BwmDYtQ7jFj8ddaTmKa7fz9hyuK9n58mvc8G7DYNcKjM");
    expect(remoteTokenMessengerPda(0)).toBe("3EzN2mcmdfSNGXRCAixSpTteK6ywdmFDZZWvkMnznFt9");
    expect(tokenPairPda(6, evmBytes32("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"))).toBe("3udrkuozTYGBVMyMdxmXWVTUrnpmSh7kEZiq67A8jTws");
    expect(tokenPairPda(0, evmBytes32("0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"))).toBe("E4ZYkwNfR73MqQB6Kfmf515aQVBk2Wxjp57LbkaGWQ5q");
    // TokenMessenger.fee_recipient on mainnet 2026-12-19 and its USDC ATA, as the real receive passes it.
    expect(associatedTokenAddress("4BPnUzFDibVcWQ5zzixGodRUHwqDxHYpUPdPYus3Bn56")).toBe("6zNSMmZGMhNyqZMHkx2L63DLuqh5qoqBhaQJPJD7Fvt3");
  });
  it("PDAs are off the curve, wallets on it; base58 checks", () => {
    expect(isOnCurve(pubkeyBytes(cctpSolanaAccounts().custody))).toBe(false);
    expect(isOnCurve(pubkeyBytes("9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM"))).toBe(true);
    expect(isSolanaAddress(CCTP_SOLANA.usdc)).toBe(true);
    for (const bad of ["", "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "1".repeat(31), "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v0", "O0OIl" + "1".repeat(40)]) expect(isSolanaAddress(bad), bad).toBe(false);
    expect(() => findProgramAddress([new Uint8Array(33)], CCTP_SOLANA.messageTransmitter)).not.toThrow();
  });
});

describe("encoders = real mainnet transactions", () => {
  it("deposit_for_burn (Solana → Base, Standard; 4SwUq…): our data and our account list for the same arguments", () => {
    const ixs = instructions(real.burn.wire);
    const burn = ixs.find((ix) => ix.program === CCTP_SOLANA.tokenMessengerMinter)!;
    const owner = burn.accounts[0]!;
    const event = burn.accounts[11]!;
    const ours = depositForBurn({owner, eventAccount: event, amount: 50_631_401n, destinationDomain: 6, mintRecipient: evmBytes32("0xbef25ccb6a40cd1586da098dcf03098ae605b317"), maxFee: 0n, minFinalityThreshold: 2000});
    expect(hexOf(Uint8Array.from(ours.data!))).toBe(hexOf(burn.data));
    // That burn's event rent was paid by another account (position 1); everything else is what we derive for the owner.
    const expected = depositForBurnAccounts(owner, event, 6);
    expect(burn.accounts.filter((_, i) => i !== 1)).toEqual(expected.filter((_, i) => i !== 1));
    expect(burn.accounts[3]).toBe(associatedTokenAddress(owner));
    expect(burn.accounts[4]).toBe(denylistPda(owner));
    // Account roles: owner signs, event rent payer and event account sign and are written.
    expect((ours.accounts ?? []).map((a) => a.role)).toEqual([2, 3, 0, 1, 0, 1, 0, 0, 0, 1, 1, 3, 0, 0, 0, 0, 0, 0]);
  });

  it("receive_message (top level, with an ATA creation; 2meveV…): our data and accounts for its message", () => {
    const ixs = instructions(real.receive.wire, real.receive.loadedAddresses);
    const recv = ixs.find((ix) => ix.program === CCTP_SOLANA.messageTransmitter)!;
    const data = recv.data;
    const ml = new DataView(data.buffer).getUint32(8, true);
    const message = data.slice(12, 12 + ml);
    const attestation = data.slice(16 + ml);
    const m = parseCctpMessage(message)!;
    expect(m.destinationDomain).toBe(5);
    const ours = receiveMessage({payer: recv.accounts[0]!, message, attestation, recipientTokenAccount: recv.accounts[15]!, feeRecipientTokenAccount: recv.accounts[14]!});
    expect(hexOf(Uint8Array.from(ours.data!))).toBe(hexOf(data));
    // The real one names another caller than its payer; every other account is ours.
    const expected = receiveMessageAccounts({payer: recv.accounts[0]!, sourceDomain: m.sourceDomain, burnToken: m.body.burnToken, nonce: m.nonce, recipientTokenAccount: recv.accounts[15]!, feeRecipientTokenAccount: "6zNSMmZGMhNyqZMHkx2L63DLuqh5qoqBhaQJPJD7Fvt3"});
    expect(recv.accounts.filter((_, i) => i !== 1)).toEqual(expected.filter((_, i) => i !== 1));
    expect(recv.accounts[4]).toBe(usedNoncePda(m.nonce));
    // Its ATA creation is the idempotent one we build (payer, ATA, owner, USDC, System, Token).
    const ata = ixs.find((ix) => ix.program === "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL")!;
    const ourAta = createAtaIdempotent(ata.accounts[0]!, ata.accounts[2]!);
    expect(ata.accounts).toEqual((ourAta.accounts ?? []).map((a) => a.address));
    expect(hexOf(ata.data)).toBe("01");
    expect(ata.accounts[1]).toBe(recv.accounts[15]);
  });
});

describe("CCTP messages (Iris answers recorded 2026-12-19)", () => {
  it("Base → Solana Fast: domains, the token account it mints to, Fast fee, expiration slot, hook data", () => {
    const m = parseCctpMessage(bytesOfHex(irisBase.message))!;
    expect([m.sourceDomain, m.destinationDomain, m.minFinalityThreshold, m.finalityThresholdExecuted]).toEqual([6, 5, 1000, 1000]);
    expect(`0x${hexOf(m.nonce)}`).toBe(irisBase.decodedMessage.nonce);
    expect(m.body.amount).toBe(20_000_000n);
    expect([m.body.maxFee, m.body.feeExecuted, m.body.expirationBlock]).toEqual([2600n, 2600n, 483_779_103n]);
    expect(hexOf(m.body.mintRecipient)).toBe(hexOf(pubkeyBytes(irisBase.decodedMessage.decodedMessageBody.mintRecipient)));
    expect(hexOf(m.recipient)).toBe(hexOf(pubkeyBytes(CCTP_SOLANA.tokenMessengerMinter)));
    expect(m.body.hookData.length).toBe(32);
  });
  it("Solana → Base Standard: the burn token is the USDC mint, the recipient an EVM address", () => {
    const m = parseCctpMessage(bytesOfHex(irisSol.message))!;
    expect([m.sourceDomain, m.destinationDomain, m.finalityThresholdExecuted]).toEqual([5, 6, 2000]);
    expect(hexOf(m.body.burnToken)).toBe(hexOf(pubkeyBytes(CCTP_SOLANA.usdc)));
    expect(hexOf(m.body.mintRecipient)).toBe(hexOf(evmBytes32("0xbef25ccb6a40cd1586da098dcf03098ae605b317")));
    expect([m.body.amount, m.body.maxFee, m.body.hookData.length]).toEqual([50_631_401n, 0n, 0]);
    expect(parseCctpMessage(new Uint8Array(375))).toBeNull();
  });
});

describe("transactions we build", () => {
  const PAYER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
  const lifetime = {blockhash: "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM", lastValidBlockHeight: 100n};

  it("a burn: legacy, the event account co-signs validly, the payer's slot stays empty; both decoders agree", () => {
    const event = eventKeypair();
    const burn = depositForBurn({owner: PAYER, eventAccount: event.address, amount: 10_000_000n, destinationDomain: 6, mintRecipient: evmBytes32("0x3333333333333333333333333333333333333333"), maxFee: 1000n, minFinalityThreshold: 1000});
    const wire = wireOf(signWith(compile(PAYER, lifetime, [setComputeUnitLimit(120_000), setComputeUnitPrice(100_000n), burn]), event));
    const d = decodeSolanaTx(wire);
    expect(d.version).toBe("legacy");
    expect(d.signers.map((s) => s.address)).toEqual([PAYER, event.address]);
    expect(d.signers[0]!.signature).toBeNull();
    expect(validSignature(d.messageBytes, event.address, d.signers[1]!.signature!)).toBe(true);
    expect(Buffer.from(wire, "base64").length).toBeLessThanOrEqual(1232);
    const core = decodeSolanaWire(wire);
    expect(core.requiredSignatures).toBe(2);
    expect(core.staticKeys.slice(0, 2)).toEqual([PAYER, event.address]);
    expect(core.instructions.map((ix) => ix.program)).toEqual(d.instructions.map((ix) => ix.program));
    expect(core.instructions[2]!.accounts).toEqual(d.instructions[2]!.accounts);
  });

  it("a claim: version 0 through the pinned frozen table, under 1 232 bytes; without the table it would not fit", () => {
    const message = bytesOfHex(irisBase.message).slice(0, 376); // drop the hook data: our burns carry none
    const attestation = bytesOfHex(irisBase.attestation);
    const owner = "HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk";
    const ixs = [setComputeUnitLimit(300_000), setComputeUnitPrice(100_000n), createAtaIdempotent(PAYER, owner),
      receiveMessage({payer: PAYER, message, attestation, recipientTokenAccount: associatedTokenAddress(owner), feeRecipientTokenAccount: "6zNSMmZGMhNyqZMHkx2L63DLuqh5qoqBhaQJPJD7Fvt3"})];
    const wire = wireOf(compile(PAYER, lifetime, ixs, {lookupTable: true}));
    expect(Buffer.from(wire, "base64").length).toBeLessThanOrEqual(1232);
    expect(Buffer.from(wireOf(compile(PAYER, lifetime, ixs)), "base64").length).toBeGreaterThan(1232); // as a legacy transaction it would be refused
    const d = decodeSolanaTx(wire);
    expect(d.version).toBe(0);
    expect(d.lookupTables).toEqual([CLAIM_LOOKUP_TABLE]);
    expect(d.instructions[3]!.accounts).toEqual(receiveMessageAccounts({payer: PAYER, sourceDomain: 6, burnToken: evmBytes32("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"), nonce: parseCctpMessage(message)!.nonce, recipientTokenAccount: associatedTokenAddress(owner), feeRecipientTokenAccount: "6zNSMmZGMhNyqZMHkx2L63DLuqh5qoqBhaQJPJD7Fvt3"}));
    // The engine's own reader: one signer, programs static, table accounts unresolved.
    const core = decodeSolanaWire(wire);
    expect(core.version).toBe(0);
    expect(core.requiredSignatures).toBe(1);
    expect(core.instructions.map((ix) => ix.program)).toEqual(d.instructions.map((ix) => ix.program));
    expect(core.instructions[3]!.accounts.filter((a) => a === null).length).toBeGreaterThan(5);
  });

  it("refuses another lookup table and an index the pinned one does not hold", () => {
    expect(CLAIM_LOOKUP_TABLE_ADDRESSES).toHaveLength(26);
    const owner = "HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk";
    const wire = wireOf(compile(PAYER, lifetime, [createAtaIdempotent(PAYER, owner)], {lookupTable: true}));
    const bytes = Buffer.from(wire, "base64");
    const at = bytes.indexOf(Buffer.from(pubkeyBytes(CLAIM_LOOKUP_TABLE)));
    expect(at).toBeGreaterThan(0);
    const other = Buffer.from(bytes);
    other.set(pubkeyBytes(PAYER), at);
    expect(() => decodeSolanaTx(other.toString("base64"))).toThrow(/not the pinned claim table/);
  });

  it("reclaim_event_account: payee, MessageTransmitter state, the event account; attestation before the message", () => {
    const ix = reclaimEventAccount({payee: PAYER, eventAccount: CCTP_SOLANA.usdc, attestation: Uint8Array.of(1, 2), destinationMessage: Uint8Array.of(3)});
    expect((ix.accounts ?? []).map((a) => a.address)).toEqual([PAYER, cctpSolanaAccounts().messageTransmitterState, CCTP_SOLANA.usdc]);
    expect(hexOf(Uint8Array.from(ix.data!))).toBe(`${RECLAIM_EVENT_ACCOUNT}02000000010201000000` + "03");
  });

  it("rent ceilings at the highest rate Solana charged; the MessageSent account is 428 bytes", () => {
    expect(MESSAGE_SENT_SPACE).toBe(428);
    expect(rentCeiling(165)).toBe(2_039_280n);
    expect(rentCeiling(9)).toBe(953_520n);
    expect(rentCeiling(9) + rentCeiling(165)).toBeLessThanOrEqual(3_000_000n);
  });
});
