// Plumbing of the Lido Lend module: the market preset, the viem client over the account's or the
// config's provider, the chain check, the comparison of the chain with the pins, batched reads
// through Multicall3, sends that wait on the account's receipts, `eth_call` and `eth_simulateV1`
// proofs with reverts decoded, exact ERC-20 approvals.
import { LendingProtocol, NetworkError, type ActivityItem, type ChainTx, type DescribeActivityContext, type IWalletAccount, type IWalletAccountReadOnly } from '@anywalletkit/core'
import {
  createPublicClient, custom, decodeFunctionResult, encodeFunctionData, fallback, getAddress, http, keccak256, multicall3Abi,
  type Abi, type Address, type EIP1193Provider, type Hex, type PublicClient, type Transport,
} from 'viem'
import { CONTROLLER_ABI, CORE_ABI, ERC20_ABI, IRM_ABI, MULTICALL3_BLOCK_ABI, ORACLE_ABI, VAULT_ABI, WSTETH_RATE_ABI } from './abi.js'
import { describeLidoLendActivity } from './activity.js'
import { LidoLendError, LidoLendRefusalError, describePinIssue, toLidoLendError, type LidoLendPinIssue } from './errors.js'
import { ORACLE_PRICE_SCALE, marketIdOf } from './math.js'
import {
  DEFAULT_LIDO_LEND_MARKET, EIP1967_IMPLEMENTATION_SLOT, LIDO_LEND_CHAIN_ID, LIDO_LEND_MARKETS, proxiesOf,
  type LidoLendDeployment, type LidoLendMarketKey,
} from './pins.js'

/** An RPC endpoint: a URL, or an EIP-1193 provider. */
export type EvmProvider = string | EIP1193Provider

/** Options of {@link LidoLendProtocolEvm}. All are optional. */
export interface LidoLendConfig {
  /** The market, by preset key (default `'weth-wsteth'`, the only one). Never an address. */
  market?: LidoLendMarketKey
  /** RPC url(s) / EIP-1193 provider(s) on the market's chain to read through. Defaults to the account's own. */
  provider?: EvmProvider | EvmProvider[]
  /** How long an approval may take to mine before the main transaction (default 180 000 ms). */
  waitTimeoutMs?: number
  /**
   * A test deployment (Lido's Hoodi one, a fork) instead of a preset: every address, implementation and
   * code hash is the caller's to state, and the same checks run against them. Not accepted on
   * Ethereum mainnet, where only the shipped presets are used.
   */
  deployment?: LidoLendDeployment
}

/** A transaction the module builds: always to a pinned contract, never with value. */
export interface Tx { to: Address; data: Hex; value: bigint; chainId: number; gasLimit?: bigint }

/** One read for {@link LidoLendBase.aggregate}. */
export interface Read { address: Address; abi: readonly unknown[]; functionName: string; args?: readonly unknown[] }

/** The block a batch of reads was answered at. */
export interface ReadBlock { number: bigint; timestamp: bigint }

/**
 * How a quote was checked beyond the module's own rules:
 * - `call`: the transaction ran in `eth_call` from the account.
 * - `simulated`: the pending approval and then the transaction ran in one `eth_simulateV1` block.
 * - `rules`: an approval is pending and the node did not answer `eth_simulateV1`; the transaction
 *   is proven with `eth_call` once the approval is mined, before it is sent.
 * - `unfunded`: the account does not hold the tokens, so nothing could be run.
 */
export type LidoLendProof = 'call' | 'simulated' | 'rules' | 'unfunded'

/**
 * Gas used for a fee quote when the real estimate cannot run yet because an approval is still
 * pending. Above what the same calls used on mainnet in December 2026 (vault deposit 227k to
 * 311k, collateral supply and repay under 250k).
 */
export const FALLBACK_GAS = Object.freeze({ approve: 60_000n, deposit: 350_000n, supplyCollateral: 300_000n, repay: 300_000n } as const)

/** A positive amount in base units, or a throw naming the option. */
export function toAmount(amount: unknown, name = 'amount'): bigint {
  if (typeof amount !== 'bigint' && !(typeof amount === 'number' && Number.isSafeInteger(amount))) {
    throw new LidoLendError(`'${name}' must be a bigint or a safe integer, in base units.`)
  }
  const value = BigInt(amount)
  if (value <= 0n) throw new LidoLendError(`'${name}' should be greater than zero.`)
  return value
}

const toTransport = (p: EvmProvider): Transport => (typeof p === 'string' ? http(p) : custom(p))
const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()
const hashOf = (code: Hex | undefined): Hex | 'no code' => (code && code !== '0x' ? keccak256(code) : 'no code')

/** The deployment a config selects: a shipped preset by key, or the caller's test deployment. */
export function resolveDeployment(config: LidoLendConfig): LidoLendDeployment {
  const custom = config.deployment
  if (custom !== undefined) {
    if (config.market !== undefined) throw new LidoLendRefusalError('UnknownMarket', "Give either 'market' (a preset key) or 'deployment' (a test deployment), not both.")
    if (custom.chainId === LIDO_LEND_CHAIN_ID) throw new LidoLendRefusalError('UnknownMarket', "A custom 'deployment' is not accepted on Ethereum mainnet: choose a shipped market by its key.")
    const p = custom.marketParams
    if (marketIdOf(p) !== custom.marketId.toLowerCase()) throw new LidoLendRefusalError('UnknownMarket', "The deployment's market parameters do not hash to its market id.", { expected: custom.marketId, observed: marketIdOf(p) })
    if (!same(p.loanToken, custom.loan.address) || !same(p.collateralToken, custom.collateral.address) || !same(p.oracle, custom.oracle.address) || !same(p.irm, custom.irmRouter.address)) {
      throw new LidoLendRefusalError('UnknownMarket', "The deployment's market parameters do not name its own loan token, collateral token, oracle and rate router.")
    }
    return custom
  }
  const key = config.market === undefined ? DEFAULT_LIDO_LEND_MARKET : config.market
  if (typeof key !== 'string' || !Object.hasOwn(LIDO_LEND_MARKETS, key)) {
    throw new LidoLendRefusalError('UnknownMarket', `Unknown Lido Lend market '${String(key)}'. Shipped markets: ${Object.keys(LIDO_LEND_MARKETS).join(', ')}.`, { observed: String(key) })
  }
  return LIDO_LEND_MARKETS[key]
}

/** Shared plumbing; `LidoLendProtocolEvm` is the class to use. */
export abstract class LidoLendBase extends LendingProtocol<LidoLendConfig> {
  /** The market's contracts and tokens. */
  readonly deployment: LidoLendDeployment
  /** EVM chain id of the market. */
  readonly chainId: number
  private readonly _client: PublicClient | undefined
  private readonly _waitTimeout: number
  private _onChain: Promise<void> | null = null
  private _codeIssues: Promise<LidoLendPinIssue[]> | null = null

  constructor(account: IWalletAccountReadOnly | IWalletAccount, config: LidoLendConfig = {}) {
    super(account, config ?? {})
    this.deployment = resolveDeployment(this._config)
    this.chainId = this.deployment.chainId
    this._waitTimeout = this._config.waitTimeoutMs ?? 180_000
    const raw = this._config.provider ?? (account as unknown as { _config?: { provider?: EvmProvider | EvmProvider[] } })?._config?.provider
    if (raw !== undefined) {
      const list = Array.isArray(raw) ? raw : [raw]
      if (list.length > 0) this._client = createPublicClient({ transport: list.length === 1 ? toTransport(list[0]!) : fallback(list.map(toTransport)), ccipRead: false })
    }
  }

  /** Recognize Lido Lend transactions offline (see `activity.ts`): the shipped markets and this instance's deployment. */
  override describeActivity(tx: ChainTx, ctx: DescribeActivityContext): ActivityItem | null {
    return describeLidoLendActivity(tx, ctx, [this.deployment])
  }

  protected get client(): PublicClient {
    if (!this._client) throw new NetworkError('The protocol must be initialized with a provider (or an account configured with one).')
    return this._client
  }

  /**
   * The account and the read RPC are both on the market's chain (checked once; a failure is
   * retried on the next call). An account on another EVM chain, or an RPC that answers another
   * chain id, refuses with `WrongChain` before anything else is read.
   */
  protected onChain(): Promise<void> {
    if (!this._onChain) {
      this._onChain = (async () => {
        const d = this.deployment
        const named = /^eip155:(\d+)$/.exec(String(this._account?.chain ?? ''))
        if (named && named[1] !== String(d.chainId)) {
          throw new LidoLendRefusalError('WrongChain', `This Lido Lend market is on ${d.chainName} (eip155:${d.chainId}); the account is on eip155:${named[1]}.`, { expected: `eip155:${d.chainId}`, observed: `eip155:${named[1]}` })
        }
        const rpcChain = await this.client.getChainId()
        if (rpcChain !== d.chainId) {
          throw new LidoLendRefusalError('WrongChain', `This Lido Lend market is on ${d.chainName} (eip155:${d.chainId}); the read RPC is on eip155:${rpcChain}.`, { expected: `eip155:${d.chainId}`, observed: `eip155:${rpcChain}` })
        }
      })().catch((e) => { this._onChain = null; throw e })
    }
    return this._onChain
  }

  /**
   * Many reads in one `eth_call` through Multicall3 (`aggregate3`, every call allowed to fail),
   * with the block they were answered at. An entry is `undefined` when that one call reverted or
   * returned nothing decodable; a request the node did not answer throws, so a transport failure
   * is never read as "reverted".
   */
  protected async aggregate(reads: readonly Read[]): Promise<{ results: unknown[]; block: ReadBlock }> {
    const m = this.deployment.multicall3
    const all: Read[] = [...reads, { address: m, abi: MULTICALL3_BLOCK_ABI, functionName: 'getBlockNumber' }, { address: m, abi: MULTICALL3_BLOCK_ABI, functionName: 'getCurrentBlockTimestamp' }]
    const calls = all.map((r) => ({ target: r.address, allowFailure: true, callData: encodeFunctionData({ abi: r.abi as Abi, functionName: r.functionName, args: r.args ?? [] } as never) }))
    const answers = await this.client.readContract({ address: m, abi: multicall3Abi, functionName: 'aggregate3', args: [calls] }) as ReadonlyArray<{ success: boolean; returnData: Hex }>
    if (answers.length !== all.length) throw new NetworkError(`Multicall3 answered ${answers.length} results for ${all.length} calls.`)
    const out = answers.map((res, k) => {
      const r = all[k]!
      if (!res.success || res.returnData === '0x') return undefined
      try {
        return decodeFunctionResult({ abi: r.abi as Abi, functionName: r.functionName, data: res.returnData } as never) as unknown
      } catch {
        return undefined
      }
    })
    const timestamp = out.pop(), number = out.pop()
    if (typeof timestamp !== 'bigint' || typeof number !== 'bigint') throw new NetworkError('Multicall3 did not answer the block number and timestamp.')
    return { results: out, block: { number, timestamp } }
  }

  /**
   * Every difference between the chain and the pins, empty when there is none.
   * - Code (checked once per instance, since deployed code at an address does not change): each
   *   proxy's runtime code hash, each pinned implementation's code hash, the rate model's code hash.
   * - Before every write and read: each proxy's EIP-1967 implementation slot; the market's
   *   parameters, controller and settlement flag on the core; the vault's core, market id,
   *   controller and asset; the controller's core, market id and guardian registry; the rate
   *   router's core and the model it names; the oracle's token, and its price against the rate
   *   read from the collateral token.
   * A read the node does not answer throws; it is never counted as a match.
   */
  async checkPins(): Promise<LidoLendPinIssue[]> {
    await this.onChain()
    const [code, live] = await Promise.all([this.codeIssues(), this.liveIssues()])
    return [...code, ...live]
  }

  private codeIssues(): Promise<LidoLendPinIssue[]> {
    if (!this._codeIssues) {
      this._codeIssues = (async () => {
        const d = this.deployment
        const issues: LidoLendPinIssue[] = []
        const codeAt = (address: Address) => this.client.getCode({ address })
        const proxies = proxiesOf(d)
        const [proxyCodes, implCodes, modelCode] = await Promise.all([
          Promise.all(proxies.map(([, p]) => codeAt(p.address))),
          Promise.all(proxies.map(([, p]) => codeAt(p.implementation))),
          codeAt(d.rateModel.address),
        ])
        proxies.forEach(([role, p], i) => {
          const proxyHash = hashOf(proxyCodes[i])
          if (proxyHash !== p.proxyCodehash.toLowerCase()) issues.push({ check: 'proxy-code', contract: `${role} ${p.address}`, what: 'the code hash', expected: p.proxyCodehash, observed: proxyHash })
          const implHash = hashOf(implCodes[i])
          if (implHash !== p.implementationCodehash.toLowerCase()) issues.push({ check: 'implementation-code', contract: `${role} implementation ${p.implementation}`, what: 'the code hash', expected: p.implementationCodehash, observed: implHash })
        })
        const modelHash = hashOf(modelCode)
        if (modelHash !== d.rateModel.codehash.toLowerCase()) issues.push({ check: 'rate-model-code', contract: `rate model ${d.rateModel.address}`, what: 'the code hash', expected: d.rateModel.codehash, observed: modelHash })
        return issues
      })().catch((e) => { this._codeIssues = null; throw e })
    }
    return this._codeIssues
  }

  private async liveIssues(): Promise<LidoLendPinIssue[]> {
    const d = this.deployment
    const issues: LidoLendPinIssue[] = []
    const proxies = proxiesOf(d)
    const slots = await Promise.all(proxies.map(([, p]) => this.client.getStorageAt({ address: p.address, slot: EIP1967_IMPLEMENTATION_SLOT })))
    proxies.forEach(([role, p], i) => {
      const word = slots[i]
      if (typeof word !== 'string' || word.length < 42) throw new NetworkError(`The node did not answer the implementation slot of ${p.address}.`)
      const observed = getAddress(`0x${word.slice(-40)}`)
      if (!same(observed, p.implementation)) issues.push({ check: 'implementation', contract: `${role} ${p.address}`, what: 'the implementation', expected: p.implementation, observed })
    })

    const id = d.marketId
    const reads: Read[] = [
      { address: d.core.address, abi: CORE_ABI, functionName: 'idToMarketParams', args: [id] },
      { address: d.core.address, abi: CORE_ABI, functionName: 'marketController', args: [id] },
      { address: d.core.address, abi: CORE_ABI, functionName: 'isSettlementEnabled', args: [id] },
      { address: d.vault.address, abi: VAULT_ABI, functionName: 'LIDO_LEND' },
      { address: d.vault.address, abi: VAULT_ABI, functionName: 'marketId' },
      { address: d.vault.address, abi: VAULT_ABI, functionName: 'controller' },
      { address: d.vault.address, abi: VAULT_ABI, functionName: 'asset' },
      { address: d.controller.address, abi: CONTROLLER_ABI, functionName: 'LIDO_LEND' },
      { address: d.controller.address, abi: CONTROLLER_ABI, functionName: 'marketId' },
      { address: d.controller.address, abi: CONTROLLER_ABI, functionName: 'guardianSignals' },
      { address: d.irmRouter.address, abi: IRM_ABI, functionName: 'MORPHO' },
      { address: d.irmRouter.address, abi: IRM_ABI, functionName: 'marketIrm', args: [id] },
      { address: d.oracle.address, abi: ORACLE_ABI, functionName: 'WSTETH' },
      { address: d.oracle.address, abi: ORACLE_ABI, functionName: 'price' },
      { address: d.collateral.address, abi: WSTETH_RATE_ABI, functionName: 'getStETHByWstETH', args: [ORACLE_PRICE_SCALE] },
    ]
    const { results: r } = await this.aggregate(reads)
    const text = (v: unknown): string => (v === undefined ? 'no answer' : Array.isArray(v) ? v.map(String).join(', ') : String(v))
    const expect = (check: LidoLendPinIssue['check'], contract: string, what: string, expected: string, observed: unknown): void => {
      if (typeof observed !== 'string' || !same(observed, expected)) issues.push({ check, contract, what, expected, observed: text(observed) })
    }
    const params = r[0] as readonly [Address, Address, Address, Address, bigint] | undefined
    const p = d.marketParams
    if (!params || !same(params[0], p.loanToken) || !same(params[1], p.collateralToken) || !same(params[2], p.oracle) || !same(params[3], p.irm) || params[4] !== p.lltv) {
      issues.push({ check: 'market-params', contract: `core ${d.core.address}`, what: `idToMarketParams(${id})`, expected: [p.loanToken, p.collateralToken, p.oracle, p.irm, p.lltv].join(', '), observed: text(params) })
    }
    expect('market-controller', `core ${d.core.address}`, 'marketController(id)', d.controller.address, r[1])
    if (r[2] !== true) issues.push({ check: 'settlement', contract: `core ${d.core.address}`, what: 'isSettlementEnabled(id)', expected: 'true', observed: text(r[2]) })
    expect('vault-wiring', `vault ${d.vault.address}`, 'LIDO_LEND()', d.core.address, r[3])
    expect('vault-wiring', `vault ${d.vault.address}`, 'marketId()', id, r[4])
    expect('vault-wiring', `vault ${d.vault.address}`, 'controller()', d.controller.address, r[5])
    expect('vault-wiring', `vault ${d.vault.address}`, 'asset()', d.loan.address, r[6])
    expect('controller-wiring', `controller ${d.controller.address}`, 'LIDO_LEND()', d.core.address, r[7])
    expect('controller-wiring', `controller ${d.controller.address}`, 'marketId()', id, r[8])
    expect('controller-wiring', `controller ${d.controller.address}`, 'guardianSignals()', d.guardianSignals.address, r[9])
    expect('irm-wiring', `rate router ${d.irmRouter.address}`, 'MORPHO()', d.core.address, r[10])
    expect('rate-model', `rate router ${d.irmRouter.address}`, 'marketIrm(id)', d.rateModel.address, r[11])
    expect('oracle-wiring', `oracle ${d.oracle.address}`, 'WSTETH()', d.collateral.address, r[12])
    const price = r[13], rate = r[14]
    if (typeof price !== 'bigint' || typeof rate !== 'bigint' || price === 0n || price !== rate) {
      issues.push({ check: 'oracle-price', contract: `oracle ${d.oracle.address}`, what: 'price()', expected: `${text(rate)} (getStETHByWstETH(1e36) of ${d.collateral.address}), above zero`, observed: text(price) })
    }
    return issues
  }

  /** For an action that puts money in: any difference from the pins refuses it. (Like every use of `checkPins`, the chain check runs first.) */
  protected async requirePins(action: string): Promise<void> {
    const issues = await this.checkPins()
    if (issues.length === 0) return
    throw new LidoLendRefusalError('PinMismatch', `${action} is refused: the chain does not match this module's pins (${issues.map(describePinIssue).join('; ')}). The contracts may have been upgraded; the module has to be reviewed against them first. Withdrawals and repayments stay available.`, { issues, expected: issues[0]!.expected, observed: issues[0]!.observed })
  }

  /** For an action that takes money out or reduces debt: differences from the pins become warnings. */
  protected async pinWarnings(): Promise<string[]> {
    const issues = await this.checkPins()
    return issues.map((i) => `The chain does not match this module's pins: ${describePinIssue(i)}. The contracts may have been upgraded since the module was reviewed.`)
  }

  protected encode(abi: readonly unknown[], functionName: string, args: readonly unknown[]): Hex {
    return encodeFunctionData({ abi: abi as Abi, functionName, args } as never)
  }

  protected tx(to: Address, data: Hex, gasLimit?: bigint): Tx {
    return gasLimit === undefined ? { to, data, value: 0n, chainId: this.chainId } : { to, data, value: 0n, chainId: this.chainId, gasLimit }
  }

  protected async me(): Promise<Address> {
    return getAddress(await this._account.getAddress())
  }

  protected writable(method: string): IWalletAccount {
    return this.requireSigningAccount(`${method}(options)`)
  }

  protected async send(tx: Tx): Promise<{ hash: string; fee: bigint }> {
    const account = this.requireSigningAccount('send')
    const { gasLimit: _g, ...clean } = tx
    const result = await account.sendTransaction(clean)
    if (!result?.hash) throw new LidoLendError('The account returned no transaction hash.')
    return { hash: result.hash, fee: BigInt(result.fee ?? 0) }
  }

  /**
   * Waits for `hash` to be mined with success. A receipt read that fails says nothing about the
   * transaction, which is already sent: it is asked again until the timeout, so one refused
   * request (a public RPC answering 403 or 429) does not strand an approval without its action.
   */
  protected async wait(hash: string): Promise<void> {
    const deadline = Date.now() + this._waitTimeout
    let lastError: unknown
    for (;;) {
      let receipt: Awaited<ReturnType<IWalletAccountReadOnly['getTransactionReceipt']>>
      try {
        receipt = await this._account.getTransactionReceipt(hash)
      } catch (e) {
        lastError = e
      }
      if (receipt) {
        if (receipt.status !== 1) throw new LidoLendError(`Transaction ${hash} reverted.`)
        return
      }
      if (Date.now() > deadline) {
        const why = lastError === undefined ? '' : ` The last receipt read failed: ${String((lastError as Error)?.message ?? lastError).split('\n')[0]!.slice(0, 160)}`
        throw new NetworkError(`Transaction ${hash} was not mined within ${this._waitTimeout} ms.${why}`)
      }
      await new Promise((r) => setTimeout(r, 2000))
    }
  }

  /** `eth_call` from the account; returns the call's answer. A revert becomes a readable `LidoLendError`, anything else propagates. */
  protected async prove(tx: Tx, action: string): Promise<Hex> {
    try {
      const out = await this.client.call({ account: await this.me(), to: tx.to, data: tx.data, value: tx.value })
      return out.data ?? '0x'
    } catch (e) {
      toLidoLendError(e, action)
    }
  }

  /**
   * Runs the pending approvals and then the transaction, all from the account, in one
   * `eth_simulateV1` block on the latest state, so a transaction the chain would refuse is known
   * before an approval is paid for. Returns false when the node does not answer the method (the
   * module's rule checks then stand alone until the approval is mined). A revert of the
   * transaction throws the decoded error.
   */
  protected async proveAfterApprovals(approvals: readonly Tx[], tx: Tx, action: string): Promise<boolean> {
    const from = await this.me()
    const calls = [...approvals, tx].map((c) => ({ from, to: c.to, input: c.data }))
    let blocks: unknown
    try {
      blocks = await this.client.request({ method: 'eth_simulateV1', params: [{ blockStateCalls: [{ calls }], validation: false }, 'latest'] } as never)
    } catch {
      return false
    }
    const results = (blocks as Array<{ calls?: Array<{ status?: string; returnData?: Hex; error?: { message?: string; data?: Hex } }> }> | undefined)?.[0]?.calls
    if (!Array.isArray(results) || results.length !== calls.length) return false
    results.forEach((res, i) => {
      if (res.status === '0x1') return
      const what = i === results.length - 1 ? action : `The approval before ${action.charAt(0).toLowerCase()}${action.slice(1)}`
      toLidoLendError(Object.assign(new Error(`execution reverted: ${res.error?.message ?? ''}`), { data: res.error?.data ?? res.returnData ?? '0x' }), what)
    })
    return true
  }

  protected async quoteFee(txs: readonly Tx[]): Promise<bigint> {
    let fee = 0n
    for (const tx of txs) fee += BigInt((await this._account.quoteSendTransaction(tx)).fee ?? 0)
    return fee
  }

  /**
   * The exact-amount ERC-20 approval `spender` still needs given the `allowance` it has, or
   * nothing. No `approve(0)` first: WETH and wstETH accept a change of a non-zero allowance.
   */
  protected approvalFor(token: Address, spender: Address, amount: bigint, allowance: bigint): Tx[] {
    if (amount === 0n || allowance >= amount) return []
    return [this.tx(token, this.encode(ERC20_ABI, 'approve', [spender, amount]), FALLBACK_GAS.approve)]
  }

  /** Sends each transaction and waits for its receipt; returns the hashes and the fees paid. */
  protected async sendAll(txs: readonly Tx[]): Promise<{ hashes: string[]; fee: bigint }> {
    const hashes: string[] = []
    let fee = 0n
    for (const a of txs) {
      const sent = await this.send(a)
      await this.wait(sent.hash)
      hashes.push(sent.hash)
      fee += sent.fee
    }
    return { hashes, fee }
  }

  /**
   * Approvals (each awaited to a receipt), then the main transaction. With an approval pending,
   * the pair is simulated first; in every case the main transaction is proven with `eth_call`
   * from the account right before it is sent.
   */
  protected async execute(plan: { approvals: readonly Tx[]; tx: Tx }, action: string): Promise<{ hash: string; fee: bigint; approveHashes: string[] }> {
    if (plan.approvals.length > 0) await this.proveAfterApprovals(plan.approvals, plan.tx, action)
    const approved = await this.sendAll(plan.approvals)
    await this.prove(plan.tx, action)
    const sent = await this.send(plan.tx)
    return { hash: sent.hash, fee: approved.fee + sent.fee, approveHashes: approved.hashes }
  }
}
