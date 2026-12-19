/**
 * Against Solana mainnet and Circle's API, read-only and opt-in: `CCTP_LIVE=1 pnpm vitest run tests/solana-live.test.ts`
 * (the public https://api.mainnet-beta.solana.com, or `SOLANA_RPC_URL`). Nothing is signed or sent: accounts are read
 * and transactions simulated with `sigVerify: false` and `replaceRecentBlockhash: true`.
 *
 * - the two programs exist and are executable; the state PDAs this package derives hold what `config.ts` records;
 * - the token pairs of Base and Ethereum point at the LocalToken of the USDC mint;
 * - the claim's lookup table is frozen and holds exactly the pinned addresses;
 * - a `deposit_for_burn` the provider builds (Solana → Base, 10 USDC) simulates cleanly from
 *   9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM — a large exchange wallet with SOL and a USDC account for years (it
 *   held 1 194.6 USDC on 2026-12-19; the same wallet the tx-preview-solana live test uses);
 * - a claim of an already-received Base → Solana message (Iris, recorded) gets as far as the used-nonce account
 *   ("already in use"): our accounts 0–4 and the instruction data are what the program reads.
 */
import {describe, expect, it} from "vitest";
import {readFileSync} from "node:fs";
import {CCTP_SOLANA, TOKEN_MESSENGER_V2} from "../src/config.js";
import {cctpProvider} from "../src/provider.js";
import {
  ACCOUNT_DISCRIMINATORS, BURN_COMPUTE_UNITS, CLAIM_LOOKUP_TABLE, CLAIM_LOOKUP_TABLE_ADDRESSES, associatedTokenAddress, bytesOfHex, cctpSolanaAccounts, compile,
  createAtaIdempotent, evmBytes32, hexOf, parseCctpMessage, pubkeyBytes, pubkeyString, receiveMessage, remoteTokenMessengerPda, setComputeUnitLimit,
  setComputeUnitPrice, tokenPairPda, usedNoncePda, wireOf,
} from "../src/solana.js";

const live = process.env.CCTP_LIVE === "1";
const RPC = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";
const HOLDER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const ETH_USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";

async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(RPC, {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({jsonrpc: "2.0", id: 1, method, params})});
    const j = (await r.json().catch(() => ({}))) as {result?: T; error?: {message?: string}};
    if (j.result !== undefined) return j.result;
    if (attempt >= 5) throw new Error(`${method}: ${j.error?.message ?? r.status}`);
    await new Promise((res) => setTimeout(res, 2_000));
  }
}
type Raw = {owner: string; executable: boolean; data: [string, string]} | null;
const accounts = async (list: string[]) => (await rpc<{value: Raw[]}>("getMultipleAccounts", [list, {encoding: "base64"}])).value.map((a) => (a ? {...a, bytes: Buffer.from(a.data[0], "base64")} : null));

describe.skipIf(!live)("live: CCTP V2 on Solana mainnet (read-only)", () => {
  it("programs executable; state PDAs, token pairs and remote messengers as recorded", async () => {
    const a = cctpSolanaAccounts();
    const [mt, tmm, mtState, tm, local, custody, remote6, remote0, pair6, pair0] = await accounts([
      CCTP_SOLANA.messageTransmitter, CCTP_SOLANA.tokenMessengerMinter, a.messageTransmitterState, a.tokenMessengerState, a.localToken, a.custody,
      remoteTokenMessengerPda(6), remoteTokenMessengerPda(0), tokenPairPda(6, evmBytes32(BASE_USDC)), tokenPairPda(0, evmBytes32(ETH_USDC)),
    ]);
    expect(mt).toMatchObject({executable: true, owner: "BPFLoaderUpgradeab1e11111111111111111111111"});
    expect(tmm).toMatchObject({executable: true, owner: "BPFLoaderUpgradeab1e11111111111111111111111"});
    expect(hexOf(mtState!.bytes.subarray(0, 8))).toBe(ACCOUNT_DISCRIMINATORS.MessageTransmitter);
    expect(mtState!.bytes.readUInt32LE(137)).toBe(5);
    expect(hexOf(tm!.bytes.subarray(0, 8))).toBe(ACCOUNT_DISCRIMINATORS.TokenMessenger);
    expect(hexOf(local!.bytes.subarray(0, 8))).toBe(ACCOUNT_DISCRIMINATORS.LocalToken);
    expect(pubkeyString(local!.bytes.subarray(8, 40))).toBe(a.custody);
    expect(pubkeyString(local!.bytes.subarray(40, 72))).toBe(CCTP_SOLANA.usdc);
    expect(custody!.owner).toBe("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
    expect(pubkeyString(custody!.bytes.subarray(0, 32))).toBe(CCTP_SOLANA.usdc);
    expect(pubkeyString(custody!.bytes.subarray(32, 64))).toBe(a.tokenMinter);
    for (const [r, domain] of [[remote6, 6], [remote0, 0]] as const) {
      expect(r!.bytes.readUInt32LE(8)).toBe(domain);
      expect(hexOf(r!.bytes.subarray(12, 44))).toBe(hexOf(evmBytes32(TOKEN_MESSENGER_V2)));
    }
    // TokenPair {remote_domain u32, remote_token, local_token, bump}: the remote USDC → the LocalToken of Solana's USDC.
    for (const [pair, domain, token] of [[pair6, 6, BASE_USDC], [pair0, 0, ETH_USDC]] as const) {
      expect(hexOf(pair!.bytes.subarray(0, 8))).toBe(ACCOUNT_DISCRIMINATORS.TokenPair);
      expect(pair!.bytes.readUInt32LE(8)).toBe(domain);
      expect(hexOf(pair!.bytes.subarray(12, 44))).toBe(hexOf(evmBytes32(token)));
      expect(pubkeyString(pair!.bytes.subarray(44, 76))).toBe(a.localToken);
    }
  });

  it("the claim's lookup table is frozen and holds exactly the pinned addresses", async () => {
    const [lut] = await accounts([CLAIM_LOOKUP_TABLE]);
    expect(lut!.owner).toBe("AddressLookupTab1e1111111111111111111111111");
    expect(lut!.bytes.readBigUInt64LE(4)).toBe((1n << 64n) - 1n); // never deactivated
    expect(lut!.bytes[21]).toBe(0); // no authority: frozen
    const entries = [];
    for (let o = 56; o + 32 <= lut!.bytes.length; o += 32) entries.push(pubkeyString(lut!.bytes.subarray(o, o + 32)));
    expect(entries).toEqual(CLAIM_LOOKUP_TABLE_ADDRESSES);
  });

  it("deposit_for_burn built by the provider (Solana → Base, Fast and Standard, 10 USDC) simulates cleanly", async () => {
    const p = cctpProvider({rpcUrls: {"solana:mainnet": RPC}});
    for (const routeId of ["standard", "fast"]) {
      const reasons: string[] = [];
      const q = await p.getQuote({sourceChain: "solana:mainnet", sourceToken: "USDC", destChain: "eip155:8453", destToken: BASE_USDC, amountIn: "10000000", destAddress: "0x000000000000000000000000000000000000dEaD", dry: false, sender: HOLDER, routeId, onRefusal: (r) => reasons.push(r)});
      expect(q, reasons.join("; ")).not.toBeNull();
      const wire = q!.txRequest!.serializedTx!;
      expect(Buffer.from(wire, "base64").length).toBeLessThanOrEqual(1232);
      const sim = await rpc<{value: {err: unknown; logs: string[]; unitsConsumed: number}}>("simulateTransaction", [wire, {encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed"}]);
      expect(sim.value.err, sim.value.logs.slice(-6).join("\n")).toBeNull();
      expect(sim.value.logs.some((l) => /Instruction: DepositForBurn/.test(l))).toBe(true);
      expect(sim.value.unitsConsumed).toBeLessThan(BURN_COMPUTE_UNITS);
      console.log(`burn ${routeId}: ${Buffer.from(wire, "base64").length} bytes, ${sim.value.unitsConsumed} CU, maxFee ${q!.providerData!.maxFee}, ETA ${q!.etaSeconds}s`);
    }
  }, 60_000);

  it("a claim of a received Base → Solana message reaches the used-nonce account (already in use)", async () => {
    const msg = JSON.parse(readFileSync(new URL("./fixtures-live/iris-base-to-solana-fast.json", import.meta.url), "utf8")).messages[0];
    const message = bytesOfHex(msg.message);
    const m = parseCctpMessage(message)!;
    const [used] = await accounts([usedNoncePda(m.nonce)]);
    expect(used!.owner).toBe(CCTP_SOLANA.messageTransmitter);
    const tm = (await accounts([cctpSolanaAccounts().tokenMessengerState]))[0]!;
    const fee = associatedTokenAddress(pubkeyString(tm.bytes.subarray(109, 141)));
    const recipientTa = pubkeyString(m.body.mintRecipient);
    const latest = await rpc<{value: {blockhash: string; lastValidBlockHeight: number}}>("getLatestBlockhash", [{commitment: "confirmed"}]);
    const wire = wireOf(compile(HOLDER, {blockhash: latest.value.blockhash, lastValidBlockHeight: BigInt(latest.value.lastValidBlockHeight)}, [
      setComputeUnitLimit(300_000), setComputeUnitPrice(1n), createAtaIdempotent(HOLDER, HOLDER),
      receiveMessage({payer: HOLDER, message, attestation: bytesOfHex(msg.attestation), recipientTokenAccount: recipientTa, feeRecipientTokenAccount: fee}),
    ], {lookupTable: true}));
    expect(Buffer.from(wire, "base64").length).toBeLessThanOrEqual(1232);
    const sim = await rpc<{value: {err: unknown; logs: string[]}}>("simulateTransaction", [wire, {encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed"}]);
    expect(sim.value.err).not.toBeNull();
    expect(sim.value.logs.join("\n")).toMatch(/Instruction: ReceiveMessage[\s\S]*already in use/);
    console.log(`claim: ${Buffer.from(wire, "base64").length} bytes; ${sim.value.logs.filter((l) => /already in use|Instruction:/.test(l)).join(" | ")}`);
    expect(pubkeyBytes(recipientTa)).toHaveLength(32);
  }, 60_000);
});
