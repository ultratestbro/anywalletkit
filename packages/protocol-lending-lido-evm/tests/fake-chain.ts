// An in-memory Lido Lend "chain" exposed as an EIP-1193 provider: WETH and wstETH, the core, the
// controller with its rules, the guardian registry, the oracle, the rate router and the vault, as
// one state machine written for these tests (it models the behaviour the module depends on; it
// is not the protocol's code). `eth_call` and `eth_simulateV1` run on a copy of the state,
// `send` commits and mines a block. Reverts carry the same custom errors and `require` strings
// the deployed contracts use, so the module's decoding is exercised.
import {
  decodeFunctionData, encodeAbiParameters, encodeErrorResult, encodeFunctionResult, getAddress, hexToBigInt, keccak256, parseAbi, toHex,
  type Abi, type Address, type EIP1193Provider, type Hex,
} from 'viem'
import { CONTROLLER_ABI, CORE_ABI, ERC20_ABI, GUARDIAN_SIGNALS_ABI, IRM_ABI, ORACLE_ABI, VAULT_ABI } from '../src/abi.js'
import { EIP1967_IMPLEMENTATION_SLOT, type LidoLendDeployment, type LidoLendProxy } from '../src/pins.js'

const WAD = 10n ** 18n
const E36 = 10n ** 36n
const VS = 10n ** 6n
const MAX = (1n << 256n) - 1n
const lc = (a: string): string => a.toLowerCase()
const min = (a: bigint, b: bigint): bigint => (a < b ? a : b)
const down = (x: bigint, y: bigint, d: bigint): bigint => (x * y) / d
const up = (x: bigint, y: bigint, d: bigint): bigint => (x * y + d - 1n) / d

const ERRORS = parseAbi([
  'error Error(string message)',
  'error ResumedExpected()', 'error MarketIsFrozen()', 'error AddressBanned()', 'error SupplyCapExceeded(uint256 cap, uint256 attempted)',
  'error InsufficientActiveCollateral()', 'error ZeroBorrowAssets()', 'error PositionAccountingMismatch()', 'error SettlementBadDebt()',
  'error DepositTooSmall(uint256 assets, uint256 minDepositAmount)', 'error DustNotResolved(uint256 dust, uint256 assets, uint256 minActivationAmount)',
  'error InactiveCollateralNotCleared(uint256 requested, uint256 inactive)', 'error ActivatingCollateralLocked(uint256 activating, uint256 lockDeadline)',
  'error ZeroShares()', 'error ZeroSharesMinted(uint256 assets)', 'error ZeroMorphoSupplyShares()', 'error NothingSettled()', 'error ExceededBalance(address owner, uint256 shares, uint256 balance)',
  'error ERC4626ExceededMaxDeposit(address receiver, uint256 assets, uint256 max)', 'error ERC4626ExceededMaxWithdraw(address owner, uint256 assets, uint256 max)',
  'error ERC4626ExceededMaxRedeem(address owner, uint256 shares, uint256 max)', 'error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)',
  'error SafeERC20FailedOperation(address token)',
])

export class Revert extends Error {
  constructor(readonly data: Hex) { super('execution reverted') }
}
const revert = (errorName: string, args: readonly unknown[] = []): never => { throw new Revert(encodeErrorResult({ abi: ERRORS, errorName, args } as never)) }
const requireThat = (ok: boolean, message: string): void => { if (!ok) revert('Error', [message]) }

export const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11' as Address
const MULTICALL_ABI = parseAbi([
  'struct Call3 { address target; bool allowFailure; bytes callData; }',
  'struct Result { bool success; bytes returnData; }',
  'function aggregate3(Call3[] calls) payable returns (Result[] returnData)',
  'function getBlockNumber() view returns (uint256)',
  'function getCurrentBlockTimestamp() view returns (uint256)',
])

// Addresses of the fake deployment (any chain but Ethereum mainnet: 560048 is Hoodi's id).
const A = (n: number): Address => getAddress(`0x${n.toString(16).padStart(40, '0')}`)
export const FAKE_CHAIN_ID = 560048
export const ADDR = {
  core: A(0xc0de01), vault: A(0xc0de02), controller: A(0xc0de03), oracle: A(0xc0de04), irmRouter: A(0xc0de05), signals: A(0xc0de06),
  coreImpl: A(0x1a01), vaultImpl: A(0x1a02), controllerImpl: A(0x1a03), oracleImpl: A(0x1a04), irmRouterImpl: A(0x1a05), signalsImpl: A(0x1a06),
  rateModel: A(0x1a07), weth: A(0xee01), wsteth: A(0xee02), feeRecipient: A(0xfee), bundler3: A(0xb001), generalAdapter: A(0xb002), vaultAdapter: A(0xb003),
} as const
const PROXY_CODE = '0x60806040fa4e01' as Hex
const implCode = (n: number): Hex => `0x6080604052${n.toString(16).padStart(4, '0')}`
const RATE_MODEL_CODE = '0x6080604052ad0b7e' as Hex
export const ACTIVATION_SLOT = '0x00000000000000000000000000000000000000000000000000000000000a5107' as Hex

const pin = (address: Address, implementation: Address, n: number): LidoLendProxy => ({ address, proxyCodehash: keccak256(PROXY_CODE), implementation, implementationCodehash: keccak256(implCode(n)) })
const PARAMS = { loanToken: ADDR.weth, collateralToken: ADDR.wsteth, oracle: ADDR.oracle, irm: ADDR.irmRouter, lltv: 980_000_000_000_000_000n } as const
export const FAKE_MARKET_ID = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'uint256' }], [PARAMS.loanToken, PARAMS.collateralToken, PARAMS.oracle, PARAMS.irm, PARAMS.lltv]))

/** The deployment the fake chain serves: same shape as the mainnet preset, its own addresses and code hashes. */
export const FAKE_DEPLOYMENT: LidoLendDeployment = {
  key: 'fake-weth-wsteth', chainId: FAKE_CHAIN_ID, chainName: 'Fake chain',
  core: pin(ADDR.core, ADDR.coreImpl, 1), vault: pin(ADDR.vault, ADDR.vaultImpl, 2), controller: pin(ADDR.controller, ADDR.controllerImpl, 3),
  oracle: pin(ADDR.oracle, ADDR.oracleImpl, 4), irmRouter: pin(ADDR.irmRouter, ADDR.irmRouterImpl, 5), guardianSignals: pin(ADDR.signals, ADDR.signalsImpl, 6),
  rateModel: { address: ADDR.rateModel, codehash: keccak256(RATE_MODEL_CODE) },
  marketId: FAKE_MARKET_ID, marketParams: PARAMS,
  loan: { address: ADDR.weth, symbol: 'WETH', decimals: 18 }, collateral: { address: ADDR.wsteth, symbol: 'wstETH', decimals: 18 },
  share: { symbol: 'lendWETHwstETH', decimals: 18 }, multicall3: MULTICALL3, activationSlot: ACTIVATION_SLOT,
  bundler: { bundler3: ADDR.bundler3, generalAdapter: ADDR.generalAdapter, vaultAdapter: ADDR.vaultAdapter },
}

interface Token { balances: Map<string, bigint>; allowances: Map<string, bigint> }
interface CorePosition { supplyShares: bigint; borrowShares: bigint; collateral: bigint }
interface Activation { dust: bigint; activating: bigint; start: bigint; delay: bigint }
interface Signal { banned: boolean; strikes: bigint; suspects: bigint; suspectExpiry: bigint }

interface State {
  number: bigint
  timestamp: bigint
  weth: Token
  wsteth: Token
  shares: Token
  shareSupply: bigint
  managedSupplyShares: bigint
  market: { totalSupplyAssets: bigint; totalSupplyShares: bigint; totalBorrowAssets: bigint; totalBorrowShares: bigint; lastUpdate: bigint; fee: bigint }
  positions: Map<string, CorePosition>
  activations: Map<string, Activation>
  signals: Map<string, Signal>
  instant: Set<string>
  supplyCap: bigint
  frozen: boolean
  resumeSince: bigint
  inflow: bigint
  inflowUpdatedAt: bigint
  frontier: bigint
  quorum: bigint
  guardians: bigint
  /** Per-second WAD borrow rate the model returns. */
  borrowRate: bigint
  /** stETH per wstETH, WAD. */
  rate: bigint
  cfg: { minActivationDelay: bigint; maxActivationDelay: bigint; maxDelayInflow: bigint; minDepositAmount: bigint; activatingLockDuration: bigint; minActivationAmount: bigint; maxGuardiansQuorumDelay: bigint; delayPerStrike: bigint; delayPerSuspect: bigint }
  settlement: { sliceFloorBps: bigint; sliceFloorAssets: bigint; fullCutBelowCollateral: bigint; ltvStepBps: bigint }
}

interface Ctx { from: Address }
type Handler = (fn: string, args: readonly unknown[], ctx: Ctx) => unknown

export interface SentTx { from: Address; to: Address; data: Hex; fn: string; args: readonly unknown[] }

export class FakeLidoLend {
  chainId = FAKE_CHAIN_ID
  s: State
  /** Runtime code by lower-case address. */
  readonly codes = new Map<string, Hex>()
  /** EIP-1967 implementation slot by lower-case proxy address. */
  readonly implementations = new Map<string, Address>()
  /** What each wiring getter answers; a test overwrites one to break the wiring. */
  readonly wiring = {
    marketParams: [PARAMS.loanToken, PARAMS.collateralToken, PARAMS.oracle, PARAMS.irm, PARAMS.lltv] as readonly [Address, Address, Address, Address, bigint],
    marketController: ADDR.controller as Address, settlementEnabled: true,
    vaultCore: ADDR.core as Address, vaultMarketId: FAKE_MARKET_ID as Hex, vaultController: ADDR.controller as Address, vaultAsset: ADDR.weth as Address,
    controllerCore: ADDR.core as Address, controllerMarketId: FAKE_MARKET_ID as Hex, controllerSignals: ADDR.signals as Address,
    irmCore: ADDR.core as Address, marketIrm: ADDR.rateModel as Address, oracleToken: ADDR.wsteth as Address,
    /** Added to the oracle's price (the rate read from wstETH is unchanged): non-zero breaks the oracle check. */
    oraclePriceSkew: 0n,
    /** The oracle answers 0. */
    oracleZero: false,
  }
  /** JSON-RPC method, or `fn:<name>` of a call → a transport-level failure (no revert data). */
  readonly failOn = new Set<string>()
  /** `<lower-case address>:<function>` → that call reverts without data (a getter the contract no longer has). */
  readonly revertOn = new Set<string>()
  /** The node answers "method not found" to eth_simulateV1. */
  simulateUnsupported = false
  /** Every JSON-RPC request, in order. */
  readonly requests: Array<{ method: string; params: unknown }> = []
  /** Every committed transaction. */
  readonly sent: SentTx[] = []
  /** When set, the vault's `fallbackExit` answers these four values instead of running (a vault that has changed behaviour). */
  fallbackExitAnswer: readonly [bigint, bigint, bigint, bigint] | null = null
  /** When set, the vault's `fallbackExit` reverts with this error (no liquidity and nothing to settle: `NothingSettled`). */
  fallbackExitRevert: string | null = null
  /** When set, the storage word that holds a borrower's timer is shifted by this much (a layout that moved). */
  timerSlotShift = 0n
  /** The same for the word that holds a borrower's dust and activating amounts. */
  amountsSlotShift = 0n
  private readonly contracts = new Map<string, { abi: Abi; handler: Handler }>()

  constructor() {
    const token = (): Token => ({ balances: new Map(), allowances: new Map() })
    this.s = {
      number: 1_000_000n, timestamp: 1_800_000_000n, weth: token(), wsteth: token(), shares: token(), shareSupply: 0n, managedSupplyShares: 0n,
      market: { totalSupplyAssets: 0n, totalSupplyShares: 0n, totalBorrowAssets: 0n, totalBorrowShares: 0n, lastUpdate: 1_800_000_000n, fee: WAD / 10n },
      positions: new Map(), activations: new Map(), signals: new Map(), instant: new Set(),
      supplyCap: 5000n * WAD, frozen: false, resumeSince: 0n, inflow: 0n, inflowUpdatedAt: 1_800_000_000n, frontier: 1_800_000_000n, quorum: 1n, guardians: 1n,
      borrowRate: 406_497_299n, rate: 1_251_398_161_379_955_310n,
      cfg: { minActivationDelay: 7200n, maxActivationDelay: 28_800n, maxDelayInflow: 1000n * WAD, minDepositAmount: WAD, activatingLockDuration: 0n, minActivationAmount: 10n * WAD, maxGuardiansQuorumDelay: 172_800n, delayPerStrike: 43_200n, delayPerSuspect: 43_200n },
      settlement: { sliceFloorBps: 100n, sliceFloorAssets: 10n * WAD, fullCutBelowCollateral: 10n * WAD, ltvStepBps: 100n },
    }
    for (const [proxy, impl, n] of [[ADDR.core, ADDR.coreImpl, 1], [ADDR.vault, ADDR.vaultImpl, 2], [ADDR.controller, ADDR.controllerImpl, 3], [ADDR.oracle, ADDR.oracleImpl, 4], [ADDR.irmRouter, ADDR.irmRouterImpl, 5], [ADDR.signals, ADDR.signalsImpl, 6]] as const) {
      this.codes.set(lc(proxy), PROXY_CODE)
      this.codes.set(lc(impl), implCode(n))
      this.implementations.set(lc(proxy), impl)
    }
    this.codes.set(lc(ADDR.rateModel), RATE_MODEL_CODE)
    this.on(ADDR.weth, ERC20_ABI, (fn, args, ctx) => this.erc20(this.s.weth, ADDR.weth, fn, args, ctx))
    this.on(ADDR.wsteth, [...ERC20_ABI, ...parseAbi(['function getStETHByWstETH(uint256) view returns (uint256)'])], (fn, args, ctx) => (fn === 'getStETHByWstETH' ? down(args[0] as bigint, this.s.rate, WAD) : this.erc20(this.s.wsteth, ADDR.wsteth, fn, args, ctx)))
    this.on(ADDR.core, CORE_ABI, (fn, args, ctx) => this.core(fn, args, ctx))
    this.on(ADDR.controller, CONTROLLER_ABI, (fn, args) => this.controller(fn, args))
    this.on(ADDR.signals, GUARDIAN_SIGNALS_ABI, (fn, args) => this.guardian(fn, args))
    this.on(ADDR.oracle, ORACLE_ABI, (fn) => (fn === 'WSTETH' ? this.wiring.oracleToken : this.price()))
    this.on(ADDR.irmRouter, IRM_ABI, (fn) => (fn === 'MORPHO' ? this.wiring.irmCore : fn === 'marketIrm' ? this.wiring.marketIrm : this.s.borrowRate))
    this.on(ADDR.vault, VAULT_ABI, (fn, args, ctx) => this.vault(fn, args, ctx))
  }

  private on(address: Address, abi: Abi | readonly unknown[], handler: Handler): void {
    this.contracts.set(lc(address), { abi: abi as Abi, handler })
  }

  // ── Test helpers ───────────────────────────────────────────────────────────────────────────

  /** Mines `seconds` of empty time. */
  advance(seconds: bigint): void {
    this.s.timestamp += seconds
    this.s.number += seconds / 12n > 0n ? seconds / 12n : 1n
  }
  /** The guardians scan up to now (a heartbeat). */
  heartbeat(): void { this.s.frontier = this.s.timestamp }
  mint(token: 'weth' | 'wsteth', to: Address, amount: bigint): void {
    const t = this.s[token]
    t.balances.set(lc(to), (t.balances.get(lc(to)) ?? 0n) + amount)
  }
  balance(token: 'weth' | 'wsteth' | 'shares', of: Address): bigint { return this.s[token].balances.get(lc(of)) ?? 0n }
  allowance(token: 'weth' | 'wsteth', owner: Address, spender: Address): bigint { return this.s[token].allowances.get(`${lc(owner)}:${lc(spender)}`) ?? 0n }
  pauseFor(seconds: bigint | 'forever'): void { this.s.resumeSince = seconds === 'forever' ? MAX : this.s.timestamp + seconds }
  signal(of: Address): Signal {
    let g = this.s.signals.get(lc(of))
    if (!g) { g = { banned: false, strikes: 0n, suspects: 0n, suspectExpiry: 86_400n }; this.s.signals.set(lc(of), g) }
    return g
  }
  position(of: Address): CorePosition {
    let p = this.s.positions.get(lc(of))
    if (!p) { p = { supplyShares: 0n, borrowShares: 0n, collateral: 0n }; this.s.positions.set(lc(of), p) }
    return p
  }
  activation(of: Address): Activation {
    let a = this.s.activations.get(lc(of))
    if (!a) { a = { dust: 0n, activating: 0n, start: 0n, delay: 0n }; this.s.activations.set(lc(of), a) }
    return a
  }
  /** Runs a transaction for real: state changes stay and a block is mined. Throws `Revert` like a failed transaction. */
  send(from: Address, to: Address, data: Hex): Hex {
    const saved = this.s
    this.s = structuredClone(saved)
    this.s.timestamp += 12n
    this.s.number += 1n
    try {
      const { out, fn, args } = this.dispatch(to, data, { from: getAddress(from) })
      this.sent.push({ from: getAddress(from), to: getAddress(to), data, fn, args })
      return out
    } catch (e) {
      this.s = saved
      throw e
    }
  }
  /** Calls recorded as sent for a function name. */
  sentOf(fn: string): SentTx[] { return this.sent.filter((t) => t.fn === fn) }

  // ── Maths of the model ─────────────────────────────────────────────────────────────────────

  private price(): bigint { return this.wiring.oracleZero ? 0n : down(E36, this.s.rate, WAD) + this.wiring.oraclePriceSkew }
  private truePrice(): bigint { return down(E36, this.s.rate, WAD) }
  private accrued(): State['market'] {
    const m = { ...this.s.market }
    const elapsed = this.s.timestamp - m.lastUpdate
    if (elapsed <= 0n) return m
    m.lastUpdate = this.s.timestamp
    if (m.totalBorrowAssets === 0n || this.s.borrowRate === 0n) return m
    const x = this.s.borrowRate * elapsed
    const second = down(x, x, 2n * WAD)
    const interest = down(m.totalBorrowAssets, x + second + down(second, x, 3n * WAD), WAD)
    m.totalBorrowAssets += interest
    m.totalSupplyAssets += interest
    const fee = down(interest, m.fee, WAD)
    m.totalSupplyShares += down(fee, m.totalSupplyShares + VS, m.totalSupplyAssets - fee + 1n)
    return m
  }
  private accrue(): void { this.s.market = this.accrued() }
  private debtOf(p: CorePosition, m = this.accrued()): bigint { return up(p.borrowShares, m.totalBorrowAssets + 1n, m.totalBorrowShares + VS) }
  private capacity(collateral: bigint): bigint {
    if (collateral < this.s.cfg.minActivationAmount) return 0n
    return down(down(collateral, this.truePrice(), E36), PARAMS.lltv, WAD)
  }
  private paused(): boolean { return this.s.timestamp < this.s.resumeSince }
  private hook(): void { if (this.paused()) revert('ResumedExpected') }
  private isBanned(of: string): boolean {
    const g = this.s.signals.get(lc(of))
    return !!g && (g.banned || g.strikes >= this.s.quorum)
  }
  private unlockOf(of: string): bigint {
    const a = this.s.activations.get(lc(of))
    if (!a || a.start === 0n) return 0n
    if (this.isBanned(of)) return MAX
    const g = this.s.signals.get(lc(of))
    let extra = (g?.strikes ?? 0n) * this.s.cfg.delayPerStrike
    if (g && a.start < g.suspectExpiry) extra += g.suspects * this.s.cfg.delayPerSuspect
    return a.start + a.delay + extra
  }
  private decayedInflow(): bigint {
    const decay = down(this.s.cfg.maxDelayInflow, this.s.timestamp - this.s.inflowUpdatedAt, this.s.cfg.maxActivationDelay)
    return this.s.inflow > decay ? this.s.inflow - decay : 0n
  }
  private delayFor(inflow: bigint): bigint {
    const c = this.s.cfg
    if (inflow >= c.maxDelayInflow) return c.maxActivationDelay
    return c.minActivationDelay + down(c.maxActivationDelay - c.minActivationDelay, inflow, c.maxDelayInflow)
  }
  /** Maturity on the borrower's action; returns what is still inactive. */
  private sync(of: string): bigint {
    const a = this.activation(of as Address)
    if (!this.s.frozen && a.start > 0n) {
      const unlock = this.unlockOf(of)
      const scanned = unlock <= this.s.frontier
      const fallback = this.s.timestamp >= a.start + this.s.cfg.maxGuardiansQuorumDelay
      if (this.s.timestamp >= unlock && (scanned || fallback)) { a.activating = 0n; a.start = 0n; a.delay = 0n }
    }
    return a.dust + a.activating
  }

  // ── Contracts ──────────────────────────────────────────────────────────────────────────────

  private move(t: Token, from: string, to: string, amount: bigint): boolean {
    const have = t.balances.get(lc(from)) ?? 0n
    if (have < amount) return false
    t.balances.set(lc(from), have - amount)
    t.balances.set(lc(to), (t.balances.get(lc(to)) ?? 0n) + amount)
    return true
  }
  /** `transferFrom` as a contract would call it: spends the allowance `spender` has from `from`. */
  private pull(t: Token, from: string, spender: string, to: string, amount: bigint): boolean {
    const key = `${lc(from)}:${lc(spender)}`
    const allowed = t.allowances.get(key) ?? 0n
    if (allowed < amount) return false
    if (!this.move(t, from, to, amount)) return false
    if (allowed !== MAX) t.allowances.set(key, allowed - amount)
    return true
  }
  private erc20(t: Token, _self: Address, fn: string, args: readonly unknown[], ctx: Ctx): unknown {
    switch (fn) {
      case 'balanceOf': return t.balances.get(lc(args[0] as string)) ?? 0n
      case 'allowance': return t.allowances.get(`${lc(args[0] as string)}:${lc(args[1] as string)}`) ?? 0n
      case 'approve': t.allowances.set(`${lc(ctx.from)}:${lc(args[0] as string)}`, args[1] as bigint); return true
      default: throw new Error(`fake token: ${fn}`)
    }
  }

  private auth(ctx: Ctx, onBehalf: string): void { requireThat(lc(ctx.from) === lc(onBehalf), 'unauthorized') }
  private checkParams(p: unknown): void {
    const m = p as { loanToken: string; collateralToken: string; oracle: string; irm: string; lltv: bigint }
    const id = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'uint256' }], [m.loanToken as Address, m.collateralToken as Address, m.oracle as Address, m.irm as Address, m.lltv]))
    requireThat(id === FAKE_MARKET_ID, 'market not created')
  }

  private core(fn: string, args: readonly unknown[], ctx: Ctx): unknown {
    const s = this.s
    switch (fn) {
      case 'idToMarketParams': return this.wiring.marketParams
      case 'marketController': return this.wiring.marketController
      case 'isSettlementEnabled': return this.wiring.settlementEnabled
      case 'market': { const m = s.market; return [m.totalSupplyAssets, m.totalSupplyShares, m.totalBorrowAssets, m.totalBorrowShares, m.lastUpdate, m.fee] }
      case 'position': { const p = s.positions.get(lc(args[1] as string)); return [p?.supplyShares ?? 0n, p?.borrowShares ?? 0n, p?.collateral ?? 0n] }
      case 'supplyCollateral': {
        const [params, assets, onBehalf] = args as [unknown, bigint, Address]
        this.checkParams(params)
        requireThat(assets !== 0n, 'zero assets')
        this.hook()
        this.sync(onBehalf)
        this.credit(onBehalf, assets, s.instant.has(lc(ctx.from)))
        this.position(onBehalf).collateral += assets
        requireThat(this.pull(s.wsteth, ctx.from, ADDR.core, ADDR.core, assets), 'transferFrom reverted')
        return undefined
      }
      case 'withdrawCollateral': {
        const [params, assets, onBehalf, receiver] = args as [unknown, bigint, Address, Address]
        this.checkParams(params)
        requireThat(assets !== 0n, 'zero assets')
        this.auth(ctx, onBehalf)
        this.accrue()
        this.hook()
        const p = this.position(onBehalf)
        if (s.frozen && p.borrowShares !== 0n) revert('MarketIsFrozen')
        if (assets > p.collateral) revert('PositionAccountingMismatch')
        this.sync(onBehalf)
        const inactive = this.debit(onBehalf, assets, p.collateral)
        const left = p.collateral - assets
        if (p.borrowShares !== 0n && this.debtOf(p) > this.capacity(left - inactive)) revert('InsufficientActiveCollateral')
        p.collateral = left
        this.move(s.wsteth, ADDR.core, receiver, assets)
        return undefined
      }
      case 'borrow': {
        const [params, assets, , onBehalf, receiver] = args as [unknown, bigint, bigint, Address, Address]
        this.checkParams(params)
        this.auth(ctx, onBehalf)
        this.accrue()
        const shares = up(assets, s.market.totalBorrowShares + VS, s.market.totalBorrowAssets + 1n)
        this.hook()
        if (s.frozen) revert('MarketIsFrozen')
        if (assets === 0n) revert('ZeroBorrowAssets')
        if (this.isBanned(ctx.from) || this.isBanned(receiver) || this.isBanned(onBehalf)) revert('AddressBanned')
        const inactive = this.sync(onBehalf)
        const p = this.position(onBehalf)
        if (this.debtOf(p) + assets > this.capacity(p.collateral - inactive)) revert('InsufficientActiveCollateral')
        p.borrowShares += shares
        s.market.totalBorrowShares += shares
        s.market.totalBorrowAssets += assets
        requireThat(s.market.totalBorrowAssets <= s.market.totalSupplyAssets, 'insufficient liquidity')
        this.move(s.weth, ADDR.core, receiver, assets)
        return [assets, shares]
      }
      case 'repay': {
        const [params, assetsIn, sharesIn, onBehalf] = args as [unknown, bigint, bigint, Address]
        this.checkParams(params)
        requireThat((assetsIn === 0n) !== (sharesIn === 0n), 'inconsistent input')
        this.accrue()
        const m = s.market
        const shares = assetsIn > 0n ? down(assetsIn, m.totalBorrowShares + VS, m.totalBorrowAssets + 1n) : sharesIn
        const assets = assetsIn > 0n ? assetsIn : up(sharesIn, m.totalBorrowAssets + 1n, m.totalBorrowShares + VS)
        this.hook()
        const p = this.position(onBehalf)
        if (shares > p.borrowShares) revert('PositionAccountingMismatch')
        p.borrowShares -= shares
        m.totalBorrowShares -= shares
        m.totalBorrowAssets = m.totalBorrowAssets > assets ? m.totalBorrowAssets - assets : 0n
        requireThat(this.pull(s.weth, ctx.from, ADDR.core, ADDR.core, assets), 'transferFrom reverted')
        return [assets, shares]
      }
      default: throw new Error(`fake core: ${fn}`)
    }
  }

  private credit(of: Address, assets: bigint, instant: boolean): void {
    if (instant) return
    const c = this.s.cfg
    if (assets < c.minDepositAmount) revert('DepositTooSmall', [assets, c.minDepositAmount])
    const a = this.activation(of)
    const withDust = assets + a.dust
    if (withDust < c.minActivationAmount) {
      if (a.dust !== 0n) revert('DustNotResolved', [a.dust, assets, c.minActivationAmount])
      a.dust = withDust
      return
    }
    a.dust = 0n
    a.activating += withDust
    const inflow = min(this.decayedInflow() + withDust, c.maxDelayInflow)
    this.s.inflow = inflow
    this.s.inflowUpdatedAt = this.s.timestamp
    const delay = this.delayFor(inflow)
    if (this.s.timestamp + delay > a.start + a.delay) { a.start = this.s.timestamp; a.delay = delay }
  }

  private debit(of: Address, amount: bigint, total: bigint): bigint {
    const a = this.activation(of)
    const inactive = a.dust + a.activating
    if (inactive === 0n) return 0n
    if (a.activating !== 0n) {
      const deadline = a.start + this.s.cfg.activatingLockDuration
      if (this.s.timestamp < deadline) {
        if (amount > total - inactive) revert('ActivatingCollateralLocked', [a.activating, deadline])
        return inactive
      }
    }
    if (amount < inactive) revert('InactiveCollateralNotCleared', [amount, inactive])
    a.dust = 0n; a.activating = 0n; a.start = 0n; a.delay = 0n
    return 0n
  }

  /** The borrower a settlement cuts first: the highest debt per collateral. */
  private riskiest(): string | null {
    let best: string | null = null, bestDebt = 0n, bestCollateral = 1n
    for (const [who, p] of this.s.positions) {
      if (p.borrowShares === 0n) continue
      const debt = this.debtOf(p)
      if (best === null || debt * bestCollateral > bestDebt * (p.collateral === 0n ? 1n : p.collateral)) { best = who; bestDebt = debt; bestCollateral = p.collateral === 0n ? 1n : p.collateral }
    }
    return best
  }
  private badDebt(): boolean {
    const who = this.riskiest()
    if (!who) return false
    const p = this.s.positions.get(who)!
    return this.debtOf(p) > down(p.collateral, this.truePrice(), E36)
  }
  /** Debt one settlement step may cancel on `who`: the larger of a share of the debt and a floor, at most the debt. */
  private slice(who: string): bigint {
    const p = this.s.positions.get(who)!
    const debt = this.debtOf(p)
    const byShare = down(debt, this.s.settlement.sliceFloorBps, 10_000n)
    return min(debt, byShare > this.s.settlement.sliceFloorAssets ? byShare : this.s.settlement.sliceFloorAssets)
  }

  private controller(fn: string, args: readonly unknown[]): unknown {
    const s = this.s
    switch (fn) {
      case 'LIDO_LEND': return this.wiring.controllerCore
      case 'marketId': return this.wiring.controllerMarketId
      case 'guardianSignals': return this.wiring.controllerSignals
      case 'supplyCap': return s.supplyCap
      case 'isFrozen': return s.frozen
      case 'isPaused': return this.paused()
      case 'getResumeSinceTimestamp': return s.resumeSince
      case 'hasBadDebt': return this.badDebt()
      case 'maxDeposit': {
        if (this.paused()) return 0n
        if (s.supplyCap === 0n) return MAX
        const total = this.accrued().totalSupplyAssets
        return s.supplyCap > total ? s.supplyCap - total : 0n
      }
      case 'maxWithdrawableAssets': {
        if (this.paused()) return 0n
        const m = this.accrued()
        const own = down(s.positions.get(lc(args[0] as string))?.supplyShares ?? 0n, m.totalSupplyAssets + 1n, m.totalSupplyShares + VS)
        return min(own, m.totalSupplyAssets > m.totalBorrowAssets ? m.totalSupplyAssets - m.totalBorrowAssets : 0n)
      }
      case 'collateralActivationConfig': return { ...s.cfg, minActivationDelay: Number(s.cfg.minActivationDelay), maxActivationDelay: Number(s.cfg.maxActivationDelay), activatingLockDuration: Number(s.cfg.activatingLockDuration), maxGuardiansQuorumDelay: Number(s.cfg.maxGuardiansQuorumDelay), delayPerStrike: Number(s.cfg.delayPerStrike), delayPerSuspect: Number(s.cfg.delayPerSuspect) }
      case 'settlementConfig': return { sliceFloorBps: Number(s.settlement.sliceFloorBps), sliceFloorAssets: s.settlement.sliceFloorAssets, fullCutBelowCollateral: s.settlement.fullCutBelowCollateral, ltvStepBps: Number(s.settlement.ltvStepBps) }
      case 'currentInflow': return this.decayedInflow()
      case 'currentActivationDelay': return this.delayFor(min(this.decayedInflow() + (args[0] as bigint), s.cfg.maxDelayInflow))
      case 'hasInstantActivation': return s.instant.has(lc(args[0] as string))
      case 'positionOf': {
        const who = lc(args[0] as string)
        const p = s.positions.get(who) ?? { supplyShares: 0n, borrowShares: 0n, collateral: 0n }
        const a = s.activations.get(who) ?? { dust: 0n, activating: 0n, start: 0n, delay: 0n }
        const g = s.signals.get(who)
        const next = this.riskiest() === who
        return {
          active: p.collateral - a.activating - a.dust, activating: a.activating, dust: a.dust, unlockTime: this.unlockOf(who), flagCount: g?.strikes ?? 0n, banned: this.isBanned(who),
          debtAssets: this.debtOf(p), settlementLtv: 0n, isNextToSettle: next, personalSliceAssets: 0n, queueRootSliceAssets: p.borrowShares > 0n ? this.slice(who) : 0n,
        }
      }
      default: throw new Error(`fake controller: ${fn}`)
    }
  }

  private guardian(fn: string, args: readonly unknown[]): unknown {
    switch (fn) {
      case 'getQuorum': return this.s.quorum
      case 'getGuardianCount': return this.s.guardians
      case 'getQuorumFrontier': return Number(this.s.frontier)
      case 'isBanned': return this.isBanned(args[1] as string)
      case 'getOpinion': {
        const g = this.s.signals.get(lc(args[1] as string))
        return { banned: this.isBanned(args[1] as string), strikeCount: g?.strikes ?? 0n, suspectCount: g?.suspects ?? 0n, suspectExpiryTimestamp: g?.suspectExpiry ?? 86_400n, quorumFrontierTimestamp: this.s.frontier }
      }
      default: throw new Error(`fake guardian registry: ${fn}`)
    }
  }

  // The vault: shares against the supply it has put into the core.
  private vaultAssets(m = this.accrued()): bigint { return down(this.s.managedSupplyShares, m.totalSupplyAssets + 1n, m.totalSupplyShares + VS) }
  private toShares(assets: bigint, roundUp: boolean): bigint { return (roundUp ? up : down)(assets, this.s.shareSupply + 1n, this.vaultAssets() + 1n) }
  private toAssets(shares: bigint, roundUp: boolean): bigint { return (roundUp ? up : down)(shares, this.vaultAssets() + 1n, this.s.shareSupply + 1n) }
  private liquid(): bigint { return this.controller('maxWithdrawableAssets', [ADDR.vault]) as bigint }
  private sharesOf(who: string): bigint { return this.s.shares.balances.get(lc(who)) ?? 0n }
  private maxWithdraw(owner: string): bigint { return min(this.toAssets(this.sharesOf(owner), false), this.liquid()) }
  private maxRedeem(owner: string): bigint {
    const liquid = this.liquid()
    if (liquid === 0n) return 0n
    const own = this.sharesOf(owner)
    return this.toAssets(own, false) <= liquid ? own : this.toShares(liquid, false)
  }
  private burn(owner: string, shares: bigint): void {
    this.s.shares.balances.set(lc(owner), this.sharesOf(owner) - shares)
    this.s.shareSupply -= shares
  }
  /** Pulls `assets` out of the core to `receiver` and burns `shares` of `owner`. */
  private vaultWithdraw(owner: string, receiver: string, assets: bigint, shares: bigint): void {
    this.accrue()
    const m = this.s.market
    this.hook()
    const coreShares = up(assets, m.totalSupplyShares + VS, m.totalSupplyAssets + 1n)
    this.position(ADDR.vault).supplyShares -= coreShares
    m.totalSupplyShares -= coreShares
    m.totalSupplyAssets -= assets
    requireThat(m.totalBorrowAssets <= m.totalSupplyAssets, 'insufficient liquidity')
    this.s.managedSupplyShares -= coreShares
    this.burn(owner, shares)
    this.move(this.s.weth, ADDR.core, receiver, assets)
  }

  private vault(fn: string, args: readonly unknown[], ctx: Ctx): unknown {
    const s = this.s
    switch (fn) {
      case 'LIDO_LEND': return this.wiring.vaultCore
      case 'marketId': return this.wiring.vaultMarketId
      case 'controller': return this.wiring.vaultController
      case 'asset': return this.wiring.vaultAsset
      case 'totalAssets': return this.vaultAssets()
      case 'totalSupply': return s.shareSupply
      case 'balanceOf': return this.sharesOf(args[0] as string)
      case 'allowance': return 0n
      case 'convertToAssets': return this.toAssets(args[0] as bigint, false)
      case 'maxDeposit': return this.controller('maxDeposit', [])
      case 'maxWithdraw': return this.maxWithdraw(args[0] as string)
      case 'maxRedeem': return this.maxRedeem(args[0] as string)
      case 'previewDeposit': return this.toShares(args[0] as bigint, false)
      case 'previewWithdraw': return this.toShares(args[0] as bigint, true)
      case 'previewRedeem': return this.toAssets(args[0] as bigint, false)
      case 'deposit': {
        const [assets, receiver] = args as [bigint, Address]
        const cap = this.controller('maxDeposit', []) as bigint
        if (assets > cap) revert('ERC4626ExceededMaxDeposit', [receiver, assets, cap])
        const shares = this.toShares(assets, false)
        if (assets !== 0n && shares === 0n) revert('ZeroSharesMinted', [assets])
        if (!this.pull(s.weth, ctx.from, ADDR.vault, ADDR.vault, assets)) revert('SafeERC20FailedOperation', [ADDR.weth])
        s.shares.balances.set(lc(receiver), this.sharesOf(receiver) + shares)
        s.shareSupply += shares
        // The vault supplies to the core, whose hook holds the pause and the cap.
        this.accrue()
        const m = s.market
        this.hook()
        if (s.supplyCap !== 0n && m.totalSupplyAssets + assets > s.supplyCap) revert('SupplyCapExceeded', [s.supplyCap, m.totalSupplyAssets + assets])
        const coreShares = down(assets, m.totalSupplyShares + VS, m.totalSupplyAssets + 1n)
        this.position(ADDR.vault).supplyShares += coreShares
        m.totalSupplyShares += coreShares
        m.totalSupplyAssets += assets
        s.managedSupplyShares += coreShares
        this.move(s.weth, ADDR.vault, ADDR.core, assets)
        return shares
      }
      case 'withdraw': {
        const [assets, receiver, owner] = args as [bigint, Address, Address]
        const most = this.maxWithdraw(owner)
        if (assets > most) revert('ERC4626ExceededMaxWithdraw', [owner, assets, most])
        if (lc(ctx.from) !== lc(owner)) revert('ERC20InsufficientAllowance', [ctx.from, 0n, assets])
        const shares = this.toShares(assets, true)
        this.vaultWithdraw(owner, receiver, assets, shares)
        return shares
      }
      case 'redeem': {
        const [shares, receiver, owner] = args as [bigint, Address, Address]
        const most = this.maxRedeem(owner)
        if (shares > most) revert('ERC4626ExceededMaxRedeem', [owner, shares, most])
        if (lc(ctx.from) !== lc(owner)) revert('ERC20InsufficientAllowance', [ctx.from, 0n, shares])
        const assets = this.toAssets(shares, false)
        this.vaultWithdraw(owner, receiver, assets, shares)
        return assets
      }
      case 'fallbackExit': {
        const [asked, receiver, owner, maxIterations] = args as [bigint, Address, Address, bigint]
        if (this.fallbackExitRevert) revert(this.fallbackExitRevert)
        if (this.fallbackExitAnswer) return this.fallbackExitAnswer
        if (asked === 0n) revert('ZeroShares')
        if (asked > this.sharesOf(owner)) revert('ExceededBalance', [owner, asked, this.sharesOf(owner)])
        if (lc(ctx.from) !== lc(owner)) revert('ERC20InsufficientAllowance', [ctx.from, 0n, asked])
        this.hook()
        let burned = 0n, loanAssets = 0n, seized = 0n, canceled = 0n
        const liquid = this.liquid()
        if (liquid !== 0n) {
          const worth = this.toAssets(asked, false)
          if (worth <= liquid) { burned = asked; loanAssets = worth } else { burned = this.toShares(liquid, true); loanAssets = liquid }
          this.vaultWithdraw(owner, receiver, loanAssets, burned)
        }
        const rest = asked - burned
        if (rest !== 0n) {
          this.accrue()
          const m = s.market
          const budget = down(this.toAssets(rest, false), m.totalSupplyShares + VS, m.totalSupplyAssets + 1n)
          if (budget === 0n) revert('ZeroMorphoSupplyShares')
          let left = budget
          const steps = maxIterations === 0n ? 50n : maxIterations
          for (let i = 0n; i < steps && left !== 0n; i++) {
            const who = this.riskiest()
            if (!who) break
            if (this.badDebt()) revert('SettlementBadDebt')
            const p = s.positions.get(who)!
            // The cut, in loan assets: the policy's slice, shrunk to what the supply budget left funds.
            let cut = min(this.slice(who), down(left, m.totalSupplyAssets + 1n, m.totalSupplyShares + VS))
            let borrowShares = min(p.borrowShares, down(cut, m.totalBorrowShares + VS, m.totalBorrowAssets + 1n))
            cut = up(borrowShares, m.totalBorrowAssets + 1n, m.totalBorrowShares + VS)
            let supplyShares = up(cut, m.totalSupplyShares + VS, m.totalSupplyAssets + 1n)
            while (supplyShares > left && borrowShares > 0n) {
              borrowShares -= min(borrowShares, VS)
              cut = up(borrowShares, m.totalBorrowAssets + 1n, m.totalBorrowShares + VS)
              supplyShares = up(cut, m.totalSupplyShares + VS, m.totalSupplyAssets + 1n)
            }
            const take = down(down(borrowShares, m.totalBorrowAssets + 1n, m.totalBorrowShares + VS), E36, this.truePrice())
            if (borrowShares === 0n || take === 0n) break
            if (take > p.collateral) revert('Error', ['settlement exceeds collateral'])
            // Seize active collateral first, then dust, then activating.
            const a = this.activation(who as Address)
            const active = p.collateral - a.dust - a.activating
            let uncovered = take > active ? take - active : 0n
            const fromDust = min(a.dust, uncovered); a.dust -= fromDust; uncovered -= fromDust
            a.activating -= min(a.activating, uncovered)
            if (a.activating === 0n) { a.start = 0n; a.delay = 0n }
            p.collateral -= take
            p.borrowShares -= borrowShares
            m.totalBorrowShares -= borrowShares
            m.totalBorrowAssets = m.totalBorrowAssets > cut ? m.totalBorrowAssets - cut : 0n
            this.position(ADDR.vault).supplyShares -= supplyShares
            m.totalSupplyShares -= supplyShares
            m.totalSupplyAssets -= cut
            this.move(s.wsteth, ADDR.core, receiver, take)
            seized += take; canceled += cut; left -= supplyShares
          }
          const settled = budget - left
          s.managedSupplyShares -= settled
          const settledShares = left === 0n ? rest : up(rest, settled, budget)
          if (settledShares !== 0n) this.burn(owner, settledShares)
          burned += settledShares
        }
        if (burned === 0n) revert('NothingSettled')
        return [burned, loanAssets, seized, canceled]
      }
      default: throw new Error(`fake vault: ${fn}`)
    }
  }

  // ── JSON-RPC ───────────────────────────────────────────────────────────────────────────────

  private dispatch(to: Address, data: Hex, ctx: Ctx): { out: Hex; fn: string; args: readonly unknown[] } {
    const c = this.contracts.get(lc(to))
    if (!c) throw new Revert('0x')
    const { functionName, args = [] } = decodeFunctionData({ abi: c.abi, data })
    if (this.failOn.has(`fn:${functionName}`)) throw Object.assign(new Error('fetch failed: upstream timeout'), { code: -32603 })
    if (this.revertOn.has(`${lc(to)}:${functionName}`)) throw new Revert('0x')
    const result = c.handler(functionName, args, ctx)
    return { out: encodeFunctionResult({ abi: c.abi, functionName, result: result as never }), fn: functionName, args }
  }

  private call(tx: { to: Address; data?: Hex; input?: Hex; from?: Address }): Hex {
    const data = (tx.data ?? tx.input)!
    const ctx: Ctx = { from: getAddress(tx.from ?? '0x0000000000000000000000000000000000000000') }
    if (lc(tx.to) === lc(MULTICALL3)) {
      const { functionName, args } = decodeFunctionData({ abi: MULTICALL_ABI, data })
      if (functionName === 'getBlockNumber') return encodeFunctionResult({ abi: MULTICALL_ABI, functionName, result: this.s.number })
      if (functionName === 'getCurrentBlockTimestamp') return encodeFunctionResult({ abi: MULTICALL_ABI, functionName, result: this.s.timestamp })
      const calls = args![0] as ReadonlyArray<{ target: Address; allowFailure: boolean; callData: Hex }>
      const out = calls.map((c) => {
        try {
          return { success: true, returnData: this.call({ to: c.target, data: c.callData, from: MULTICALL3 }) }
        } catch (e) {
          if (e instanceof Revert && c.allowFailure) return { success: false, returnData: e.data }
          throw e
        }
      })
      return encodeFunctionResult({ abi: MULTICALL_ABI, functionName: 'aggregate3', result: out })
    }
    return this.dispatch(tx.to, data, ctx).out
  }

  /** The storage words a test deployment's module reads: implementation slots and activation records. */
  private storage(address: Address, slot: Hex): Hex {
    const word = (v: bigint): Hex => toHex(v, { size: 32 })
    if (lc(slot) === EIP1967_IMPLEMENTATION_SLOT) return word(hexToBigInt(this.implementations.get(lc(address)) ?? '0x0'))
    if (lc(address) === lc(ADDR.controller)) {
      for (const [who, a] of this.s.activations) {
        const base = hexToBigInt(keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [who as Address, hexToBigInt(ACTIVATION_SLOT)])))
        if (hexToBigInt(slot) === base) return word(((a.activating << 128n) | a.dust) + this.amountsSlotShift)
        if (hexToBigInt(slot) === base + 1n) return word(((a.delay << 40n) | a.start) + this.timerSlotShift)
      }
    }
    return word(0n)
  }

  readonly provider: EIP1193Provider = {
    request: (async ({ method, params }: { method: string; params?: unknown }) => {
      this.requests.push({ method, params })
      if (this.failOn.has(method)) throw Object.assign(new Error('fetch failed: upstream timeout'), { code: -32603 })
      switch (method) {
        case 'eth_chainId': return `0x${this.chainId.toString(16)}`
        case 'eth_blockNumber': return `0x${this.s.number.toString(16)}`
        case 'eth_getCode': return this.codes.get(lc((params as [Address])[0])) ?? '0x'
        case 'eth_getStorageAt': { const [address, slot] = params as [Address, Hex]; return this.storage(address, slot) }
        case 'eth_call': {
          const [tx] = params as [{ to: Address; data?: Hex; input?: Hex; from?: Address }]
          const saved = this.s
          this.s = structuredClone(saved)
          try {
            return this.call(tx)
          } catch (e) {
            if (e instanceof Revert) throw Object.assign(new Error('execution reverted'), { code: 3, data: e.data })
            throw e
          } finally {
            this.s = saved
          }
        }
        case 'eth_simulateV1': {
          if (this.simulateUnsupported) throw Object.assign(new Error('the method eth_simulateV1 does not exist/is not available'), { code: -32601 })
          const [{ blockStateCalls }] = params as [{ blockStateCalls: Array<{ calls: Array<{ from: Address; to: Address; input: Hex }> }> }]
          const saved = this.s
          this.s = structuredClone(saved)
          try {
            return blockStateCalls.map((b) => ({
              calls: b.calls.map((c) => {
                const before = structuredClone(this.s)
                try {
                  return { status: '0x1', returnData: this.call(c), gasUsed: '0x5208' }
                } catch (e) {
                  if (!(e instanceof Revert)) throw e
                  this.s = before
                  return { status: '0x0', returnData: e.data, gasUsed: '0x5208', error: { code: 3, message: 'execution reverted', data: e.data } }
                }
              }),
            }))
          } finally {
            this.s = saved
          }
        }
        default: throw new Error(`fake chain: unsupported method ${method}`)
      }
    }) as EIP1193Provider['request'],
    on: () => undefined as never,
    removeListener: () => undefined as never,
  } as unknown as EIP1193Provider
}
