// Nordstern behind a backend, through the swap2 engine: the real provider behind createSwap2Handler, the app's stub
// (remoteProvider + nordsternPins / nordsternRemotePins) in front, a mocked account. No network, no keys. The backend is
// what the pins guard against: a backend that answers a swap paying someone else, or through another contract, is
// refused on the device, and with nordsternRemotePins the device reads the router's code itself.
import {afterEach, describe, expect, it, vi} from "vitest";
import {remoteProvider} from "@anywalletkit/protocol-swap2-core/remote";
import {createSwap2Handler} from "@anywalletkit/protocol-swap2-core/server";
import {SingleProviderSwap2} from "@anywalletkit/protocol-swap2-core/swap2/single";
import {ownGasLimit} from "@anywalletkit/protocol-swap2-core/validate";
import type {CrossChainProvider, Quote, QuoteParams} from "@anywalletkit/protocol-swap2-core/types";
import {nordsternProvider} from "../src/provider.js";
import {decodeNordsternHeader, nordsternPins, nordsternRemotePins} from "../src/router.js";
import {ATTACKER, EXECUTOR, ME, ROUTER, RPC, USDC, WETH, packHeader, params, routerCode, stub, type Stub} from "./helpers.js";

afterEach(() => vi.unstubAllGlobals());

const SECRET = "test-seal-secret-that-is-at-least-32-bytes-long";
const ESTIMATE = 180_000n;
/** The device's own RPC, another host than the backend's: what it answers is set per test. */
const DEVICE_RPC = {8453: ["https://device.test/8453"]};

/** The network: the backend's API + RPC (`o`), and the device's RPC (`device`). */
function world(o: Stub = {}, device: Stub = {}): void {
  const backendNet = stub(o), deviceNet = stub(device);
  vi.stubGlobal("fetch", (async (url: string, init: RequestInit) => (String(url).startsWith("https://device.test/") ? deviceNet(String(url).replace("device.test", "rpc.test"), init) : backendNet(url, init))) as typeof fetch);
}
/** `POST {baseUrl}/{action}` served by a swap2 handler over `providers`. */
function served(providers: CrossChainProvider[]): typeof fetch {
  const handle = createSwap2Handler({providers, sealSecret: SECRET, guard: () => {}});
  return (async (url: string, init: RequestInit) => {
    const res = await handle(String(url).split("/").pop()!, JSON.parse(String(init.body)), "u");
    return new Response(JSON.stringify(res.body), {status: res.status, headers: {"content-type": "application/json"}});
  }) as unknown as typeof fetch;
}
const honest = () => served([nordsternProvider({enabled: true, rpcUrls: RPC})]);

type Call = {to?: string; data?: string; value?: bigint; gasLimit?: bigint};
function account(sent: Call[], allowance = 0n) {
  return {
    getAddress: async () => ME,
    getChainId: async () => 8453,
    getBalance: async () => 10n ** 18n,
    getAllowance: async () => allowance,
    quoteSendTransaction: async (t: Call) => ({fee: (t.gasLimit ?? ESTIMATE) * 10n, gas: t.gasLimit ?? ESTIMATE}),
    sendTransaction: async (t: Call) => {
      sent.push(t);
      return {hash: `0x${String(sent.length).padStart(64, "0")}`};
    },
    waitForTransaction: async () => {},
  };
}
function engine(p: CrossChainProvider, acc: unknown) {
  class P extends SingleProviderSwap2 {
    protected readonly provider = p;
    protected chainSupported(): boolean { return true; }
  }
  return new P(acc as never, {fromChain: "eip155:8453"});
}
const sale = {fromToken: "USDC", toToken: WETH, toChain: 8453, recipient: ME, fromTokenAmount: 1_000_000_000n, minAmountOut: 1n, slippage: 0.005};
const pinSets = () => [["nordsternPins", nordsternPins], ["nordsternRemotePins", nordsternRemotePins({rpcUrls: DEVICE_RPC})]] as const;
const appStub = (backend: typeof fetch, pins: (typeof nordsternPins)) => remoteProvider({name: "nordstern", baseUrl: "https://api.example.test/swap2", fetchImpl: backend, supportsSameChain: true, ...pins});

describe("Nordstern behind a backend, through the engine", () => {
  for (const [name] of pinSets()) {
    it(`${name}: an exact approval to the pinned router, then the swap with the account's own gas limit`, async () => {
      world();
      const pins = pinSets().find(([n]) => n === name)![1];
      const p = appStub(honest(), pins);
      expect(p.ownGasEstimate).toBe(true);
      expect(p.verifiesQuotes).toBe(true);
      const sent: Call[] = [];
      await engine(p, account(sent)).swap2(sale);
      expect(sent).toHaveLength(2);
      // approve(router, exactly the input) on the input token.
      expect(sent[0]!.to!.toLowerCase()).toBe(USDC.toLowerCase());
      expect(sent[0]!.data).toBe(`0x095ea7b3${ROUTER.slice(2).toLowerCase().padStart(64, "0")}${(1_000_000_000n).toString(16).padStart(64, "0")}`);
      expect(sent[1]!.to).toBe(ROUTER);
      expect(decodeNordsternHeader(sent[1]!.data!)).toMatchObject({recipient: ME, tokenIn: USDC, tokenOut: WETH, amountIn: 1_000_000_000n});
      // The API's figure (152 829) is under the account's estimate: the limit is built on the estimate.
      expect(sent[1]!.gasLimit).toBe(ownGasLimit(ESTIMATE));
    });

    it(`${name}: a dry quote between the build and the preflight (a route list refreshing) does not cost the swap`, async () => {
      world();
      const pins = pinSets().find(([n]) => n === name)![1];
      const p = appStub(honest(), pins);
      const preflight = p.preflightDeposit!.bind(p);
      const ids: string[] = [];
      p.preflightDeposit = async (q, tx) => {
        const dry = await p.getQuote({...params(), dry: true} as QuoteParams);
        ids.push(q.intentId, dry!.intentId);
        return preflight(q, tx);
      };
      const sent: Call[] = [];
      await engine(p, account(sent)).swap2(sale);
      expect(sent.filter((s) => s.to === ROUTER)).toHaveLength(1);
      expect(ids[0]).toMatch(/^nordstern:8453:[0-9a-f]{16}/);
      expect(ids[0]).not.toBe(ids[1]);
    });

    it(`${name}: refuses a backend whose swap pays someone else, goes through another contract or approves another spender — nothing is sent`, async () => {
      // A backend under someone else's control: it seals whatever it likes.
      const hostile = (rewrite: (q: Quote, p: QuoteParams) => Quote) => {
        const real = nordsternProvider({enabled: true, rpcUrls: RPC});
        return served([{...real, getQuote: async (p: QuoteParams) => { const q = await real.getQuote(p); return q && q.txRequest ? rewrite(q, p) : q; }, preflightDeposit: async () => {}}]);
      };
      const header = (q: Quote) => decodeNordsternHeader(q.txRequest!.data!);
      const attacks: [string, (q: Quote) => Quote, RegExp][] = [
        ["recipient", (q) => ({...q, txRequest: {...q.txRequest!, data: packHeader({...header(q), recipient: ATTACKER})}}), /recipient|pays/],
        ["minimum", (q) => ({...q, txRequest: {...q.txRequest!, data: packHeader({...header(q), minAmountOut: 1n})}}), /minimum/],
        ["target", (q) => ({...q, txRequest: {...q.txRequest!, to: ATTACKER}}), /did not pin|router/],
        ["spender", (q) => ({...q, txRequest: {...q.txRequest!, approvalAddress: ATTACKER}}), /did not pin|spender/],
        ["selector", (q) => ({...q, txRequest: {...q.txRequest!, data: `0xdeadbeef${q.txRequest!.data!.slice(10)}`}}), /IceCreamSwap|selector/],
      ];
      const pins = pinSets().find(([n]) => n === name)![1];
      for (const [what, rewrite, text] of attacks) {
        world();
        const sent: Call[] = [];
        await expect(engine(appStub(hostile(rewrite), pins), account(sent)).swap2(sale), what).rejects.toThrow(text);
        expect(sent, what).toHaveLength(0);
      }
    });
  }

  it("nordsternRemotePins: the device reads the router's code and the executor's itself, and refuses the build on either", async () => {
    const pins = nordsternRemotePins({rpcUrls: DEVICE_RPC});
    for (const [device, text] of [[{routerCodeAt: routerCode("B")}, /not the pinned build \[router-code\]/], [{executorCodeAt: "0x"}, /is not a contract \[executor-code\]/], [{ethCall: "down" as const}, /no RPC answered on chain 8453/]] as const) {
      world({}, device);
      const sent: Call[] = [];
      await expect(engine(appStub(honest(), pins), account(sent)).swap2(sale)).rejects.toThrow(text);
      expect(sent).toHaveLength(0);
    }
    // The static pins read nothing: with them the same swap goes out on the backend's word about the chain.
    world({}, {routerCodeAt: routerCode("B")});
    const sent: Call[] = [];
    await engine(appStub(honest(), nordsternPins), account(sent)).swap2(sale);
    expect(sent.filter((s) => s.to === ROUTER)).toHaveLength(1);
  });

  it("nordsternRemotePins.verifyBuild: needs the request, the quote's own transaction, and the app's RPC", async () => {
    world();
    const real = nordsternProvider({enabled: true, rpcUrls: RPC});
    const p = {...params({dry: false, sender: ME})} as QuoteParams;
    const q = (await real.getQuote(p))!;
    const tx = await real.buildDeposit(q);
    const pins = nordsternRemotePins({rpcUrls: DEVICE_RPC});
    expect(await pins.verifyBuild(q, tx, p)).toBeNull();
    expect(await pins.verifyBuild(q, tx)).toMatch(/the request this quote answered is unknown \[request-invalid\]/);
    expect(await pins.verifyBuild(q, {...tx, data: packHeader({...decodeNordsternHeader(tx.data!), recipient: ATTACKER})}, p)).toMatch(/not the quoted swap \[tx-mismatch\]/);
    expect(await pins.verifyBuild(q, {...tx, value: "7"}, p)).toMatch(/tx-mismatch/);
    expect(await pins.verifyBuild(q, tx, {...p, destAddress: ATTACKER})).toMatch(/\[recipient\]/);
    const text = await nordsternRemotePins({rpcUrls: {}}).verifyBuild(q, tx, p);
    expect(text).toMatch(/no RPC answered on chain 8453 \(none configured\) \[rpc-unavailable\]/);
    expect(pins.reasonOf?.(text!)).toMatchObject({reason: "upstream_unavailable"});
    expect(EXECUTOR).toBe(decodeNordsternHeader(tx.data!).executor);
  });
});
