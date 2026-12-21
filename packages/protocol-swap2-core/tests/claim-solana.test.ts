// claimSwap2 on Solana (CCTP's receive_message): the engine's own checks, independent of any provider — the claim is a
// serialized transaction only the claiming account signs and pays, every instruction calls a program the provider
// declares, no SPL token move and no System instruction, the provider's verifyClaim passes, the account is on the same
// cluster — then the account proves it under `claimNativeAllowance` lamports. Plus the wire reader it relies on.
import {describe, expect, it} from "vitest";
import {Swap2ConfigurationError, Swap2ExecutionError, Swap2UnsupportedOperationError, Swap2ValidationError} from "../src/errors.js";
import {SingleProviderSwap2} from "../src/swap2/single.js";
import {base58Encode, base64Decode, decodeSolanaWire} from "../src/solana-wire.js";
import type {CrossChainProvider, IntentRef, UnsignedTx} from "../src/types.js";
import type {SerializedExecutionExpectation} from "../src/swap2/base.js";

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function b58(s: string): Uint8Array {
  let n = 0n;
  for (const c of s) n = n * 58n + BigInt(ALPHABET.indexOf(c));
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0; i--) { out[i] = Number(n & 0xffn); n >>= 8n; }
  return out;
}
const shortVec = (n: number) => (n < 0x80 ? [n] : [(n & 0x7f) | 0x80, n >> 7]);

const PAYER = "HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk";
const OTHER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const MT = "CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC";
const ATA = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const CB = "ComputeBudget111111111111111111111111111111";
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const SYSTEM = "11111111111111111111111111111111";
const MEMO = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";

/** A wire transaction from keys and instructions (index-based), legacy or version 0 with one lookup table. */
function wire(o: {keys: string[]; signers?: number; ixs: Array<{program: number; accounts: number[]; data: number[]}>; signed?: boolean; v0Lookup?: {writable: number[]; readonly: number[]}; trailing?: boolean; sigs?: number}): string {
  const signers = o.signers ?? 1;
  const msg: number[] = [];
  if (o.v0Lookup) msg.push(0x80);
  msg.push(signers, 0, 0, ...shortVec(o.keys.length));
  for (const k of o.keys) msg.push(...b58(k));
  msg.push(...new Uint8Array(32).fill(9));
  msg.push(...shortVec(o.ixs.length));
  for (const ix of o.ixs) msg.push(ix.program, ...shortVec(ix.accounts.length), ...ix.accounts, ...shortVec(ix.data.length), ...ix.data);
  if (o.v0Lookup) msg.push(1, ...b58(OTHER), ...shortVec(o.v0Lookup.writable.length), ...o.v0Lookup.writable, ...shortVec(o.v0Lookup.readonly.length), ...o.v0Lookup.readonly);
  if (o.trailing) msg.push(0);
  const sigCount = o.sigs ?? signers;
  const bytes = [...shortVec(sigCount), ...new Array(64 * sigCount).fill(o.signed ? 1 : 0), ...msg];
  return Buffer.from(bytes).toString("base64");
}
/** The honest claim's shape: compute budget, ATA creation, receive_message. */
const honest = (extra: Array<{program: number; accounts: number[]; data: number[]}> = [], keys: string[] = []) => wire({
  keys: [PAYER, OTHER, MT, ATA, CB, ...keys],
  ixs: [{program: 4, accounts: [], data: [2, 0x40, 0x0d, 0x03, 0]}, {program: 3, accounts: [0, 1], data: [1]}, {program: 2, accounts: [0, 0, 1], data: [0x26, 0x90, 0x7f, 0xe1, 0x1f, 0xe1, 0xee, 0x19]}, ...extra],
});
const claim = (serializedTx: string, extra: Partial<UnsignedTx> = {}): UnsignedTx => ({chain: "solana:mainnet", to: MT, value: "0", serializedTx, ...extra});

function provider(tx: UnsignedTx | null, o: {targets?: string[]; verify?: CrossChainProvider["verifyClaim"] | null} = {}): CrossChainProvider & {refs: IntentRef[]} {
  const refs: IntentRef[] = [];
  return {
    name: "cctp", refs,
    enabled: () => true, supportsRoute: () => true, getQuote: async () => null, buildDeposit: async () => { throw new Error("unused"); },
    trackIntent: async () => ({state: "action-required", claim: {chain: "solana:mainnet", ready: true}}),
    async buildClaim(ref) { refs.push(ref); return tx; },
    claimTargets: (chain) => (chain === "solana:mainnet" ? (o.targets ?? [MT, ATA, CB, SYSTEM]) : []),
    ...(o.verify === null ? {} : {verifyClaim: o.verify ?? (() => null)}),
  };
}
function solanaAccount(o: {address?: string; chain?: string; wait?: () => Promise<void>} = {}) {
  const sent: Array<{tx: string; expect: SerializedExecutionExpectation}> = [];
  return {
    sent,
    chain: o.chain ?? "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    getAddress: async () => o.address ?? PAYER,
    sendTransaction: async () => { throw new Error("never"); },
    sendSerializedTransaction: async (tx: string, expect: SerializedExecutionExpectation) => { sent.push({tx, expect}); return {hash: "S".repeat(87)}; },
    ...(o.wait ? {waitForTransaction: o.wait} : {}),
  };
}
class P extends SingleProviderSwap2 {
  constructor(readonly provider: CrossChainProvider, extra: Record<string, unknown> = {}) { super(undefined, {fromChain: "eip155:8453", skipAccountChainCheck: true, ...extra}); }
  protected override chainSupported(): boolean { return true; }
}
const ID = "awk1.cctp.cctp%3A6%3A5%3A1000%3AX%3A1.0xabc";

describe("decodeSolanaWire", () => {
  it("reads a legacy message: signers, fee payer, programs and accounts", () => {
    const d = decodeSolanaWire(honest());
    expect(d.version).toBe("legacy");
    expect(d.requiredSignatures).toBe(1);
    expect(d.staticKeys).toEqual([PAYER, OTHER, MT, ATA, CB]);
    expect(d.instructions.map((ix) => ix.program)).toEqual([CB, ATA, MT]);
    expect(d.instructions[2]!.accounts).toEqual([PAYER, PAYER, OTHER]);
    expect(d.signatures).toHaveLength(1);
  });
  it("version 0: accounts from a lookup table stay unresolved; a program from one is refused", () => {
    const v0 = decodeSolanaWire(wire({keys: [PAYER, MT], ixs: [{program: 1, accounts: [0, 2, 3], data: [1]}], v0Lookup: {writable: [4], readonly: [7]}}));
    expect(v0.version).toBe(0);
    expect(v0.lookupTables).toBe(1);
    expect(v0.instructions[0]!.accounts).toEqual([PAYER, null, null]);
    expect(() => decodeSolanaWire(wire({keys: [PAYER, MT], ixs: [{program: 2, accounts: [], data: []}], v0Lookup: {writable: [4], readonly: []}}))).toThrow(/program id from a lookup table/);
    expect(() => decodeSolanaWire(wire({keys: [PAYER, MT], ixs: [{program: 1, accounts: [3], data: []}], v0Lookup: {writable: [4], readonly: []}}))).toThrow(/out of range/);
  });
  it("refuses trailing bytes, a short buffer, a signature count that is not the message's, versions above 0, non-base64", () => {
    expect(() => decodeSolanaWire(wire({keys: [PAYER, MT], ixs: [], trailing: true}))).toThrow(/trailing/);
    expect(() => decodeSolanaWire(honest().slice(0, 200))).toThrow();
    expect(() => decodeSolanaWire(wire({keys: [PAYER, MT], ixs: [], sigs: 2}))).toThrow(/number of signatures/);
    const v1 = Buffer.from(honest(), "base64"); v1[65] = 0x81;
    expect(() => decodeSolanaWire(v1.toString("base64"))).toThrow(/version 1/);
    expect(() => decodeSolanaWire("not base64!")).toThrow(/base64/);
  });
  it("base58 and base64 against known values", () => {
    expect(base58Encode(new Uint8Array(32))).toBe(SYSTEM);
    expect(base58Encode(Uint8Array.from(Buffer.from("06ddf6e1d765a193d9cbe146ceeb79ac1cb485ed5f5b37913a8cf5857eff00a9", "hex")))).toBe(TOKEN);
    expect(base58Encode(b58(MT))).toBe(MT);
    expect(Buffer.from(base64Decode("aGVsbG8=")).toString()).toBe("hello");
    expect(Buffer.from(base64Decode("aGVsbG8")).toString()).toBe("hello");
  });
});

describe("claimSwap2 on Solana", () => {
  it("passes the claimer in the ref, sends the serialized claim with 0.003 SOL of rent as maxValueOut, returns the confirmed id", async () => {
    const prov = provider(claim(honest()));
    const acct = solanaAccount({wait: async () => {}});
    const out = await new P(prov).claimSwap2(ID, acct);
    expect(prov.refs).toEqual([{intentId: "cctp:6:5:1000:X:1", sourceTxHash: "0xabc", claimer: PAYER}]);
    expect(acct.sent).toEqual([{tx: honest(), expect: {maxValueOut: "3000000"}}]);
    expect(out).toEqual({hash: "S".repeat(87), chain: "solana:mainnet", id: `${ID}.${"S".repeat(87)}.ok`});
  });

  it("claimNativeAllowance sets the rent ceiling; a negative or non-integer one is a configuration error", async () => {
    const acct = solanaAccount();
    await new P(provider(claim(honest())), {claimNativeAllowance: 1_500_000n}).claimSwap2(ID, acct);
    expect(acct.sent[0]!.expect).toEqual({maxValueOut: "1500000"});
    await expect(new P(provider(claim(honest())), {claimNativeAllowance: -1n}).claimSwap2(ID, solanaAccount())).rejects.toBeInstanceOf(Swap2ConfigurationError);
    await expect(new P(provider(claim(honest())), {claimNativeAllowance: "x"}).claimSwap2(ID, solanaAccount())).rejects.toBeInstanceOf(Swap2ConfigurationError);
  });

  it.each([
    ["a program the provider does not declare", honest([{program: 5, accounts: [], data: [104]}], [MEMO]), /calls MemoSq4/],
    ["an SPL transfer (Token declared)", honest([{program: 5, accounts: [1, 1, 0], data: [3, 1, 0, 0, 0, 0, 0, 0, 0]}], [TOKEN]), /calls the token program itself/],
    ["an SPL approve", honest([{program: 5, accounts: [1, 1, 0], data: [4, 1, 0, 0, 0, 0, 0, 0, 0]}], [TOKEN]), /calls the token program itself/],
    ["an SPL setAuthority", honest([{program: 5, accounts: [1, 0], data: [6, 2, 0]}], [TOKEN]), /calls the token program itself/],
    ["an SPL closeAccount", honest([{program: 5, accounts: [1, 0, 0], data: [9]}], [TOKEN]), /calls the token program itself/],
    ["a System transfer", honest([{program: 5, accounts: [0, 1], data: [2, 0, 0, 0, 64, 66, 15, 0, 0, 0, 0, 0]}], [SYSTEM]), /System instruction/],
    ["another fee payer", wire({keys: [OTHER, PAYER, MT], ixs: [{program: 2, accounts: [1], data: [0]}]}), /claiming account alone/],
    ["a second signer", wire({keys: [PAYER, OTHER, MT], signers: 2, ixs: [{program: 2, accounts: [1], data: [0]}]}), /claiming account alone/],
    ["a signed claim", wire({keys: [PAYER, MT], ixs: [{program: 1, accounts: [0], data: [0]}], signed: true}), /signed already/],
    ["bytes that are no transaction", Buffer.from("garbage").toString("base64"), /does not decode/],
  ])("refuses %s — nothing is signed", async (_name, tx, why) => {
    const acct = solanaAccount();
    await expect(new P(provider(claim(tx), {targets: [MT, ATA, CB, SYSTEM, TOKEN]})).claimSwap2(ID, acct)).rejects.toThrow(why);
    expect(acct.sent).toHaveLength(0);
  });

  it("refuses calldata, native value or a chain id riding along, and an empty transaction", async () => {
    for (const extra of [{data: "0x00"}, {value: "1"}, {chainId: 1}, {approvalAddress: OTHER}, {serializedTx: ""}]) {
      const acct = solanaAccount();
      await expect(new P(provider(claim(honest(), extra))).claimSwap2(ID, acct)).rejects.toBeInstanceOf(Swap2ValidationError);
      expect(acct.sent).toHaveLength(0);
    }
  });

  it("needs the provider's verifyClaim and honours its refusal (or throw)", async () => {
    await expect(new P(provider(claim(honest()), {verify: null})).claimSwap2(ID, solanaAccount())).rejects.toBeInstanceOf(Swap2UnsupportedOperationError);
    const acct = solanaAccount();
    await expect(new P(provider(claim(honest()), {verify: () => "the attested message mints to someone else"})).claimSwap2(ID, acct)).rejects.toThrow(/own check — the attested message mints to someone else/);
    await expect(new P(provider(claim(honest()), {verify: async () => { throw new Error("boom"); }})).claimSwap2(ID, acct)).rejects.toThrow(/own check — boom/);
    expect(acct.sent).toHaveLength(0);
    const seen: Array<[IntentRef, UnsignedTx]> = [];
    await new P(provider(claim(honest()), {verify: (ref, tx) => { seen.push([ref, tx]); return null; }})).claimSwap2(ID, solanaAccount());
    expect(seen[0]![0]).toEqual({intentId: "cctp:6:5:1000:X:1", sourceTxHash: "0xabc", claimer: PAYER});
    expect(seen[0]![1].serializedTx).toBe(honest());
  });

  it("refuses an EVM account, an account on another cluster, one without sendSerializedTransaction, and a claim built for another account", async () => {
    const evm = {chain: "eip155:8453", getAddress: async () => "0x1111111111111111111111111111111111111111", sendTransaction: async () => ({hash: "0x1"})};
    await expect(new P(provider(claim(honest()))).claimSwap2(ID, evm)).rejects.toBeInstanceOf(Swap2UnsupportedOperationError);
    await expect(new P(provider(claim(honest()))).claimSwap2(ID, solanaAccount({chain: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"}))).rejects.toThrow(/bound to solana:EtWT/);
    const {sendSerializedTransaction: _drop, ...plain} = solanaAccount();
    await expect(new P(provider(claim(honest()))).claimSwap2(ID, plain)).rejects.toBeInstanceOf(Swap2UnsupportedOperationError);
    const other = solanaAccount({address: OTHER});
    await expect(new P(provider(claim(honest()))).claimSwap2(ID, other)).rejects.toThrow(/claiming account alone/);
    expect(other.sent).toHaveLength(0);
  });

  it("a claim the account saw fail is an execution error; a timed-out wait keeps the id unconfirmed", async () => {
    await expect(new P(provider(claim(honest()))).claimSwap2(ID, solanaAccount({wait: async () => { throw new Error("transaction failed: custom program error 0x1"); }}))).rejects.toBeInstanceOf(Swap2ExecutionError);
    const out = await new P(provider(claim(honest()))).claimSwap2(ID, solanaAccount({wait: async () => { throw new Error("timed out after 60 s"); }}));
    expect(out.id).toBe(`${ID}.${"S".repeat(87)}`);
  });

  it("a transport error while confirming is not a failed claim: the hash comes back unconfirmed (review 2026-12-21)", async () => {
    for (const message of ["fetch failed", "request failed", "TypeError: Failed to fetch"]) {
      const out = await new P(provider(claim(honest()))).claimSwap2(ID, solanaAccount({wait: async () => { throw new Error(message); }}));
      expect(out.id, message).toBe(`${ID}.${"S".repeat(87)}`);
    }
    for (const message of ["Transaction simulation failed: InstructionError [3, Custom(6000)]", "the claim reverted"]) {
      await expect(new P(provider(claim(honest()))).claimSwap2(ID, solanaAccount({wait: async () => { throw new Error(message); }})), message).rejects.toBeInstanceOf(Swap2ExecutionError);
    }
    await expect(new P(provider(claim(honest()))).claimSwap2(ID, solanaAccount({wait: async () => { throw Object.assign(new Error("x"), {code: "reverted"}); }}))).rejects.toBeInstanceOf(Swap2ExecutionError);
  });
});

describe("EVM claims and verifyClaim", () => {
  const EVM_CLAIM: UnsignedTx = {chain: "eip155:42161", to: "0x81D40F21F12A8F0E3252Bccb954D722d4c464B64", value: "0", data: "0x57ecfd28" + "00".repeat(64), chainId: 42161, gasLimit: "260000"};
  const evmProvider = (verify?: CrossChainProvider["verifyClaim"]): CrossChainProvider => ({
    name: "cctp", enabled: () => true, supportsRoute: () => true, getQuote: async () => null, buildDeposit: async () => { throw new Error("unused"); },
    trackIntent: async () => ({state: "action-required"}), buildClaim: async () => EVM_CLAIM, claimTargets: () => [EVM_CLAIM.to],
    ...(verify ? {verifyClaim: verify} : {}),
  });
  const evmAccount = () => {
    const sent: unknown[] = [];
    return {sent, chain: "eip155:42161", getAddress: async () => "0x1111111111111111111111111111111111111111", sendTransaction: async (tx: unknown) => { sent.push(tx); return {hash: "0xc1"}; }};
  };

  it("run when the provider has it: a refusal stops the EVM claim; the ref carries no claimer", async () => {
    const acct = evmAccount();
    await expect(new P(evmProvider(() => "the attested message mints to 0x9999")).claimSwap2(ID, acct)).rejects.toThrow(/own check — the attested message mints to 0x9999/);
    expect(acct.sent).toHaveLength(0);
    const refs: IntentRef[] = [];
    const ok = evmAccount();
    await new P(evmProvider((ref) => { refs.push(ref); return null; })).claimSwap2(ID, ok);
    expect(refs).toEqual([{intentId: "cctp:6:5:1000:X:1", sourceTxHash: "0xabc"}]);
    expect(ok.sent).toHaveLength(1);
  });

  it("without one, the EVM claim is unchanged", async () => {
    const acct = evmAccount();
    await new P(evmProvider()).claimSwap2(ID, acct);
    expect(acct.sent).toHaveLength(1);
  });
});
