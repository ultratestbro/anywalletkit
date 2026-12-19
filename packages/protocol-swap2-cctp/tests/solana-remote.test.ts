// A Base → Solana claim through a backend: the claiming account crosses the wire to the server's provider (`claimer`),
// the server's claim comes back as a serialized Solana transaction, and the app's own check (`cctpPins.verifyClaim`)
// refuses one whose attested message pays someone else — before anything is signed.
import {describe, expect, it} from "vitest";
import {remoteProvider} from "@anywalletkit/protocol-swap2-core/remote";
import {createSwap2Handler} from "@anywalletkit/protocol-swap2-core/server";
import {SingleProviderSwap2} from "@anywalletkit/protocol-swap2-core/swap2/single";
import type {SerializedExecutionExpectation} from "@anywalletkit/protocol-swap2-core";
import type {CrossChainProvider, IntentRef, UnsignedTx} from "@anywalletkit/protocol-swap2-core/types";
import {CCTP_SOLANA} from "../src/config.js";
import {cctpPins} from "../src/provider.js";
import {associatedTokenAddress, bytesOfHex, compile, createAtaIdempotent, receiveMessage, setComputeUnitLimit, setComputeUnitPrice, wireOf} from "../src/solana.js";
import {BLOCKHASH, SOL_RECIPIENT, SOL_WALLET, baseToSolanaMessage, iris, makeSolana} from "./solana-fixtures.js";

const ATTACKER_SOL = "Fg6PaFpoGXkYsidMpWTK6W2BeZ7FEfcYkg476zPFsLnS";
const SRC_TX = `0x${"ab".repeat(32)}`;

function backend(evil = false) {
  const {p} = makeSolana({message: iris(baseToSolanaMessage())}, {simulate: {credit: 9_998_700n}});
  const refs: IntentRef[] = [];
  const spy: CrossChainProvider = {
    ...p,
    async buildClaim(ref) {
      refs.push(ref);
      if (!evil) return p.buildClaim!(ref);
      // A compromised server: the same shape, but a message minting to another USDC account.
      const message = bytesOfHex(baseToSolanaMessage({owner: ATTACKER_SOL}));
      const ixs = [setComputeUnitLimit(300_000), setComputeUnitPrice(100_000n), createAtaIdempotent(ref.claimer!, ATTACKER_SOL),
        receiveMessage({payer: ref.claimer!, message, attestation: new Uint8Array(130), recipientTokenAccount: associatedTokenAddress(ATTACKER_SOL), feeRecipientTokenAccount: "6zNSMmZGMhNyqZMHkx2L63DLuqh5qoqBhaQJPJD7Fvt3"})];
      return {chain: "solana:mainnet", to: CCTP_SOLANA.messageTransmitter, value: "0", serializedTx: wireOf(compile(ref.claimer!, {blockhash: BLOCKHASH, lastValidBlockHeight: 1n}, ixs, {lookupTable: true}))} satisfies UnsignedTx;
    },
  };
  const handle = createSwap2Handler<string>({providers: [spy], sealSecret: "test-seal-secret-that-is-at-least-32-bytes-long", guard: () => {}, subject: () => "alice"});
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const res = await handle(String(url).split("/").pop()!, JSON.parse(String(init.body)), "alice");
    return new Response(JSON.stringify(res.body), {status: res.status, headers: {"content-type": "application/json"}});
  }) as unknown as typeof fetch;
  return {refs, stub: remoteProvider({name: "cctp", baseUrl: "https://backend.example/api/v2/swap2", fetchImpl, ...cctpPins})};
}

class Engine extends SingleProviderSwap2 {
  constructor(readonly provider: CrossChainProvider) { super(undefined, {fromChain: "eip155:8453", skipAccountChainCheck: true}); }
  protected override chainSupported(): boolean { return true; }
}
const account = () => {
  const sent: Array<{tx: string; expect: SerializedExecutionExpectation}> = [];
  return {
    sent, chain: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", getAddress: async () => SOL_WALLET,
    sendTransaction: async () => { throw new Error("never"); },
    sendSerializedTransaction: async (tx: string, expect: SerializedExecutionExpectation) => { sent.push({tx, expect}); return {hash: "S".repeat(87)}; },
  };
};

describe("Base → Solana claim through a backend", () => {
  async function claimId(stub: CrossChainProvider): Promise<string> {
    // A live quote from the backend: its intent id carries the server's token, which the claim action requires.
    const q = (await stub.getQuote({sourceChain: "eip155:8453", sourceToken: "USDC", destChain: "solana:mainnet", destToken: CCTP_SOLANA.usdc, amountIn: "10000000", destAddress: SOL_RECIPIENT, dry: false, sender: "0x4444444444444444444444444444444444444444"}))!;
    expect(q.intentId).toMatch(new RegExp(`^cctp:6:5:1000:${SOL_RECIPIENT}:10000000~[0-9a-f]{32}$`));
    return `awk1.cctp.${encodeURIComponent(q.intentId)}.${SRC_TX}`;
  }

  it("the claimer reaches the server's provider; the server's honest claim passes the app's check and is sent", async () => {
    const {refs, stub} = backend();
    expect(stub.verifyClaim).toBe(cctpPins.verifyClaim);
    const id = await claimId(stub);
    const acct = account();
    const out = await new Engine(stub).claimSwap2(id, acct);
    expect(refs).toEqual([{intentId: `cctp:6:5:1000:${SOL_RECIPIENT}:10000000`, sourceTxHash: SRC_TX, claimer: SOL_WALLET}]);
    expect(acct.sent).toHaveLength(1);
    expect(acct.sent[0]!.expect).toEqual({maxValueOut: "3000000"});
    expect(out.chain).toBe("solana:mainnet");
  });

  it("a server claim whose message mints to another account is refused by the app's own check; nothing is signed", async () => {
    const {stub} = backend(true);
    const id = await claimId(stub);
    const acct = account();
    await expect(new Engine(stub).claimSwap2(id, acct)).rejects.toThrow(/own check — .*(mints to|recipient's USDC account)/);
    expect(acct.sent).toHaveLength(0);
  });
});
