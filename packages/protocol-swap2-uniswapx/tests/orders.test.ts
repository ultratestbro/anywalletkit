import {describe, expect, it} from "vitest";
import {refusalOf} from "@anywalletkit/protocol-swap2-core/errors";
import {checkUniswapXOrder, decodeUniswapXOrder, encodeUniswapXOrder, uniswapXOrderFromTypedData, uniswapXSigningHash, uniswapXTypedData, type UniswapXOrder, type UniswapXOrderType} from "../src/orders.js";
import {uniswapXOrderHash} from "../src/provider.js";
// Built with @uniswap/uniswapx-sdk 3.x (Cosigned{V2Dutch,V3Dutch}Order): serialize(), hash(), and the
// EIP-712 digest of permitData(). Generator: scripts/sdk-vectors.cjs.
import vectors from "./vectors/sdk-orders.json" with {type: "json"};

const ME = "0x4444444444444444444444444444444444444444";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const WETH = "0x4200000000000000000000000000000000000006";
const V = vectors as Record<UniswapXOrderType, {chainId: number; encoded: string; hash: string; digest: string}>;
const NOW = 1_797_999_800;
const reactorOf = (o: UniswapXOrder) => o.info.reactor;
const expectOf = (o: UniswapXOrder, over: Partial<Parameters<typeof checkUniswapXOrder>[1]> = {}) => ({
  chainId: 8453, reactor: reactorOf(o), cosigner: o.cosigner, swapper: ME, tokenIn: USDC, amountIn: 1_000_000n, tokenOut: WETH, recipient: ME, minAmountOut: 396_000_000_000_000n, now: NOW, maxLifetime: 600, ...over,
});

describe("UniswapX order encoding (SDK vectors)", () => {
  for (const type of ["Dutch_V2", "Dutch_V3"] as const) {
    it(`${type}: decodes, re-encodes byte for byte, and hashes as the SDK does`, () => {
      const v = V[type];
      const order = decodeUniswapXOrder(type, v.encoded);
      expect(encodeUniswapXOrder(order)).toBe(v.encoded.toLowerCase());
      expect(uniswapXOrderHash(order, v.chainId)).toBe(v.hash);
      expect(uniswapXSigningHash(order, v.chainId)).toBe(v.digest);
    });
    it(`${type}: reads the order back from its typed data (no cosigner data in the witness)`, () => {
      const v = V[type];
      const order = decodeUniswapXOrder(type, v.encoded);
      const back = uniswapXOrderFromTypedData(JSON.stringify(uniswapXTypedData(order, v.chainId)), v.chainId);
      expect(uniswapXSigningHash(back, v.chainId)).toBe(v.digest);
    });
  }

  it("refuses another type's encoding, trailing bytes and a non-canonical encoding", () => {
    expect(() => decodeUniswapXOrder("Dutch_V2", V.Dutch_V3.encoded)).toThrow(/not a (canonical )?Dutch_V2/);
    expect(() => decodeUniswapXOrder("Dutch_V3", `${V.Dutch_V3.encoded}00000000`)).toThrow(/canonical/);
    expect(() => decodeUniswapXOrder("Dutch_V3", "0x12")).toThrow(/not a Dutch_V3/);
  });

  it("refuses typed data that adds to or changes the order it describes", () => {
    const order = decodeUniswapXOrder("Dutch_V3", V.Dutch_V3.encoded);
    const td = uniswapXTypedData(order, 8453);
    const extra = JSON.parse(JSON.stringify(td));
    extra.message.witness.extra = "1";
    expect(() => uniswapXOrderFromTypedData(JSON.stringify(extra), 8453)).toThrow(/not exactly the order/);
    const otherChain = JSON.stringify({...td, domain: {...td.domain, chainId: 1}});
    expect(() => uniswapXOrderFromTypedData(otherChain, 8453)).toThrow(/Permit2 domain/);
  });
});

describe("checkUniswapXOrder", () => {
  const v3 = () => decodeUniswapXOrder("Dutch_V3", V.Dutch_V3.encoded) as Extract<UniswapXOrder, {type: "Dutch_V3"}>;
  const v2 = () => decodeUniswapXOrder("Dutch_V2", V.Dutch_V2.encoded) as Extract<UniswapXOrder, {type: "Dutch_V2"}>;

  it("accepts each type and returns the floor the reactor never pays under", () => {
    expect(checkUniswapXOrder(v3(), expectOf(v3())).floor).toBe(396_000_000_000_000n); // minAmount
    expect(checkUniswapXOrder(v2(), expectOf(v2(), {chainId: 1})).floor).toBe(396_000_000_000_000n); // endAmount
  });

  const cases: [string, () => UniswapXOrder, Partial<Parameters<typeof checkUniswapXOrder>[1]>, RegExp, string][] = [
    ["another reactor", v3, {reactor: "0x0000000015757c461808EA25Eb309638B62681cf"}, /not the pinned Dutch_V3 reactor/, "vault_mismatch"],
    ["another swapper", v3, {swapper: "0x5555555555555555555555555555555555555555"}, /swapper is not the signing account/, "policy_refused"],
    ["another recipient", v3, {recipient: "0x5555555555555555555555555555555555555555"}, /pays another recipient/, "recipient_mismatch"],
    ["another output token", v3, {tokenOut: USDC}, /buys another token/, "price_check_failed"],
    ["another input token", v3, {tokenIn: WETH}, /sells another token/, "price_check_failed"],
    ["a floor under the minimum", v3, {minAmountOut: 396_000_000_000_001n}, /under the minimum/, "price_check_failed"],
    ["another cosigner (it would pick the decay start and the exclusive filler)", v3, {cosigner: "0x4449Cd34d1eb1FEDCF02A1Be3834FfDe8E6A6180"}, /names cosigner .* not the one pinned/, "policy_refused"],
    ["a passed deadline", v3, {now: 1_798_000_000}, /deadline has passed/, "quote_expired"],
    ["a far deadline", v3, {now: 1_797_990_000}, /more than 600 s/, "policy_refused"],
    ["a V3 maxAmount above the input (gas adjustment may raise the pull)", () => { const o = v3(); o.input.maxAmount += 1n; return o; }, {}, /input is not exactly/, "price_check_failed"],
    ["a V3 input curve", () => { const o = v3(); o.input.curve = {relativeBlocks: 1n, relativeAmounts: [-5n]}; return o; }, {}, /input decays/, "policy_refused"],
    ["a V2 input that decays", () => { const o = v2(); o.input.endAmount += 1n; return o; }, {chainId: 1}, /input is not exactly/, "price_check_failed"],
    ["a V2 output that grows over the auction", () => { const o = v2(); o.outputs[0]!.endAmount = o.outputs[0]!.startAmount + 1n; return o; }, {chainId: 1}, /output grows/, "policy_refused"],
    ["a V3 output curve longer than 16 points", () => { const o = v3(); o.outputs[0]!.curve = {relativeBlocks: 0n, relativeAmounts: Array.from({length: 17}, () => 0n)}; return o; }, {}, /curve is longer/, "policy_refused"],
    ["a V3 output that starts under its own minimum", () => { const o = v3(); o.outputs[0]!.startAmount = o.outputs[0]!.minAmount - 1n; return o; }, {}, /starts under its own minimum/, "policy_refused"],
    ["a second (fee) output", () => { const o = v3(); o.outputs.push({...o.outputs[0]!, recipient: "0x5555555555555555555555555555555555555555"}); return o; }, {}, /2 outputs/, "policy_refused"],
    ["an additional validation contract", () => { const o = v3(); o.info.additionalValidationContract = "0x5555555555555555555555555555555555555555"; return o; }, {}, /additional validation/, "policy_refused"],
  ];
  for (const [name, make, over, why, reason] of cases) {
    it(`refuses ${name}`, () => {
      const o = make();
      const err = (() => { try { checkUniswapXOrder(o, expectOf(o, over)); } catch (e) { return e; } return null; })();
      expect((err as Error)?.message).toMatch(why);
      expect(refusalOf(err)?.reason).toBe(reason);
    });
  }
});
