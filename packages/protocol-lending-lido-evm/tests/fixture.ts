// A small Lido Lend world on the fake chain, and accounts that "send" into it.
import type { IWalletAccount, IWalletAccountReadOnly, Receipt, TransferResult } from '@anywalletkit/core'
import { encodeFunctionData, getAddress, type Address, type Hex } from 'viem'
import { CORE_ABI, ERC20_ABI, VAULT_ABI } from '../src/abi.js'
import { expect } from 'vitest'
import { LidoLendProtocolEvm, LidoLendRefusalError, type LidoLendConfig, type LidoLendRefusalCode } from '../src/index.js'
import { ADDR, FAKE_DEPLOYMENT, FakeLidoLend, Revert } from './fake-chain.js'

export const E18 = 10n ** 18n
export const USER = getAddress('0x00000000000000000000000000000000000a11ce')
export const LENDER = getAddress('0x0000000000000000000000000000000000001e4d')
export const WHALE = getAddress('0x000000000000000000000000000000000000b0b0')
export const OTHER = getAddress('0x0000000000000000000000000000000000000bad')
export const PARAMS = FAKE_DEPLOYMENT.marketParams

export interface FakeAccount extends IWalletAccount {
  /** Transactions the account sent, in order. */
  sent: Array<{ to: Address; data: Hex; value: bigint; chainId: number }>
  /** Every method called on the account, in order. */
  calls: string[]
  /** Receipt reads that throw before the real answer (a public RPC refusing a request). */
  failReceipts: number
  /** Receipt reads that answer "not mined yet" before the real answer. */
  pendingReceipts: number
  /** Status of every receipt (1 = success; 0 = the transaction was mined and reverted). */
  receiptStatus: 0 | 1
}

/** An account whose transactions run on the fake chain. A transaction that reverts there throws, as a wallet's own simulation would. */
export function fakeAccount(chain: FakeLidoLend, address: Address, o: { chain?: string } = {}): FakeAccount {
  const sent: FakeAccount['sent'] = []
  const calls: string[] = []
  let n = 0
  const readOnly: IWalletAccountReadOnly = {
    chain: o.chain ?? `eip155:${chain.chainId}`,
    getAddress: async () => address,
    getBalance: async () => 10n * E18,
    getTokenBalance: async () => 0n,
    quoteSendTransaction: async () => { calls.push('quoteSendTransaction'); return { fee: 21_000n } },
    quoteTransfer: async () => ({ fee: 21_000n }),
    getTransactionReceipt: async (hash): Promise<Receipt | undefined> => {
      calls.push('getTransactionReceipt')
      if (account.failReceipts > 0) { account.failReceipts--; throw new Error('HTTP 429: rate limited') }
      if (account.pendingReceipts > 0) { account.pendingReceipts--; return undefined }
      return { hash, status: account.receiptStatus } as Receipt
    },
    verify: async () => true,
  }
  const account: FakeAccount = {
    ...readOnly,
    sent, calls, failReceipts: 0, pendingReceipts: 0, receiptStatus: 1,
    needsNetwork: false,
    sign: async () => { calls.push('sign'); return '0xsig' },
    signTransaction: async () => { calls.push('signTransaction'); return '0xsigned' },
    sendTransaction: async (tx: unknown): Promise<TransferResult> => {
      calls.push('sendTransaction')
      const t = tx as { to: Address; data: Hex; value: bigint; chainId: number; gasLimit?: bigint }
      if ('gasLimit' in t) throw new Error('the module passed its fee-quote gas limit to a real send')
      try {
        chain.send(address, t.to, t.data)
      } catch (e) {
        if (e instanceof Revert) throw new Error(`the transaction would revert on chain (${e.data.slice(0, 10)})`)
        throw e
      }
      sent.push(t)
      return { hash: `0x${(++n).toString(16).padStart(64, '0')}`, fee: 21_000n }
    },
    transfer: async (): Promise<TransferResult> => { calls.push('transfer'); throw new Error('not used') },
    toReadOnlyAccount: () => readOnly,
    dispose: () => undefined,
  } as FakeAccount
  return account
}

const enc = (abi: readonly unknown[], functionName: string, args: readonly unknown[]): Hex => encodeFunctionData({ abi, functionName, args } as never)

/** Direct chain actions for arranging a test (not through the module). */
export const act = {
  approve: (chain: FakeLidoLend, from: Address, token: Address, spender: Address, amount: bigint) => chain.send(from, token, enc(ERC20_ABI, 'approve', [spender, amount])),
  deposit: (chain: FakeLidoLend, from: Address, amount: bigint) => {
    chain.mint('weth', from, amount)
    act.approve(chain, from, ADDR.weth, ADDR.vault, amount)
    chain.send(from, ADDR.vault, enc(VAULT_ABI, 'deposit', [amount, from]))
  },
  supplyCollateral: (chain: FakeLidoLend, from: Address, amount: bigint) => {
    chain.mint('wsteth', from, amount)
    act.approve(chain, from, ADDR.wsteth, ADDR.core, amount)
    chain.send(from, ADDR.core, enc(CORE_ABI, 'supplyCollateral', [PARAMS, amount, from, '0x']))
  },
  borrow: (chain: FakeLidoLend, from: Address, amount: bigint) => chain.send(from, ADDR.core, enc(CORE_ABI, 'borrow', [PARAMS, amount, 0n, from, from])),
  /** Lets every running activation timer pass with the guardians scanning past it. */
  mature: (chain: FakeLidoLend) => { chain.advance(9n * 3600n); chain.heartbeat() },
}

export interface World {
  chain: FakeLidoLend
  account: FakeAccount
  /** The module for `account` (USER) on the fake deployment. */
  lend: LidoLendProtocolEvm
  /** A module for any account, with config overrides. */
  make: (account: IWalletAccount | IWalletAccountReadOnly, config?: Partial<LidoLendConfig>) => LidoLendProtocolEvm
}

/**
 * A market with history: LENDER has 1,000 WETH in the vault, WHALE has 900 wstETH of active
 * collateral and owes 700 WETH (so 300 WETH is free), and USER holds 100 WETH and 100 wstETH in
 * the wallet with no position.
 */
export function makeWorld(): World {
  const chain = new FakeLidoLend()
  act.deposit(chain, LENDER, 1000n * E18)
  act.supplyCollateral(chain, WHALE, 900n * E18)
  act.mature(chain)
  act.borrow(chain, WHALE, 700n * E18)
  chain.mint('weth', USER, 100n * E18)
  chain.mint('wsteth', USER, 100n * E18)
  chain.sent.length = 0
  chain.requests.length = 0
  const make: World['make'] = (account, config = {}) => new LidoLendProtocolEvm(account, { deployment: FAKE_DEPLOYMENT, provider: chain.provider, waitTimeoutMs: 5000, ...config })
  const account = fakeAccount(chain, USER)
  return { chain, account, lend: make(account), make }
}

/** Every given call refuses with `code`; returns the last refusal. */
export async function refuses(runs: Array<() => Promise<unknown>>, code: LidoLendRefusalCode): Promise<LidoLendRefusalError> {
  let last: LidoLendRefusalError | undefined
  for (const run of runs) {
    const e = await run().then(() => null, (x: unknown) => x)
    expect(e, `expected ${code}, got ${e === null ? 'success' : (e as Error).message}`).toBeInstanceOf(LidoLendRefusalError)
    expect((e as LidoLendRefusalError).code).toBe(code)
    last = e as LidoLendRefusalError
  }
  return last!
}
