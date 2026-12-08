// One test per comparison of the chain with the pins: each breaks exactly one thing on a chain
// that is right in every other respect, and asserts that the check names it, that a deposit is
// refused with nothing approved or sent, and that the exits go on with a warning. If a check is
// removed from the module, its difference goes unseen and its test fails.
import { describe, expect, it } from 'vitest'
import { keccak256, type Address, type Hex } from 'viem'
import { LIDO_LEND_WETH_WSTETH, LidoLendProtocolEvm, LidoLendRefusalError, proxiesOf, type LidoLendPinCheck, type LidoLendPinIssue } from '../src/index.js'
import { ADDR, FAKE_DEPLOYMENT, FakeLidoLend } from './fake-chain.js'
import { E18, LENDER, OTHER, fakeAccount, makeWorld, type World } from './fixture.js'

const OTHER_CODE = '0x60806040deadbeef' as Hex
const OTHER_ID = `0x${'42'.repeat(32)}` as Hex

/** The deposit is refused with `check` named, before any approval; the lender's exits and the reads go on and say so. */
async function broken(w: World, check: LidoLendPinCheck, contract: RegExp): Promise<LidoLendPinIssue> {
  const issues = await w.lend.checkPins()
  expect(issues.map((i) => i.check), JSON.stringify(issues)).toEqual([check])
  expect(issues[0]!.contract).toMatch(contract)
  for (const run of [() => w.lend.quoteSupply({ amount: E18 }), () => w.lend.supply({ amount: E18 })]) {
    const e = await run().then(() => null, (x: unknown) => x)
    expect(e, `expected PinMismatch (${check})`).toBeInstanceOf(LidoLendRefusalError)
    expect((e as LidoLendRefusalError).code).toBe('PinMismatch')
    expect((e as LidoLendRefusalError).issues).toEqual(issues)
    expect((e as LidoLendRefusalError).message).toMatch(/Withdrawals and repayments stay available/)
  }
  expect(w.account.sent).toHaveLength(0)
  // Reads report it; exits carry it as a warning and still go.
  expect((await w.lend.getMarket()).pinIssues).toEqual(issues)
  const lender = fakeAccount(w.chain, LENDER)
  const lend = w.make(lender)
  const quote = await lend.quoteWithdraw({ amount: E18 })
  expect(quote.warnings).toHaveLength(1)
  expect(quote.warnings[0]).toMatch(/does not match this module's pins/)
  expect((await lend.quoteFallbackExit({ shares: E18 })).warnings).toHaveLength(1)
  const res = await lend.withdraw({ amount: E18 })
  expect(res.warnings).toEqual(quote.warnings)
  expect(lender.sent).toHaveLength(1)
  return issues[0]!
}

describe('the control: an untouched chain matches the pins', () => {
  it('checkPins finds nothing, a deposit goes through, exits carry no warning', async () => {
    const w = makeWorld()
    expect(await w.lend.checkPins()).toEqual([])
    await w.lend.supply({ amount: E18 })
    expect((await w.lend.quoteWithdraw({ amount: E18 / 2n })).warnings).toEqual([])
    expect((await w.lend.getMarket()).pinIssues).toEqual([])
  })

  it('code is read once per instance, the implementation slots and the wiring before every write', async () => {
    const w = makeWorld()
    await w.lend.quoteSupply({ amount: E18 })
    const count = (method: string) => w.chain.requests.filter((r) => r.method === method).length
    expect(count('eth_getCode')).toBe(13) // six proxies, six implementations, the rate model
    expect(count('eth_getStorageAt')).toBe(6)
    await w.lend.quoteSupply({ amount: E18 })
    expect(count('eth_getCode')).toBe(13)
    expect(count('eth_getStorageAt')).toBe(12)
  })

  it('an upgrade between two calls of the same instance is seen by the second', async () => {
    const w = makeWorld()
    await w.lend.quoteSupply({ amount: E18 })
    w.chain.implementations.set(ADDR.vault.toLowerCase(), OTHER)
    await expect(w.lend.quoteSupply({ amount: E18 })).rejects.toMatchObject({ code: 'PinMismatch' })
  })

  it('a node that does not answer a code or slot read is a failure, never a match; the next call asks again', async () => {
    const w = makeWorld()
    w.chain.failOn.add('eth_getCode')
    await expect(w.lend.checkPins()).rejects.toThrow(/upstream timeout/)
    w.chain.failOn.clear()
    expect(await w.lend.checkPins()).toEqual([])
    w.chain.failOn.add('eth_getStorageAt')
    await expect(w.lend.supply({ amount: E18 })).rejects.toThrow(/upstream timeout/)
    expect(w.account.sent).toHaveLength(0)
  })

  it('the mainnet preset against a chain that is not mainnet\'s contracts: every proxy and implementation is reported', async () => {
    const chain = new FakeLidoLend()
    chain.chainId = 1
    const lend = new LidoLendProtocolEvm(fakeAccount(chain, OTHER), { provider: chain.provider })
    const issues = await lend.checkPins()
    const count = (c: LidoLendPinCheck) => issues.filter((i) => i.check === c).length
    expect(count('proxy-code')).toBe(6)
    expect(count('implementation')).toBe(6)
    expect(count('implementation-code')).toBe(6)
    expect(count('rate-model-code')).toBe(1)
    expect(issues.find((i) => i.check === 'proxy-code')).toMatchObject({ expected: LIDO_LEND_WETH_WSTETH.core.proxyCodehash, observed: 'no code' })
    await expect(lend.quoteSupply({ amount: E18 })).rejects.toMatchObject({ code: 'PinMismatch' })
  })
})

describe('code', () => {
  for (const [role, pin] of proxiesOf(FAKE_DEPLOYMENT)) {
    it(`proxy-code: the ${role} proxy carries other code`, async () => {
      const w = makeWorld()
      w.chain.codes.set(pin.address.toLowerCase(), OTHER_CODE)
      const issue = await broken(w, 'proxy-code', new RegExp(`^${role} ${pin.address}`))
      expect(issue).toMatchObject({ expected: pin.proxyCodehash, observed: keccak256(OTHER_CODE) })
    })

    it(`implementation: the ${role} proxy points at another implementation (an upgrade)`, async () => {
      const w = makeWorld()
      w.chain.implementations.set(pin.address.toLowerCase(), OTHER)
      const issue = await broken(w, 'implementation', new RegExp(`^${role} ${pin.address}`))
      expect(issue).toMatchObject({ expected: pin.implementation, observed: OTHER })
    })

    it(`implementation-code: the ${role} implementation carries other code`, async () => {
      const w = makeWorld()
      w.chain.codes.set(pin.implementation.toLowerCase(), OTHER_CODE)
      const issue = await broken(w, 'implementation-code', new RegExp(`^${role} implementation ${pin.implementation}`))
      expect(issue).toMatchObject({ expected: pin.implementationCodehash, observed: keccak256(OTHER_CODE) })
    })
  }

  it('proxy-code: an address without code', async () => {
    const w = makeWorld()
    w.chain.codes.delete(ADDR.core.toLowerCase())
    expect((await broken(w, 'proxy-code', /^core /)).observed).toBe('no code')
  })

  it('rate-model-code: the rate model carries other code', async () => {
    const w = makeWorld()
    w.chain.codes.set(ADDR.rateModel.toLowerCase(), OTHER_CODE)
    await broken(w, 'rate-model-code', /^rate model /)
  })
})

describe('wiring', () => {
  const p = FAKE_DEPLOYMENT.marketParams
  const fields: Array<[string, readonly [Address, Address, Address, Address, bigint]]> = [
    ['loan token', [OTHER, p.collateralToken, p.oracle, p.irm, p.lltv]], ['collateral token', [p.loanToken, OTHER, p.oracle, p.irm, p.lltv]],
    ['oracle', [p.loanToken, p.collateralToken, OTHER, p.irm, p.lltv]], ['rate router', [p.loanToken, p.collateralToken, p.oracle, OTHER, p.lltv]],
    ['LLTV', [p.loanToken, p.collateralToken, p.oracle, p.irm, p.lltv - 1n]],
  ]
  for (const [name, params] of fields) {
    it(`market-params: the core reports another ${name} for the market id`, async () => {
      const w = makeWorld()
      w.chain.wiring.marketParams = params
      await broken(w, 'market-params', /^core /)
    })
  }

  it('market-controller: the core names another controller for the market', async () => {
    const w = makeWorld()
    w.chain.wiring.marketController = OTHER
    expect(await broken(w, 'market-controller', /^core /)).toMatchObject({ expected: ADDR.controller, observed: OTHER })
  })

  it('settlement: the core reports settlement as not enabled', async () => {
    const w = makeWorld()
    w.chain.wiring.settlementEnabled = false
    await broken(w, 'settlement', /^core /)
  })

  for (const [what, set] of [
    ['LIDO_LEND()', (c: FakeLidoLend) => { c.wiring.vaultCore = OTHER }], ['marketId()', (c: FakeLidoLend) => { c.wiring.vaultMarketId = OTHER_ID }],
    ['controller()', (c: FakeLidoLend) => { c.wiring.vaultController = OTHER }], ['asset()', (c: FakeLidoLend) => { c.wiring.vaultAsset = OTHER }],
  ] as const) {
    it(`vault-wiring: the vault's ${what} is not the pinned one`, async () => {
      const w = makeWorld()
      set(w.chain)
      expect((await broken(w, 'vault-wiring', /^vault /)).what).toBe(what)
    })
  }

  for (const [what, set] of [
    ['LIDO_LEND()', (c: FakeLidoLend) => { c.wiring.controllerCore = OTHER }], ['marketId()', (c: FakeLidoLend) => { c.wiring.controllerMarketId = OTHER_ID }],
    ['guardianSignals()', (c: FakeLidoLend) => { c.wiring.controllerSignals = OTHER }],
  ] as const) {
    it(`controller-wiring: the controller's ${what} is not the pinned one`, async () => {
      const w = makeWorld()
      set(w.chain)
      expect((await broken(w, 'controller-wiring', /^controller /)).what).toBe(what)
    })
  }

  it('irm-wiring: the rate router serves another core', async () => {
    const w = makeWorld()
    w.chain.wiring.irmCore = OTHER
    await broken(w, 'irm-wiring', /^rate router /)
  })

  it('rate-model: the rate router names another model for the market (no code changed)', async () => {
    const w = makeWorld()
    w.chain.wiring.marketIrm = OTHER
    expect(await broken(w, 'rate-model', /^rate router /)).toMatchObject({ expected: ADDR.rateModel, observed: OTHER })
  })

  it('oracle-wiring: the oracle reads its rate from another token', async () => {
    const w = makeWorld()
    w.chain.wiring.oracleToken = OTHER
    await broken(w, 'oracle-wiring', /^oracle /)
  })

  it('oracle-price: the oracle\'s price is not the rate the collateral token reports', async () => {
    const w = makeWorld()
    w.chain.wiring.oraclePriceSkew = 1n
    await broken(w, 'oracle-price', /^oracle /)
  })

  it('oracle-price: the oracle answers zero', async () => {
    const w = makeWorld()
    w.chain.wiring.oracleZero = true
    w.chain.s.rate = 0n // …and so does the token: equal, but zero is never a price
    const issues = await w.lend.checkPins()
    expect(issues.map((i) => i.check)).toEqual(['oracle-price'])
    await expect(w.lend.quoteSupply({ amount: E18 })).rejects.toMatchObject({ code: 'PinMismatch' })
  })

  it('a wiring getter that reverts is a difference, not a pass', async () => {
    const w = makeWorld()
    w.chain.revertOn.add(`${ADDR.vault.toLowerCase()}:controller`)
    expect(await broken(w, 'vault-wiring', /^vault /)).toMatchObject({ what: 'controller()', expected: ADDR.controller, observed: 'no answer' })
  })

  it('an oracle that reverts is a difference, not a pass', async () => {
    const w = makeWorld()
    w.chain.revertOn.add(`${ADDR.oracle.toLowerCase()}:WSTETH`)
    const issues = await w.lend.checkPins()
    expect(issues).toHaveLength(1)
    expect(issues[0]).toMatchObject({ check: 'oracle-wiring', observed: 'no answer' })
    await expect(w.lend.quoteSupply({ amount: E18 })).rejects.toMatchObject({ code: 'PinMismatch' })
  })
})
