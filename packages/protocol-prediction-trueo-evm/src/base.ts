// Plumbing of the Trueo module: the viem client over the account's or the config's provider, the
// chain check, batched reads through Multicall3, sends that wait on the account's receipts,
// `eth_call` proofs with reverts decoded, exact ERC-20 approvals.
import { NetworkError, PredictionProtocol, type ActivityItem, type ChainTx, type DescribeActivityContext, type IWalletAccount, type IWalletAccountReadOnly } from '@anywalletkit/core'
import {
  createPublicClient, custom, decodeFunctionResult, encodeFunctionData, fallback, getAddress, http, multicall3Abi,
  type Abi, type Address, type EIP1193Provider, type Hex, type PublicClient, type Transport,
} from 'viem'
import { ERC20_ABI } from './abi.js'
import { describeTrueoActivity } from './activity.js'
import { TrueoError, TrueoRefusalError, toTrueoError } from './errors.js'
import { MULTICALL3, TRUEO_CHAIN_ID } from './pins.js'

/** An RPC endpoint: a URL, or an EIP-1193 provider. */
export type EvmProvider = string | EIP1193Provider

/** Options of {@link TrueoPredictionProtocolEvm}. All are optional. */
export interface TrueoConfig {
  /** RPC url(s) / EIP-1193 provider(s) on Base to read through. Defaults to the account's own. */
  provider?: EvmProvider | EvmProvider[]
  /**
   * Slippage of a trade that names none, in basis points (default 50 = 0.5 %, the default of the
   * SDK's swap providers). An integer from 1 to 4999.
   */
  defaultSlippageBps?: number
  /**
   * Refuse a trade when the hook's fee plus the pool's fee is above this many basis points
   * (default 200 = 2 %). The hook's fee has no cap in its contract and one key can change it; on
   * 2026-12-08 the total was 0.80 % on the active hook and 1.00 % on the three older pools.
   */
  maxFeeBps?: number
  /**
   * Seconds a trade stays valid after it is built: the router's deadline, the Permit2 signature's
   * deadline and the allowance's expiry (default 600, what trueo.com's own trades use; 60 to 3600).
   * A trade's deadline never passes the market's end of trading.
   */
  deadlineSeconds?: number
  /** How long an approval may take to mine before the main transaction (default 180 000 ms). */
  waitTimeoutMs?: number
}

/** A transaction the module builds: always to a pinned or verified contract on Base, never with value. */
export interface Tx { to: Address; data: Hex; value: bigint; chainId: number; gasLimit?: bigint }

/** One read for {@link TrueoBase.aggregate}. */
export interface Read { address: Address; abi: readonly unknown[]; functionName: string; args?: readonly unknown[] }

/**
 * Gas used for a fee quote when the real estimate cannot run yet: an allowance is still pending,
 * or the trade's Permit2 signature does not exist (a quote signs nothing). `trade` is above the
 * 299k a buy with a permit used in simulation on 2026-12-08.
 */
export const FALLBACK_GAS = Object.freeze({ approve: 60_000n, permit2Approve: 70_000n, trade: 400_000n, market: 260_000n, vault: 450_000n } as const)

/** Reads per Multicall3 call. */
const READS_PER_CALL = 250

/** A positive amount in base units, or a throw naming the option. */
export function toAmount(amount: unknown, name = 'amount'): bigint {
  if (typeof amount !== 'bigint' && !(typeof amount === 'number' && Number.isSafeInteger(amount))) {
    throw new TrueoError(`'${name}' must be a bigint or a safe integer, in base units.`)
  }
  const value = BigInt(amount)
  if (value <= 0n) throw new TrueoError(`'${name}' should be greater than zero.`)
  return value
}

const toTransport = (p: EvmProvider): Transport => (typeof p === 'string' ? http(p) : custom(p))

/** Shared plumbing; `TrueoPredictionProtocolEvm` is the class to use. */
export abstract class TrueoBase extends PredictionProtocol<TrueoConfig> {
  /** Base. */
  readonly chainId = TRUEO_CHAIN_ID
  private readonly _client: PublicClient | undefined
  private readonly _waitTimeout: number
  private _onBase: Promise<void> | null = null
  /** Markets this instance has checked on chain (lower-case): `describeActivity` accepts them by address. */
  protected readonly _verifiedMarkets = new Set<string>()

  constructor(account: IWalletAccountReadOnly | IWalletAccount, config: TrueoConfig = {}) {
    super(account, config ?? {})
    this._waitTimeout = this._config.waitTimeoutMs ?? 180_000
    const raw = this._config.provider ?? (account as unknown as { _config?: { provider?: EvmProvider | EvmProvider[] } })?._config?.provider
    if (raw !== undefined) {
      const list = Array.isArray(raw) ? raw : [raw]
      if (list.length > 0) this._client = createPublicClient({ transport: list.length === 1 ? toTransport(list[0]!) : fallback(list.map(toTransport)), ccipRead: false })
    }
  }

  /** Recognize Trueo transactions offline (see `activity.ts`). */
  override describeActivity(tx: ChainTx, ctx: DescribeActivityContext): ActivityItem | null {
    return describeTrueoActivity(tx, ctx, { markets: this._verifiedMarkets })
  }

  protected get client(): PublicClient {
    if (!this._client) throw new NetworkError('The protocol must be initialized with a provider (or an account configured with one).')
    return this._client
  }

  /**
   * The account and the read RPC are both on Base (checked once; a failure is retried on the next
   * call). An account on another EVM chain, or an RPC that answers another chain id, refuses with
   * `WrongChain` before anything else is read.
   */
  protected onBase(): Promise<void> {
    if (!this._onBase) {
      this._onBase = (async () => {
        const named = /^eip155:(\d+)$/.exec(String(this._account?.chain ?? ''))
        if (named && named[1] !== String(TRUEO_CHAIN_ID)) {
          throw new TrueoRefusalError('WrongChain', `Trueo is on Base (eip155:${TRUEO_CHAIN_ID}); the account is on eip155:${named[1]}.`, { expected: `eip155:${TRUEO_CHAIN_ID}`, observed: `eip155:${named[1]}` })
        }
        const rpcChain = await this.client.getChainId()
        if (rpcChain !== TRUEO_CHAIN_ID) {
          throw new TrueoRefusalError('WrongChain', `Trueo is on Base (eip155:${TRUEO_CHAIN_ID}); the read RPC is on eip155:${rpcChain}.`, { expected: `eip155:${TRUEO_CHAIN_ID}`, observed: `eip155:${rpcChain}` })
        }
      })().catch((e) => { this._onBase = null; throw e })
    }
    return this._onBase
  }

  protected async read<T>(address: Address, abi: readonly unknown[], functionName: string, args: readonly unknown[] = []): Promise<T> {
    return this.client.readContract({ address, abi: abi as Abi, functionName, args } as never) as Promise<T>
  }

  /**
   * Many reads in few `eth_call`s through Multicall3 (`aggregate3`, every call allowed to fail).
   * An entry is `undefined` when that one call reverted or returned nothing decodable; a request
   * the node did not answer throws, so a transport failure is never read as "reverted".
   */
  protected async aggregate(reads: readonly Read[]): Promise<unknown[]> {
    const out: unknown[] = []
    for (let i = 0; i < reads.length; i += READS_PER_CALL) {
      const part = reads.slice(i, i + READS_PER_CALL)
      const calls = part.map((r) => ({ target: r.address, allowFailure: true, callData: encodeFunctionData({ abi: r.abi as Abi, functionName: r.functionName, args: r.args ?? [] } as never) }))
      const results = await this.client.readContract({ address: MULTICALL3, abi: multicall3Abi, functionName: 'aggregate3', args: [calls] }) as ReadonlyArray<{ success: boolean; returnData: Hex }>
      if (results.length !== part.length) throw new NetworkError(`Multicall3 answered ${results.length} results for ${part.length} calls.`)
      results.forEach((res, k) => {
        const r = part[k]!
        if (!res.success || res.returnData === '0x') { out.push(undefined); return }
        try {
          out.push(decodeFunctionResult({ abi: r.abi as Abi, functionName: r.functionName, data: res.returnData } as never))
        } catch {
          out.push(undefined)
        }
      })
    }
    return out
  }

  protected encode(abi: readonly unknown[], functionName: string, args: readonly unknown[]): Hex {
    return encodeFunctionData({ abi: abi as Abi, functionName, args } as never)
  }

  protected tx(to: Address, data: Hex, gasLimit?: bigint): Tx {
    return gasLimit === undefined ? { to, data, value: 0n, chainId: TRUEO_CHAIN_ID } : { to, data, value: 0n, chainId: TRUEO_CHAIN_ID, gasLimit }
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
    if (!result?.hash) throw new TrueoError('The account returned no transaction hash.')
    return { hash: result.hash, fee: BigInt(result.fee ?? 0) }
  }

  /**
   * Waits for `hash` to be mined with success. A receipt read that fails says nothing about the
   * transaction, which is already sent: it is asked again until the timeout, so one refused
   * request (a public RPC answering 403 or 429) does not strand an approval without its trade.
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
        if (receipt.status !== 1) throw new TrueoError(`Transaction ${hash} reverted.`)
        return
      }
      if (Date.now() > deadline) {
        const why = lastError === undefined ? '' : ` The last receipt read failed: ${String((lastError as Error)?.message ?? lastError).split('\n')[0]!.slice(0, 160)}`
        throw new NetworkError(`Transaction ${hash} was not mined within ${this._waitTimeout} ms.${why}`)
      }
      await new Promise((r) => setTimeout(r, 2000))
    }
  }

  /** `eth_call` from the account; a revert becomes a readable `TrueoError`, anything else propagates. */
  protected async prove(tx: Tx, action: string): Promise<void> {
    try {
      await this.client.call({ account: await this.me(), to: tx.to, data: tx.data, value: tx.value })
    } catch (e) {
      toTrueoError(e, action)
    }
  }

  protected async quoteFee(txs: readonly Tx[]): Promise<bigint> {
    let fee = 0n
    for (const tx of txs) fee += BigInt((await this._account.quoteSendTransaction(tx)).fee ?? 0)
    return fee
  }

  /**
   * The exact-amount ERC-20 approval `spender` still needs, or nothing. No `approve(0)` reset: the
   * tokens this module approves (USDC, TYD, the YES / NO tokens) accept a change of a non-zero
   * allowance.
   */
  protected async approvalFor(token: Address, spender: Address, amount: bigint): Promise<Tx[]> {
    if (amount === 0n) return []
    const allowance = await this.read<bigint>(token, ERC20_ABI, 'allowance', [await this.me(), spender])
    if (allowance >= amount) return []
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

  /** Approvals (each awaited to a receipt), then the main transaction, proven with `eth_call` first. */
  protected async execute(plan: { approvals: readonly Tx[]; tx: Tx }, action: string): Promise<{ hash: string; fee: bigint; approveHashes: string[] }> {
    const approved = await this.sendAll(plan.approvals)
    await this.prove(plan.tx, action)
    const sent = await this.send(plan.tx)
    return { hash: sent.hash, fee: approved.fee + sent.fee, approveHashes: approved.hashes }
  }
}
