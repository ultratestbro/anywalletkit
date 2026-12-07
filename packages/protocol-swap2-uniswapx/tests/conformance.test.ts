// The shared swap2 behaviour suite on a UniswapX order: the reviewed plan approves exactly the input to Permit2, the
// order's spender is a pinned reactor, it pays only the account, and the account signs exactly the reviewed order.
import {afterEach, vi} from "vitest";
import {keccak256, stringToHex} from "viem";
import {privateKeyToAccount} from "viem/accounts";
import {describeProtocolBehaviour} from "@anywalletkit/conformance";
import {PERMIT2_ADDRESS} from "@anywalletkit/protocol-swap2-core";
import {encodeUniswapXOrder, type UniswapXOrder} from "../src/orders.js";
import {UNISWAPX_COSIGNERS, UNISWAPX_REACTORS, uniswapXOrderHash} from "../src/provider.js";
import {UniswapXSwap2Protocol} from "../src/protocol.js";

afterEach(() => vi.unstubAllGlobals());

const signer = privateKeyToAccount(keccak256(stringToHex("protocol-swap2-uniswapx conformance account")));
const ME = signer.address;
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const WETH = "0x4200000000000000000000000000000000000006";
const ZERO = "0x0000000000000000000000000000000000000000";
const AMOUNT = 1_000_000n;

/** The Trading API: one V3 order for the request, /order accepted. The order is built when the quote is asked. */
const api = (() => (async (url: string) => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {status});
  if (url.endsWith("/quote")) {
    const curve = {relativeBlocks: 0n, relativeAmounts: []};
    const o: UniswapXOrder = {
      type: "Dutch_V3",
      info: {reactor: UNISWAPX_REACTORS[8453]!.Dutch_V3!, swapper: ME, nonce: 7n, deadline: BigInt(Math.floor(Date.now() / 1000) + 120), additionalValidationContract: ZERO, additionalValidationData: "0x"},
      cosigner: UNISWAPX_COSIGNERS[8453]!, startingBaseFee: 0n,
      input: {token: USDC, startAmount: AMOUNT, curve, maxAmount: AMOUNT, adjustmentPerGweiBaseFee: 0n},
      outputs: [{token: WETH, startAmount: 400_000_000_000_000n, curve, recipient: ME, minAmount: 396_000_000_000_000n, adjustmentPerGweiBaseFee: 0n}],
      cosignerData: {decayStartBlock: 0n, exclusiveFiller: ZERO, exclusivityOverrideBps: 0n, inputAmount: 0n, outputAmounts: [0n]},
      cosignature: "0x",
    };
    return json({routing: "DUTCH_V3", quote: {encodedOrder: encodeUniswapXOrder(o), orderId: uniswapXOrderHash(o, 8453)}});
  }
  if (url.endsWith("/order")) return json({orderStatus: "open"}, 201);
  return json({}, 404);
}) as unknown as typeof fetch)();

/** Who the order pays, read from the typed data the account signs (every output's recipient). */
const decode = (source: {kind: string; typedData?: string}): string[] => {
  const t = JSON.parse(source.typedData ?? "{}") as {message?: {witness?: {baseOutputs?: {recipient: string}[]; baseOutput?: unknown}}};
  return (t.message?.witness?.baseOutputs ?? []).map((o) => o.recipient);
};

describeProtocolBehaviour("protocol-swap2-uniswapx", {
  type: "swap2",
  Protocol: UniswapXSwap2Protocol,
  config: {fromChain: "eip155:8453", apiKey: "k"},
  fixtures: [
    {
      name: "USDC → WETH on Base (a Dutch V3 order: approve Permit2 for the input, sign the order)",
      options: {fromToken: "USDC", toToken: WETH, toChain: 8453, recipient: ME, fromTokenAmount: AMOUNT, minAmountOut: 396_000_000_000_000n, slippage: 0.01},
      fetch: api,
      account: {address: ME, chain: "eip155:8453", allowance: 0n, signTypedData: (td: unknown) => signer.signTypedData(td as never)},
      own: [ME],
      spender: PERMIT2_ADDRESS,
      sourceToken: USDC,
      callTargets: Object.values(UNISWAPX_REACTORS[8453]!),
      decode: decode as never,
    },
  ],
});
