/**
 * Circle CCTP V2 on Solana, encoded by hand (no Anchor client). Every layout below comes from
 * github.com/circlefin/solana-cctp-contracts at ec16e95d28ee (master, 2026-06-18), read 2026-12-19:
 *
 * - `programs/v2/token-messenger-minter-v2/src/token_messenger_v2/instructions/deposit_for_burn.rs` — the 18 accounts of
 *   `deposit_for_burn` (the last two, `event_authority` and `program`, from `#[event_cpi]`) and
 *   `DepositForBurnParams {amount u64, destination_domain u32, mint_recipient Pubkey, destination_caller Pubkey,
 *   max_fee u64, min_finality_threshold u32}`;
 * - `programs/v2/message-transmitter-v2/src/instructions/receive_message.rs` — 9 accounts, then the receiver's remaining
 *   accounts in the order `handle_receive_finalized_message.rs` declares them, `ReceiveMessageParams {message: Vec<u8>,
 *   attestation: Vec<u8>}`; the used-nonce PDA is `["used_nonce", message[12..44]]`;
 * - `reclaim_event_account.rs` — 3 accounts, `{attestation: Vec<u8>, destination_message: Vec<u8>}`, allowed 5 days
 *   after the burn (`EVENT_ACCOUNT_WINDOW_SECONDS`), the rent goes back to the event's `rent_payer`;
 * - `message.rs` / `burn_message.rs` — the message (version, source and destination domain, nonce, sender, recipient,
 *   destination caller, min and executed finality, body at 148) and the burn body (version, burn token, mint
 *   recipient, amount, sender, max fee, fee executed, expiration block, hook data at 228), every integer big-endian;
 * - `examples/target/idl/{token_messenger_minter_v2,message_transmitter_v2}.json` — the discriminators
 *   (sha256("global:<name>")[0..8], recomputed in the tests) and the PDA seeds; `examples/v2/{solana,utilsV2}.ts` — how
 *   Circle's own client derives them (a domain seed is its decimal string).
 *
 * PDAs are derived here with noble's sha256 and the ed25519 curve check (synchronous, no WebCrypto: runs on Hermes);
 * transactions are compiled with @solana/kit's codecs. The ephemeral event keypair of a burn signs with noble.
 */
import {ed25519} from "@noble/curves/ed25519.js";
import {sha256} from "@noble/hashes/sha2.js";
import {
  AccountRole, address, appendTransactionMessageInstructions, compileTransaction, compressTransactionMessageUsingAddressLookupTables,
  createTransactionMessage, getAddressDecoder, getAddressEncoder, getBase64Decoder, getBase64EncodedWireTransaction, getBase64Encoder,
  getCompiledTransactionMessageDecoder, getTransactionDecoder, pipe, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash,
  type Address, type Blockhash, type Instruction, type SignatureBytes, type Transaction,
} from "@solana/kit";
import {CCTP_SOLANA} from "./config.js";

export const SYSTEM_PROGRAM = "11111111111111111111111111111111";
export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const ASSOCIATED_TOKEN_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";

/** Anchor instruction discriminators, sha256("global:<name>")[0..8] — the IDL's values. */
export const DEPOSIT_FOR_BURN = "d73c3d2e723780b0";
export const RECEIVE_MESSAGE = "26907fe11fe1ee19";
export const RECLAIM_EVENT_ACCOUNT = "5ec6b49f83ec0fae";
/** Anchor account discriminators, sha256("account:<Name>")[0..8] — the IDL's values. */
export const ACCOUNT_DISCRIMINATORS = Object.freeze({
  MessageTransmitter: "4728b48e13cb23fc", TokenMessenger: "a204f23493f3dd60", TokenMinter: "7a85543f399fabce", LocalToken: "9f833aaac15480b6",
  RemoteTokenMessenger: "6973ae225fe98afc", TokenPair: "11d62db0e595c547", MessageSent: "83648538a6e1973c", UsedNonce: "d4de9dfc8247b3ee",
});

/**
 * Size of the `MessageSent` account a burn creates: discriminator 8 + `MessageSent::INIT_SPACE` (rent_payer 32,
 * created_at 8, Vec 4 + 1) − 1 + the message (148 + a 228-byte burn body, no hook data) — `events.rs` `MessageSent::len`.
 */
export const MESSAGE_SENT_SPACE = 8 + 45 - 1 + 148 + 228;
/** Size of a `UsedNonce` account: discriminator 8 + `is_used` 1. */
export const USED_NONCE_SPACE = 9;
/** Size of an SPL token account. */
export const TOKEN_ACCOUNT_SPACE = 165;
/**
 * Rent-exempt minimum at the highest rate Solana has charged (3 480 lamports per byte-year, two years, plus the 128-byte
 * account overhead): an upper bound for what an account of `space` bytes costs. Mainnet charged less on 2026-12-19
 * (`getMinimumBalanceForRentExemption(428)` = 1 431 700).
 */
export const rentCeiling = (space: number): bigint => BigInt(128 + space) * 6_960n;

/** Compute units the transactions ask for: a burn ran 41 930–45 415 on mainnet, a claim (receive + ATA) 190 122–205 043 (2026-12-19). */
export const BURN_COMPUTE_UNITS = 120_000;
export const CLAIM_COMPUTE_UNITS = 300_000;
/** Default priority price, micro-lamports per compute unit: 100 000 × 300 000 CU = 0.00003 SOL. */
export const DEFAULT_COMPUTE_UNIT_PRICE = 100_000n;
/** Highest priority price a CCTP transaction may carry (the verifier's bound): 2 000 000 × 300 000 CU = 0.0006 SOL. */
export const MAX_COMPUTE_UNIT_PRICE = 2_000_000n;

/**
 * The frozen address lookup table a claim on Solana is compressed with (a `receive_message` carries a 376-byte message
 * and a 130-byte attestation; with the compute budget and the ATA creation a legacy transaction is ~1 330 bytes, over the
 * 1 232-byte limit). Read on mainnet 2026-12-19: owner AddressLookupTab1e1111111111111111111111111, authority NONE (frozen:
 * no one can extend, deactivate or close it, so an index always names the same address), never deactivated, 26 entries —
 * listed here in full; the builder and the verifier resolve its indexes from this list, never from the network.
 * Not Circle's own table: it holds Circle's program and state accounts (and a few remote-domain PDAs).
 */
export const CLAIM_LOOKUP_TABLE = "42DPcYD22qXSQCe3a9Sq61oop5HzgEtUgdeDRsPzjKB5";
export const CLAIM_LOOKUP_TABLE_ADDRESSES: readonly string[] = Object.freeze([
  "11111111111111111111111111111111", "ComputeBudget111111111111111111111111111111", "CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC",
  "DsAdX23SVpTPYhKP2ua1mx8gTPqLyzx7a43cyxYjS2up", "W1k5ijkaSTo5iA5zChNpfzcy796fLhkBxfmJuR8W8HU", "CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe",
  "2PcXTomVAbX5Es1NUZUkxwuCm8tvV4NmRk3fmQWFCWoV", "AawthJCGRmggpfv9MMWV6Jmo9cue4gL9wUZgRBShg58W", "53NSDvEXmUixWSsCQF5rnTxcKdihq19WXNaZFXrX3ojf",
  "E1bQJ8eMMn3zmeSewW3HQ8zmJr7KR75JonbwAtWx2bux", "CRBBbuLCyrkQy4dCTHxqstSmDQv4ajBeUVb9qUdMVaP1", "pUDNiGnQsosQMDmiN1cHUbMnH8JYBB7mEkAbxJ1yeg9",
  "BDPTEfR44oztkZgiFxpbjERm6XwFZYaT6GB37ofp53tj", "6xTBTqJMBr5m7BKqVxmW2x11DfqUwtD3TJsqpxELx72L", "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  "6TCCnJ9R1m1RXFzyoH7GYH2J6NJDtZaUvfipPuLWxHNd", "BwmDYtQ7jFj8ddaTmKa7fz9hyuK9n58mvc8G7DYNcKjM", "3udrkuozTYGBVMyMdxmXWVTUrnpmSh7kEZiq67A8jTws",
  "3EzN2mcmdfSNGXRCAixSpTteK6ywdmFDZZWvkMnznFt9", "E4ZYkwNfR73MqQB6Kfmf515aQVBk2Wxjp57LbkaGWQ5q", "G3AoR3et5ZuCPqvmbXinnneA8qK8MAT6tAoqwJWMaxq2",
  "EMzTXkndP3idzoDFbADNaGQsii6FtMz26oQZrxhLiPA3", "7d7hdxsH6YaDmh8iGMBF59yDDY5JfWB5soMaatfKgrWu", "AYyy9mKggdGmWRTkBscCsL6hJMRUCQvXFyWAmJjUK8V",
  "4b57QJUqvibhT5CoxwfNikZDd3xoYhUgknNNbJXtCtWh", "AKLrP6SP3WCGAkEewpXQtz8ZV8uzKka69DZU9SrH5eU2",
]);

const utf8 = (s: string) => new TextEncoder().encode(s);
const addressEncoder = getAddressEncoder();
const addressDecoder = getAddressDecoder();
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** The 32 bytes of a base58 public key; throws for anything else. */
export function pubkeyBytes(key: string): Uint8Array {
  return Uint8Array.from(addressEncoder.encode(address(key)));
}
/** Base58 of 32 bytes. */
export const pubkeyString = (bytes: Uint8Array): string => addressDecoder.decode(bytes);
/** True for a base58 string of exactly 32 bytes. */
export function isSolanaAddress(key: unknown): key is string {
  if (typeof key !== "string" || !BASE58.test(key)) return false;
  try { return pubkeyBytes(key).length === 32; } catch { return false; }
}
/** True when 32 bytes are a point on ed25519 (a key someone can sign for; a PDA is off the curve). */
export function isOnCurve(bytes: Uint8Array): boolean {
  try { ed25519.Point.fromBytes(bytes); return true; } catch { return false; }
}

/** `findProgramAddress`: the first off-curve sha256(seeds ‖ bump ‖ program ‖ "ProgramDerivedAddress"), bump 255 → 0. */
export function findProgramAddress(seeds: readonly Uint8Array[], program: string): string {
  const programBytes = pubkeyBytes(program);
  const marker = utf8("ProgramDerivedAddress");
  for (let bump = 255; bump >= 0; bump--) {
    const parts = [...seeds, Uint8Array.of(bump), programBytes, marker];
    const buf = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of parts) { buf.set(p, o); o += p.length; }
    const hash = sha256(buf);
    if (!isOnCurve(hash)) return pubkeyString(hash);
  }
  throw new Error("cctp: no program address for these seeds");
}

/** The associated token account of `owner` for `mint` under the classic Token program (USDC's). */
export function associatedTokenAddress(owner: string, mint: string = CCTP_SOLANA.usdc): string {
  return findProgramAddress([pubkeyBytes(owner), pubkeyBytes(TOKEN_PROGRAM), pubkeyBytes(mint)], ASSOCIATED_TOKEN_PROGRAM);
}

/** The program-state and authority PDAs CCTP uses on every transfer (the IDL's seeds; mainnet values pinned in the tests). */
export interface CctpSolanaAccounts {
  /** `["message_transmitter"]` under MessageTransmitterV2. */
  messageTransmitterState: string;
  /** `["token_messenger"]` under TokenMessengerMinterV2. */
  tokenMessengerState: string;
  /** `["token_minter"]`. */
  tokenMinter: string;
  /** `["sender_authority"]`. */
  senderAuthority: string;
  /** `["local_token", USDC]`. */
  localToken: string;
  /** `["custody", USDC]`: the USDC a transfer to Solana is paid from. */
  custody: string;
  /** `["__event_authority"]` under TokenMessengerMinterV2. */
  tokenMessengerEventAuthority: string;
  /** `["__event_authority"]` under MessageTransmitterV2. */
  messageTransmitterEventAuthority: string;
  /** `["message_transmitter_authority", TokenMessengerMinterV2]` under MessageTransmitterV2: the receiver's authority. */
  receiverAuthority: string;
}
let accounts: CctpSolanaAccounts | undefined;
export function cctpSolanaAccounts(): CctpSolanaAccounts {
  const mt = CCTP_SOLANA.messageTransmitter;
  const tmm = CCTP_SOLANA.tokenMessengerMinter;
  const usdc = pubkeyBytes(CCTP_SOLANA.usdc);
  return accounts ??= Object.freeze({
    messageTransmitterState: findProgramAddress([utf8("message_transmitter")], mt),
    tokenMessengerState: findProgramAddress([utf8("token_messenger")], tmm),
    tokenMinter: findProgramAddress([utf8("token_minter")], tmm),
    senderAuthority: findProgramAddress([utf8("sender_authority")], tmm),
    localToken: findProgramAddress([utf8("local_token"), usdc], tmm),
    custody: findProgramAddress([utf8("custody"), usdc], tmm),
    tokenMessengerEventAuthority: findProgramAddress([utf8("__event_authority")], tmm),
    messageTransmitterEventAuthority: findProgramAddress([utf8("__event_authority")], mt),
    receiverAuthority: findProgramAddress([utf8("message_transmitter_authority"), pubkeyBytes(tmm)], mt),
  });
}
/** `["remote_token_messenger", "<domain>"]`: the remote TokenMessenger record of a domain. */
export const remoteTokenMessengerPda = (domain: number): string =>
  findProgramAddress([utf8("remote_token_messenger"), utf8(String(domain))], CCTP_SOLANA.tokenMessengerMinter);
/** `["token_pair", "<domain>", remote token (32 bytes)]`: links a remote token to the local USDC. */
export const tokenPairPda = (domain: number, remoteToken: Uint8Array): string =>
  findProgramAddress([utf8("token_pair"), utf8(String(domain)), remoteToken], CCTP_SOLANA.tokenMessengerMinter);
/** `["used_nonce", nonce (32 bytes)]` under MessageTransmitterV2: exists once the message was received. */
export const usedNoncePda = (nonce: Uint8Array): string => findProgramAddress([utf8("used_nonce"), nonce], CCTP_SOLANA.messageTransmitter);
/** `["denylist_account", owner]`: exists only for a denylisted burner. */
export const denylistPda = (owner: string): string => findProgramAddress([utf8("denylist_account"), pubkeyBytes(owner)], CCTP_SOLANA.tokenMessengerMinter);

// ---- bytes -----------------------------------------------------------------------------------------------------------

export const hexOf = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
export function bytesOfHex(hex: string): Uint8Array {
  const h = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (!/^(?:[0-9a-fA-F]{2})*$/.test(h)) throw new Error("cctp: not hex bytes");
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}
export const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);
const u32le = (v: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v, true); return b; };
const u64le = (v: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, v, true); return b; };
const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
/** 32-byte left-padded form of a 20-byte EVM address (a `mintRecipient`, a burn token). */
export function evmBytes32(evmAddress: string): Uint8Array {
  const b = bytesOfHex(evmAddress);
  if (b.length !== 20) throw new Error("cctp: not an EVM address");
  return concat(new Uint8Array(12), b);
}
export const fromBase64 = (s: string): Uint8Array => Uint8Array.from(getBase64Encoder().encode(s));
export const toBase64 = (b: Uint8Array): string => getBase64Decoder().decode(b);

// ---- CCTP message --------------------------------------------------------------------------------------------------

/** A CCTP V2 message with a burn body (`message.rs`, `burn_message.rs`); amounts are uint256 big-endian. */
export interface CctpMessage {
  version: number;
  sourceDomain: number;
  destinationDomain: number;
  nonce: Uint8Array;
  sender: Uint8Array;
  recipient: Uint8Array;
  destinationCaller: Uint8Array;
  minFinalityThreshold: number;
  finalityThresholdExecuted: number;
  body: {
    version: number;
    burnToken: Uint8Array;
    mintRecipient: Uint8Array;
    amount: bigint;
    messageSender: Uint8Array;
    maxFee: bigint;
    feeExecuted: bigint;
    expirationBlock: bigint;
    hookData: Uint8Array;
  };
}
const u32be = (d: Uint8Array, at: number) => new DataView(d.buffer, d.byteOffset, d.byteLength).getUint32(at, false);
const u256be = (d: Uint8Array, at: number) => BigInt(`0x${hexOf(d.subarray(at, at + 32))}`);
/** The message, or null when it is too short to hold a burn body. */
export function parseCctpMessage(m: Uint8Array): CctpMessage | null {
  if (m.length < 148 + 228) return null;
  const b = m.subarray(148);
  return {
    version: u32be(m, 0), sourceDomain: u32be(m, 4), destinationDomain: u32be(m, 8),
    nonce: m.slice(12, 44), sender: m.slice(44, 76), recipient: m.slice(76, 108), destinationCaller: m.slice(108, 140),
    minFinalityThreshold: u32be(m, 140), finalityThresholdExecuted: u32be(m, 144),
    body: {
      version: u32be(b, 0), burnToken: b.slice(4, 36), mintRecipient: b.slice(36, 68), amount: u256be(b, 68), messageSender: b.slice(100, 132),
      maxFee: u256be(b, 132), feeExecuted: u256be(b, 164), expirationBlock: u256be(b, 196), hookData: b.slice(228),
    },
  };
}

// ---- instructions --------------------------------------------------------------------------------------------------

const ro = (a: string) => ({address: address(a), role: AccountRole.READONLY});
const rw = (a: string) => ({address: address(a), role: AccountRole.WRITABLE});
const roSigner = (a: string) => ({address: address(a), role: AccountRole.READONLY_SIGNER});
const rwSigner = (a: string) => ({address: address(a), role: AccountRole.WRITABLE_SIGNER});

export const setComputeUnitLimit = (units: number): Instruction => ({programAddress: address(COMPUTE_BUDGET_PROGRAM), data: concat(Uint8Array.of(2), u32le(units))});
export const setComputeUnitPrice = (microLamports: bigint): Instruction => ({programAddress: address(COMPUTE_BUDGET_PROGRAM), data: concat(Uint8Array.of(3), u64le(microLamports))});

/** ATA program `CreateIdempotent` (tag 1): payer, the ATA, its owner, the mint, System, Token. */
export function createAtaIdempotent(payer: string, owner: string, mint: string = CCTP_SOLANA.usdc): Instruction {
  return {
    programAddress: address(ASSOCIATED_TOKEN_PROGRAM),
    accounts: [rwSigner(payer), rw(associatedTokenAddress(owner, mint)), ro(owner), ro(mint), ro(SYSTEM_PROGRAM), ro(TOKEN_PROGRAM)],
    data: Uint8Array.of(1),
  };
}

export interface DepositForBurnArgs {
  /** The wallet that burns, pays the event-account rent and the fee. */
  owner: string;
  /** The fresh event account (`message_sent_event_data`), a signer. */
  eventAccount: string;
  amount: bigint;
  destinationDomain: number;
  /** 32 bytes: the EVM recipient, left-padded. */
  mintRecipient: Uint8Array;
  maxFee: bigint;
  minFinalityThreshold: number;
}
/** The 18 accounts of `deposit_for_burn`, in the IDL's order (owner = event rent payer). */
export function depositForBurnAccounts(owner: string, eventAccount: string, destinationDomain: number): string[] {
  const a = cctpSolanaAccounts();
  return [
    owner, owner, a.senderAuthority, associatedTokenAddress(owner), denylistPda(owner), a.messageTransmitterState, a.tokenMessengerState,
    remoteTokenMessengerPda(destinationDomain), a.tokenMinter, a.localToken, CCTP_SOLANA.usdc, eventAccount, CCTP_SOLANA.messageTransmitter,
    CCTP_SOLANA.tokenMessengerMinter, TOKEN_PROGRAM, SYSTEM_PROGRAM, a.tokenMessengerEventAuthority, CCTP_SOLANA.tokenMessengerMinter,
  ];
}
/** Writable positions of {@link depositForBurnAccounts} (signers 0, 1, 11). */
const BURN_WRITABLE = new Set([1, 3, 5, 9, 10, 11]);
export function depositForBurn(args: DepositForBurnArgs): Instruction {
  if (args.mintRecipient.length !== 32) throw new Error("cctp: mintRecipient must be 32 bytes");
  const list = depositForBurnAccounts(args.owner, args.eventAccount, args.destinationDomain);
  return {
    programAddress: address(CCTP_SOLANA.tokenMessengerMinter),
    accounts: list.map((a, i) => (i === 0 ? roSigner(a) : i === 1 || i === 11 ? rwSigner(a) : BURN_WRITABLE.has(i) ? rw(a) : ro(a))),
    data: concat(bytesOfHex(DEPOSIT_FOR_BURN), u64le(args.amount), u32le(args.destinationDomain), args.mintRecipient, new Uint8Array(32), u64le(args.maxFee), u32le(args.minFinalityThreshold)),
  };
}
/** Byte length of `deposit_for_burn` data: discriminator + 8 + 4 + 32 + 32 + 8 + 4. */
export const DEPOSIT_FOR_BURN_DATA_LENGTH = 96;

export interface ReceiveMessageArgs {
  /** Pays the used-nonce rent and calls (the claiming wallet). */
  payer: string;
  message: Uint8Array;
  attestation: Uint8Array;
  /** The USDC token account the message mints to (the recipient's ATA). */
  recipientTokenAccount: string;
  /** The fee recipient's USDC ATA (`token_messenger.fee_recipient`, read on-chain). */
  feeRecipientTokenAccount: string;
}
/** The 20 accounts of `receive_message` into TokenMessengerMinterV2, in the IDL's order. */
export function receiveMessageAccounts(args: {payer: string; sourceDomain: number; burnToken: Uint8Array; nonce: Uint8Array; recipientTokenAccount: string; feeRecipientTokenAccount: string}): string[] {
  const a = cctpSolanaAccounts();
  return [
    args.payer, args.payer, a.receiverAuthority, a.messageTransmitterState, usedNoncePda(args.nonce), CCTP_SOLANA.tokenMessengerMinter, SYSTEM_PROGRAM,
    a.messageTransmitterEventAuthority, CCTP_SOLANA.messageTransmitter,
    a.tokenMessengerState, remoteTokenMessengerPda(args.sourceDomain), a.tokenMinter, a.localToken, tokenPairPda(args.sourceDomain, args.burnToken),
    args.feeRecipientTokenAccount, args.recipientTokenAccount, a.custody, TOKEN_PROGRAM, a.tokenMessengerEventAuthority, CCTP_SOLANA.tokenMessengerMinter,
  ];
}
const RECEIVE_WRITABLE = new Set([0, 4, 11, 12, 14, 15, 16]);
/** Index of the fee recipient's token account in {@link receiveMessageAccounts}: pinned by the program's own constraint. */
export const RECEIVE_FEE_ACCOUNT_INDEX = 14;
export function receiveMessage(args: ReceiveMessageArgs): Instruction {
  const m = parseCctpMessage(args.message);
  if (!m) throw new Error("cctp: message too short for a burn");
  const list = receiveMessageAccounts({payer: args.payer, sourceDomain: m.sourceDomain, burnToken: m.body.burnToken, nonce: m.nonce, recipientTokenAccount: args.recipientTokenAccount, feeRecipientTokenAccount: args.feeRecipientTokenAccount});
  return {
    programAddress: address(CCTP_SOLANA.messageTransmitter),
    accounts: list.map((a, i) => (i === 0 ? rwSigner(a) : i === 1 ? roSigner(a) : RECEIVE_WRITABLE.has(i) ? rw(a) : ro(a))),
    data: concat(bytesOfHex(RECEIVE_MESSAGE), u32le(args.message.length), args.message, u32le(args.attestation.length), args.attestation),
  };
}

/** `reclaim_event_account`: the burn's event-account rent back to `payee` (its rent payer), 5 days after the burn. */
export function reclaimEventAccount(args: {payee: string; eventAccount: string; attestation: Uint8Array; destinationMessage: Uint8Array}): Instruction {
  return {
    programAddress: address(CCTP_SOLANA.messageTransmitter),
    accounts: [rwSigner(args.payee), rw(cctpSolanaAccounts().messageTransmitterState), rw(args.eventAccount)],
    data: concat(bytesOfHex(RECLAIM_EVENT_ACCOUNT), u32le(args.attestation.length), args.attestation, u32le(args.destinationMessage.length), args.destinationMessage),
  };
}

// ---- transactions --------------------------------------------------------------------------------------------------

export interface Lifetime { blockhash: string; lastValidBlockHeight: bigint }

/** Compile instructions for `feePayer`; a claim is compressed with {@link CLAIM_LOOKUP_TABLE}. Signatures stay empty. */
export function compile(feePayer: string, lifetime: Lifetime, instructions: readonly Instruction[], opts: {lookupTable?: boolean} = {}): Transaction {
  const message = pipe(
    createTransactionMessage({version: opts.lookupTable ? 0 : "legacy"}),
    (m) => setTransactionMessageFeePayer(address(feePayer), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({blockhash: lifetime.blockhash as Blockhash, lastValidBlockHeight: lifetime.lastValidBlockHeight}, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  const compressed = opts.lookupTable
    ? compressTransactionMessageUsingAddressLookupTables(message as never, {[address(CLAIM_LOOKUP_TABLE)]: CLAIM_LOOKUP_TABLE_ADDRESSES.map((a) => address(a))} as Record<Address, Address[]>)
    : message;
  return compileTransaction(compressed as never) as unknown as Transaction;
}

/** A fresh ed25519 key for a burn's event account; its secret only lives until {@link signWith}. */
export function eventKeypair(): {secretKey: Uint8Array; address: string} {
  const secretKey = ed25519.utils.randomSecretKey();
  return {secretKey, address: pubkeyString(ed25519.getPublicKey(secretKey))};
}
/** Add `signer`'s signature over the message; the other signature slots stay as they are. */
export function signWith(tx: Transaction, signer: {secretKey: Uint8Array; address: string}): Transaction {
  const sig = ed25519.sign(Uint8Array.from(tx.messageBytes as unknown as Uint8Array), signer.secretKey) as unknown as SignatureBytes;
  return {...tx, signatures: Object.freeze({...tx.signatures, [signer.address]: sig})} as Transaction;
}
export const wireOf = (tx: Transaction): string => getBase64EncodedWireTransaction(tx);

/** A decoded wire transaction with every instruction's accounts resolved (lookup indexes through {@link CLAIM_LOOKUP_TABLE} only). */
export interface DecodedSolanaTx {
  version: "legacy" | 0 | 1;
  messageBytes: Uint8Array;
  /** Signer addresses in order, each with its signature (null = empty). */
  signers: {address: string; signature: Uint8Array | null}[];
  staticAccounts: string[];
  /** The tables the message names. */
  lookupTables: string[];
  instructions: {program: string; accounts: string[]; data: Uint8Array}[];
}
/**
 * Decode a base64 wire transaction; throws for a malformed one, a version other than legacy / 0, a lookup table other
 * than {@link CLAIM_LOOKUP_TABLE}, or an index that table does not hold.
 */
export function decodeSolanaTx(base64: string): DecodedSolanaTx {
  const tx = getTransactionDecoder().decode(fromBase64(base64));
  const messageBytes = Uint8Array.from(tx.messageBytes as unknown as Uint8Array);
  const m = getCompiledTransactionMessageDecoder().decode(messageBytes) as unknown as {
    version: "legacy" | 0 | 1;
    header: {numSignerAccounts: number};
    staticAccounts: string[];
    instructions: {programAddressIndex: number; accountIndices?: number[]; data?: Uint8Array}[];
    addressTableLookups?: {lookupTableAddress: string; writableIndexes: number[]; readonlyIndexes: number[]}[];
  };
  if (m.version !== "legacy" && m.version !== 0) throw new Error(`cctp: transaction version ${String(m.version)} is not legacy or 0`);
  const lookups = m.addressTableLookups ?? [];
  const loaded: string[] = [];
  const fromTable = (table: string, indexes: number[]) => {
    if (table !== CLAIM_LOOKUP_TABLE) throw new Error(`cctp: lookup table ${table} is not the pinned claim table`);
    for (const i of indexes) {
      const a = CLAIM_LOOKUP_TABLE_ADDRESSES[i];
      if (a === undefined) throw new Error(`cctp: lookup index ${i} is outside the pinned claim table`);
      loaded.push(a);
    }
  };
  for (const l of lookups) fromTable(l.lookupTableAddress, l.writableIndexes);
  for (const l of lookups) fromTable(l.lookupTableAddress, l.readonlyIndexes);
  const all = [...m.staticAccounts, ...loaded];
  const at = (i: number) => {
    const a = all[i];
    if (a === undefined) throw new Error(`cctp: account index ${i} out of range`);
    return a;
  };
  const sigs = tx.signatures as unknown as Record<string, Uint8Array | null>;
  const signers = m.staticAccounts.slice(0, m.header.numSignerAccounts).map((a) => {
    const s = sigs[a];
    return {address: a, signature: s && s.some((b) => b !== 0) ? Uint8Array.from(s) : null};
  });
  return {
    version: m.version, messageBytes, signers, staticAccounts: [...m.staticAccounts], lookupTables: lookups.map((l) => l.lookupTableAddress),
    instructions: m.instructions.map((ix) => {
      // A program id must be a static key (the runtime refuses one from a lookup table).
      if (ix.programAddressIndex >= m.staticAccounts.length) throw new Error("cctp: a program id comes from a lookup table");
      return {program: m.staticAccounts[ix.programAddressIndex]!, accounts: (ix.accountIndices ?? []).map(at), data: Uint8Array.from(ix.data ?? [])};
    }),
  };
}

/** True when `signature` is `signer`'s ed25519 signature over the message. */
export function validSignature(messageBytes: Uint8Array, signer: string, signature: Uint8Array): boolean {
  try { return ed25519.verify(signature, messageBytes, pubkeyBytes(signer)); } catch { return false; }
}
