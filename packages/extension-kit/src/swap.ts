/**
 * Swaps for the extension, the DIRECT path of Vaulty mobile's `lib/swap2.ts`:
 * the providers run in the service worker and talk to their APIs themselves.
 *
 * - {@link quoteRoutes}: dry quotes from every provider that can serve the
 *   pair, delivered progressively (`onUpdate` fires as each venue answers), with
 *   BEST / FASTEST tags and every refusal named.
 *   TODO: replace with `CrossChainRouter.getQuotes` (net-USD ranking,
 *   RouteSet). Until then this fan-out over the public `CrossChainProvider`
 *   interface ranks by output amount.
 * - {@link reviewSwapPlan}: the engine's `reviewExecution` hook — one sheet for
 *   the whole plan (approvals + source leg) BEFORE anything is signed; on
 *   approval exactly those operations are pre-approved in the {@link ReviewGate}
 *   so the reviewed account lets them through once; a decline aborts with
 *   nothing sent (`ReviewDeclined`, 4001).
 */
import type { CrossChainProvider, Quote, QuoteParams, Swap2ExecutionPlan } from '@anywalletkit/protocol-swap2-core'
import { PERMIT2_ADDRESS, slippageFloor, validQuote } from '@anywalletkit/protocol-swap2-core'
import { typedDataHash } from '@anywalletkit/wallet-evm'
import { ApprovalQueue } from './approvals.js'
import { ReviewGate, chainTxMatcher, evmCallMatcher, evmSignedCallMatcher, typedDataMatcher, type GateMatcher } from './gate.js'
import type { TypedData } from './signing.js'

export interface RouteView {
  provider: string
  destAmount: string
  minDestAmount: string
  feeUsd: number
  /** On-chain pool venues take the fee inside the output; "$0.00" would mislead. */
  feeNote?: string
  etaSeconds: number | null
  validUntilMs: number
  tags: ('best' | 'fastest')[]
  /** Why this route is not a plain pick: a flagged route is never BEST (see {@link rank}). Absent when there is nothing to say. */
  warnings?: RouteWarning[]
}

/**
 * What the wallet cannot vouch for on a route — data for the app's list and sheet, never a refusal:
 * - `min-below-slippage`: the provider's minimum sits `minGapBps` under its own quote, further than the `slippageBps`
 *   the app asked for (a backend that inflates the output and drops the minimum would otherwise win BEST);
 * - `deposit-address`: the route pays an address the provider's server assigns (a 1Click deposit address, a THORChain
 *   inbound vault on a non-EVM source chain, a Bitcoin deposit address), so where the funds end up is that server's
 *   word, not calldata the wallet can check.
 */
export type RouteWarning =
  | { kind: 'min-below-slippage'; slippageBps: number; minGapBps: number }
  | { kind: 'deposit-address' }

/** The app's route policy inputs for {@link rank}. */
export interface RankOptions {
  /** The slippage the quotes were requested at (bps): a route whose minimum sits further under its output is flagged and never BEST. */
  slippageBps?: number
  /**
   * Providers whose routes pay an address their server assigns (NEAR Intents 1Click): flagged, and BEST only when no
   * route from any other provider exists. Which providers these are is the app's call.
   */
  depositAddressProviders?: readonly string[]
  /**
   * The same flag per route, for a provider that pays a server-assigned address only on some routes (a THORChain
   * inbound vault on a non-EVM source chain, a Bitcoin deposit address) and verifiable calldata on the rest. A route is
   * flagged when its provider is listed above OR this returns true; a throw counts as flagged. BEST goes to a flagged
   * route only when every route is flagged. Which routes these are is the app's call.
   */
  depositAddressRoute?: (quote: Quote) => boolean
}

export interface RouteListView {
  routes: RouteView[]
  /** Providers still quoting. */
  pending: string[]
  /** Provider → why it sat out (refusal, error, timeout). */
  refusals: Record<string, string>
  /** The quotes themselves, by provider, for execution with the same numbers the user saw. */
  quotes: Record<string, Quote>
}

export interface QuoteRoutesOptions {
  onUpdate?: (view: RouteListView) => void
  /** See {@link RankOptions.depositAddressProviders}; the slippage comes from `params.slippageBps`. */
  depositAddressProviders?: readonly string[]
  /** {@link RankOptions.depositAddressRoute} with the request next to the quote (a quote does not name its source chain). */
  depositAddressRoute?: (quote: Quote, params: QuoteParams) => boolean
  /** Per-provider wall clock (default 20 s). */
  timeoutMs?: number
  signal?: AbortSignal
  now?: () => number
}

/** Dry quotes from every enabled provider that claims the route, progressively. */
export async function quoteRoutes(providers: readonly CrossChainProvider[], params: QuoteParams, options: QuoteRoutesOptions = {}): Promise<RouteListView> {
  const timeoutMs = options.timeoutMs ?? 20_000
  const from = { chain: params.sourceChain, token: params.sourceToken }
  const to = { chain: params.destChain, token: params.destToken }
  const refusals: Record<string, string> = {}
  const quotes: Record<string, Quote> = {}
  const candidates: CrossChainProvider[] = []
  for (const p of providers) {
    let enabled = false
    try { enabled = p.enabled() } catch { /* fail closed */ }
    if (!enabled) continue
    if (params.sourceChain === params.destChain && !p.supportsSameChain) { refusals[p.name] = 'does not do same-chain swaps'; continue }
    let serves = false
    try { serves = p.supportsRoute(from, to) } catch (e) { refusals[p.name] = e instanceof Error ? e.message : String(e); continue }
    if (!serves) { refusals[p.name] = 'does not serve this pair'; continue }
    candidates.push(p)
  }
  const pending = new Set(candidates.map((p) => p.name))
  const depositAddressRoute = options.depositAddressRoute
  const rankOptions: RankOptions = {
    ...(params.slippageBps !== undefined ? { slippageBps: params.slippageBps } : {}),
    ...(options.depositAddressProviders ? { depositAddressProviders: options.depositAddressProviders } : {}),
    ...(depositAddressRoute ? { depositAddressRoute: (q: Quote) => depositAddressRoute(q, params) } : {}),
  }
  // The requested slippage is the providers' input; a quote whose minimum still lands under it is shown with a
  // warning (rank), not refused: quote-value issues are warnings, never blocks.
  const { slippageBps: _slippage, ...shapeParams } = params
  const view = (): RouteListView => ({ routes: rank(Object.values(quotes), rankOptions), pending: [...pending], refusals: { ...refusals }, quotes: { ...quotes } })
  const emit = () => options.onUpdate?.(view())
  emit()
  await Promise.all(
    candidates.map(async (p) => {
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(new Error(`no answer within ${Math.round(timeoutMs / 1000)} s`)), timeoutMs)
      const onAbort = () => ctrl.abort(options.signal?.reason)
      options.signal?.addEventListener('abort', onAbort, { once: true })
      let refusal: string | undefined
      try {
        // Race the signal too: a provider that ignores it must not hold the list open forever.
        const aborted = new Promise<never>((_, reject) => ctrl.signal.addEventListener('abort', () => reject(ctrl.signal.reason instanceof Error ? ctrl.signal.reason : new Error(String(ctrl.signal.reason ?? 'cancelled'))), { once: true }))
        const q = await Promise.race([p.getQuote({ ...params, dry: true, onRefusal: (r) => { refusal = r } }, ctrl.signal), aborted])
        if (q && validQuote(q, { ...shapeParams, dry: true }, p.name)) quotes[p.name] = q
        else refusals[p.name] = refusal ?? (q ? 'returned an invalid quote' : 'no route for this pair right now')
      } catch (e) {
        refusals[p.name] = ctrl.signal.aborted ? String(ctrl.signal.reason instanceof Error ? ctrl.signal.reason.message : ctrl.signal.reason ?? 'cancelled') : e instanceof Error ? e.message : String(e)
      } finally {
        clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
        pending.delete(p.name)
        emit()
      }
    }),
  )
  return view()
}

/** How far `min` sits under `dest`, in whole bps (rounded up, so a gap is never understated). */
function gapBps(dest: bigint, min: bigint): number {
  if (dest <= 0n || min >= dest) return 0
  return Number((((dest - min) * 10_000n + dest - 1n) / dest).toString()) // ≤ 10 000: min ≥ 0
}

/**
 * Highest output first (same destination token for every quote); FASTEST = lowest ETA among them.
 *
 * BEST goes to the highest output among the routes without a {@link RouteWarning} that bars it: never a route whose
 * minimum is below the requested slippage, and a deposit-address route only when every route is one (no route with
 * verifiable calldata exists).
 * The BEST route is listed first; the rest keep the output order. With no route eligible there is no BEST.
 */
export function rank(quotes: Quote[], options: RankOptions = {}): RouteView[] {
  const sorted = [...quotes].sort((a, b) => (BigInt(b.destAmount) > BigInt(a.destAmount) ? 1 : BigInt(b.destAmount) < BigInt(a.destAmount) ? -1 : a.feeUsd - b.feeUsd || (a.etaSeconds ?? Infinity) - (b.etaSeconds ?? Infinity)))
  // An unknown ETA (null) is never the fastest.
  const fastest = sorted.reduce<Quote | null>((f, q) => q.etaSeconds === null ? f : !f || q.etaSeconds < f.etaSeconds! ? q : f, null)
  const depositProviders = new Set(options.depositAddressProviders ?? [])
  const paysAssignedAddress = (q: Quote): boolean => {
    if (depositProviders.has(q.provider)) return true
    if (!options.depositAddressRoute) return false
    // A policy hook that fails says nothing about the route: the warning is the safe side.
    try { return options.depositAddressRoute(q) === true } catch { return true }
  }
  const assigned = new Map(sorted.map((q) => [q, paysAssignedAddress(q)] as const))
  const s = options.slippageBps
  const warningsOf = (q: Quote): RouteWarning[] => {
    const w: RouteWarning[] = []
    if (s !== undefined && Number.isInteger(s) && s >= 0 && s < 10_000) {
      const dest = BigInt(q.destAmount)
      const min = BigInt(q.minDestAmount)
      if (min < slippageFloor(dest, s)) w.push({ kind: 'min-below-slippage', slippageBps: s, minGapBps: gapBps(dest, min) })
    }
    if (assigned.get(q)) w.push({ kind: 'deposit-address' })
    return w
  }
  const warned = new Map(sorted.map((q) => [q, warningsOf(q)] as const))
  const verifiableExists = sorted.some((q) => !assigned.get(q))
  const best = sorted.find((q) => {
    const w = warned.get(q)!
    return !w.some((x) => x.kind === 'min-below-slippage') && !(w.some((x) => x.kind === 'deposit-address') && verifiableExists)
  })
  const ordered = best ? [best, ...sorted.filter((q) => q !== best)] : sorted
  return ordered.map((q) => {
    const poolFee = q.providerData?.poolFee
    const feeNote = typeof poolFee === 'string' && poolFee && q.feeUsd === 0 ? (poolFee === 'pools' ? 'pool fees in price' : `pool ${poolFee} in price`) : undefined
    const tags: RouteView['tags'] = []
    if (q === best) tags.push('best')
    if (fastest && q.provider === fastest.provider) tags.push('fastest')
    const warnings = warned.get(q)!
    return { provider: q.provider, destAmount: q.destAmount, minDestAmount: q.minDestAmount, feeUsd: q.feeUsd, etaSeconds: q.etaSeconds, validUntilMs: q.validUntilMs, tags, ...(feeNote ? { feeNote } : {}), ...(warnings.length ? { warnings } : {}) }
  })
}

/** Vaulty's execution floor: 50 bps under the quoted minimum rides normal drift while the user reviews, still refuses a real reprice. */
export const FLOOR_TOLERANCE_BPS = 50n
export function executionFloor(minDestAmount: bigint): bigint {
  const floor = (minDestAmount * (10_000n - FLOOR_TOLERANCE_BPS)) / 10_000n
  return floor > 0n ? floor : minDestAmount
}

// ---- the review stop ----

export interface SwapReviewMeta {
  /** Who runs the flow (the wallet's origin). */
  origin: string
  /** The account that signs the plan: the gate passes the plan's operations for this account only. */
  account: string
  providerLabel: string
  fromSymbol: string
  fromDecimals: number
  toSymbol: string
  toDecimals: number
  fromChainName: string
  toChainName: string
  /** All of the user's addresses — recipient own/foreign. */
  own: string[]
  /** The slippage the swap was quoted at (bps): a plan minimum further under its output is warned on the sheet (never refused). */
  slippageBps?: number
  /**
   * The route pays an address the provider's server assigned (a NEAR Intents 1Click deposit address, a THORChain
   * inbound vault on a non-EVM source chain, a Bitcoin deposit address — the app's call per route): the sheet warns,
   * and the recipient check does not pass on `plan.recipient` alone — the transaction does not carry it.
   */
  depositAddressAssignedByProvider?: boolean
  /**
   * The contracts a Permit2 witness order (UniswapX) may name as spender on the plan's chain — the provider's pins
   * (`uniswapXPins.permit2OrderSpenders(chain)`). A spender outside them is warned on the sheet.
   */
  permit2OrderSpenders?: readonly string[]
}

/** What the swap sheet renders. Amounts are base-unit strings. */
export interface SwapApproval {
  provider: string
  providerLabel: string
  fromChain: string
  toChain: string
  fromChainName: string
  toChainName: string
  send: { symbol: string; decimals: number; amount: string }
  receive: { symbol: string; decimals: number; amount: string; min: string }
  recipient: { address: string; isOwn: boolean }
  refundAddress: string
  feeUsd: number
  etaSeconds: number | null
  validUntilMs: number
  approvals: { token: string; spender: string; amount: string }[]
  source:
    | {
        kind: 'call'; to: string; data?: string; value: string; deposit?: string
        /**
         * Permit2 signature-transfer swaps (0x): the EIP-712 `PermitTransferFrom` the account signs for this swap,
         * rebuilt by the engine from checked values — `typedData` to render, `text` pretty JSON, and its fields read
         * out (token, exact amount, the one contract that may use it, deadline in unix seconds). The call then goes
         * out as `data` followed by the signature.
         */
        permit2Transfer?: { typedData: TypedData; text: string; token: string; amount: string; spender: string; deadline: number }
      }
    | { kind: 'token-transfer'; token: string; recipient: string; amount: string; memo?: string }
    | { kind: 'serialized' }
    /**
     * The EIP-712 order the account signs (gasless routes): `typedData` to render, `text` pretty JSON. A Permit2
     * witness order (UniswapX) also has `permit2Order` read out: the token and exact amount Permit2 lets the spender
     * (the reactor) pull, and the deadline in unix seconds; the order's floor and recipient are the plan's own
     * (`receive.min`, `recipient`), which the provider's check held the order to.
     */
    | { kind: 'typed-order'; typedData: TypedData; text: string; permit2Order?: { token: string; amount: string; spender: string; deadline: number } }
  checks: { status: 'ok' | 'warn' | 'unknown'; label: string }[]
  /** With `meta.slippageBps`: how far the minimum sits under the output, and whether that is more than the slippage. */
  slippage?: { bps: number; minGapBps: number; below: boolean }
  /** With `meta.depositAddressAssignedByProvider`: the funds go to an address the provider's server named. */
  depositAssignedByProvider?: true
}

const APPROVE_SELECTOR = '0x095ea7b3'
const TRANSFER_SELECTOR = '0xa9059cbb'
const pad = (hexNoPrefix: string) => hexNoPrefix.toLowerCase().padStart(64, '0')
export const encodeApproveCalldata = (spender: string, amount: bigint): string => `${APPROVE_SELECTOR}${pad(spender.slice(2))}${pad(amount.toString(16))}`
const lc = (s: string) => s.toLowerCase()

/** A plain native send or ERC-20 transfer pays a provider deposit address (1Click-style). */
function depositOf(s: { to: string; data?: string }, approvals: number): string | undefined {
  if (approvals > 0) return undefined
  if (!s.data || s.data === '0x') return s.to
  if (!s.data.startsWith(TRANSFER_SELECTOR) || s.data.length < 10 + 64) return undefined
  return `0x${s.data.slice(10 + 24, 10 + 64)}`
}

/** bps as a short percentage: 50 → "0.5%", 1000 → "10%", 125 → "1.25%". */
const pct = (bps: number): string => `${Number((bps / 100).toFixed(2))}%`

export function swapApprovalPayload(plan: Swap2ExecutionPlan, meta: SwapReviewMeta): SwapApproval {
  const isOwn = meta.own.some((a) => lc(a) === lc(plan.recipient))
  const assigned = meta.depositAddressAssignedByProvider === true
  const checks: SwapApproval['checks'] = [{ status: 'ok', label: `Built by the ${meta.providerLabel} module` }]
  const depositCheck: SwapApproval['checks'][number] = assigned
    ? { status: 'warn', label: `Deposit address assigned by the ${meta.providerLabel} server — funds go to an address the wallet cannot verify` }
    : { status: 'ok', label: `Deposit address from the ${meta.providerLabel} quote` }
  const s = plan.source
  let source: SwapApproval['source']
  if (s.kind === 'call') {
    const deposit = depositOf(s, plan.approvals.length)
    const permit = s.permit2Transfer !== undefined ? parsePermit2Transfer(s.permit2Transfer) : undefined
    source = { kind: 'call', to: s.to, ...(s.data ? { data: s.data } : {}), value: s.value.toString(), ...(deposit ? { deposit } : {}), ...(permit ? { permit2Transfer: permit } : {}) }
    checks.push(deposit || assigned ? depositCheck : { status: 'ok', label: `Calls the ${meta.providerLabel} contract` })
    if (permit) {
      const exact = BigInt(permit.amount) === plan.sourceAmount && lc(permit.spender) === lc(s.to)
      const minutes = Math.max(0, Math.ceil((permit.deadline * 1000 - Date.now()) / 60_000))
      checks.push(exact
        ? { status: 'ok', label: `Permit2 signature: exactly the amount sold, usable only by ${s.to.slice(0, 6)}…${s.to.slice(-4)} in this swap, expires in ${minutes} min` }
        : { status: 'warn', label: 'Permit2 signature does not match this swap (amount or contract)' })
    }
  } else if (s.kind === 'token-transfer') {
    source = { kind: 'token-transfer', token: s.token, recipient: s.recipient, amount: s.amount.toString(), ...(s.memo ? { memo: s.memo } : {}) }
    checks.push(depositCheck)
  } else if (s.kind === 'serialized') {
    source = { kind: 'serialized' }
    checks.push({ status: 'ok', label: 'Balance changes are proven before signing (SDK guard)' })
  } else {
    const typedData = parseTypedOrder(s.typedData)
    const order = typedData.primaryType === 'PermitWitnessTransferFrom' ? parsePermit2Order(typedData) : undefined
    source = { kind: 'typed-order', typedData, text: JSON.stringify(typedData, null, 2), ...(order ? { permit2Order: order } : {}) }
    checks.push({ status: 'ok', label: 'Signed order — no transaction is sent from your wallet' })
    if (order) {
      const pinned = (meta.permit2OrderSpenders ?? []).some((a) => lc(a) === lc(order.spender))
      const minutes = Math.max(0, Math.ceil((order.deadline * 1000 - Date.now()) / 60_000))
      checks.push(BigInt(order.amount) === plan.sourceAmount
        ? { status: 'ok', label: `Permit2 order: exactly the amount sold, paid out at no less than the minimum, expires in ${minutes} min` }
        : { status: 'warn', label: 'Permit2 order does not match this swap (amount)' })
      checks.push(pinned
        ? { status: 'ok', label: `Filled only through the ${meta.providerLabel} contract ${order.spender.slice(0, 6)}…${order.spender.slice(-4)}` }
        : { status: 'warn', label: `The order may be redeemed by ${order.spender.slice(0, 6)}…${order.spender.slice(-4)}, which is not a contract the wallet knows for ${meta.providerLabel}` })
    }
  }
  for (const a of plan.approvals) checks.push(a.amount > plan.sourceAmount ? { status: 'warn', label: 'Approval is larger than this swap needs' } : { status: 'ok', label: 'Approval is exactly the amount needed' })
  if (plan.approvals.some((a) => a.amount > 0n && lc(a.spender) === lc(PERMIT2_ADDRESS))) checks.push({ status: 'ok', label: 'Approval goes to Permit2 (shared by many apps): only the signed permit decides who can use it' })
  if (plan.approvals.length > 1) checks.push({ status: 'ok', label: `${plan.approvals.length} approvals (reset to 0 first)` })
  // A deposit-address leg does not carry the recipient: "your address" is only the provider server's promise.
  checks.push(!isOwn
    ? { status: 'warn', label: `Funds arrive at ${plan.recipient.slice(0, 6)}…${plan.recipient.slice(-4)}, not your address` }
    : assigned
      ? { status: 'unknown', label: `Delivery to your address is the ${meta.providerLabel} server’s promise — this transaction does not enforce it` }
      : { status: 'ok', label: 'Funds arrive at your address' })
  let slippage: SwapApproval['slippage']
  const sb = meta.slippageBps
  if (sb !== undefined && Number.isInteger(sb) && sb >= 0 && sb < 10_000) {
    const below = plan.minDestAmount < slippageFloor(plan.destAmount, sb)
    slippage = { bps: sb, minGapBps: gapBps(plan.destAmount, plan.minDestAmount), below }
    checks.push(below
      ? { status: 'warn', label: `Minimum is ${pct(slippage.minGapBps)} under the quote — more than your ${pct(sb)} slippage` }
      : { status: 'ok', label: `Minimum within your ${pct(sb)} slippage` })
  }
  return {
    provider: plan.provider, providerLabel: meta.providerLabel, fromChain: plan.fromChain, toChain: plan.destChain, fromChainName: meta.fromChainName, toChainName: meta.toChainName,
    send: { symbol: meta.fromSymbol, decimals: meta.fromDecimals, amount: plan.sourceAmount.toString() },
    receive: { symbol: meta.toSymbol, decimals: meta.toDecimals, amount: plan.destAmount.toString(), min: plan.minDestAmount.toString() },
    recipient: { address: plan.recipient, isOwn }, refundAddress: plan.refundAddress, feeUsd: plan.feeUsd, etaSeconds: plan.etaSeconds, validUntilMs: plan.validUntilMs,
    approvals: plan.approvals.map((a) => ({ token: a.token, spender: a.spender, amount: a.amount.toString() })),
    source, checks,
    ...(slippage ? { slippage } : {}),
    ...(assigned ? { depositAssignedByProvider: true as const } : {}),
  }
}

/** The plan's Permit2 transfer, read for the sheet. Throws on anything that is not a `PermitTransferFrom` (refused before the sheet). */
function parsePermit2Transfer(json: string): NonNullable<Extract<SwapApproval['source'], { kind: 'call' }>['permit2Transfer']> {
  const typedData = parseTypedOrder(json)
  const m = typedData.message as { permitted?: { token?: unknown; amount?: unknown }; spender?: unknown; deadline?: unknown }
  const token = m.permitted?.token
  const amount = m.permitted?.amount
  const deadline = m.deadline
  if (typedData.primaryType !== 'PermitTransferFrom' || typeof token !== 'string' || typeof amount !== 'string' || !/^[0-9]{1,78}$/.test(amount) ||
    typeof m.spender !== 'string' || typeof deadline !== 'string' || !/^[0-9]{1,12}$/.test(deadline)) {
    throw new Error('The swap\'s Permit2 transfer is not a PermitTransferFrom.')
  }
  return { typedData, text: JSON.stringify(typedData, null, 2), token, amount, spender: m.spender, deadline: Number(deadline) }
}

/** A Permit2 witness order's permit, read for the sheet. Throws on a payload that does not carry one. */
function parsePermit2Order(typedData: TypedData): NonNullable<Extract<SwapApproval['source'], { kind: 'typed-order' }>['permit2Order']> {
  const m = typedData.message as { permitted?: { token?: unknown; amount?: unknown }; spender?: unknown; deadline?: unknown }
  const { token, amount } = m.permitted ?? {}
  if (typeof token !== 'string' || typeof amount !== 'string' || !/^[0-9]{1,78}$/.test(amount) || typeof m.spender !== 'string' || typeof m.deadline !== 'string' || !/^[0-9]{1,12}$/.test(m.deadline)) {
    throw new Error('The swap\'s Permit2 order is not a PermitWitnessTransferFrom.')
  }
  return { token, amount, spender: m.spender, deadline: Number(m.deadline) }
}

function parseTypedOrder(json: string): TypedData {
  const t = JSON.parse(json) as TypedData
  if (!t || typeof t !== 'object' || !t.domain || typeof t.domain !== 'object' || !t.types || typeof t.types !== 'object' || !t.message || typeof t.message !== 'object') throw new Error('The swap order is not EIP-712 typed data.')
  return t
}

/**
 * Matchers for exactly the operations the plan will perform, in the engine's order. A Permit2 signature-transfer swap
 * is three operations: the permit (signed first, matched by its EIP-712 digest), the approvals, then the call carrying
 * the signature (matched by its exact structure, see {@link evmSignedCallMatcher}).
 */
export function planMatchers(plan: Swap2ExecutionPlan): GateMatcher[] {
  const m: GateMatcher[] = []
  const s = plan.source
  const permit = s.kind === 'call' && s.permit2Transfer !== undefined && plan.fromChain.startsWith('eip155:')
  if (permit) {
    if (!s.data) throw new Error('A Permit2 swap plan carries no calldata.')
    m.push(typedDataMatcher({ caip2: plan.fromChain, typedDataHash: typedDataHash(parsePermit2Transfer(s.permit2Transfer!).typedData as Parameters<typeof typedDataHash>[0]) }))
  }
  m.push(...plan.approvals.map((a) => evmCallMatcher({ caip2: plan.fromChain, to: a.token, data: encodeApproveCalldata(a.spender, a.amount), value: 0n })))
  if (s.kind === 'call') {
    if (permit) m.push(evmSignedCallMatcher({ caip2: plan.fromChain, to: s.to, data: s.data!, value: s.value }))
    else if (plan.fromChain.startsWith('eip155:')) m.push(evmCallMatcher({ caip2: plan.fromChain, to: s.to, data: s.data, value: s.value }))
    else if (plan.fromChain.startsWith('solana:')) m.push((op) => op.kind === 'solana-tx' && op.to === s.to && op.value === s.value)
    else m.push(chainTxMatcher({ chain: plan.fromChain, to: s.to, amount: s.value, memo: s.memo }))
  } else if (s.kind === 'token-transfer') {
    if (plan.fromChain.startsWith('eip155:')) m.push(evmCallMatcher({ caip2: plan.fromChain, to: s.token, data: `${TRANSFER_SELECTOR}${pad(s.recipient.slice(2))}${pad(s.amount.toString(16))}`, value: 0n }))
    else if (plan.fromChain.startsWith('solana:')) m.push((op) => op.kind === 'solana-transfer' && op.to === s.recipient && op.amount === s.amount && (op.token ?? '') === s.token)
    else m.push(chainTxMatcher({ chain: plan.fromChain, to: s.recipient, amount: s.amount, token: s.token, memo: s.memo }))
  } else if (s.kind === 'serialized') {
    m.push((op) => op.kind === 'solana-serialized' && op.serializedTx === s.serializedTx)
  } else {
    // The order itself, by the EIP-712 digest the account will sign (the engine's domain / type clean-up does not change it).
    m.push(typedDataMatcher({ caip2: plan.fromChain, typedDataHash: typedDataHash(parseTypedOrder(s.typedData) as Parameters<typeof typedDataHash>[0]) }))
  }
  return m
}

/** The engine's `reviewExecution`: one sheet for the plan; approve → pre-approve exactly its operations; decline → nothing sent. */
export function reviewSwapPlan(approvals: ApprovalQueue, gate: ReviewGate, meta: SwapReviewMeta): (plan: Swap2ExecutionPlan) => Promise<void> {
  if (typeof meta.account !== 'string' || !meta.account) throw new TypeError('reviewSwapPlan needs meta.account: the gate passes the plan for that account only.')
  return async (plan) => {
    const matchers = planMatchers(plan) // a plan that cannot be matched is refused before the sheet
    const payload = swapApprovalPayload(plan, meta)
    await approvals.request({ origin: meta.origin, chain: plan.fromChain, kind: 'swap', payload })
    gate.clear()
    gate.preApprove(matchers, Math.max(60_000, plan.validUntilMs - Date.now() + 5 * 60_000), meta.account)
  }
}
