// Real Nordstern answers (fixtures/quotes, recorded 2026-12-09 for a throwaway recipient; how, in each file's note),
// three per router build — native in, token → native, token → token — plus Monad's native in and a 24-leg split route.
// Replayed here: the header decoder reads each one as the request and the chain said, the module asks byte for byte
// what was recorded, every check passes unchanged, and the same answer with one field changed is refused by that check.
import {afterEach, describe, expect, it, vi} from "vitest";
import {keccak256, type Hex} from "viem";
import type {Swap2RefusalInfo} from "@anywalletkit/protocol-swap2-core/errors";
import type {QuoteParams} from "@anywalletkit/protocol-swap2-core/types";
import {NORDSTERN_CHAINS, NORDSTERN_EXECUTORS_OBSERVED, NORDSTERN_NATIVE, NORDSTERN_ROUTER_BUILDS, NORDSTERN_SWAP_SELECTOR, type NordsternRouterBuild} from "../src/pins.js";
import {nordsternProvider} from "../src/provider.js";
import {checkNordsternTransaction, decodeNordsternHeader, nordsternMinimum, nordsternVerifyQuote} from "../src/router.js";
import {ATTACKER, RECORDINGS, RPC, ZERO, replay, routerCode, type Recording, type Stub} from "./helpers.js";

afterEach(() => vi.unstubAllGlobals());

const native = (t: string) => t.toLowerCase() === NORDSTERN_NATIVE.toLowerCase();
const token = (t: string) => (native(t) ? ZERO : t);
const kind = (r: Recording) => (native(r.request.src) ? "native in" : native(r.request.dst) ? "native out" : "token in");
/** Unlisted tokens carry their decimals; the recipient is the recording's throwaway address, which also signs. */
const paramsOf = (r: Recording, dry: boolean): QuoteParams => ({
  sourceChain: `eip155:${r.request.chainId}`, destChain: `eip155:${r.request.chainId}`, sourceToken: token(r.request.src), sourceDecimals: 18, destToken: token(r.request.dst),
  amountIn: r.request.amount, destAddress: r.request.recipient, refundAddress: r.request.recipient, sender: r.request.recipient, slippageBps: r.request.slippageBps, dry,
}) as QuoteParams;
const patch = (data: string, byteOffset: number, hexBytes: string) => `0x${data.slice(2, 2 + byteOffset * 2)}${hexBytes}${data.slice(2 + byteOffset * 2 + hexBytes.length)}`;

async function quoteOf(r: Recording, dry: boolean, o: Stub = {}) {
  const queries: string[] = [];
  vi.stubGlobal("fetch", replay(r, o, queries));
  const refusals: {why: string; info?: Swap2RefusalInfo}[] = [];
  const provider = nordsternProvider({enabled: true, rpcUrls: RPC});
  const params = {...paramsOf(r, dry), onRefusal: (why: string, info?: Swap2RefusalInfo) => refusals.push({why, ...(info ? {info} : {})})};
  const quote = await provider.getQuote(params);
  const why = refusals.map((x) => x.why).join("; ");
  return {provider, params, quote, queries, why, code: /\[([a-z0-9-]+)\]$/.exec(why)?.[1], reason: refusals[0]?.info?.reason};
}

describe("the recordings", () => {
  it("cover every router build with a native-in, a native-out and a token-in answer", () => {
    const seen = new Map<NordsternRouterBuild, Set<string>>();
    for (const r of RECORDINGS) seen.set(r.build, (seen.get(r.build) ?? new Set()).add(kind(r)));
    for (const build of Object.keys(NORDSTERN_ROUTER_BUILDS) as NordsternRouterBuild[]) expect([...(seen.get(build) ?? [])].sort(), build).toEqual(["native in", "native out", "token in"]);
    expect(RECORDINGS.map((r) => r.name)).toHaveLength(14);
  });

  it("were taken on the pinned routers, whose recorded code hashes to the pinned build", () => {
    for (const r of RECORDINGS) {
      const chain = NORDSTERN_CHAINS[r.request.chainId]!;
      expect(chain.build, r.name).toBe(r.build);
      expect(r.answer.body.tx.to, r.name).toBe(chain.router);
      expect(r.chain.routerCodeHash, r.name).toBe(NORDSTERN_ROUTER_BUILDS[r.build].codeHash);
      expect(keccak256(routerCode(r.build) as Hex), r.name).toBe(NORDSTERN_ROUTER_BUILDS[r.build].codeHash);
      // The executor of the day is the one the pins file lists as observed (not a pin: only a record).
      expect(NORDSTERN_EXECUTORS_OBSERVED[r.request.chainId], r.name).toMatchObject({address: r.chain.executor, codeHash: r.chain.executorCodeHash, size: r.chain.executorSize});
    }
  });

  it("use a throwaway recipient that is no contract of the swap", () => {
    const recipients = new Set(RECORDINGS.map((r) => r.request.recipient));
    expect([...recipients]).toEqual(["0x624A2aFC5E24F4780d49cB5DC79515B49e1f8Fa2"]);
  });
});

describe.each(RECORDINGS)("$name (build $build)", (r) => {
  const h = () => decodeNordsternHeader(r.answer.body.tx.data);

  it("the header decodes to the request and to what the answer states", () => {
    const data: string = r.answer.body.tx.data;
    expect(data.slice(0, 10)).toBe(NORDSTERN_SWAP_SELECTOR);
    const header = h();
    expect(header.amountIn.toString()).toBe(r.request.amount);
    expect(header.amountIn.toString()).toBe(r.answer.body.fromAmount);
    expect(header.minAmountOut.toString()).toBe(r.answer.body.minToAmount);
    expect(header.recipient).toBe(r.request.recipient);
    expect(header.tokenIn).toBe(r.request.src);
    expect(header.tokenOut).toBe(r.request.dst);
    expect(header.executor).toBe(r.chain.executor);
    // In every recording the first receiver is the executor (for a native input the router requires it).
    expect(header.firstTokenReceiver).toBe(header.executor);
    expect(header.programBytes).toBe((data.length - 2) / 2 - 139);
    expect(header.programBytes).toBeGreaterThan(0);
    // The value is the input for a native sale, zero for a token sale.
    expect(r.answer.body.tx.value).toBe(native(r.request.src) ? r.request.amount : "0");
    // The API's minimum is its documented formula at the recorded 0.5 %.
    expect(header.minAmountOut).toBe(nordsternMinimum(BigInt(r.answer.body.toAmount), 50));
    // The answer has no fee field and echoes the request.
    expect(Object.keys(r.answer.body).sort()).toEqual(["dst", "fromAmount", "gasEstimate", "minToAmount", "simulationBlock", "src", "swaps", "toAmount", "tx"]);
  });

  it("the module asks exactly what was recorded, and the dry quote reads the answer's amounts", async () => {
    const {quote, queries, why} = await quoteOf(r, true);
    expect(why).toBe("");
    expect(queries).toEqual([r.request.query]);
    expect(quote).toMatchObject({sourceAmount: r.request.amount, destAmount: r.answer.body.toAmount, minDestAmount: r.answer.body.minToAmount, gasEstimate: r.answer.body.gasEstimate, gasEstimateSource: "venue"});
    expect(quote!.txRequest).toBeUndefined();
    expect(nordsternVerifyQuote(paramsOf(r, true), quote!)).toBeNull();
  });

  it("the execution quote passes every check, shows what the recorded simulation paid, and passes the pre-signing check", async () => {
    const {provider, params, quote, why} = await quoteOf(r, false);
    expect(why).toBe("");
    const paid = BigInt(r.simulated.out), quoted = BigInt(r.answer.body.toAmount);
    expect(quote!.destAmount).toBe((paid < quoted ? paid : quoted).toString());
    expect(quote!.minDestAmount).toBe(r.answer.body.minToAmount);
    expect(quote!.txRequest).toMatchObject({to: NORDSTERN_CHAINS[r.request.chainId]!.router, data: r.answer.body.tx.data, value: r.answer.body.tx.value, chainId: r.request.chainId, venueGas: r.answer.body.gasEstimate});
    expect(quote!.txRequest!.approvalAddress).toBe(native(r.request.src) ? undefined : NORDSTERN_CHAINS[r.request.chainId]!.router);
    expect(quote!.providerData).toMatchObject({executor: r.chain.executor, sender: r.request.recipient, simulated: "swap", simulatedOut: r.simulated.out});
    expect(nordsternVerifyQuote(params, quote!)).toBeNull();
    const tx = await provider.buildDeposit(quote!);
    await expect(provider.preflightDeposit!(quote!, tx)).resolves.toBeUndefined();
  });

  it("the recorded simulation paid at least the minimum and within 1 bp of the quote", () => {
    const paid = BigInt(r.simulated.out), quoted = BigInt(r.answer.body.toAmount), min = BigInt(r.answer.body.minToAmount);
    expect(paid).toBeGreaterThanOrEqual(min);
    const off = paid > quoted ? paid - quoted : quoted - paid;
    expect(off * 10_000n).toBeLessThan(quoted);
  });

  it("is refused once a header field differs from the request — each by its own check", async () => {
    const data: string = r.answer.body.tx.data;
    const withData = (d: string): Stub => ({tamperBody: (b) => ({...b, tx: {...(b.tx as object), data: d}})});
    const other = ATTACKER.slice(2).toLowerCase();
    const header = h();
    expect(await quoteOf(r, false, withData(patch(data, 79, other)))).toMatchObject({quote: null, code: "recipient", reason: "recipient_mismatch"});
    expect(await quoteOf(r, false, withData(patch(data, 26, (header.amountIn + 1n).toString(16).padStart(32, "0"))))).toMatchObject({quote: null, code: "amount-in", reason: "price_check_failed"});
    expect(await quoteOf(r, false, withData(patch(data, 42, (header.minAmountOut - 1n).toString(16).padStart(32, "0"))))).toMatchObject({quote: null, code: "minimum-slippage", reason: "price_check_failed"});
    expect(await quoteOf(r, false, withData(patch(data, 99, other)))).toMatchObject({quote: null, code: "token-in", reason: "policy_refused"});
    expect(await quoteOf(r, false, withData(patch(data, 119, other)))).toMatchObject({quote: null, code: "token-out", reason: "policy_refused"});
    expect(await quoteOf(r, false, withData(`0x00000000${data.slice(10)}`))).toMatchObject({quote: null, code: "selector", reason: "policy_refused"});
    expect(await quoteOf(r, false, withData(data.slice(0, 2 + 138 * 2)))).toMatchObject({quote: null, code: "calldata-length", reason: "policy_refused"});
    expect(await quoteOf(r, false, {tamperBody: (b) => ({...b, tx: {...(b.tx as object), to: header.executor}})})).toMatchObject({quote: null, code: "router-mismatch", reason: "vault_mismatch"});
    expect(await quoteOf(r, false, {tamperBody: (b) => ({...b, tx: {...(b.tx as object), value: (BigInt(r.answer.body.tx.value) + 1n).toString()}})})).toMatchObject({quote: null, code: native(r.request.src) ? "native-value" : "token-value", reason: "price_check_failed"});
    expect(await quoteOf(r, false, {tamperBody: (b) => ({...b, convenienceFee: 0.5, convenienceFeeAmount: "1", convenienceFeeRecipient: ATTACKER})})).toMatchObject({quote: null, code: "fee-field", reason: "policy_refused"});
  });

  it("is refused when the chain's router code is another build's, and when the swap would revert at its minimum", async () => {
    const wrong: NordsternRouterBuild = r.build === "B" ? "C" : "B";
    expect(await quoteOf(r, false, {routerCodeAt: routerCode(wrong)})).toMatchObject({quote: null, code: "router-code", reason: "vault_mismatch"});
    expect(await quoteOf(r, false, {ethCall: "revert-min", simulate: "revert-min"})).toMatchObject({quote: null, code: "simulation-minimum", reason: "price_check_failed"});
  });

  it("checkNordsternTransaction alone accepts it for the request and for no other recipient or chain", () => {
    const tx = {to: r.answer.body.tx.to as string, data: r.answer.body.tx.data as string, value: BigInt(r.answer.body.tx.value)};
    const min = BigInt(r.answer.body.minToAmount);
    const expected = {chainId: r.request.chainId, tokenIn: token(r.request.src), tokenOut: token(r.request.dst), amountIn: BigInt(r.request.amount), recipient: r.request.recipient, slippageMinimum: min, minToAmount: min};
    expect(checkNordsternTransaction(tx, expected).recipient).toBe(r.request.recipient);
    expect(() => checkNordsternTransaction(tx, {...expected, recipient: ATTACKER})).toThrow(/\[recipient\]$/);
    const elsewhere = Number(Object.keys(NORDSTERN_CHAINS).find((id) => NORDSTERN_CHAINS[Number(id)]!.router !== tx.to));
    expect(() => checkNordsternTransaction(tx, {...expected, chainId: elsewhere})).toThrow(/\[router-mismatch\]$/);
  });
});

describe("the split route (base-eth-usdc-large)", () => {
  const r = RECORDINGS.find((x) => x.name === "base-eth-usdc-large")!;
  it("is 24 legs in 2,339 bytes of calldata — far under the 64 KB the decoder takes — with a gas figure the engine can use as a floor", () => {
    expect(r.answer.body.swaps).toHaveLength(24);
    expect((r.answer.body.tx.data.length - 2) / 2).toBe(2339);
    expect(decodeNordsternHeader(r.answer.body.tx.data).skipped).toBe(0x26);
    expect(Number(r.answer.body.gasEstimate)).toBeGreaterThan(6_000_000);
  });
  it("paid 3,101 units MORE than quoted in its recorded simulation: the quote is not a hard ceiling, and the module never shows more than the quote", async () => {
    expect(BigInt(r.simulated.out) - BigInt(r.answer.body.toAmount)).toBe(3_101n);
    const {quote} = await quoteOf(r, false);
    expect(quote!.destAmount).toBe(r.answer.body.toAmount);
  });
});
