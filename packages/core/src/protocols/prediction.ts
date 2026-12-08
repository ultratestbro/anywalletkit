// Our own protocol type (first shipped in protocol-prediction-trueo-evm): markets on a question
// with a fixed list of outcomes. A share of an outcome pays one unit of collateral when that
// outcome is the result, and nothing otherwise; a complete set (one share of every outcome) is
// always worth one unit, so collateral splits into a set and a set merges back at any time
// before the result. Trading one outcome against collateral is a separate step with a price.
// The interface names the five moves (buy, sell, split, merge, redeem) instead of folding them
// into swap or lending: a share has an end date, a result and a claim, a swapped token has none.
import type { IWalletAccount, IWalletAccountReadOnly } from '../account.js'
import { NotImplementedError } from '../errors.js'
import { ProtocolBase } from './base.js'

/**
 * Where a market is in its life:
 * - `trading`: open, shares can be bought and sold.
 * - `closed`: trading has ended and no result is proposed yet.
 * - `resolving`: a result is proposed and can still be challenged.
 * - `disputed`: the proposed result is under dispute.
 * - `resolved`: final, with a winning outcome; winning shares can be redeemed.
 * - `cancelled`: final without a winner; the protocol's refund rule applies.
 */
export type PredictionMarketStatus = 'trading' | 'closed' | 'resolving' | 'disputed' | 'resolved' | 'cancelled'

/** The token a market is paid in and pays out. */
export interface PredictionCollateral {
  /** The chain's token id (contract address, mint). */
  token: string
  /** Symbol as the token reports it. */
  symbol: string
  /** Base-unit decimals. */
  decimals: number
}

/** One outcome of a market. A binary market has two, "Yes" and "No". */
export interface PredictionOutcome {
  /** The outcome's id inside its market, as the module's methods take it (for a binary market `yes` / `no`). */
  id: string
  /** Name for people ("Yes", "No", a candidate). */
  name: string
  /** The outcome's share token: a contract address, or the protocol's own token id. */
  token: string
  /**
   * Collateral per share as a decimal number (0.42 = 0.42 units of collateral for one share), where
   * the module can read a price; absent otherwise. A display figure: quotes give exact amounts.
   */
  price?: number
}

/** A prediction market as the protocol describes it. */
export interface PredictionMarket {
  /** The protocol's market id, as every method takes it (a contract address, a condition id). */
  id: string
  /** The question the market answers. */
  question: string
  /** Where the market is in its life. */
  status: PredictionMarketStatus
  /** Unix seconds when trading ends. */
  closesAt: number
  /** The token shares are bought with and paid out in. */
  collateral: PredictionCollateral
  /** Base-unit decimals of one share (the same for every outcome of the market). */
  shareDecimals: number
  /** The outcomes, in the protocol's order. */
  outcomes: PredictionOutcome[]
  /** Id of the outcome that won. Set once a result is proposed; final only when `status` is `resolved`. */
  winningOutcome?: string
}

/** Which markets {@link IPredictionProtocol.getMarkets} returns. */
export interface GetPredictionMarketsOptions {
  /** Only markets in this status, or in any of these. */
  status?: PredictionMarketStatus | PredictionMarketStatus[]
  /** At most this many markets (the module sets the default and the cap). */
  limit?: number
  /** Skip this many markets of the newest-first list before the page starts. */
  offset?: number
}

/**
 * A fee a venue takes on a trade. It is already inside the quoted amounts, never added on top.
 */
export interface PredictionTradeFee {
  /** Who takes it: `protocol` (the venue) or `liquidity` (the pool's liquidity providers). */
  kind: 'protocol' | 'liquidity'
  /** Rate in basis points of the amount it is taken from (80 = 0.80 %); may be fractional. */
  bps: number
  /** Amount charged in base units of `token`, when the module can compute it. */
  amount?: bigint
  /** The token the fee is taken in. */
  token?: string
}

/** Spend exactly `amount` of collateral (base units) on shares of one outcome. */
export interface PredictionBuyOptions {
  /** Market id. */
  market: string
  /** Outcome id inside the market. */
  outcome: string
  /** Collateral to spend, base units. */
  amount: bigint | number
  /** Most the price may move against the trade, in basis points (50 = 0.5 %). The module sets the default. */
  slippageBps?: number
  /**
   * The `minShares` of the quote the user confirmed. The trade is refused when a fresh quote no
   * longer reaches it, and never accepts fewer shares than this.
   */
  minShares?: bigint | number
}
/** What a buy would do; nothing is signed. */
export interface PredictionBuyQuote {
  /** Network fee of every transaction the buy sends (approvals included), native base units. */
  fee: bigint
  /** Collateral spent, base units. */
  amount: bigint
  /** Shares the trade is expected to return, base units. */
  shares: bigint
  /** Fewest shares the trade may return; below it the transaction reverts. Show this figure. */
  minShares: bigint
  /** Collateral paid per share on average, fees included, as a decimal number. */
  averagePrice: number
  /** Fees the venue takes on the trade, already inside `shares`. */
  tradeFees: PredictionTradeFee[]
  /** The slippage the minimum was computed with, basis points. */
  slippageBps: number
}
/** The buy transaction. Amounts are the quote the transaction was built on. */
export interface PredictionBuyResult extends PredictionBuyQuote {
  /** Hash of the trade. */
  hash: string
  /** Hashes of the approvals sent first, in order; empty when none was needed. */
  approveHashes: string[]
}

/** Sell exactly `shares` (base units) of one outcome for collateral. */
export interface PredictionSellOptions {
  /** Market id. */
  market: string
  /** Outcome id inside the market. */
  outcome: string
  /** Shares to sell, base units. */
  shares: bigint | number
  /** Most the price may move against the trade, in basis points (50 = 0.5 %). The module sets the default. */
  slippageBps?: number
  /**
   * The `minAmount` of the quote the user confirmed. The trade is refused when a fresh quote no
   * longer reaches it, and never accepts less collateral than this.
   */
  minAmount?: bigint | number
}
/** What a sell would do; nothing is signed. */
export interface PredictionSellQuote {
  /** Network fee of every transaction the sell sends (approvals included), native base units. */
  fee: bigint
  /** Shares sold, base units. */
  shares: bigint
  /** Collateral the trade is expected to return, base units. */
  amount: bigint
  /** Least collateral the trade may return; below it the transaction reverts. Show this figure. */
  minAmount: bigint
  /** Collateral received per share on average, fees included, as a decimal number. */
  averagePrice: number
  /** Fees the venue takes on the trade, already inside `amount`. */
  tradeFees: PredictionTradeFee[]
  /** The slippage the minimum was computed with, basis points. */
  slippageBps: number
}
/** The sell transaction. Amounts are the quote the transaction was built on. */
export interface PredictionSellResult extends PredictionSellQuote {
  /** Hash of the trade. */
  hash: string
  /** Hashes of the approvals sent first, in order; empty when none was needed. */
  approveHashes: string[]
}

/** Turn `amount` of collateral (base units) into a complete set: the same number of shares of every outcome. */
export interface PredictionSplitOptions {
  /** Market id. */
  market: string
  /** Collateral to put in, base units. */
  amount: bigint | number
}
/** What a split would do; nothing is signed. */
export interface PredictionSplitQuote {
  /** Network fee of every transaction the split sends (approvals included), native base units. */
  fee: bigint
  /** Collateral put in, base units. */
  amount: bigint
  /** Shares of each outcome minted, base units. */
  shares: bigint
}
/** The split transaction. */
export interface PredictionSplitResult extends PredictionSplitQuote {
  /** Hash of the split. */
  hash: string
  /** Hashes of the approvals sent first, in order; empty when none was needed. */
  approveHashes: string[]
}

/** Turn `shares` (base units) of every outcome, a complete set, back into collateral. */
export interface PredictionMergeOptions {
  /** Market id. */
  market: string
  /** Shares of each outcome to give up, base units. */
  shares: bigint | number
}
/** What a merge would do; nothing is signed. */
export interface PredictionMergeQuote {
  /** Network fee of every transaction the merge sends (approvals included), native base units. */
  fee: bigint
  /** Shares of each outcome burned, base units. */
  shares: bigint
  /** Collateral returned, base units. */
  amount: bigint
}
/** The merge transaction. */
export interface PredictionMergeResult extends PredictionMergeQuote {
  /** Hash of the merge. */
  hash: string
  /** Hashes of the approvals sent first, in order; empty when none was needed. */
  approveHashes: string[]
}

/** Collect what the account's shares pay after the result: the winning shares, or the refund of a cancelled market. */
export interface PredictionRedeemOptions {
  /** Market id. */
  market: string
  /**
   * Winning shares to redeem, base units. Default: all of them. A cancelled market's refund takes
   * every share the account holds, so an amount is refused there.
   */
  shares?: bigint | number
}
/** What a redeem would do; nothing is signed. */
export interface PredictionRedeemQuote {
  /** Network fee of every transaction the redeem sends (approvals included), native base units. */
  fee: bigint
  /** Collateral paid out, base units. */
  amount: bigint
  /** Shares given up, per outcome, base units. */
  burned: PredictionShareBalance[]
}
/** The redeem transaction. */
export interface PredictionRedeemResult extends PredictionRedeemQuote {
  /** Hash of the redeem. */
  hash: string
  /** Hashes of the approvals sent first, in order; empty when none was needed. */
  approveHashes: string[]
}

/** Shares of one outcome. */
export interface PredictionShareBalance {
  /** Outcome id inside the market. */
  outcome: string
  /** Shares, base units. */
  shares: bigint
}

/** What an account holds in one market. */
export interface PredictionPosition {
  /** The market. */
  market: PredictionMarket
  /** Shares held, one entry per outcome of the market (zero balances included). */
  balances: PredictionShareBalance[]
  /** Collateral {@link IPredictionProtocol.redeem} would pay now, base units; 0 before the result is final. */
  claimable: bigint
}

/** Which positions {@link IPredictionProtocol.getPositions} reads. */
export interface GetPredictionPositionsOptions {
  /** Read only these markets (ids). Without it the module looks through the markets it can list. */
  markets?: string[]
}

/**
 * The prediction-market interface every prediction module implements. Shares are bought and sold
 * against collateral at a price (`buy` / `sell`), minted and burned as complete sets at par
 * (`split` / `merge`), and paid out after the result (`redeem`). Every write has a `quote*` twin
 * that signs nothing. Amounts are base units: collateral in the collateral's decimals, shares in
 * the market's `shareDecimals`.
 */
export interface IPredictionProtocol {
  /** Markets, newest first. */
  getMarkets(options?: GetPredictionMarketsOptions): Promise<PredictionMarket[]>
  /** One market by id. */
  getMarket(id: string): Promise<PredictionMarket>
  /** Buy shares of one outcome with an exact amount of collateral. Sends an approval first when needed. */
  buy(options: PredictionBuyOptions): Promise<PredictionBuyResult>
  /** Shares out, the minimum after slippage, price, fees and network fee of {@link IPredictionProtocol.buy}. */
  quoteBuy(options: PredictionBuyOptions): Promise<PredictionBuyQuote>
  /** Sell an exact number of shares of one outcome for collateral. Sends an approval first when needed. */
  sell(options: PredictionSellOptions): Promise<PredictionSellResult>
  /** Collateral out, the minimum after slippage, price, fees and network fee of {@link IPredictionProtocol.sell}. */
  quoteSell(options: PredictionSellOptions): Promise<PredictionSellQuote>
  /** Collateral into a complete set, at par. Sends an approval first when needed. */
  split(options: PredictionSplitOptions): Promise<PredictionSplitResult>
  /** Shares minted and network fee of {@link IPredictionProtocol.split}. */
  quoteSplit(options: PredictionSplitOptions): Promise<PredictionSplitQuote>
  /** A complete set back into collateral, at par. Sends approvals first when needed. */
  merge(options: PredictionMergeOptions): Promise<PredictionMergeResult>
  /** Collateral returned and network fee of {@link IPredictionProtocol.merge}. */
  quoteMerge(options: PredictionMergeOptions): Promise<PredictionMergeQuote>
  /** Collect the payout of a final market: winning shares at par, or the refund of a cancelled market. */
  redeem(options: PredictionRedeemOptions): Promise<PredictionRedeemResult>
  /** Collateral paid and network fee of {@link IPredictionProtocol.redeem}. */
  quoteRedeem(options: PredictionRedeemOptions): Promise<PredictionRedeemQuote>
  /** The account's positions: markets where it holds shares. */
  getPositions(options?: GetPredictionPositionsOptions): Promise<PredictionPosition[]>
}

/**
 * Base class for prediction-market modules: holds the account and config, and throws
 * `NotImplementedError` for every method a module leaves out.
 */
export class PredictionProtocol<TConfig extends object = Record<string, never>>
  extends ProtocolBase<TConfig>
  implements IPredictionProtocol
{
  constructor(account: IWalletAccountReadOnly | IWalletAccount, config: TConfig = {} as TConfig) {
    super(account, config)
  }
  async getMarkets(_o?: GetPredictionMarketsOptions): Promise<PredictionMarket[]> { throw new NotImplementedError('getMarkets(options)') }
  async getMarket(_id: string): Promise<PredictionMarket> { throw new NotImplementedError('getMarket(id)') }
  async buy(_o: PredictionBuyOptions): Promise<PredictionBuyResult> { throw new NotImplementedError('buy(options)') }
  async quoteBuy(_o: PredictionBuyOptions): Promise<PredictionBuyQuote> { throw new NotImplementedError('quoteBuy(options)') }
  async sell(_o: PredictionSellOptions): Promise<PredictionSellResult> { throw new NotImplementedError('sell(options)') }
  async quoteSell(_o: PredictionSellOptions): Promise<PredictionSellQuote> { throw new NotImplementedError('quoteSell(options)') }
  async split(_o: PredictionSplitOptions): Promise<PredictionSplitResult> { throw new NotImplementedError('split(options)') }
  async quoteSplit(_o: PredictionSplitOptions): Promise<PredictionSplitQuote> { throw new NotImplementedError('quoteSplit(options)') }
  async merge(_o: PredictionMergeOptions): Promise<PredictionMergeResult> { throw new NotImplementedError('merge(options)') }
  async quoteMerge(_o: PredictionMergeOptions): Promise<PredictionMergeQuote> { throw new NotImplementedError('quoteMerge(options)') }
  async redeem(_o: PredictionRedeemOptions): Promise<PredictionRedeemResult> { throw new NotImplementedError('redeem(options)') }
  async quoteRedeem(_o: PredictionRedeemOptions): Promise<PredictionRedeemQuote> { throw new NotImplementedError('quoteRedeem(options)') }
  async getPositions(_o?: GetPredictionPositionsOptions): Promise<PredictionPosition[]> { throw new NotImplementedError('getPositions(options)') }
}
