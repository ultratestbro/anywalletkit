// describeLidoLendActivity on the recorded mainnet transactions and on variations of them.
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { createMockAccount, parseActivityFixture, type ActivityFixtureJson } from '@anywalletkit/conformance'
import { encodeFunctionData, type Hex } from 'viem'
import { ADAPTER_ABI, BUNDLER3_ABI, CORE_ABI, ERC20_ABI, VAULT_ABI } from '../src/abi.js'
import { LIDO_LEND_WETH_WSTETH as D, LidoLendProtocolEvm, MODULE_NAME, describeLidoLendActivity } from '../src/index.js'
import { ADDR, FAKE_DEPLOYMENT } from './fake-chain.js'

const dir = fileURLToPath(new URL('../fixtures/activity/', import.meta.url))
const load = (name: string) => JSON.parse(readFileSync(`${dir}${name}.json`, 'utf8')) as ActivityFixtureJson
const names = readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).sort()
const enc = (abi: readonly unknown[], functionName: string, args: readonly unknown[]): Hex => encodeFunctionData({ abi, functionName, args } as never)
const withCall = (tx: ReturnType<typeof parseActivityFixture>['tx'], to: string, data: Hex) => ({ ...tx, to, call: { to, selector: data.slice(0, 10), data } })
const OTHER = '0x0000000000000000000000000000000000000bad'
const P = D.marketParams

describe('the recorded mainnet transactions', () => {
  const titles: Record<string, [kind: string, title: string]> = {
    'ethereum-approve-shares-adapter': ['approve', 'Approved lendWETHwstETH for Lido Lend'],
    'ethereum-approve-weth-vault': ['approve', 'Approved WETH for Lido Lend'],
    'ethereum-approve-wsteth-core': ['approve', 'Approved wstETH for Lido Lend'],
    'ethereum-bundle-borrow-eth': ['borrow', 'Borrowed ETH'],
    'ethereum-bundle-fallback-exit': ['withdraw', 'Exited to ETH and wstETH (fallback exit)'],
    'ethereum-bundle-repay-eth-withdraw-collateral': ['repay', 'Repaid ETH and withdrew wstETH collateral'],
    'ethereum-bundle-supply-collateral-steth': ['supply', 'Supplied stETH collateral'],
    'ethereum-bundle-supply-eth': ['supply', 'Supplied ETH'],
    'ethereum-bundle-withdraw-eth': ['withdraw', 'Withdrew ETH'],
    'ethereum-core-borrow-weth': ['borrow', 'Borrowed WETH'],
    'ethereum-core-set-authorization': ['approve', 'Authorized an operator on Lido Lend'],
    'ethereum-core-supply-collateral-wsteth': ['supply', 'Supplied wstETH collateral'],
    'ethereum-core-withdraw-collateral-wsteth': ['withdraw', 'Withdrew wstETH collateral'],
    'ethereum-safe-fallback-exit': ['withdraw', 'Exited with wstETH (fallback exit)'],
    'ethereum-vault-deposit-weth': ['supply', 'Supplied WETH'],
    'ethereum-vault-redeem-weth': ['withdraw', 'Withdrew WETH'],
  }
  it('every fixture on disk has an expected title here', () => expect(names).toEqual(Object.keys(titles).sort()))
  for (const name of names) {
    it(`${name} → ${titles[name]?.[1]}`, () => {
      const { tx, own } = parseActivityFixture(load(name))
      const item = describeLidoLendActivity(tx, { own })
      expect(item).toMatchObject({ kind: titles[name]![0], title: titles[name]![1], protocol: MODULE_NAME, subtitle: 'Lido Lend · Ethereum' })
    })
  }

  it('amounts come from the wallet\'s own net transfers: WETH out and shares in for a deposit', () => {
    const { tx, own } = parseActivityFixture(load('ethereum-vault-deposit-weth'))
    const item = describeLidoLendActivity(tx, { own })!
    expect(item.assetsOut).toEqual([{ token: D.loan.address.toLowerCase(), amount: 20_105_981_642_926_531_390n, symbol: 'WETH', decimals: 18 }])
    expect(item.assetsIn).toHaveLength(1)
    expect(item.assetsIn[0]).toMatchObject({ token: D.vault.address.toLowerCase(), symbol: 'lendWETHwstETH' })
    expect(item.counterparty?.toLowerCase()).toBe(D.vault.address.toLowerCase())
  })
})

describe('variations', () => {
  const borrow = parseActivityFixture(load('ethereum-core-borrow-weth'))
  const me = [...borrow.own][0]!

  it('the other core entry points, by selector and market id', () => {
    const cases: Array<[string, readonly unknown[], string, string]> = [
      ['repay', [P, 10n ** 18n, 0n, me, '0x'], 'repay', 'Repaid WETH'],
      ['supply', [P, 10n ** 18n, 0n, me, '0x'], 'supply', 'Supplied WETH'],
      ['withdraw', [P, 10n ** 18n, 0n, me, me], 'withdraw', 'Withdrew WETH'],
      ['supplyCollateral', [P, 10n ** 18n, me, '0x'], 'supply', 'Supplied wstETH collateral'],
      ['withdrawCollateral', [P, 10n ** 18n, me, me], 'withdraw', 'Withdrew wstETH collateral'],
    ]
    for (const [fn, args, kind, title] of cases) {
      const tx = { ...withCall(borrow.tx, D.core.address, enc(CORE_ABI, fn, args)), transfers: [] }
      expect(describeLidoLendActivity(tx, { own: borrow.own }), fn).toMatchObject({ kind, title })
    }
  })

  it('the same call for another market on the same core is not this market\'s', () => {
    const other = { ...P, lltv: 950_000_000_000_000_000n }
    expect(describeLidoLendActivity(withCall(borrow.tx, D.core.address, enc(CORE_ABI, 'borrow', [other, 1n, 0n, me, me])), { own: borrow.own })).toBeNull()
    // …nor is calldata that does not decode.
    expect(describeLidoLendActivity(withCall(borrow.tx, D.core.address, '0x50d8cd4b00' as Hex), { own: borrow.own })).toBeNull()
  })

  it('the vault\'s other entry points', () => {
    const { tx, own } = parseActivityFixture(load('ethereum-vault-redeem-weth'))
    expect(describeLidoLendActivity(withCall(tx, D.vault.address, enc(VAULT_ABI, 'withdraw', [1n, me, me])), { own })).toMatchObject({ kind: 'withdraw', title: 'Withdrew WETH' })
    expect(describeLidoLendActivity(withCall(tx, D.vault.address, enc(VAULT_ABI, 'fallbackExit', [1n, me, me, 0n])), { own })).toMatchObject({ kind: 'withdraw', title: 'Withdrew WETH (fallback exit)' })
    const deposit = parseActivityFixture(load('ethereum-vault-deposit-weth'))
    expect(describeLidoLendActivity(withCall(deposit.tx, D.vault.address, enc(VAULT_ABI, 'mint', [1n, me])), { own: deposit.own })).toMatchObject({ kind: 'supply', title: 'Supplied WETH' })
  })

  it('a direct fallback exit that paid both tokens is titled with both', () => {
    const { tx, own } = parseActivityFixture(load('ethereum-vault-redeem-weth'))
    const wallet = [...own][0]!
    const exit = { ...withCall(tx, D.vault.address, enc(VAULT_ABI, 'fallbackExit', [1n, wallet, wallet, 0n])), transfers: [...tx.transfers, { token: D.collateral.address.toLowerCase(), from: D.core.address.toLowerCase(), to: wallet, amount: 5n, standard: 'erc20' as const }] }
    const item = describeLidoLendActivity(exit, { own })!
    expect(item.title).toBe('Exited to WETH and wstETH (fallback exit)')
    expect(item.assetsIn.map((a) => a.symbol).sort()).toEqual(['WETH', 'wstETH'])
  })

  it('approve: amount 0 is a revoke; another spender or another token is not Lido Lend\'s', () => {
    const { tx, own } = parseActivityFixture(load('ethereum-approve-weth-vault'))
    expect(describeLidoLendActivity(withCall(tx, D.loan.address, enc(ERC20_ABI, 'approve', [D.vault.address, 0n])), { own })).toMatchObject({ kind: 'revoke', title: 'Revoked WETH for Lido Lend' })
    expect(describeLidoLendActivity(withCall(tx, D.loan.address, enc(ERC20_ABI, 'approve', [D.core.address, 5n])), { own })).toMatchObject({ kind: 'approve', counterparty: D.core.address })
    expect(describeLidoLendActivity(withCall(tx, D.loan.address, enc(ERC20_ABI, 'approve', [OTHER, 5n])), { own })).toBeNull()
    expect(describeLidoLendActivity(withCall(tx, D.collateral.address, enc(ERC20_ABI, 'approve', [D.vault.address, 5n])), { own })).toBeNull() // wstETH never goes to the vault
    expect(describeLidoLendActivity(withCall(tx, D.vault.address, enc(ERC20_ABI, 'approve', [OTHER, 5n])), { own })).toBeNull()
    expect(describeLidoLendActivity(withCall(tx, OTHER, enc(ERC20_ABI, 'approve', [D.vault.address, 5n])), { own })).toBeNull()
    expect(describeLidoLendActivity(withCall(tx, D.loan.address, '0x095ea7b3' as Hex), { own })).toBeNull()
  })

  it('setAuthorization(false) is a revoke; on another contract it is nothing', () => {
    const { tx, own } = parseActivityFixture(load('ethereum-core-set-authorization'))
    expect(describeLidoLendActivity(withCall(tx, D.core.address, enc(CORE_ABI, 'setAuthorization', [OTHER, false])), { own })).toMatchObject({ kind: 'revoke', title: 'Removed an operator on Lido Lend', counterparty: expect.stringMatching(new RegExp(OTHER, 'i')) })
    expect(describeLidoLendActivity(withCall(tx, OTHER, enc(CORE_ABI, 'setAuthorization', [OTHER, true])), { own })).toBeNull()
  })

  it('a deposit or withdrawal made through another contract is recognised by the vault shares minted or burned', () => {
    const deposit = parseActivityFixture(load('ethereum-vault-deposit-weth'))
    expect(describeLidoLendActivity(withCall(deposit.tx, OTHER, '0x1cff79cd' as Hex), { own: deposit.own })).toMatchObject({ kind: 'supply', title: 'Supplied WETH', counterparty: OTHER })
    const redeem = parseActivityFixture(load('ethereum-vault-redeem-weth'))
    expect(describeLidoLendActivity(withCall(redeem.tx, OTHER, '0x1cff79cd' as Hex), { own: redeem.own })).toMatchObject({ kind: 'withdraw', title: 'Withdrew WETH' })
    // Shares that only change hands (a transfer, a sale) are neither.
    const moved = { ...withCall(deposit.tx, OTHER, '0x1cff79cd' as Hex), transfers: [{ token: D.vault.address.toLowerCase(), from: OTHER, to: [...deposit.own][0]!, amount: 5n, standard: 'erc20' as const }] }
    expect(describeLidoLendActivity(moved, { own: deposit.own })).toBeNull()
  })

  it('the same calls on another chain are not Lido Lend', () => {
    for (const name of ['ethereum-vault-deposit-weth', 'ethereum-core-borrow-weth', 'ethereum-bundle-supply-eth']) {
      const { tx, own } = parseActivityFixture(load(name))
      expect(describeLidoLendActivity({ ...tx, chain: 'eip155:8453' }, { own })).toBeNull()
      expect(describeLidoLendActivity({ ...tx, chain: 'solana:mainnet' }, { own })).toBeNull()
    }
  })
})

describe('bundles', () => {
  const supply = parseActivityFixture(load('ethereum-bundle-supply-eth'))
  const me = [...supply.own][0]!
  const call = (to: string, data: Hex) => ({ to, data, value: 0n, skipRevert: false, callbackHash: `0x${'00'.repeat(32)}` })
  const bundle = (calls: ReturnType<typeof call>[]): Hex => enc(BUNDLER3_ABI, 'multicall', [calls])
  const G = D.bundler!.generalAdapter, B = D.bundler!.bundler3
  const onBundler = (data: Hex) => ({ ...withCall(supply.tx, B, data), transfers: [], nativeValue: 0n })

  it('a bundle is named after the action inside it, and after the token the bundle wraps', () => {
    expect(describeLidoLendActivity(onBundler(bundle([call(G, enc(ADAPTER_ABI, 'morphoBorrow', [P, 1n, 0n, 0n, G]))])), { own: supply.own })).toMatchObject({ kind: 'borrow', title: 'Borrowed WETH' })
    expect(describeLidoLendActivity(onBundler(bundle([call(G, enc(ADAPTER_ABI, 'morphoBorrow', [P, 1n, 0n, 0n, G])), call(G, enc(ADAPTER_ABI, 'unwrapNative', [1n, me]))])), { own: supply.own })).toMatchObject({ kind: 'borrow', title: 'Borrowed ETH' })
    expect(describeLidoLendActivity(onBundler(bundle([call(G, enc(ADAPTER_ABI, 'morphoSupplyCollateral', [P, 1n, me, '0x'])), call(G, enc(ADAPTER_ABI, 'morphoBorrow', [P, 1n, 0n, 0n, me]))])), { own: supply.own })).toMatchObject({ kind: 'borrow', title: 'Supplied wstETH collateral and borrowed WETH' })
    expect(describeLidoLendActivity(onBundler(bundle([call(G, enc(ADAPTER_ABI, 'morphoRepay', [P, 1n, 0n, 1n, me, '0x']))])), { own: supply.own })).toMatchObject({ kind: 'repay', title: 'Repaid WETH' })
  })

  it('a bundle that calls anything but Lido\'s two adapters is not labelled', () => {
    const inner = enc(ADAPTER_ABI, 'erc4626Deposit', [D.vault.address, 1n, 1n, me])
    expect(describeLidoLendActivity(onBundler(bundle([call(G, inner)])), { own: supply.own })).toMatchObject({ kind: 'supply' })
    expect(describeLidoLendActivity(onBundler(bundle([call(G, inner), call(OTHER, '0x')])), { own: supply.own })).toBeNull()
    expect(describeLidoLendActivity(onBundler(bundle([call(OTHER, inner)])), { own: supply.own })).toBeNull()
  })

  it('a bundle for another vault or another market is not labelled', () => {
    expect(describeLidoLendActivity(onBundler(bundle([call(G, enc(ADAPTER_ABI, 'erc4626Deposit', [OTHER, 1n, 1n, me]))])), { own: supply.own })).toBeNull()
    expect(describeLidoLendActivity(onBundler(bundle([call(G, enc(ADAPTER_ABI, 'morphoBorrow', [{ ...P, lltv: 1n }, 1n, 0n, 0n, me]))])), { own: supply.own })).toBeNull()
  })

  it('a bundle with no vault or market action, an empty one, and the same bundle on another bundler are not labelled', () => {
    expect(describeLidoLendActivity(onBundler(bundle([call(G, enc(ADAPTER_ABI, 'wrapNative', [1n, me]))])), { own: supply.own })).toBeNull()
    expect(describeLidoLendActivity(onBundler(bundle([])), { own: supply.own })).toBeNull()
    expect(describeLidoLendActivity(onBundler('0x374f435d' as Hex), { own: supply.own })).toBeNull()
    const real = supply.tx.call!.data as Hex
    expect(describeLidoLendActivity({ ...withCall(supply.tx, '0x6566194141eefa99Af43Bb5Aa71460Ca2Dc90245', real), transfers: [] }, { own: supply.own })).toBeNull() // Morpho's own Bundler3
  })
})

describe('an instance', () => {
  it('describes the shipped market whatever deployment it was built for, and its own deployment too', () => {
    const p = new LidoLendProtocolEvm(createMockAccount(), { deployment: FAKE_DEPLOYMENT })
    const { tx, own } = parseActivityFixture(load('ethereum-vault-deposit-weth'))
    expect(p.describeActivity(tx, { own })).toMatchObject({ kind: 'supply', title: 'Supplied WETH', subtitle: 'Lido Lend · Ethereum' })
    const wallet = [...own][0]!
    const fake = { ...withCall(tx, ADDR.vault, enc(VAULT_ABI, 'deposit', [1n, wallet])), chain: `eip155:${FAKE_DEPLOYMENT.chainId}`, transfers: [] }
    expect(p.describeActivity(fake, { own })).toMatchObject({ kind: 'supply', subtitle: 'Lido Lend · Fake chain' })
    // The free function knows only what it is given.
    expect(describeLidoLendActivity(fake, { own })).toBeNull()
    expect(describeLidoLendActivity(fake, { own }, [FAKE_DEPLOYMENT])).not.toBeNull()
  })
})
