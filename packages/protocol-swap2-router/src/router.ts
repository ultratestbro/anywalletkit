/**
 * The auction engine of the optional aggregator: routes a cross-chain delivery
 * over whichever providers the caller installed and passed in. Protocol
 * modules never need it — each one runs standalone on @anywalletkit/protocol-swap2-core.
 */
import type {
  CrossChainProvider,
  IntentRef,
  IntentStatus,
  Quote,
  QuoteParams,
  RoutedQuote,
  ScoreWeights,
} from "@anywalletkit/protocol-swap2-core/types";
import {gasEstimateCulprit, quoteRejection, remotePinRefusal, validBlockNumber, validQuote, validRouteId} from "@anywalletkit/protocol-swap2-core/validate";
import {refusal, refusalInfo, refusalOf, type Swap2Refusal, type Swap2RefusalInfo} from "@anywalletkit/protocol-swap2-core/errors";
import type {ActivityItem, ChainTx, DescribeActivityContext} from "@anywalletkit/core";
import {bigintToNumber} from "@anywalletkit/core";

const DEFAULT_WEIGHTS: ScoreWeights = {price: 0.6, speed: 0.3, reliability: 0.1};
/** Quotes within 0.2% of the best net value count as the same price. */
const DEFAULT_TIE_BAND = 0.002;
/**
 * The slippage the router asks every provider of a round for when the request names none, in basis points.
 *
 * - `sameChain` 50: what most same-chain modules take for themselves (0x, 1inch Classic, Balancer, CoW, Fynd, Jupiter,
 *   KyberSwap, LI.FI, Nordstern, Omniston, Uniswap). The swap lands in seconds, a miss is a revert that costs gas, and
 *   on an EVM chain a sandwich can take up to the whole tolerance, so it stays small.
 * - `crossChain` 100: the smallest default among the venues that settle minutes after the deposit (NEAR Intents 100,
 *   Chainflip 1 % when its backend gives no advice, Relay 200, THORChain 300 measured from the spot price). A price
 *   that moves past the tolerance while the deposit confirms does not revert there: the swap is refunded, later and
 *   on some venues less the venue's fee.
 */
export const ROUTER_DEFAULT_SLIPPAGE_BPS: Readonly<{sameChain: number; crossChain: number}> = Object.freeze({sameChain: 50, crossChain: 100});
/** A default slippage is whole basis points from 1 up to (not including) this, as the provider modules' own defaults are. */
const DEFAULT_SLIPPAGE_LIMIT_BPS = 5_000;

/** The router's default slippage per kind of route (bps); `false` leaves that kind to each provider's own default. */
export interface RouterDefaultSlippage {
  /** A swap on one chain. Default 50. */
  sameChain?: number | false;
  /** A route between two chains. Default 100. */
  crossChain?: number | false;
}

export interface RouterOptions {
  /**
   * "price:0.6,speed:0.3,reliability:0.1" — how quotes inside the tie band
   * (same price, within `tieBand`) are ordered. Price itself always leads.
   */
  weights?: string;
  /**
   * What a quote is worth to the user in USD: its guaranteed output minus what
   * the route charges on top (a native bridge fee, the source gas). Return null
   * when it cannot be priced — the auction then compares guaranteed outputs.
   * `usdValue(prices)` builds one from a symbol → USD price map.
   */
  valueUsd?: (quote: Quote, params: QuoteParams) => number | null;
  /** Fraction of the best net value inside which quotes tie on price (default 0.002). */
  tieBand?: number;
  /**
   * The source gas a quote costs the user, in USD, subtracted from its `valueUsd` (SDK-291): a route whose swap a
   * third party pays for (`quote.gasless`: a CoW solver, an Omniston resolver) is then compared on what the user
   * actually gets. `evmSourceGas({prices, rpcUrl})` reads the chain's gas price and the sender's allowance. Asked
   * once per quote as it arrives (at most 3 s); when any quote of the auction has no answer (null, an error, a
   * timeout), no quote's gas is subtracted, so the comparison stays like for like.
   */
  sourceGasUsd?: (quote: Quote, params: QuoteParams, signal?: AbortSignal) => Promise<number | null>;
  /**
   * The slippage, in basis points, of a request that names none (`params.slippageBps` unset). The router fills it in
   * before any provider is asked, so every provider of the round is asked for the same tolerance and the guaranteed
   * minimums it ranks compare like for like; left to themselves the modules' own defaults run from 0 to 300 bps, and a
   * venue with a smaller default looked better at the same price. Default {@link ROUTER_DEFAULT_SLIPPAGE_BPS}: 50 for
   * a same-chain request, 100 for a cross-chain one.
   *
   * - a number: that slippage for both kinds of route;
   * - `{sameChain, crossChain}`: one for each; a key left out keeps its default, `false` switches that kind off;
   * - `false`: nothing is filled in, each provider applies its own default (the behaviour before 0.10.0).
   *
   * The filled value is the request's slippage from then on: every quote is held to it (`validQuote`), exactly as for a
   * caller who names it, on the dry quote and on the execution quote alike. A provider's own `defaultSlippageBps` is
   * then never reached through the router. A request's own `slippageBps` always goes through unchanged.
   */
  defaultSlippageBps?: number | false | RouterDefaultSlippage;
}

/** A validated quote with its place in the auction. */
export interface RankedQuote extends Quote {
  /** Net USD value (`valueUsd`, minus `gasUsd` when the auction subtracted gas), or null when it compared raw outputs. */
  netValueUsd: number | null;
  /** The source gas subtracted from `netValueUsd` (`sourceGasUsd`), or null when the auction subtracted none. */
  gasUsd: number | null;
  /** This quote's value against the best one, 0..1 (1 = the best price). */
  relativeValue: number;
  /** "best": the pick (best price; faster/more reliable among equal prices). "fastest": the lowest ETA. */
  tags: ("best" | "fastest")[];
}

/** Every validated route for one request, ranked by value. */
export interface RouteSet {
  /** Every validated route, best first. */
  quotes: RankedQuote[];
  /** Most delivered value (net of fees when priced) within the tie band. */
  best: RankedQuote;
  /** Lowest known ETA, or null when every route has an unknown ETA. */
  fastest: RankedQuote | null;
  /** Providers still quoting (only non-empty in progressive `onUpdate` snapshots). */
  pending: string[];
  /** Why the venues that sat out did (same as `lastRejections`). */
  rejections: string[];
  /** The same refusals, each classified where its venue could (same as `lastRefusals`). */
  refusals: Swap2Refusal[];
}
// LI.FI's /quote routinely takes ~3.5s (it builds executable calldata) — 4s
// raced it out of every round. All providers still run in parallel.
const QUOTE_TIMEOUT_MS = 8000;
/** Pinned single-venue (execution) budget — see the comment at the call site. */
const SOLO_QUOTE_TIMEOUT_MS = 25_000;
/** The most one quote's gas estimate may take before the auction values it without gas. */
const GAS_TIMEOUT_MS = 3000;

function parseWeights(spec?: string): ScoreWeights {
  if (!spec) return DEFAULT_WEIGHTS;
  const w = {...DEFAULT_WEIGHTS};
  for (const part of spec.split(",")) {
    const [k, v] = part.split(":");
    const n = Number(v);
    if ((k === "price" || k === "speed" || k === "reliability") && Number.isFinite(n)) {
      w[k] = Math.max(0, n);
    }
  }
  return w;
}

/** `defaultSlippageBps` as given → one value per kind of route, checked; `false` = off for that kind. */
function parseDefaultSlippage(option: RouterOptions["defaultSlippageBps"]): Readonly<{sameChain: number | false; crossChain: number | false}> {
  const one = (value: unknown, fallback: number): number | false => {
    if (value === undefined) return fallback;
    if (value === false) return false;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value >= DEFAULT_SLIPPAGE_LIMIT_BPS) {
      throw new Error(`cross-chain router: defaultSlippageBps must be whole basis points from 1 to ${DEFAULT_SLIPPAGE_LIMIT_BPS - 1}, or false to leave each provider its own default`);
    }
    return value;
  };
  const defaults = ROUTER_DEFAULT_SLIPPAGE_BPS;
  if (option === undefined || option === false || typeof option === "number") {
    return Object.freeze({sameChain: one(option, defaults.sameChain), crossChain: one(option, defaults.crossChain)});
  }
  if (option === null || typeof option !== "object" || Array.isArray(option)) {
    throw new Error("cross-chain router: defaultSlippageBps must be a number, false or {sameChain, crossChain}");
  }
  return Object.freeze({sameChain: one(option.sameChain, defaults.sameChain), crossChain: one(option.crossChain, defaults.crossChain)});
}

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve, reject) => {
    // Timeouts and failures must REJECT: the old `() => resolve(null)` arm
    // swallowed every provider error — including forwarded venue refusals —
    // into a null indistinguishable from "no route", which made execution
    // failures undiagnosable from the surface (the '(c2)' hunt of 2026-08-31).
    const timer = setTimeout(() => reject(refusal("upstream_unavailable", `quote timed out after ${ms}ms`)), ms);
    p.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/**
 * Routes a cross-chain delivery over pluggable providers: queries all that
 * support the route in parallel (with a timeout so a slow provider can't block),
 * normalizes their quotes, scores by configurable weights, and returns the best
 * tagged with `routeScore`. A failed/slow provider simply doesn't participate.
 */
export class CrossChainRouter {
  private readonly providers: CrossChainProvider[];
  /** Why the venues of the LAST getBestQuote call sat out — for error surfaces. */
  private _lastRejections: string[] = [];
  /** Why providers sat out the last auction, one line each. */
  get lastRejections(): readonly string[] {
    return this._lastRejections;
  }
  private _lastRefusals: Swap2Refusal[] = [];
  /**
   * The same refusals as `lastRejections`, one per venue, each with its `reason` when the venue
   * classified it. With no enabled provider serving the route, one `unsupported_pair` entry.
   */
  get lastRefusals(): readonly Swap2Refusal[] {
    return this._lastRefusals;
  }
  /** Each call's own rejections and refusals, keyed by the params object it was given: overlapping auctions never read each other's. */
  private readonly outcomes = new WeakMap<QuoteParams, {rejections: readonly string[]; refusals: readonly Swap2Refusal[]}>();
  /** `lastRejections` for the auction that was given exactly this `params` object (undefined for another object). */
  rejectionsFor(params: QuoteParams): readonly string[] | undefined {
    return this.outcomes.get(params)?.rejections;
  }
  /** `lastRefusals` for the auction that was given exactly this `params` object (undefined for another object). */
  refusalsFor(params: QuoteParams): readonly Swap2Refusal[] | undefined {
    return this.outcomes.get(params)?.refusals;
  }
  private readonly weights: ScoreWeights;
  private readonly valueUsd: RouterOptions["valueUsd"];
  private readonly sourceGasUsd: RouterOptions["sourceGasUsd"];
  private readonly tieBand: number;
  /** One slippage per kind of route for a request that names none; `false` = each provider's own default. */
  private readonly defaultSlippage: Readonly<{sameChain: number | false; crossChain: number | false}>;
  private readonly options: RouterOptions;

  constructor(providers: CrossChainProvider[], options?: string | RouterOptions) {
    const opts: RouterOptions = typeof options === "string" ? {weights: options} : {...(options ?? {})};
    if (opts.tieBand !== undefined && !(Number.isFinite(opts.tieBand) && opts.tieBand >= 0 && opts.tieBand < 1)) {
      throw new Error("cross-chain router: tieBand must be a fraction in [0, 1)");
    }
    const names = new Set<string>();
    for (const provider of providers) {
      if (typeof provider.name !== "string" || !/^[A-Za-z0-9_-]+$/.test(provider.name) || names.has(provider.name)) {
        throw new Error(`cross-chain router: invalid or duplicate provider name '${String(provider.name)}'`);
      }
      names.add(provider.name);
    }
    // Snapshot the dispatch surface. A caller mutating provider.name or method
    // properties after construction must not redirect quote→build/status.
    this.providers = providers.map((provider) => ({
      name: provider.name,
      enabled: provider.enabled.bind(provider),
      supportsRoute: provider.supportsRoute.bind(provider),
      getQuote: provider.getQuote.bind(provider),
      ...(provider.getQuotes ? {getQuotes: provider.getQuotes.bind(provider)} : {}),
      buildDeposit: provider.buildDeposit.bind(provider),
      trackIntent: provider.trackIntent.bind(provider),
      ...(provider.preflightDeposit ? {preflightDeposit: provider.preflightDeposit.bind(provider)} : {}),
      ...(provider.notifyDeposit ? {notifyDeposit: provider.notifyDeposit.bind(provider)} : {}),
      ...(provider.registerSignedOrder ? {registerSignedOrder: provider.registerSignedOrder.bind(provider)} : {}),
      // Resting orders (CoW Protocol): the permit that funds an order and its cancellation. Missing here, the
      // engine would fall back to an approval transaction and report "no cancel step" for a routed order.
      ...(provider.applyPermit ? {applyPermit: provider.applyPermit.bind(provider)} : {}),
      ...(provider.buildCancel ? {buildCancel: provider.buildCancel.bind(provider)} : {}),
      ...(provider.registerCancel ? {registerCancel: provider.registerCancel.bind(provider)} : {}),
      ...(provider.cancelTargets ? {cancelTargets: provider.cancelTargets.bind(provider)} : {}),
      // Two-phase routes (CCTP): the destination claim. Missing here, the engine
      // and the server both reported "provider 'cctp' has no claim step" (2026-10-13).
      ...(provider.buildClaim ? {buildClaim: provider.buildClaim.bind(provider)} : {}),
      ...(provider.getRecoveryQuotes ? {getRecoveryQuotes: provider.getRecoveryQuotes.bind(provider)} : {}),
      ...(provider.recoveryTargets ? {recoveryTargets: provider.recoveryTargets.bind(provider)} : {}),
      ...(provider.verifyRecovery ? {verifyRecovery: provider.verifyRecovery.bind(provider)} : {}),
      ...(provider.claimTargets ? {claimTargets: provider.claimTargets.bind(provider)} : {}),
      // The provider's own check of a claim (CCTP's routes touching Solana): dropped here, the engine refused every routed
      // Solana claim as from a provider without one, and signed EVM claims without it.
      ...(provider.verifyClaim ? {verifyClaim: provider.verifyClaim.bind(provider)} : {}),
      // A remote stub's marker and the app's pins (scan 2026-10-27 modules, F8/F9/F16): dropped here, the engine took a
      // remote provider for a local one and checked its calldata against the backend's own addresses.
      ...(provider.remote === true ? {remote: true} : {}),
      ...(provider.verifiesBuilds === true ? {verifiesBuilds: true} : {}),
      ...(provider.verifiesQuotes === true ? {verifiesQuotes: true} : {}),
      ...(provider.depositAddressRoutes === true ? {depositAddressRoutes: true} : {}),
      // The account's own gas estimate for this provider's calls (0x): dropped here, the engine would broadcast the
      // venue's quoted gas limit again.
      ...(provider.ownGasEstimate === true ? {ownGasEstimate: true} : {}),
      // Which venues price at the request's `blockNumber`: dropped here, an app reading the router's providers could not
      // tell the block-aligned venues of a round from the rest.
      ...(provider.honorsBlockNumber === true ? {honorsBlockNumber: true} : {}),
      ...(provider.callTargets ? {callTargets: provider.callTargets.bind(provider)} : {}),
      ...(provider.spenders ? {spenders: provider.spenders.bind(provider)} : {}),
      // "An allowance to this spender must not outlive the swap" (KyberSwap's generic-build routers): dropped here, the
      // engine would apply the app's allowanceReuse / revokeUnspentApproval to such a route.
      ...(provider.exactAllowanceOnly ? {exactAllowanceOnly: provider.exactAllowanceOnly.bind(provider)} : {}),
      // Permit2 witness orders (UniswapX): the provider's own order check and its pinned reactors. Dropped here, the
      // engine refused every routed witness order as from a provider that does not check its orders.
      ...(provider.verifyPermit2Order ? {verifyPermit2Order: provider.verifyPermit2Order.bind(provider)} : {}),
      ...(provider.permit2OrderSpenders ? {permit2OrderSpenders: provider.permit2OrderSpenders.bind(provider)} : {}),
      ...(provider.close ? {close: provider.close.bind(provider)} : {}),
      ...(provider.supportsChain ? {supportsChain: provider.supportsChain.bind(provider)} : {}),
      ...(provider.supportsChainPair ? {supportsChainPair: provider.supportsChainPair.bind(provider)} : {}),
      ...(provider.describeActivity ? {describeActivity: provider.describeActivity.bind(provider)} : {}),
      ...(provider.supportsSameChain !== undefined ? {supportsSameChain: provider.supportsSameChain} : {}),
    }));
    this.weights = parseWeights(opts.weights);
    this.valueUsd = opts.valueUsd;
    this.sourceGasUsd = opts.sourceGasUsd;
    this.tieBand = opts.tieBand ?? DEFAULT_TIE_BAND;
    this.defaultSlippage = parseDefaultSlippage(opts.defaultSlippageBps);
    // `only()` builds the picked provider's router from these: the checked, frozen copy, so the execution quote of a
    // route is asked at the slippage its dry quote was, whatever the caller's own object says by then.
    this.options = {...opts, defaultSlippageBps: this.defaultSlippage};
  }

  /** The same auction restricted to one provider — to execute the route a user picked. */
  only(name: string): CrossChainRouter {
    const provider = this.getProvider(name);
    if (!provider) throw new Error(`cross-chain router: provider '${name}' is not registered`);
    return new CrossChainRouter([provider], this.options);
  }

  /**
   * Activity recognition across the installed providers: the first one that
   * claims the transaction describes it. Null when none does (or none is held).
   */
  describeActivity(tx: ChainTx, ctx: DescribeActivityContext): ActivityItem | null {
    for (const provider of this.providers) {
      const item = provider.describeActivity?.(tx, ctx);
      if (item) return item;
    }
    return null;
  }

  /** A provider by name. */
  getProvider(name: string): CrossChainProvider | undefined {
    return this.providers.find((p) => p.name === name);
  }

  /** True when a provider of that name is installed. */
  hasProvider(name: string): boolean {
    return this.providers.some((p) => p.name === name);
  }

  /** True when that provider is installed and enabled. */
  hasEnabledProvider(name: string): boolean {
    return this.providers.some((p) => {
      try { return p.name === name && p.enabled(); } catch { return false; }
    });
  }

  /** True when any enabled provider declares the chain. */
  supportsChain(caip2: string): boolean {
    return this.providers.some((p) => {
      try { return p.enabled() && !!p.supportsChain?.(caip2); } catch { return false; }
    });
  }

  /** True when any enabled provider declares the chain pair. */
  supportsChainPair(fromChain: string, toChain: string): boolean {
    return this.providers.some((p) => {
      try {
        return p.enabled() && (p.supportsChainPair?.(fromChain, toChain) ?? false);
      } catch { return false; }
    });
  }

  /**
   * The slippage (bps) this router fills into a request from `sourceChain` to `destChain` that names none
   * (`defaultSlippageBps`), or undefined when the fill is off for that kind of route and each provider applies its own
   * default. The two chains are compared as given, like everywhere in the router.
   */
  defaultSlippageBpsFor(sourceChain: string, destChain: string): number | undefined {
    const bps = sourceChain === destChain ? this.defaultSlippage.sameChain : this.defaultSlippage.crossChain;
    return bps === false ? undefined : bps;
  }

  /**
   * The auction's pick: the best price (net of native fees and gas when
   * `valueUsd` is set; faster, then more reliable, among equal prices), or
   * the fastest route with `prefer: "fastest"`.
   */
  async getBestQuote(
    params: QuoteParams,
    options?: {requireImmediateExecution?: boolean; prefer?: "best" | "fastest"},
  ): Promise<RoutedQuote | null> {
    const set = await this.getQuotes(params, options);
    if (!set) return null;
    const pick = options?.prefer === "fastest" ? set.fastest ?? set.best : set.best;
    const {netValueUsd: _n, gasUsd: _g, relativeValue: _r, tags: _t, ...quote} = pick;
    return {
      ...quote,
      routeScore: {
        score: pick.relativeValue,
        weights: this.weights,
        candidates: set.quotes.map((q) => ({
          provider: q.provider,
          ...(q.routeId !== undefined ? {routeId: q.routeId} : {}),
          sourceAmount: q.sourceAmount,
          etaSeconds: q.etaSeconds,
          score: q.relativeValue,
          minDestAmount: q.minDestAmount,
          netValueUsd: q.netValueUsd,
        })),
      },
    };
  }

  /**
   * Every validated route, ranked — for a route picker that shows the best and
   * the fastest and lets the user choose. Providers run in parallel; with
   * `onUpdate` each one that answers re-publishes the ranked set at once (the
   * first price shows in the time of the fastest venue, not the slowest).
   *
   * `params.blockNumber` (one block of the source chain, read by the app once per round) goes to every provider of the
   * round unchanged — a `routeId` request's too; the router never picks a block itself. The venues that honour it
   * (`honorsBlockNumber`) price at it and name it (`Quote.blockNumber`); the others ignore it. One that is not a
   * decimal block number (`validBlockNumber`) is refused before any provider is asked.
   *
   * A request without `params.slippageBps` is quoted at the router's default for its kind of route
   * (`defaultSlippageBps`, {@link defaultSlippageBpsFor}): every provider is asked for that one value and every quote
   * is checked against it, on a dry request and on a live one alike. The caller's own object is not changed.
   */
  async getQuotes(
    params: QuoteParams,
    options?: {requireImmediateExecution?: boolean; onUpdate?: (set: RouteSet) => void},
  ): Promise<RouteSet | null> {
    // A public engine caller — or one provider running in the same auction —
    // must not be able to rewrite another provider's request while async quote
    // work is in flight. QuoteParams is intentionally flat, so a frozen copy is
    // a complete execution snapshot.
    const rejections: string[] = [];
    this._lastRejections = rejections;
    const classified: Swap2Refusal[] = [];
    this._lastRefusals = classified;
    this.outcomes.set(params, {rejections, refusals: classified});
    // The venue's classification is normalized and its slot's name and text written last: an adapter can neither
    // smuggle a value outside the reasons nor file its refusal under another venue.
    const reject = (provider: string, message: string, info: unknown) => {
      rejections.push(message);
      classified.push({...refusalInfo(info), message, provider});
    };
    // One slippage for the whole round. A request that names none takes the router's default for its kind of route:
    // every provider below is asked for the same tolerance, every quote is held to it by the same check, and the
    // minimums the ranking compares were computed with the same room. A request's own slippage is never replaced.
    const filled = params.slippageBps === undefined ? this.defaultSlippageBpsFor(params.sourceChain, params.destChain) : undefined;
    const snapshot = Object.freeze({...params, ...(filled !== undefined ? {slippageBps: filled} : {})});
    if (snapshot.blockNumber !== undefined && !validBlockNumber(snapshot.blockNumber)) {
      // The caller's own request is malformed: refused, but not a venue's refusal (no reason, no provider).
      const message = "swap2-router: blockNumber must be a decimal block number (digits only, no leading zero)";
      rejections.push(message);
      classified.push({message});
      return null;
    }
    const from = Object.freeze({chain: snapshot.sourceChain, token: snapshot.sourceToken});
    const to = Object.freeze({chain: snapshot.destChain, token: snapshot.destToken});
    // Only enabled (validated) providers that can serve the route participate.
    let eligible = this.providers.filter((p) => {
      try { return p.enabled() && p.supportsRoute(from, to); } catch { return false; }
    });
    if (snapshot.sourceChain === snapshot.destChain) {
      eligible = eligible.filter((p) => p.supportsSameChain === true);
    }
    if (eligible.length === 0) {
      // Why nobody was asked: the venues that serve the route are disabled (one policy_refused entry each), or none serves it.
      const dark = this.providers.filter((p) => {
        try {
          return !p.enabled() && p.supportsRoute(from, to) && (snapshot.sourceChain !== snapshot.destChain || p.supportsSameChain === true);
        } catch { return false; }
      });
      if (dark.length > 0) for (const p of dark) classified.push({reason: "policy_refused", message: `${p.name}: disabled`, provider: p.name});
      else classified.push({message: "swap2-router: no enabled provider serves this route", reason: "unsupported_pair"});
      return null;
    }

    // The short timeout protects the AUCTION — one slow venue must not hold
    // the others hostage. With a single eligible provider (a pinned execution
    // re-quote) there is nobody to protect, and a live deposit-creating quote
    // legitimately takes longer than a dry one (serverless hop + upstream
    // retries) — starving it surfaced as a terminal "no route" on execution.
    const timeoutMs = eligible.length === 1 ? SOLO_QUOTE_TIMEOUT_MS : QUOTE_TIMEOUT_MS;
    // Each venue names its own refusal (per call, so concurrent quotes cannot race).
    const refusals: (string | undefined)[] = [];
    const refusalInfos: (Swap2RefusalInfo | undefined)[] = [];
    const accepted: Quote[] = [];
    /** Each accepted quote's source gas in USD (`sourceGasUsd`), null when it could not be said. */
    const gas = new Map<Quote, number | null>();
    const pending = new Set(eligible.map((p) => p.name));
    const publish = () => {
      if (!options?.onUpdate || accepted.length === 0) return;
      const active = accepted.filter((q) => validQuote(q, snapshot, q.provider));
      if (active.length === 0) return;
      const set = this.rank(active, snapshot, [...pending], rejections, classified, gas);
      try { options.onUpdate(set); } catch { /* an observer must not break the auction */ }
    };
    await Promise.all(eligible.map(async (p, i) => {
      const controller = new AbortController();
      const own = Object.freeze({...snapshot, onRefusal: (reason: string, info?: Swap2RefusalInfo) => {
        const valid = refusalInfo(info);
        if (refusals[i] === undefined) {
          refusals[i] = reason.startsWith(`${p.name}:`) ? reason : `${p.name}: ${reason}`;
          refusalInfos[i] = valid;
        }
        try { snapshot.onRefusal?.(reason, valid); } catch { /* diagnostics only */ }
      }});
      const ownAccepted: Quote[] = [];
      try {
        // Candidates are previews only. A live request creates at most one execution quote.
        const multiple = !!p.getQuotes && snapshot.dry !== false && snapshot.routeId === undefined;
        const result = await withTimeout(multiple ? p.getQuotes!(Object.freeze({...own, dry: true}), controller.signal) : p.getQuote(own, controller.signal).then((q) => q ? [q] : []), timeoutMs);
        if (!Array.isArray(result) || result.length > 32) throw new Error("invalid candidate response (maximum 32)");
        if (result.length === 0) {
          // A provider RETURNING null (vs throwing) was the one silent path
          // left — record it so the surfaced no-route error names the venue.
          reject(p.name, refusals[i] ?? `${p.name}: returned no quote`, refusals[i] !== undefined ? refusalInfos[i] : {reason: "no_route"});
        }
        const ids = new Map<string, number>();
        for (const q of result) if (validRouteId(q?.routeId)) ids.set(q.routeId, (ids.get(q.routeId) ?? 0) + 1);
        for (const candidate of result) {
          const q = candidate;
          if ((p.getQuotes && !validRouteId(q?.routeId)) || (multiple && ids.get(q.routeId!) !== 1)) {
            reject(p.name, `${p.name}: candidate has missing or duplicate routeId`, {reason: "upstream_unavailable"});
            continue;
          }
          const rejected = quoteRejection(q, snapshot, p.name);
          if (rejected) {
            // A gas estimate that breaks its contract is named when it alone is what failed. So is the slippage: a
            // quote refused for the router's own default must not read as a breach of the caller's floor. The default
            // is named as such whoever filled it in (this call, or RouterSwap2Protocol before it).
            const gas = gasEstimateCulprit(q, snapshot, p.name);
            const slippage = gas || rejected.reason !== "price_check_failed" ? null : slippageCulprit(q, snapshot, p.name);
            const whose = snapshot.slippageBps === this.defaultSlippageBpsFor(snapshot.sourceChain, snapshot.destChain) ? "the router's default slippage" : "the requested slippage";
            const reason = gas
              ? `${p.name}: rejected by validation (${gas})`
              : slippage
                ? `${p.name}: rejected by validation (${slippage}, ${whose})`
                : `${p.name}: rejected by validation (minDest=${q?.minDestAmount} vs floor=${snapshot.minAmountOut ?? "-"}, validUntil=${q?.validUntilMs}, now=${Date.now()})`;
            reject(p.name, reason, rejected);
            console.warn(`swap2-router: ${reason}`);
            continue;
          }
          // A remote stub's route that calls or approves an address the app did not pin: execution would refuse it.
          const unpinned = remotePinRefusal(p, q, snapshot.sourceChain);
          if (unpinned) {
            reject(p.name, unpinned, {reason: "policy_refused"});
            console.warn(`swap2-router: ${unpinned}`);
            continue;
          }
          // Legacy deposit-address screens cannot execute order-based quotes that
          // require a separate build/sign/register lifecycle.
          if (options?.requireImmediateExecution && !(q.depositAddress.length > 0 || q.txRequest !== undefined)) continue;
          // Isolate provider-owned nested data and observers of progressive snapshots.
          ownAccepted.push({...copyQuote(q), provider: p.name});
        }
      } catch (err) {
        // A failed venue sitting out silently is indistinguishable from "no
        // route" — record why (surfaced through lastRejections) and say it in
        // the console (same posture as onModuleSkipped).
        const reason = `${p.name}: ${err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160)}`;
        reject(p.name, reason, refusalOf(err));
        console.warn(`swap2-router: quote failed — ${reason}`);
        ownAccepted.length = 0;
      } finally {
        controller.abort();
      }
      if (this.sourceGasUsd && ownAccepted.length > 0) {
        const estimate = this.sourceGasUsd;
        await Promise.all(ownAccepted.map(async (q) => {
          const controller = new AbortController();
          try {
            const v = await withTimeout(estimate(copyQuote(q), snapshot, controller.signal), GAS_TIMEOUT_MS);
            gas.set(q, typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
          } catch {
            gas.set(q, null);
          } finally {
            controller.abort();
          }
        }));
      }
      pending.delete(p.name);
      // Provider identity is an execution security boundary. Never trust the
      // provider field returned by an untrusted adapter; bind it to its slot.
      accepted.push(...ownAccepted);
      publish();
    }));
    const active = accepted.filter((q) => validQuote(q, snapshot, q.provider));
    if (active.length === 0) return null;
    return this.rank(active, snapshot, [], rejections, classified, gas);
  }

  /** Status from the named provider; `failed` when it is not installed. */
  async trackIntent(providerName: string, ref: IntentRef): Promise<IntentStatus> {
    const provider = this.getProvider(providerName);
    if (!provider) return {state: "failed"};
    return provider.trackIntent(ref);
  }

  /** Forward a source-broadcast notification to the intent's provider. */
  async notifyDeposit(providerName: string, intentId: string, txHash: string): Promise<void> {
    await this.getProvider(providerName)?.notifyDeposit?.(intentId, txHash);
  }

  /** Release every provider's resources. */
  close(): void {
    for (const provider of this.providers) provider.close?.();
  }

  /**
   * Price first: each quote's value is its net USD (`valueUsd`, minus `sourceGasUsd` when every quote has it) — or, when any
   * quote cannot be priced, its guaranteed output — against the best one.
   * Quotes within `tieBand` of the best are the same price; among those the
   * weights order speed and reliability. A $0.01 edge no longer beats a route
   * that lands in seconds instead of twenty minutes, and a route that charges
   * a native bridge fee on top no longer wins on its gross output.
   */
  private rank(quotes: Quote[], params: QuoteParams, pending: string[], rejections: string[], refusals: Swap2Refusal[], gas: ReadonlyMap<Quote, number | null>): RouteSet {
    const usd = this.valueUsd ? quotes.map((q) => {
      try {
        const v = this.valueUsd!(copyQuote(q), params);
        return typeof v === "number" && Number.isFinite(v) ? v : null;
      } catch { return null; }
    }) : quotes.map(() => null);
    const priced = usd.every((v) => v !== null);
    // Gas is subtracted from every quote or from none: one route valued without its gas would beat the rest on it.
    const gasUsd = quotes.map((q) => gas.get(q) ?? null);
    const withGas = priced && this.sourceGasUsd !== undefined && gasUsd.every((g) => g !== null);
    if (withGas) for (let i = 0; i < usd.length; i++) usd[i] = usd[i]! - gasUsd[i]!;
    let relative: number[];
    if (priced) {
      const values = usd as number[];
      const max = Math.max(...values);
      relative = values.map((v) => (max > 0 ? Math.max(0, v) / max : v >= max ? 1 : 0));
    } else {
      const outs = quotes.map((q) => BigInt(q.minDestAmount));
      const max = outs.reduce((a, b) => (b > a ? b : a));
      relative = outs.map((o) => fraction(o, max));
    }
    const ranked: RankedQuote[] = quotes.map((q, i) => ({
      ...copyQuote(q),
      netValueUsd: priced ? usd[i]! : null,
      gasUsd: withGas ? gasUsd[i]! : null,
      relativeValue: relative[i]!,
      tags: [],
    }));

    const tier = ranked.filter((q) => q.relativeValue >= 1 - this.tieBand - 1e-12);
    const etas = tier.flatMap((q) => q.etaSeconds === null ? [] : [q.etaSeconds]);
    const minEta = Math.min(...etas);
    const maxEta = Math.max(...etas);
    const w = this.weights;
    const tieScore = (q: RankedQuote) =>
      w.price * q.relativeValue +
      w.speed * (q.etaSeconds === null ? 0 : maxEta === minEta ? 1 : (maxEta - q.etaSeconds) / (maxEta - minEta)) +
      w.reliability * q.reliability;
    const best = tier.reduce((a, b) => (tieScore(b) > tieScore(a) ? b : a));
    const fastest = ranked.reduce<RankedQuote | null>((a, b) => b.etaSeconds === null ? a :
      a === null || b.etaSeconds < a.etaSeconds! || (b.etaSeconds === a.etaSeconds && b.relativeValue > a.relativeValue) ? b : a, null);
    best.tags.push("best");
    fastest?.tags.push("fastest");

    // The list reads top-down by value; the pick leads its price tier.
    ranked.sort((a, b) => (a === best ? -1 : b === best ? 1 : b.relativeValue - a.relativeValue || (a.etaSeconds ?? Infinity) - (b.etaSeconds ?? Infinity)));
    return {quotes: ranked, best, fastest, pending, rejections: [...rejections], refusals: [...refusals]};
  }
}

/**
 * How far a quote's minimum sits past the request's slippage, when that alone is why `quoteRejection` refuses it; null
 * when the request names no slippage or the quote fails for another reason too.
 */
function slippageCulprit(q: Quote, params: QuoteParams, provider: string): string | null {
  try {
    if (params.slippageBps === undefined || !q || typeof q !== "object") return null;
    const {slippageBps, ...rest} = params;
    if (quoteRejection(q, rest, provider) !== null) return null;
    return `minDest=${q.minDestAmount} is more than ${slippageBps} bps under destAmount=${q.destAmount}`;
  } catch {
    return null;
  }
}

/** Detach nested quote data before exposing it to observers. */
function copyQuote(q: Quote): Quote {
  return {...q, ...(q.txRequest ? {txRequest: {...q.txRequest}} : {}), ...(q.providerData ? {providerData: {...q.providerData}} : {}), ...(q.fees ? {fees: q.fees.map((f) => ({...f}))} : {})};
}

/** Ratio of two non-negative bigints as a 0..1 number. */
function fraction(num: bigint, den: bigint): number {
  if (den === 0n) return 1;
  // scale to keep precision, then to float
  return bigintToNumber((num * 10_000n) / den) / 10_000;
}
