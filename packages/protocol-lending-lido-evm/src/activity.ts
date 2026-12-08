// Activity recognition for Lido Lend: pure and offline.
//
// Rules, on a chain with a known deployment (the shipped markets, plus an instance's own):
//  - a call to the pinned vault: deposit / mint → `supply`, withdraw / redeem → `withdraw`,
//    fallbackExit → `withdraw` (titled as an exit, with WETH and wstETH both shown as received);
//  - a call to the pinned core whose market parameters hash to the pinned market id:
//    supplyCollateral → `supply`, withdrawCollateral → `withdraw`, borrow → `borrow`, repay →
//    `repay`, supply / withdraw (lending to the core without the vault) → `supply` / `withdraw`;
//    `setAuthorization` on the core → `approve` / `revoke`;
//  - an ERC-20 `approve` of the loan token to the vault or the core, of the collateral token to
//    the core, or of the vault's shares to one of Lido's two bundler adapters → `approve`
//    (`revoke` for amount 0);
//  - a `multicall` on Lido's own Bundler3 whose calls all go to its two pinned adapters: named
//    after the vault or core action inside it (what lend.lido.fi sends for native ETH and stETH).
//    Labelling only: the module never builds such a bundle;
//  - otherwise, the receipt shows vault shares minted to (deposit) or burned from (withdrawal) one
//    of the wallet's addresses: a deposit or withdrawal made through another contract (a smart
//    wallet, a multicall).
// A call on the same core for another market, or on Morpho's own contracts, is not matched.
import {
  activityBase, netTransfers, sameAddress, splitNet,
  type ActivityAsset, type ActivityItem, type ActivityKind, type ChainTx, type DescribeActivityContext,
} from '@anywalletkit/core'
import { decodeFunctionData, toFunctionSelector, type Hex } from 'viem'
import { ADAPTER_ABI, BUNDLER3_ABI, CORE_ABI, ERC20_ABI } from './abi.js'
import { marketIdOf } from './math.js'
import { LIDO_LEND_MARKETS, type LidoLendDeployment, type LidoLendMarketParams } from './pins.js'

/** Registry name, as `module.json` carries it. */
export const MODULE_NAME = '@anywalletkit/protocol-lending-lido-evm'

const ZERO = '0x0000000000000000000000000000000000000000'
const sel = (signature: string): string => toFunctionSelector(`function ${signature}`).toLowerCase()

/** What a recognised call is, before its title is written. */
export type LidoLendAction = 'supply' | 'withdraw' | 'exit' | 'supplyCollateral' | 'withdrawCollateral' | 'borrow' | 'repay'

/** Vault entry points → action. */
export const VAULT_ACTIONS: Readonly<Record<string, LidoLendAction>> = Object.freeze({
  [sel('deposit(uint256,address)')]: 'supply',
  [sel('mint(uint256,address)')]: 'supply',
  [sel('withdraw(uint256,address,address)')]: 'withdraw',
  [sel('redeem(uint256,address,address)')]: 'withdraw',
  [sel('fallbackExit(uint256,address,address,uint256)')]: 'exit',
})

const MP = '(address,address,address,address,uint256)'
/** Core entry points that name a market → action. */
export const CORE_ACTIONS: Readonly<Record<string, LidoLendAction>> = Object.freeze({
  [sel(`supply(${MP},uint256,uint256,address,bytes)`)]: 'supply',
  [sel(`withdraw(${MP},uint256,uint256,address,address)`)]: 'withdraw',
  [sel(`supplyCollateral(${MP},uint256,address,bytes)`)]: 'supplyCollateral',
  [sel(`withdrawCollateral(${MP},uint256,address,address)`)]: 'withdrawCollateral',
  [sel(`borrow(${MP},uint256,uint256,address,address)`)]: 'borrow',
  [sel(`repay(${MP},uint256,uint256,address,bytes)`)]: 'repay',
})
const SET_AUTHORIZATION = sel('setAuthorization(address,bool)')
const APPROVE = sel('approve(address,uint256)')
const MULTICALL = sel('multicall((address,bytes,uint256,bool,bytes32)[])')

/** Adapter calls inside a bundle → action, with where the vault or the market sits in the arguments. */
const ADAPTER_ACTIONS: Readonly<Record<string, { action: LidoLendAction; target: 'vault' | 'market' }>> = Object.freeze({
  erc4626Deposit: { action: 'supply', target: 'vault' },
  erc4626Mint: { action: 'supply', target: 'vault' },
  erc4626Redeem: { action: 'withdraw', target: 'vault' },
  erc4626Withdraw: { action: 'withdraw', target: 'vault' },
  fallbackExit: { action: 'exit', target: 'vault' },
  morphoSupplyCollateral: { action: 'supplyCollateral', target: 'market' },
  morphoBorrow: { action: 'borrow', target: 'market' },
  morphoRepay: { action: 'repay', target: 'market' },
  morphoWithdrawCollateral: { action: 'withdrawCollateral', target: 'market' },
})
const ADAPTER_SELECTORS: ReadonlySet<string> = new Set(ADAPTER_ABI.filter((f) => f.type === 'function').map((f) => toFunctionSelector(f).toLowerCase()))

function parseEvmChainId(chain: string): number | null {
  const m = /^eip155:(\d+)$/.exec(chain)
  return m ? Number(m[1]) : null
}

const KIND: Readonly<Record<LidoLendAction, ActivityKind>> = Object.freeze({
  supply: 'supply', withdraw: 'withdraw', exit: 'withdraw', supplyCollateral: 'supply', withdrawCollateral: 'withdraw', borrow: 'borrow', repay: 'repay',
})

function transferMeta(tx: ChainTx, d: LidoLendDeployment): (token: string | null) => Partial<ActivityAsset> | undefined {
  return (token) => {
    const t = tx.transfers.find((x) => (x.token === token || (x.token && token && sameAddress(x.token, token))) && (x.symbol !== undefined || x.decimals !== undefined))
    if (t) {
      const meta: Partial<ActivityAsset> = {}
      if (t.symbol !== undefined) meta.symbol = t.symbol
      if (t.decimals !== undefined) meta.decimals = t.decimals
      return meta
    }
    if (token && sameAddress(token, d.loan.address)) return { symbol: d.loan.symbol, decimals: d.loan.decimals }
    if (token && sameAddress(token, d.collateral.address)) return { symbol: d.collateral.symbol, decimals: d.collateral.decimals }
    if (token && sameAddress(token, d.vault.address)) return { symbol: d.share.symbol, decimals: d.share.decimals }
    return undefined
  }
}

function sharesMoved(tx: ChainTx, own: Set<string>, vault: string): 'minted' | 'burned' | null {
  const isOwn = (a: string) => own.has(a) || own.has(a.toLowerCase())
  for (const t of tx.transfers) {
    if (t.token === null || !sameAddress(t.token, vault)) continue
    if (sameAddress(t.from, ZERO) && isOwn(t.to)) return 'minted'
    if (sameAddress(t.to, ZERO) && isOwn(t.from)) return 'burned'
  }
  return null
}

const isMarket = (params: unknown, d: LidoLendDeployment): boolean => {
  try {
    return marketIdOf(params as LidoLendMarketParams) === d.marketId.toLowerCase()
  } catch {
    return false
  }
}

/** What a bundle's own calls say about the tokens the wallet used, for when the transfers do not show them. */
interface Hints { loan?: string; collateral?: string }

/** The actions of a Lido bundle, or null when the bundle is not one this deployment's adapters and market explain. */
function bundleActions(data: Hex, d: LidoLendDeployment): { actions: LidoLendAction[]; hints: Hints } | null {
  const b = d.bundler
  if (!b) return null
  let calls: ReadonlyArray<{ to: string; data: Hex }>
  try {
    calls = decodeFunctionData({ abi: BUNDLER3_ABI, data }).args[0]
  } catch {
    return null
  }
  const actions: LidoLendAction[] = []
  const hints: Hints = {}
  for (const c of calls) {
    if (!sameAddress(c.to, b.generalAdapter) && !sameAddress(c.to, b.vaultAdapter)) return null
    if (!ADAPTER_SELECTORS.has(c.data.slice(0, 10).toLowerCase())) continue // token transfers: plumbing around the action
    let decoded: { functionName: string; args: readonly unknown[] }
    try {
      decoded = decodeFunctionData({ abi: ADAPTER_ABI, data: c.data }) as { functionName: string; args: readonly unknown[] }
    } catch {
      return null
    }
    // The bundle wraps what the wallet paid with, or unwraps what it receives: native ETH for WETH, stETH for wstETH.
    if (decoded.functionName === 'wrapNative' || decoded.functionName === 'unwrapNative') hints.loan = 'ETH'
    if (decoded.functionName === 'wrapStEth' || decoded.functionName === 'unwrapStEth') hints.collateral = 'stETH'
    const known = ADAPTER_ACTIONS[decoded.functionName]
    if (!known) continue
    const first = decoded.args[0]
    if (known.target === 'vault' ? !(typeof first === 'string' && sameAddress(first, d.vault.address)) : !isMarket(first, d)) return null
    actions.push(known.action)
  }
  return actions.length > 0 ? { actions, hints } : null
}

/** The symbol the wallet's own transfers show on that side, else what the bundle says; null when neither tells. */
function seenOn(side: readonly ActivityAsset[], d: LidoLendDeployment, want: 'loan' | 'collateral', hints: Hints): string | null {
  const token = want === 'loan' ? d.loan : d.collateral
  if (side.some((a) => a.token && sameAddress(a.token, token.address))) return token.symbol
  if (want === 'loan' && side.some((a) => a.token === null)) return 'ETH'
  return hints[want] ?? null
}
/** The symbol to name: {@link seenOn}, else the market's own token. */
const symbolOn = (side: readonly ActivityAsset[], d: LidoLendDeployment, want: 'loan' | 'collateral', hints: Hints): string => seenOn(side, d, want, hints) ?? (want === 'loan' ? d.loan : d.collateral).symbol

function titleOf(actions: readonly LidoLendAction[], assetsIn: readonly ActivityAsset[], assetsOut: readonly ActivityAsset[], d: LidoLendDeployment, hints: Hints): { kind: ActivityKind; title: string } {
  const has = (a: LidoLendAction): boolean => actions.includes(a)
  const collateral = d.collateral.symbol
  if (has('repay')) {
    const loan = symbolOn(assetsOut, d, 'loan', hints)
    return { kind: 'repay', title: has('withdrawCollateral') ? `Repaid ${loan} and withdrew ${symbolOn(assetsIn, d, 'collateral', hints)} collateral` : `Repaid ${loan}` }
  }
  if (has('borrow')) {
    const loan = symbolOn(assetsIn, d, 'loan', hints)
    return { kind: 'borrow', title: has('supplyCollateral') ? `Supplied ${symbolOn(assetsOut, d, 'collateral', hints)} collateral and borrowed ${loan}` : `Borrowed ${loan}` }
  }
  const first = actions[0]!
  switch (first) {
    case 'supply': return { kind: 'supply', title: `Supplied ${symbolOn(assetsOut, d, 'loan', hints)}` }
    case 'withdraw': return { kind: 'withdraw', title: `Withdrew ${symbolOn(assetsIn, d, 'loan', hints)}` }
    case 'exit': {
      // A fallback exit pays the loan token for what liquidity covers and the collateral token for the rest.
      const gotCollateral = assetsIn.some((a) => a.token && sameAddress(a.token, d.collateral.address))
      const loan = seenOn(assetsIn, d, 'loan', hints)
      if (!gotCollateral) return { kind: 'withdraw', title: `Withdrew ${loan ?? d.loan.symbol} (fallback exit)` }
      return { kind: 'withdraw', title: loan ? `Exited to ${loan} and ${collateral} (fallback exit)` : `Exited with ${collateral} (fallback exit)` }
    }
    case 'supplyCollateral': return { kind: 'supply', title: `Supplied ${symbolOn(assetsOut, d, 'collateral', hints)} collateral` }
    case 'withdrawCollateral': return { kind: 'withdraw', title: `Withdrew ${symbolOn(assetsIn, d, 'collateral', hints)} collateral` }
    default: return { kind: KIND[first], title: 'Lido Lend' }
  }
}

function describeFor(tx: ChainTx, ctx: DescribeActivityContext, d: LidoLendDeployment): ActivityItem | null {
  const call = tx.call
  const subtitle = `Lido Lend · ${d.chainName}`
  const selector = call?.selector?.toLowerCase()
  const base = { protocol: MODULE_NAME, subtitle }

  // Allowances the module's writes (and Lido's bundles) need.
  if (call?.to && selector === APPROVE && call.data) {
    const onLoan = sameAddress(call.to, d.loan.address), onCollateral = sameAddress(call.to, d.collateral.address), onShares = sameAddress(call.to, d.vault.address)
    if (!onLoan && !onCollateral && !onShares) return null
    try {
      const { args } = decodeFunctionData({ abi: ERC20_ABI, data: call.data as Hex }) as { args: readonly [string, bigint] }
      const [spender, amount] = args
      const ours = onLoan ? sameAddress(spender, d.vault.address) || sameAddress(spender, d.core.address)
        : onCollateral ? sameAddress(spender, d.core.address)
          : !!d.bundler && (sameAddress(spender, d.bundler.generalAdapter) || sameAddress(spender, d.bundler.vaultAdapter))
      if (!ours) return null
      const symbol = onLoan ? d.loan.symbol : onCollateral ? d.collateral.symbol : d.share.symbol
      return activityBase(tx, amount === 0n ? 'revoke' : 'approve', `${amount === 0n ? 'Revoked' : 'Approved'} ${symbol} for Lido Lend`, { ...base, counterparty: spender })
    } catch {
      return null
    }
  }

  // An operator on the core (lend.lido.fi authorizes its adapter once, for every market).
  if (call?.to && selector === SET_AUTHORIZATION && call.data && sameAddress(call.to, d.core.address)) {
    try {
      const { args } = decodeFunctionData({ abi: CORE_ABI, data: call.data as Hex }) as { args: readonly [string, boolean] }
      return activityBase(tx, args[1] ? 'approve' : 'revoke', args[1] ? 'Authorized an operator on Lido Lend' : 'Removed an operator on Lido Lend', { ...base, counterparty: args[0] })
    } catch {
      return null
    }
  }

  let actions: LidoLendAction[] | null = null
  let hints: Hints = {}
  if (call?.to && selector) {
    if (sameAddress(call.to, d.vault.address)) {
      const a = VAULT_ACTIONS[selector]
      if (a) actions = [a]
    } else if (sameAddress(call.to, d.core.address) && CORE_ACTIONS[selector] && call.data) {
      try {
        const { args } = decodeFunctionData({ abi: CORE_ABI, data: call.data as Hex }) as { args: readonly unknown[] }
        if (!isMarket(args[0], d)) return null // another market on the same core
        actions = [CORE_ACTIONS[selector]]
      } catch {
        return null
      }
    } else if (d.bundler && sameAddress(call.to, d.bundler.bundler3) && selector === MULTICALL && call.data) {
      const bundle = bundleActions(call.data as Hex, d)
      if (!bundle) return null
      actions = bundle.actions
      hints = bundle.hints
    }
  }
  const { assetsIn, assetsOut } = splitNet(netTransfers(tx, ctx.own), transferMeta(tx, d))
  if (!actions) {
    // Through another contract (a smart wallet, a multicall): only the vault's shares tell. Burned
    // shares paid partly in the collateral token are a fallback exit.
    const moved = sharesMoved(tx, ctx.own, d.vault.address)
    if (moved === 'minted') actions = ['supply']
    else if (moved === 'burned') actions = [assetsIn.some((a) => a.token && sameAddress(a.token, d.collateral.address)) ? 'exit' : 'withdraw']
  }
  if (!actions) return null

  const { kind, title } = titleOf(actions, assetsIn, assetsOut, d, hints)
  return activityBase(tx, kind, title, { ...base, counterparty: call?.to ?? d.vault.address, assetsIn, assetsOut })
}

/**
 * Describes a Lido Lend transaction, or returns null when it is not one. `extra` adds deployments
 * to the shipped markets (an instance passes its own, so a test deployment is recognised too).
 */
export function describeLidoLendActivity(tx: ChainTx, ctx: DescribeActivityContext, extra: readonly LidoLendDeployment[] = []): ActivityItem | null {
  const chainId = parseEvmChainId(tx.chain)
  if (chainId === null) return null
  const seen = new Set<LidoLendDeployment>()
  for (const d of [...Object.values(LIDO_LEND_MARKETS) as LidoLendDeployment[], ...extra]) {
    if (seen.has(d) || d.chainId !== chainId) continue
    seen.add(d)
    const item = describeFor(tx, ctx, d)
    if (item) return item
  }
  return null
}
