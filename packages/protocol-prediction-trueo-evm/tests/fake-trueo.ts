// An in-memory Base with Trueo on it, exposed as an EIP-1193 provider: the manager and its market
// clones (with the runtime code the module checks), YES / NO tokens, USDC, the TYD vault, the two
// hooks, Uniswap's quoter / StateView / Universal Router and Permit2. Reads go through `eth_call`
// (Multicall3 included); a write is applied with `execute`, and `eth_call` of a write runs the same
// code on a copy of the state, so a preflight reverts exactly when the transaction would.
//
// The contracts are modelled from their sources: the market's decimal maths and custom errors,
// Permit2's allowance (amount, expiration, nonce) and its EIP-712 digest (written out by hand here,
// independently of the module's typed data), the router's deadline, `SETTLE_ALL` / `TAKE_ALL`
// bounds and its two struct layouts. A pool trades at a fixed price with the pool's fee on the
// input and the hook's fee on the output.
import {
  decodeFunctionData, encodeAbiParameters, encodeErrorResult, encodeFunctionResult, getAddress, keccak256, multicall3Abi, parseAbi, recoverAddress, toFunctionSelector, toHex,
  type Abi, type Address, type EIP1193Provider, type Hex,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createMockAccount } from '@anywalletkit/conformance'
import { ERC20_ABI, HOOK_ABI, MANAGER_ABI, MARKET_ABI, PERMIT2_ABI, QUOTER_ABI, STATE_VIEW_ABI, TYD_ABI, UNIVERSAL_ROUTER_ABI } from '../src/abi.js'
import {
  MULTICALL3, TRUEO_HOOKS, TRUEO_LEGACY_ROUTER, TRUEO_MANAGER, TRUEO_MASTERCOPIES, TRUEO_UNISWAP, TYD, USDC, YEARN_VAULT_V3, eip1167Code,
} from '../src/pins.js'
import { decodeTrade, poolIdOf, sortCurrencies, type PoolKey } from '../src/v4.js'

/** Yearn VaultV3 3.0.4 runtime code as deployed (the same bytes on Ethereum and Base): the module checks its hash. */
export const VAULT_V3_RUNTIME = readFileSync(fileURLToPath(new URL('./fixtures/vault-v3-3.0.4.runtime.hex', import.meta.url)), 'utf8').trim() as Hex

export const E6 = 10n ** 6n
export const E18 = 10n ** 18n
export const HOOK_V2 = TRUEO_HOOKS[0]!.address
export const HOOK_V1 = TRUEO_HOOKS[1]!.address
export const ROUTER = TRUEO_UNISWAP.universalRouter
export const PERMIT2 = TRUEO_UNISWAP.permit2
export const OTHER = getAddress('0x00000000000000000000000000000000000000A1')
/** The chain's clock: a fixed second, so deadlines are exact in tests. */
export const NOW = 1_800_000_000n

/** Market addresses of the fixture, oldest first (the manager's order). */
export const M = Object.freeze({
  v1Usdc: getAddress('0x1000000000000000000000000000000000000001'), // V1 1.1.0, USDC, final: NO won
  v1Tyd: getAddress('0x1000000000000000000000000000000000000002'), // V1 1.2.0, TYD, closed
  cancelled: getAddress('0x1000000000000000000000000000000000000003'), // V2, TYD, final: cancelled
  resolved: getAddress('0x1000000000000000000000000000000000000004'), // V2, TYD, final: YES won
  nested: getAddress('0x1000000000000000000000000000000000000005'), // V2, paid in another market's YES token
  oldHook: getAddress('0x1000000000000000000000000000000000000006'), // V2, TYD, open, hook 1.1.0, pool fee 8000
  open: getAddress('0x1000000000000000000000000000000000000007'), // V2, TYD, open, hook 2.0.0, pool fee 1
})
const key = (...parts: string[]): string => parts.map((p) => p.toLowerCase()).join(':')
const token = (n: number): Address => getAddress(`0x${n.toString(16).padStart(2, '0')}${'0'.repeat(36)}${n.toString(16).padStart(2, '0')}`)

export class Revert extends Error {
  constructor(readonly data: Hex) { super('execution reverted') }
}
const errorString = (message: string): never => { throw new Revert(encodeErrorResult({ abi: [{ type: 'error', name: 'Error', inputs: [{ type: 'string', name: 'm' }] }], errorName: 'Error', args: [message] })) }
const custom = (signature: string, types: string[] = [], values: unknown[] = []): never => {
  throw new Revert(`${toFunctionSelector(signature)}${encodeAbiParameters(types.map((type) => ({ type })), values).slice(2)}` as Hex)
}

export interface FakeMarket {
  mastercopy: Address
  manager: Address
  status: number
  win: bigint
  paymentToken: Address
  yes: Address
  no: Address
  question: string
  endOfTrading: bigint
  createdAt: bigint
  paused: boolean
  cap: bigint
  /** V2 only. */
  hook?: Address
  poolKeys?: [PoolKey, PoolKey]
  poolIds?: [Hex, Hex]
  bondSettled: boolean
}
export interface FakePool {
  /** Collateral base units per whole share (500 000 = 0.5 with 6 decimals). 0 = not initialized. */
  price: bigint
  /** The most input (base units) the pool fills. */
  maxIn: bigint
  /** The validator refuses a trade above this input (tick out of bounds). */
  validatorMaxIn?: bigint
}
export interface State {
  now: bigint
  chainId: number
  code: Map<string, Hex>
  manager: { markets: Address[]; paused: boolean; active: Set<string> }
  markets: Map<string, FakeMarket>
  balances: Map<string, bigint>
  allowances: Map<string, bigint>
  supplies: Map<string, bigint>
  permit2: Map<string, { amount: bigint; expiration: bigint; nonce: bigint }>
  hooks: Map<string, { fee: bigint; paused: Set<string> }>
  pools: Map<string, FakePool>
  vault: { totalAssets: bigint; totalSupply: bigint; totalIdle: bigint; depositLimit: bigint; liquid: bigint; isShutdown: boolean; apiVersion: string; asset: Address; loss: boolean }
  /** function name → force this write to revert with a string (a contract-side failure the checks do not predict). */
  revertOn: Map<string, string>
  /** Views that revert without data, as a read the node could not answer: `manager.paused`, `poolPaused`, `feeNumerator`, `getSlot0`. */
  unanswered: Set<string>
}

const PERMIT_DETAILS_TYPEHASH = keccak256(toHex('PermitDetails(address token,uint160 amount,uint48 expiration,uint48 nonce)'))
const PERMIT_SINGLE_TYPEHASH = keccak256(toHex('PermitSingle(PermitDetails details,address spender,uint256 sigDeadline)PermitDetails(address token,uint160 amount,uint48 expiration,uint48 nonce)'))
const DOMAIN_TYPEHASH = keccak256(toHex('EIP712Domain(string name,uint256 chainId,address verifyingContract)'))
/** Permit2's digest of a PermitSingle, as `PermitHash.hash` and `EIP712._hashTypedData` compute it. */
export function permit2Digest(chainId: number, p: { details: { token: Address; amount: bigint; expiration: number; nonce: number }; spender: Address; sigDeadline: bigint }): Hex {
  const details = keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'address' }, { type: 'uint160' }, { type: 'uint48' }, { type: 'uint48' }], [PERMIT_DETAILS_TYPEHASH, p.details.token, p.details.amount, p.details.expiration, p.details.nonce]))
  const struct = keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'address' }, { type: 'uint256' }], [PERMIT_SINGLE_TYPEHASH, details, p.spender, p.sigDeadline]))
  const domain = keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }], [DOMAIN_TYPEHASH, keccak256(toHex('Permit2')), BigInt(chainId), PERMIT2]))
  return keccak256(`0x1901${domain.slice(2)}${struct.slice(2)}`)
}

const VAULT_ABI = [...TYD_ABI, ...ERC20_ABI.filter((x) => !TYD_ABI.some((y) => y.name === x.name))] as Abi
const ROUTER_ABI = UNIVERSAL_ROUTER_ABI as Abi
const HOOK_FULL_ABI = HOOK_ABI as Abi
const MANAGER_FULL_ABI = MANAGER_ABI as Abi
const MARKET_FULL_ABI = [...MARKET_ABI, ...parseAbi(['function bondSettled() view returns (bool)'])] as Abi

const cloneState = (s: State): State => structuredClone(s)

export class FakeTrueo {
  state: State
  /** Every decoded call, reads and writes (`eth_call` and `execute`). */
  readonly calls: Array<{ to: Address; fn: string; args: readonly unknown[]; from?: Address; write: boolean }> = []
  /** Raw JSON-RPC methods asked, in order. */
  readonly requests: string[] = []

  constructor() {
    const s: State = {
      now: NOW, chainId: 8453, code: new Map(), manager: { markets: [], paused: false, active: new Set() }, markets: new Map(), balances: new Map(), allowances: new Map(),
      supplies: new Map(), permit2: new Map(), hooks: new Map(), pools: new Map(),
      // 1 TYD = 1.05 USDC, everything lent to a strategy that can pay it all back.
      vault: { totalAssets: 1_050_000n * E6, totalSupply: 1_000_000n * E6, totalIdle: 0n, depositLimit: 100_000_000n * E6, liquid: 1_050_000n * E6, isShutdown: false, apiVersion: '3.0.4', asset: USDC, loss: false },
      revertOn: new Map(), unanswered: new Set(),
    }
    this.state = s
    s.code.set(TYD.toLowerCase(), eip1167Code(YEARN_VAULT_V3))
    s.code.set(YEARN_VAULT_V3.toLowerCase(), VAULT_V3_RUNTIME)
    for (const a of [TRUEO_MANAGER, USDC, HOOK_V2, HOOK_V1, ROUTER, TRUEO_LEGACY_ROUTER, PERMIT2, TRUEO_UNISWAP.quoter, TRUEO_UNISWAP.stateView, MULTICALL3]) s.code.set(a.toLowerCase(), '0x60006000fd')
    s.hooks.set(HOOK_V2.toLowerCase(), { fee: 80n, paused: new Set() })
    s.hooks.set(HOOK_V1.toLowerCase(), { fee: 20n, paused: new Set() })
    const [v2, v12, v11] = TRUEO_MASTERCOPIES
    this.addMarket(M.v1Usdc, { mastercopy: v11!.address, paymentToken: USDC, status: 7, win: 2n, question: 'Bitcoin to $100k?', endOfTrading: NOW - 86_400n * 200n })
    this.addMarket(M.v1Tyd, { mastercopy: v12!.address, paymentToken: TYD, status: 1, question: 'Ethereum to $4000?', endOfTrading: NOW - 3600n })
    this.addMarket(M.cancelled, { mastercopy: v2!.address, paymentToken: TYD, status: 7, win: 3n, question: 'Cancelled?', endOfTrading: NOW - 86_400n * 30n, hook: HOOK_V2 })
    this.addMarket(M.resolved, { mastercopy: v2!.address, paymentToken: TYD, status: 7, win: 1n, question: 'Resolved YES?', endOfTrading: NOW - 86_400n * 20n, hook: HOOK_V2 })
    // A market paid in the YES token of another market (out of scope).
    this.addMarket(M.nested, { mastercopy: v2!.address, paymentToken: this.state.markets.get(M.resolved.toLowerCase())!.yes, status: 0, question: 'Nested?', endOfTrading: NOW + 86_400n * 30n, hook: HOOK_V2 })
    this.addMarket(M.oldHook, { mastercopy: v2!.address, paymentToken: TYD, status: 0, question: 'Old hook?', endOfTrading: NOW + 86_400n * 30n, hook: HOOK_V1, fee: 8000 })
    this.addMarket(M.open, { mastercopy: v2!.address, paymentToken: TYD, status: 0, question: 'Will it happen?', endOfTrading: NOW + 86_400n * 30n, hook: HOOK_V2 })
  }

  private tokenSeq = 0x11
  /** Registers a market, its two tokens (the YES token sorts below TYD, the NO token above it) and its pools. */
  addMarket(address: Address, m: { mastercopy: Address; paymentToken: Address; status: number; win?: bigint; question: string; endOfTrading: bigint; hook?: Address; fee?: number; listed?: boolean; manager?: Address }): FakeMarket {
    const s = this.state
    const yes = token(this.tokenSeq++) // 0x11…, 0x12… : below TYD (0xb1…)
    const no = token(0xd0 + (this.tokenSeq & 0x0f)) // 0xd…: above TYD
    const market: FakeMarket = {
      mastercopy: m.mastercopy, manager: m.manager ?? TRUEO_MANAGER, status: m.status, win: m.win ?? 0n, paymentToken: m.paymentToken, yes, no, question: m.question,
      endOfTrading: m.endOfTrading, createdAt: m.endOfTrading - 86_400n * 60n, paused: false, cap: 100_000_000n * E18, bondSettled: true,
    }
    if (m.hook) {
      const mk = (t: Address): PoolKey => { const [c0, c1] = sortCurrencies(t, m.paymentToken); return { currency0: c0, currency1: c1, fee: m.fee ?? 1, tickSpacing: 60, hooks: m.hook! } }
      market.hook = m.hook
      market.poolKeys = [mk(yes), mk(no)]
      market.poolIds = [poolIdOf(market.poolKeys[0]), poolIdOf(market.poolKeys[1])]
      s.pools.set(market.poolIds[0], { price: 400_000n, maxIn: 10n ** 30n }) // YES at 0.40
      s.pools.set(market.poolIds[1], { price: 600_000n, maxIn: 10n ** 30n }) // NO at 0.60
    }
    s.markets.set(address.toLowerCase(), market)
    s.code.set(address.toLowerCase(), eip1167Code(m.mastercopy))
    for (const t of [yes, no]) s.code.set(t.toLowerCase(), '0x60006000fd')
    if (m.listed !== false) { s.manager.markets.push(address); s.manager.active.add(address.toLowerCase()) }
    return market
  }

  market(address: Address): FakeMarket { return this.state.markets.get(address.toLowerCase())! }
  pool(id: Hex): FakePool { return this.state.pools.get(id)! }
  balance(tokenAddress: Address, owner: Address): bigint { return this.state.balances.get(key(tokenAddress, owner)) ?? 0n }
  allowance(tokenAddress: Address, owner: Address, spender: Address): bigint { return this.state.allowances.get(key(tokenAddress, owner, spender)) ?? 0n }
  permit2Allowance(owner: Address, tokenAddress: Address, spender: Address) { return this.state.permit2.get(key(owner, tokenAddress, spender)) ?? { amount: 0n, expiration: 0n, nonce: 0n } }
  /** Gives `owner` tokens (and counts them in the supply of a YES / NO token). */
  fund(tokenAddress: Address, owner: Address, amount: bigint): void {
    this.state.balances.set(key(tokenAddress, owner), this.balance(tokenAddress, owner) + amount)
    this.state.supplies.set(tokenAddress.toLowerCase(), (this.state.supplies.get(tokenAddress.toLowerCase()) ?? 0n) + amount)
  }
  setAllowance(tokenAddress: Address, owner: Address, spender: Address, amount: bigint): void { this.state.allowances.set(key(tokenAddress, owner, spender), amount) }

  // ── the contracts ──────────────────────────────────────────────────────────────────────────

  private move(s: State, tokenAddress: Address, from: Address, to: Address, amount: bigint, why = 'ERC20: transfer amount exceeds balance'): void {
    const have = s.balances.get(key(tokenAddress, from)) ?? 0n
    if (have < amount) errorString(why)
    s.balances.set(key(tokenAddress, from), have - amount)
    s.balances.set(key(tokenAddress, to), (s.balances.get(key(tokenAddress, to)) ?? 0n) + amount)
  }
  private spend(s: State, tokenAddress: Address, owner: Address, spender: Address, amount: bigint, why = 'ERC20: insufficient allowance'): void {
    const have = s.allowances.get(key(tokenAddress, owner, spender)) ?? 0n
    if (have < amount) errorString(why)
    s.allowances.set(key(tokenAddress, owner, spender), have - amount)
  }
  private mint(s: State, tokenAddress: Address, to: Address, amount: bigint): void {
    s.balances.set(key(tokenAddress, to), (s.balances.get(key(tokenAddress, to)) ?? 0n) + amount)
    s.supplies.set(tokenAddress.toLowerCase(), (s.supplies.get(tokenAddress.toLowerCase()) ?? 0n) + amount)
  }
  private burnFrom(s: State, tokenAddress: Address, owner: Address, spender: Address, amount: bigint): void {
    this.spend(s, tokenAddress, owner, spender, amount)
    const have = s.balances.get(key(tokenAddress, owner)) ?? 0n
    if (have < amount) errorString('ERC20: burn amount exceeds balance')
    s.balances.set(key(tokenAddress, owner), have - amount)
    s.supplies.set(tokenAddress.toLowerCase(), (s.supplies.get(tokenAddress.toLowerCase()) ?? 0n) - amount)
  }

  /** `getCurrentStatus()`: a created market past its end of trading reads as open for resolution. */
  private statusOf(s: State, m: FakeMarket): number { return m.status === 0 && s.now > m.endOfTrading ? 1 : m.status }

  private erc20(s: State, t: Address, fn: string, args: readonly unknown[], from: Address | undefined, symbol: string, decimals: number): unknown {
    switch (fn) {
      case 'allowance': return s.allowances.get(key(t, args[0] as string, args[1] as string)) ?? 0n
      case 'balanceOf': return s.balances.get(key(t, args[0] as string)) ?? 0n
      case 'totalSupply': return s.supplies.get(t.toLowerCase()) ?? 0n
      case 'decimals': return decimals
      case 'symbol': return symbol
      case 'approve': s.allowances.set(key(t, from!, args[0] as string), args[1] as bigint); return true
      default: throw new Error(`erc20: ${fn}`)
    }
  }

  private marketCall(s: State, address: Address, m: FakeMarket, fn: string, args: readonly unknown[], from: Address | undefined): unknown {
    const v2 = !!m.poolKeys
    const notPaused = (): void => { if (s.manager.paused) errorString('Manager paused.'); if (m.paused) errorString('Contract is paused') }
    const forced = s.revertOn.get(fn)
    const status = this.statusOf(s, m)
    const pd = 6n, td = 18n // both collaterals have 6 decimals in the fixture except the nested one (18)
    const paymentDecimals = this.isOutcomeToken(s, m.paymentToken) ? 18n : pd
    const toShares = (a: bigint): bigint => (a * 10n ** td) / 10n ** paymentDecimals
    const toPayment = (a: bigint): bigint => (a * 10n ** paymentDecimals) / 10n ** td
    switch (fn) {
      case 'VERSION': return TRUEO_MASTERCOPIES.find((x) => x.address === m.mastercopy)?.version ?? '9.9.9'
      case 'getCurrentStatus': if (forced) throw new Revert('0x'); return status
      case 'winningPosition': return m.win
      case 'paymentToken': return m.paymentToken
      case 'yesToken': return m.yes
      case 'noToken': return m.no
      case 'marketManager': return m.manager
      case 'marketQuestion': return m.question
      case 'marketSource': return 'https://example.org/source'
      case 'additionalInfo': return 'Resolves YES if it happens.'
      case 'endOfTrading': return m.endOfTrading
      case 'createdAt': return m.createdAt
      case 'paused': return m.paused
      case 'yesNoTokenCap': return m.cap
      case 'bondSettled': return m.bondSettled
      case 'getUserPosition': return [s.balances.get(key(m.yes, args[0] as string)) ?? 0n, s.balances.get(key(m.no, args[0] as string)) ?? 0n]
      case 'getUserClaimableAmount': {
        const y = s.balances.get(key(m.yes, args[0] as string)) ?? 0n, n = s.balances.get(key(m.no, args[0] as string)) ?? 0n
        return toPayment(m.win === 1n ? y : m.win === 2n ? n : m.win === 3n ? (y + n) / 2n : 0n)
      }
      case 'getPoolKeys': if (!v2) throw new Revert('0x'); return m.poolKeys
      case 'getPoolIds': if (!v2) throw new Revert('0x'); return m.poolIds
      case 'hookAddress': if (!v2) throw new Revert('0x'); return m.hook
      case 'getPoolAddresses': if (v2) throw new Revert('0x'); return [OTHER, OTHER]
      case 'mint': {
        notPaused()
        if (forced) errorString(forced)
        if (status === 7) custom('MarketFinalized()')
        const amount = args[0] as bigint, shares = toShares(amount)
        if ((s.supplies.get(m.yes.toLowerCase()) ?? 0n) + shares > m.cap || (s.supplies.get(m.no.toLowerCase()) ?? 0n) + shares > m.cap) custom('TokenCapExceeded()')
        this.spend(s, m.paymentToken, from!, address, amount, 'ERC20: transfer amount exceeds allowance')
        this.move(s, m.paymentToken, from!, address, amount)
        this.mint(s, m.yes, from!, shares)
        this.mint(s, m.no, from!, shares)
        return undefined
      }
      case 'burn': {
        notPaused()
        if (forced) errorString(forced)
        if (status === 7) custom('MarketFinalized()')
        const shares = args[0] as bigint
        this.burnFrom(s, m.yes, from!, address, shares)
        this.burnFrom(s, m.no, from!, address, shares)
        this.move(s, m.paymentToken, address, from!, toPayment(shares))
        return undefined
      }
      case 'redeem': {
        notPaused()
        if (forced) errorString(forced)
        if (status !== 7) custom('MarketNotFinalized()')
        if (m.win !== 1n && m.win !== 2n) custom('InvalidOutcome(uint256)', ['uint256'], [m.win])
        m.bondSettled = true
        const shares = args[0] as bigint
        this.burnFrom(s, m.win === 1n ? m.yes : m.no, from!, address, shares)
        this.move(s, m.paymentToken, address, from!, toPayment(shares))
        return undefined
      }
      case 'withdrawFromCanceledMarket': {
        notPaused()
        if (forced) errorString(forced)
        if (status !== 7) custom('MarketNotFinalized()')
        if (m.win !== 3n) custom('MarketNotCanceled()')
        const y = s.balances.get(key(m.yes, from!)) ?? 0n, n = s.balances.get(key(m.no, from!)) ?? 0n
        if (y + n === 0n) custom('NoTokensToWithdraw()')
        const pay = ((y + n) * 5n * 10n ** (paymentDecimals - 1n)) / 10n ** td
        this.burnFrom(s, m.yes, from!, address, y)
        this.burnFrom(s, m.no, from!, address, n)
        this.move(s, m.paymentToken, address, from!, pay)
        return undefined
      }
      default: throw new Error(`market: ${fn}`)
    }
  }

  private isOutcomeToken(s: State, t: Address): boolean {
    for (const m of s.markets.values()) if (m.yes === t || m.no === t) return true
    return false
  }

  private vaultCall(s: State, fn: string, args: readonly unknown[], from: Address | undefined): unknown {
    const v = s.vault
    const toShares = (a: bigint): bigint => (a * v.totalSupply) / v.totalAssets
    const toAssets = (sh: bigint): bigint => (sh * v.totalAssets) / v.totalSupply
    const bal = (who: string): bigint => s.balances.get(key(TYD, who)) ?? 0n
    switch (fn) {
      case 'asset': return v.asset
      case 'apiVersion': return v.apiVersion
      case 'decimals': return 6
      case 'symbol': return 'TYD'
      case 'totalAssets': return v.totalAssets
      case 'totalSupply': return v.totalSupply
      case 'totalIdle': return v.totalIdle
      case 'totalDebt': return v.totalAssets - v.totalIdle
      case 'isShutdown': return v.isShutdown
      case 'pricePerShare': return toAssets(E6)
      case 'convertToAssets': case 'previewRedeem': return toAssets(args[0] as bigint)
      case 'previewDeposit': return toShares(args[0] as bigint)
      case 'maxDeposit': return v.isShutdown ? 0n : v.depositLimit > v.totalAssets ? v.depositLimit - v.totalAssets : 0n
      case 'maxWithdraw': { const a = toAssets(bal(args[0] as string)); return a < v.liquid ? a : v.liquid }
      // As VaultV3: convertToShares(maxWithdraw), rounded down (one unit short of a balance the vault can pay in full).
      case 'maxRedeem': { const a = toAssets(bal(args[0] as string)); const w = a < v.liquid ? a : v.liquid; const sh = toShares(w); return sh < bal(args[0] as string) ? sh : bal(args[0] as string) }
      case 'deposit': {
        const forced = s.revertOn.get('deposit'); if (forced) errorString(forced)
        const assets = args[0] as bigint, receiver = args[1] as Address
        if (v.isShutdown || v.totalAssets + assets > v.depositLimit) errorString('exceed deposit limit')
        const shares = toShares(assets)
        if (shares === 0n) errorString('cannot mint zero')
        this.spend(s, USDC, from!, TYD, assets, 'ERC20: transfer amount exceeds allowance')
        this.move(s, USDC, from!, TYD, assets)
        s.balances.set(key(TYD, receiver), bal(receiver) + shares)
        v.totalAssets += assets; v.totalSupply += shares
        return shares
      }
      case 'redeem': {
        const forced = s.revertOn.get('redeemCollateral'); if (forced) errorString(forced)
        const shares = args[0] as bigint, receiver = args[1] as Address, owner = args[2] as Address, maxLoss = args[3] as bigint
        if (owner !== from) errorString('insufficient allowance')
        if (bal(owner) < shares) errorString('insufficient shares to redeem')
        const assets = toAssets(shares)
        if (assets > v.liquid) errorString('insufficient assets in vault')
        if (v.loss && maxLoss === 0n) errorString('too much loss')
        s.balances.set(key(TYD, owner), bal(owner) - shares)
        s.balances.set(key(USDC, receiver), (s.balances.get(key(USDC, receiver)) ?? 0n) + assets)
        v.totalAssets -= assets; v.totalSupply -= shares; v.liquid -= assets
        return assets
      }
      default: return this.erc20(s, TYD, fn, args, from, 'TYD', 6)
    }
  }

  /** The pool's answer for an exact input: the LP fee leaves the input, the hook's fee the output. */
  private swapOut(s: State, poolKey: PoolKey, zeroForOne: boolean, amountIn: bigint): bigint {
    const id = poolIdOf(poolKey)
    const pool = s.pools.get(id)
    const hook = s.hooks.get(poolKey.hooks.toLowerCase())
    if (!pool || pool.price === 0n || !hook) custom('PoolNotInitialized()')
    if (hook!.paused.has(id)) custom('PoolIsPaused(bytes32)', ['bytes32'], [id])
    if (amountIn > pool!.maxIn) custom('NotEnoughLiquidity(bytes32)', ['bytes32'], [id])
    if (pool!.validatorMaxIn !== undefined && amountIn > pool!.validatorMaxIn) custom('TickOutOfBounds(int24,int24,int24)', ['int24', 'int24', 'int24'], [1, 0, 0])
    const tokenIn = zeroForOne ? poolKey.currency0 : poolKey.currency1
    const afterLp = (amountIn * BigInt(1_000_000 - poolKey.fee)) / 1_000_000n
    // The collateral is the pool's currency that is not an outcome token.
    const paysCollateral = !this.isOutcomeToken(s, tokenIn)
    const gross = paysCollateral ? (afterLp * E18) / pool!.price : (afterLp * pool!.price) / E18
    return gross - (gross * hook!.fee) / 10_000n
  }

  private async routerCall(s: State, router: Address, args: readonly unknown[], from: Address, data: Hex): Promise<undefined> {
    const forced = s.revertOn.get('execute'); if (forced) errorString(forced)
    const deadline = args[2] as bigint
    if (s.now > deadline) custom('TransactionDeadlinePassed()')
    const trade = decodeTrade(data)
    if (!trade) throw new Revert('0x')
    // Each router build reads only its own struct layout.
    if (trade.layout !== (router === ROUTER ? '2.1' : '2.0')) throw new Revert('0x')
    if (trade.permit) {
      const p = trade.permit.permitSingle
      if (s.now > p.sigDeadline) custom('SignatureExpired(uint256)', ['uint256'], [p.sigDeadline])
      const signer = await recoverAddress({ hash: permit2Digest(s.chainId, p), signature: trade.permit.signature }).catch(() => OTHER)
      if (signer !== from) custom('InvalidSigner()')
      const slot = key(from, p.details.token, p.spender)
      const cur = s.permit2.get(slot) ?? { amount: 0n, expiration: 0n, nonce: 0n }
      if (BigInt(p.details.nonce) !== cur.nonce) custom('InvalidNonce()')
      s.permit2.set(slot, { amount: p.details.amount, expiration: BigInt(p.details.expiration), nonce: cur.nonce + 1n })
    }
    const out = this.swapOut(s, trade.poolKey, trade.zeroForOne, trade.amountIn)
    if (out < trade.minAmountOut) custom('V4TooLittleReceived(uint256,uint256)', ['uint256', 'uint256'], [trade.minAmountOut, out])
    // SETTLE_ALL: the caller pays through Permit2, which needs its own allowance and the token's.
    if (trade.settle.currency !== trade.tokenIn || trade.take.currency !== trade.tokenOut) throw new Revert('0x')
    if (trade.amountIn > trade.settle.maxAmount) custom('V4TooMuchRequested(uint256,uint256)', ['uint256', 'uint256'], [trade.settle.maxAmount, trade.amountIn])
    const slot = key(from, trade.tokenIn, router)
    const allowed = s.permit2.get(slot) ?? { amount: 0n, expiration: 0n, nonce: 0n }
    if (s.now > allowed.expiration) custom('AllowanceExpired(uint256)', ['uint256'], [allowed.expiration])
    if (allowed.amount < trade.amountIn) custom('InsufficientAllowance(uint256)', ['uint256'], [allowed.amount])
    s.permit2.set(slot, { ...allowed, amount: allowed.amount - trade.amountIn })
    this.spend(s, trade.tokenIn, from, PERMIT2, trade.amountIn, 'TRANSFER_FROM_FAILED')
    this.move(s, trade.tokenIn, from, TRUEO_UNISWAP.poolManager, trade.amountIn, 'TRANSFER_FROM_FAILED')
    if (out < trade.take.minAmount) custom('V4TooLittleReceived(uint256,uint256)', ['uint256', 'uint256'], [trade.take.minAmount, out])
    s.balances.set(key(trade.tokenOut, from), (s.balances.get(key(trade.tokenOut, from)) ?? 0n) + out)
    return undefined
  }

  /** One call against `s`: decodes, runs the contract, returns the ABI-encoded answer. Throws `Revert`. */
  private async dispatch(s: State, to: Address, data: Hex, from: Address | undefined, write: boolean): Promise<Hex> {
    const t = to.toLowerCase()
    const run = async (abi: Abi, handler: (fn: string, args: readonly unknown[]) => unknown | Promise<unknown>): Promise<Hex> => {
      let decoded: { functionName: string; args?: readonly unknown[] }
      try { decoded = decodeFunctionData({ abi, data }) as never } catch { throw new Revert('0x') }
      this.calls.push({ to: getAddress(to), fn: decoded.functionName, args: decoded.args ?? [], ...(from ? { from } : {}), write })
      const result = await handler(decoded.functionName, decoded.args ?? [])
      return encodeFunctionResult({ abi, functionName: decoded.functionName, result: result as never })
    }
    if (t === TRUEO_MANAGER.toLowerCase()) {
      return run(MANAGER_FULL_ABI, (fn, args) => {
        switch (fn) {
          case 'numberOfActiveMarkets': return BigInt(s.manager.markets.length)
          case 'getActiveMarketAddress': { const a = s.manager.markets[Number(args[0])]; if (!a) throw new Revert('0x'); return a }
          case 'isActiveMarket': return s.manager.active.has((args[0] as string).toLowerCase())
          case 'paymentToken': return TYD
          case 'paused': if (s.unanswered.has('manager.paused')) throw new Revert('0x'); return s.manager.paused
          case 'owner': return OTHER
          default: throw new Error(fn)
        }
      })
    }
    const market = s.markets.get(t)
    if (market) return run(MARKET_FULL_ABI, (fn, args) => this.marketCall(s, getAddress(to), market, fn, args, from))
    if (t === TYD.toLowerCase()) return run(VAULT_ABI, (fn, args) => this.vaultCall(s, fn, args, from))
    if (t === USDC.toLowerCase()) return run(ERC20_ABI as Abi, (fn, args) => this.erc20(s, USDC, fn, args, from, 'USDC', 6))
    if (this.isOutcomeToken(s, getAddress(to))) return run(ERC20_ABI as Abi, (fn, args) => this.erc20(s, getAddress(to), fn, args, from, 'YES', 18))
    const hook = s.hooks.get(t)
    if (hook) {
      return run(HOOK_FULL_ABI, (fn, args) => {
        if (s.unanswered.has(fn)) throw new Revert('0x')
        switch (fn) {
          case 'feeNumerator': return hook.fee
          case 'poolPaused': return hook.paused.has((args[0] as string).toLowerCase())
          case 'poolManager': return TRUEO_UNISWAP.poolManager
          default: return OTHER
        }
      })
    }
    if (t === TRUEO_UNISWAP.stateView.toLowerCase()) {
      return run(STATE_VIEW_ABI as Abi, (fn, args) => {
        if (fn === 'poolManager') return TRUEO_UNISWAP.poolManager
        const pool = s.pools.get((args[0] as string).toLowerCase())
        if (fn === 'getLiquidity') return pool ? 10n ** 18n : 0n
        if (s.unanswered.has(fn)) throw new Revert('0x')
        return [this.sqrtPriceOf(s, args[0] as Hex), 0, 0, 0]
      })
    }
    if (t === TRUEO_UNISWAP.quoter.toLowerCase()) {
      return run(QUOTER_ABI as Abi, (fn, args) => {
        if (fn === 'poolManager') return TRUEO_UNISWAP.poolManager
        const p = args[0] as { poolKey: PoolKey; zeroForOne: boolean; exactAmount: bigint }
        return [this.swapOut(s, p.poolKey, p.zeroForOne, p.exactAmount), 150_000n]
      })
    }
    if (t === PERMIT2.toLowerCase()) {
      return run(PERMIT2_ABI as Abi, (fn, args) => {
        if (fn === 'allowance') { const a = s.permit2.get(key(args[0] as string, args[1] as string, args[2] as string)) ?? { amount: 0n, expiration: 0n, nonce: 0n }; return [a.amount, Number(a.expiration), Number(a.nonce)] }
        const slot = key(from!, args[0] as string, args[1] as string)
        const cur = s.permit2.get(slot) ?? { amount: 0n, expiration: 0n, nonce: 0n }
        s.permit2.set(slot, { amount: args[2] as bigint, expiration: BigInt(args[3] as number), nonce: cur.nonce })
        return undefined
      })
    }
    if (t === ROUTER.toLowerCase() || t === TRUEO_LEGACY_ROUTER.toLowerCase()) {
      return run(ROUTER_ABI, (fn, args) => (fn === 'poolManager' ? TRUEO_UNISWAP.poolManager : this.routerCall(s, getAddress(to), args, from!, data)))
    }
    throw new Revert('0x')
  }

  /** `sqrtPriceX96` of a pool from its fixed price: currency1 per currency0, in base units. */
  private sqrtPriceOf(s: State, id: Hex): bigint {
    const pool = s.pools.get(id.toLowerCase() as Hex)
    if (!pool || pool.price === 0n) return 0n
    let poolKey: PoolKey | undefined
    for (const m of s.markets.values()) m.poolKeys?.forEach((k, i) => { if (m.poolIds![i] === id.toLowerCase()) poolKey = k })
    if (!poolKey) return 0n
    const collateralIs1 = !this.isOutcomeToken(s, poolKey.currency1)
    // price per whole share (1e18 base units) → ratio of base units.
    const ratioX192 = collateralIs1 ? (pool.price << 192n) / E18 : (E18 << 192n) / pool.price
    return isqrt(ratioX192)
  }

  /** Applies a transaction: what a mined, successful transaction does. Throws when it would revert. */
  async execute(from: Address, tx: { to: string; data?: string; value?: bigint }): Promise<void> {
    const next = cloneState(this.state)
    await this.dispatch(next, getAddress(tx.to), (tx.data ?? '0x') as Hex, getAddress(from), true)
    this.state = next
  }

  readonly provider: EIP1193Provider = {
    request: (async ({ method, params }: { method: string; params?: unknown }) => {
      this.requests.push(method)
      const s = this.state
      switch (method) {
        case 'eth_chainId': return toHex(s.chainId)
        case 'eth_blockNumber': return '0x10'
        case 'eth_getBlockByNumber': return { number: '0x10', timestamp: toHex(s.now), hash: `0x${'11'.repeat(32)}`, parentHash: `0x${'00'.repeat(32)}`, transactions: [], uncles: [], gasLimit: '0x1c9c380', gasUsed: '0x0', size: '0x0', extraData: '0x', logsBloom: `0x${'00'.repeat(256)}`, miner: OTHER, nonce: '0x0000000000000000', difficulty: '0x0', totalDifficulty: '0x0', sha3Uncles: `0x${'00'.repeat(32)}`, stateRoot: `0x${'00'.repeat(32)}`, transactionsRoot: `0x${'00'.repeat(32)}`, receiptsRoot: `0x${'00'.repeat(32)}`, mixHash: `0x${'00'.repeat(32)}`, baseFeePerGas: '0x1' }
        case 'eth_getCode': return s.code.get(((params as [string])[0]).toLowerCase()) ?? '0x'
        case 'eth_call': {
          const [tx] = params as [{ to: Address; data: Hex; from?: Address }]
          const from = tx.from ? getAddress(tx.from) : undefined
          const copy = cloneState(s) // a call never changes the chain
          if (tx.to.toLowerCase() === MULTICALL3.toLowerCase()) {
            const { args } = decodeFunctionData({ abi: multicall3Abi, data: tx.data })
            const calls = args![0] as ReadonlyArray<{ target: Address; allowFailure: boolean; callData: Hex }>
            const out: Array<{ success: boolean; returnData: Hex }> = []
            for (const c of calls) {
              try { out.push({ success: true, returnData: await this.dispatch(copy, c.target, c.callData, from, false) }) } catch (e) {
                if (!(e instanceof Revert) || !c.allowFailure) throw e
                out.push({ success: false, returnData: e.data })
              }
            }
            return encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result: out })
          }
          try {
            return await this.dispatch(copy, tx.to, tx.data, from, false)
          } catch (e) {
            if (e instanceof Revert) throw Object.assign(new Error('execution reverted'), { code: 3, data: e.data })
            throw e
          }
        }
        default: throw new Error(`fake chain: unsupported method ${method}`)
      }
    }) as EIP1193Provider['request'],
    on: () => undefined as never,
    removeListener: () => undefined as never,
  } as unknown as EIP1193Provider

  /** Decoded writes that were applied or dry-run for `fn`. */
  of(fn: string) { return this.calls.filter((c) => c.fn === fn) }
}

function isqrt(n: bigint): bigint {
  if (n < 2n) return n
  let x = n, y = (x + 1n) / 2n
  while (y < x) { x = y; y = (x + n / x) / 2n }
  return x
}


/**
 * A signing account on Base over a throwaway key made for this run: `signTypedData` signs for
 * real (the fake Permit2 recovers the signer), `sendTransaction` applies the transaction to the
 * fake chain and records it in `sent`.
 */
export function signer(chain: FakeTrueo, options: { typedData?: boolean } = {}) {
  const local = privateKeyToAccount(generatePrivateKey())
  const account = createMockAccount({
    chain: 'eip155:8453', address: local.address,
    ...(options.typedData === false ? {} : { signTypedData: (typed: unknown) => local.signTypedData(typed as never) }),
  })
  const record = account.sendTransaction
  account.sendTransaction = async (tx, o) => {
    await chain.execute(local.address, tx as { to: string; data?: string })
    return record(tx, o)
  }
  return { account, address: local.address }
}
