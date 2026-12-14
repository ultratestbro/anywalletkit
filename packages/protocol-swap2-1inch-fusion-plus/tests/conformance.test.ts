// The shared swap2 behaviour suite on a Fusion+ order: the reviewed plan approves exactly the input to the 1inch router,
// the order pays only the account, and the account signs exactly the reviewed order.
import {afterEach, vi} from "vitest";
import {keccak256, stringToHex} from "viem";
import {privateKeyToAccount} from "viem/accounts";
import {describeProtocolBehaviour} from "@anywalletkit/conformance";
import {inMemoryFusionPlusStore} from "../src/provider.js";
import {OneInchFusionPlusSwap2Protocol} from "../src/protocol.js";
import vectors from "./vectors/sdk-orders.json" with {type: "json"};

afterEach(() => vi.unstubAllGlobals());

const signer = privateKeyToAccount(keccak256(stringToHex("protocol-swap2-1inch-fusion-plus conformance account")));
const ME = signer.address;
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const USDC_ARB = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831";
const ROUTER = "0x111111125421cA6dc452d289314280a0f8842A65";

const api = (async (url: string) => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {status});
  if (url.includes("/quoter/v1.2/quote/receive")) return json(vectors.plain.quote);
  if (url.endsWith("/relayer/v1.2/submit")) return json({}, 201);
  return json({}, 404);
}) as unknown as typeof fetch;

/** Who the order pays, read from the typed data the account signs (the zero receiver is the maker). */
const decode = (source: {kind: string; typedData?: string}): string[] => {
  const m = (JSON.parse(source.typedData ?? "{}") as {message?: {receiver?: string; maker?: string}}).message ?? {};
  return m.receiver && !/^0x0{40}$/.test(m.receiver) ? [m.receiver] : m.maker ? [m.maker] : [];
};

describeProtocolBehaviour("protocol-swap2-1inch-fusion-plus", {
  type: "swap2",
  Protocol: OneInchFusionPlusSwap2Protocol,
  config: {fromChain: "eip155:8453", baseUrl: "https://api.example.com/1inch", store: inMemoryFusionPlusStore(), rpc: async () => null},
  fixtures: [
    {
      name: "USDC on Base → USDC on Arbitrum (approve the router for the input, sign the order)",
      options: {fromToken: "USDC", toToken: USDC_ARB, toChain: 42161, recipient: ME, fromTokenAmount: 1_000_000n, minAmountOut: 995_000n, slippage: 0.01},
      fetch: api,
      account: {address: ME, chain: "eip155:8453", allowance: 0n, signTypedData: (td: unknown) => signer.signTypedData(td as never)},
      own: [ME],
      spender: ROUTER,
      sourceToken: USDC_BASE,
      callTargets: [ROUTER],
      decode: decode as never,
    },
  ],
});
