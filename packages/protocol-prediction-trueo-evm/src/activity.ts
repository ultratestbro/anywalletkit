// Activity recognition for Trueo on Base: pure and offline.
//
// Rules (chain eip155:8453 only):
//  - Trades: the called contract is a pinned Universal Router (the 2.1.2 one this module calls, or
//    the 2.0 one trueo.com calls), the selector is `execute(bytes,bytes[],uint256)`, and the
//    first single-pool v4 swap in it names a pinned Trueo hook in its pool key. Paying the
//    collateral in is a buy, receiving it a sell.
//  - Market calls: the module cannot list the 1,500 market clones offline, so a call is recognized
//    by its selector AND by what the receipt shows, which no other contract produces:
//      `mint(uint256)`   collateral from the wallet to the called contract, and two other tokens
//                        minted to the wallet in the same amount, the collateral amount × 10^12;
//      `burn(uint256)`   two tokens burned from the wallet in the same amount, and that amount
//                        ÷ 10^12 of collateral from the called contract;
//      `redeem(uint256)` one token (not the called contract) burned from the wallet, and its
//                        amount ÷ 10^12 of collateral from the called contract;
//      `withdrawFromCanceledMarket()` one or two tokens burned from the wallet and half a unit of
//                        collateral per token from the called contract.
//    A market the protocol instance has already verified is accepted by address and selector.
//  - Collateral: a call to the TYD vault with a VaultV3 entry point (every Vyper arity), or TYD
//    minted to / burned from the wallet against USDC through another contract; and the two
//    approvals the flows need on known tokens: TYD to Permit2, USDC to the TYD vault.
// Collateral means TYD or USDC, both 6 decimals; YES / NO tokens have 18.
import {
  activityBase, netTransfers, sameAddress, splitNet,
  type ActivityAsset, type ActivityItem, type ActivityKind, type ChainTx, type DescribeActivityContext,
} from '@anywalletkit/core'
import { decodeFunctionData, parseAbi, toFunctionSelector } from 'viem'
import { OUTCOME_DECIMALS, TRUEO_ACTIVITY_ROUTERS, TRUEO_CHAIN, TRUEO_COLLATERALS, TRUEO_UNISWAP, TYD, USDC, collateralAt, hookAt } from './pins.js'
import { UR_EXECUTE_SELECTOR, swapPoolKeyOf } from './v4.js'

/** Registry name, as `module.json` carries it. */
export const MODULE_NAME = '@anywalletkit/protocol-prediction-trueo-evm'

const SUBTITLE = 'Trueo · Base'
const ZERO = '0x0000000000000000000000000000000000000000'
const sel = (signature: string): string => toFunctionSelector(`function ${signature}`).toLowerCase()
const APPROVE_ABI = parseAbi(['function approve(address spender, uint256 amount) returns (bool)'])
const APPROVE = sel('approve(address,uint256)')
/** YES / NO units per collateral unit: both collaterals have 6 decimals. */
const UNIT = 10n ** BigInt(OUTCOME_DECIMALS - 6)

/** The market entry points the module calls. */
export const MARKET_SELECTORS = Object.freeze({
  mint: sel('mint(uint256)'),
  burn: sel('burn(uint256)'),
  redeem: sel('redeem(uint256)'),
  withdrawFromCanceledMarket: sel('withdrawFromCanceledMarket()'),
} as const)

/** VaultV3 entry points on TYD, every arity Vyper's default arguments compile to. */
export const TYD_ACTIONS: Readonly<Record<string, 'deposit' | 'redeem'>> = Object.freeze({
  [sel('deposit(uint256,address)')]: 'deposit',
  [sel('mint(uint256,address)')]: 'deposit',
  [sel('withdraw(uint256,address,address)')]: 'redeem',
  [sel('withdraw(uint256,address,address,uint256)')]: 'redeem',
  [sel('withdraw(uint256,address,address,uint256,address[])')]: 'redeem',
  [sel('redeem(uint256,address,address)')]: 'redeem',
  [sel('redeem(uint256,address,address,uint256)')]: 'redeem',
  [sel('redeem(uint256,address,address,uint256,address[])')]: 'redeem',
})

const META: ReadonlyMap<string, Partial<ActivityAsset>> = new Map(TRUEO_COLLATERALS.map((c) => [c.token.toLowerCase(), { symbol: c.symbol, decimals: c.decimals }]))

/** Symbol and decimals of a token: what the history source knows, else the pinned collaterals. */
function metaOf(tx: ChainTx): (token: string | null) => Partial<ActivityAsset> | undefined {
  return (token) => {
    const t = tx.transfers.find((x) => (x.token === token || (x.token && token && sameAddress(x.token, token))) && (x.symbol !== undefined || x.decimals !== undefined))
    if (t) {
      const meta: Partial<ActivityAsset> = {}
      if (t.symbol !== undefined) meta.symbol = t.symbol
      if (t.decimals !== undefined) meta.decimals = t.decimals
      return meta
    }
    return token ? META.get(token.toLowerCase()) : undefined
  }
}

const isOwn = (own: Set<string>, a: string): boolean => own.has(a) || own.has(a.toLowerCase())

/** token → amount, for the transfers that match. */
function sum(tx: ChainTx, match: (t: ChainTx['transfers'][number]) => boolean): Map<string, bigint> {
  const out = new Map<string, bigint>()
  for (const t of tx.transfers) {
    if (t.token === null || !match(t)) continue
    const k = t.token.toLowerCase()
    out.set(k, (out.get(k) ?? 0n) + t.amount)
  }
  return out
}

function finish(tx: ChainTx, ctx: DescribeActivityContext, kind: ActivityKind, title: string, counterparty: string): ActivityItem {
  const { assetsIn, assetsOut } = splitNet(netTransfers(tx, ctx.own), metaOf(tx))
  return activityBase(tx, kind, title, { protocol: MODULE_NAME, subtitle: SUBTITLE, counterparty, assetsIn, assetsOut })
}

/** The single uint256 argument of `mint` / `burn` / `redeem` calldata. */
function uintArg(data: string | undefined): bigint | undefined {
  return data && /^0x[0-9a-fA-F]{72}$/.test(data) ? BigInt(`0x${data.slice(10)}`) : undefined
}

/** A market call, recognized by selector and by the token movements only a Trueo market produces. */
function describeMarketCall(tx: ChainTx, ctx: DescribeActivityContext, known: boolean): ActivityItem | null {
  const call = tx.call!
  const selector = call.selector!.toLowerCase()
  const market = call.to
  const minted = sum(tx, (t) => sameAddress(t.from, ZERO) && isOwn(ctx.own, t.to))
  const burned = sum(tx, (t) => sameAddress(t.to, ZERO) && isOwn(ctx.own, t.from))
  const paid = sum(tx, (t) => isOwn(ctx.own, t.from) && sameAddress(t.to, market) && !!collateralAt(t.token!))
  const received = sum(tx, (t) => sameAddress(t.from, market) && isOwn(ctx.own, t.to) && !!collateralAt(t.token!))
  const one = (m: Map<string, bigint>): [string, bigint] | undefined => (m.size === 1 ? [...m.entries()][0] : undefined)
  const symbol = (m: Map<string, bigint>): string => collateralAt(one(m)?.[0] ?? '')?.symbol ?? 'collateral'
  // Outcome tokens are neither the market nor a collateral.
  const outcomeOnly = (m: Map<string, bigint>): boolean => [...m.keys()].every((k) => !sameAddress(k, market) && !collateralAt(k))

  if (selector === MARKET_SELECTORS.mint) {
    const amount = uintArg(call.data)
    const structural = amount !== undefined && one(paid)?.[1] === amount && minted.size === 2 && outcomeOnly(minted) && [...minted.values()].every((v) => v === amount * UNIT)
    if (!structural && !known) return null
    return finish(tx, ctx, 'swap', structural ? `Split ${symbol(paid)} into YES and NO shares` : 'Split collateral into YES and NO shares', market)
  }
  if (selector === MARKET_SELECTORS.burn) {
    const shares = uintArg(call.data)
    const structural = shares !== undefined && burned.size === 2 && outcomeOnly(burned) && [...burned.values()].every((v) => v === shares) && one(received)?.[1] === shares / UNIT
    if (!structural && !known) return null
    return finish(tx, ctx, 'swap', structural ? `Merged YES and NO shares into ${symbol(received)}` : 'Merged YES and NO shares into collateral', market)
  }
  if (selector === MARKET_SELECTORS.redeem) {
    const shares = uintArg(call.data)
    const structural = shares !== undefined && burned.size === 1 && outcomeOnly(burned) && one(burned)?.[1] === shares && one(received)?.[1] === shares / UNIT
    if (!structural && !known) return null
    return finish(tx, ctx, 'claim', structural ? `Redeemed winning shares for ${symbol(received)}` : 'Redeemed winning shares', market)
  }
  if (selector === MARKET_SELECTORS.withdrawFromCanceledMarket) {
    const total = [...burned.values()].reduce((a, b) => a + b, 0n)
    const structural = call.data?.length === 10 && burned.size >= 1 && burned.size <= 2 && outcomeOnly(burned) && one(received)?.[1] === (total * 500_000n) / 10n ** 18n
    if (!structural && !known) return null
    return finish(tx, ctx, 'claim', structural ? `Withdrew ${symbol(received)} from a cancelled market` : 'Withdrew from a cancelled market', market)
  }
  return null
}

/** What `describeTrueoActivity` may be told beyond the transaction. */
export interface TrueoActivityContext {
  /** Markets already verified on chain (lower-case addresses): accepted by address and selector alone. */
  markets?: ReadonlySet<string>
}

/** Describes one of Trueo's transactions, or returns null. Pure: no network, no account state. */
export function describeTrueoActivity(tx: ChainTx, ctx: DescribeActivityContext, extra: TrueoActivityContext = {}): ActivityItem | null {
  if (tx.chain !== TRUEO_CHAIN) return null
  const call = tx.call
  const to = call?.to
  const selector = call?.selector?.toLowerCase()

  if (to && selector) {
    // A trade through a pinned Universal Router, in a pool behind a pinned Trueo hook.
    if (selector === UR_EXECUTE_SELECTOR && TRUEO_ACTIVITY_ROUTERS.some((r) => sameAddress(r, to)) && call.data) {
      const swap = swapPoolKeyOf(call.data)
      if (!swap || !hookAt(swap.poolKey.hooks)) return null
      const tokenIn = swap.zeroForOne ? swap.poolKey.currency0 : swap.poolKey.currency1
      const tokenOut = swap.zeroForOne ? swap.poolKey.currency1 : swap.poolKey.currency0
      const meta = metaOf(tx)
      const label = (token: string): string => { const s = meta(token)?.symbol; return s ? `${s} shares` : 'shares' }
      const title = collateralAt(tokenIn) ? `Bought ${label(tokenOut)}` : collateralAt(tokenOut) ? `Sold ${label(tokenIn)}` : 'Traded outcome shares'
      return finish(tx, ctx, 'swap', title, to)
    }

    // The approvals the flows need, on tokens the module knows.
    if (selector === APPROVE && call.data && (sameAddress(to, TYD) || sameAddress(to, USDC))) {
      try {
        const { args } = decodeFunctionData({ abi: APPROVE_ABI, data: call.data as `0x${string}` })
        const forTrading = sameAddress(to, TYD) && sameAddress(args[0], TRUEO_UNISWAP.permit2)
        const forVault = sameAddress(to, USDC) && sameAddress(args[0], TYD)
        if (!forTrading && !forVault) return null
        const what = forTrading ? 'TYD for Trueo trading' : 'USDC for TYD'
        return activityBase(tx, args[1] === 0n ? 'revoke' : 'approve', `${args[1] === 0n ? 'Revoked' : 'Approved'} ${what}`, { protocol: MODULE_NAME, subtitle: SUBTITLE, counterparty: args[0] })
      } catch {
        return null
      }
    }

    // The TYD vault, by address.
    if (sameAddress(to, TYD)) {
      const action = TYD_ACTIONS[selector]
      if (!action) return null
      return finish(tx, ctx, action === 'deposit' ? 'supply' : 'withdraw', action === 'deposit' ? 'Deposited USDC for TYD' : 'Redeemed TYD for USDC', to)
    }

    if (Object.values(MARKET_SELECTORS).includes(selector as never)) {
      const item = describeMarketCall(tx, ctx, extra.markets?.has(to.toLowerCase()) === true)
      if (item) return item
    }
  }

  // TYD minted to or burned from the wallet against USDC, through another contract.
  const net = netTransfers(tx, ctx.own)
  const usdc = [...net.entries()].find(([token]) => token && sameAddress(token, USDC))?.[1] ?? 0n
  const mintedTyd = tx.transfers.some((t) => t.token && sameAddress(t.token, TYD) && sameAddress(t.from, ZERO) && isOwn(ctx.own, t.to))
  const burnedTyd = tx.transfers.some((t) => t.token && sameAddress(t.token, TYD) && sameAddress(t.to, ZERO) && isOwn(ctx.own, t.from))
  if (mintedTyd && usdc < 0n) return finish(tx, ctx, 'supply', 'Deposited USDC for TYD', to ?? TYD)
  if (burnedTyd && usdc > 0n) return finish(tx, ctx, 'withdraw', 'Redeemed TYD for USDC', to ?? TYD)
  return null
}
