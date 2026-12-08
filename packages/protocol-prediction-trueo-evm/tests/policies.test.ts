// The module under the kit's policies (`applyPolicies`, what `wallet.getProtocol` wraps an account
// in): what each write looks like to a `confirm` hook, and what an allowlist must name.
import { describe, expect, it } from 'vitest'
import { applyPolicies, PolicyViolationError, type Policies, type WriteIntent } from '@anywalletkit/kit'
import { TRUEO_UNISWAP, TYD, TrueoPredictionProtocolEvm, USDC } from '../src/index.js'
import { E18, E6, FakeTrueo, M, signer } from './fake-trueo.js'

const setup = (allow?: string[]) => {
  const chain = new FakeTrueo()
  const { account, address } = signer(chain)
  chain.fund(TYD, address, 100n * E6); chain.fund(USDC, address, 100n * E6)
  chain.fund(chain.market(M.open).yes, address, 10n * E18); chain.fund(chain.market(M.open).no, address, 10n * E18)
  const seen: WriteIntent[] = []
  const policies: Policies = { ...(allow ? { allowlist: { 'eip155:8453': allow } } : {}), confirm: async (intent) => { seen.push(intent); return true } }
  const p = new TrueoPredictionProtocolEvm(applyPolicies(account, policies, account.chain), { provider: chain.provider })
  return { chain, account, seen, p }
}
const lc = (a: string | undefined): string => String(a).toLowerCase()

describe('under the kit\'s policies', () => {
  it('a buy is three reviewed steps: an exact approval to Permit2, the permit as an approval to the router, the router call', async () => {
    const { p, seen } = setup()
    await p.buy({ market: M.open, outcome: 'yes', amount: 5n * E6 })
    expect(seen.map((i) => [i.method, i.kind, lc(i.to)])).toEqual([
      ['sendTransaction', 'approval', lc(TRUEO_UNISWAP.permit2)],
      ['signTypedData', 'approval', lc(TRUEO_UNISWAP.universalRouter)],
      ['sendTransaction', 'send', lc(TRUEO_UNISWAP.universalRouter)],
    ])
    // The review sees the permit for what it is: this token, exactly this amount, not unlimited.
    expect(seen[0]).toMatchObject({ amount: 5n * E6, unlimited: false })
    expect(lc(seen[0]!.token)).toBe(lc(TYD))
    expect(seen[1]).toMatchObject({ amount: 5n * E6, unlimited: false })
    expect(lc(seen[1]!.token)).toBe(lc(TYD))
    expect(lc(seen[1]!.verifyingContract)).toBe(lc(TRUEO_UNISWAP.permit2))
  })

  it('an allowlist that names Permit2, the router, TYD, USDC, the market and its two tokens lets every operation through', async () => {
    const m = new FakeTrueo().market(M.open)
    const { p, account } = setup([TRUEO_UNISWAP.permit2, TRUEO_UNISWAP.universalRouter, TYD, USDC, M.open, m.yes, m.no])
    await p.buy({ market: M.open, outcome: 'yes', amount: 5n * E6 })
    await p.sell({ market: M.open, outcome: 'no', shares: E18 })
    await p.split({ market: M.open, amount: 5n * E6 })
    await p.merge({ market: M.open, shares: E18 })
    await p.depositCollateral({ amount: 5n * E6 })
    await p.redeemCollateral({ shares: E6 })
    expect(account.sent.length).toBe(12)
  })

  it('without the router the buy is refused at the permit, without Permit2 at the approval: nothing is signed', async () => {
    const m = new FakeTrueo().market(M.open)
    const everything = [TRUEO_UNISWAP.permit2, TRUEO_UNISWAP.universalRouter, TYD, USDC, M.open, m.yes, m.no]
    for (const missing of [TRUEO_UNISWAP.universalRouter, TRUEO_UNISWAP.permit2]) {
      const { p, account } = setup(everything.filter((a) => a !== missing))
      const e = await p.buy({ market: M.open, outcome: 'yes', amount: 5n * E6 }).catch((x: unknown) => x)
      expect(e).toBeInstanceOf(PolicyViolationError)
      expect(String((e as Error).message).toLowerCase()).toContain(missing.toLowerCase())
      expect(account.calls.some((c) => c.method === 'signTypedData')).toBe(false)
      expect(account.sent.filter((t) => lc((t as { to: string }).to) === lc(TRUEO_UNISWAP.universalRouter))).toHaveLength(0)
    }
  })

  it('an approval is a call to the token: a sell or a merge needs the outcome token on the list, a deposit needs USDC', async () => {
    const m = new FakeTrueo().market(M.open)
    const { p } = setup([TRUEO_UNISWAP.permit2, TRUEO_UNISWAP.universalRouter, TYD, M.open])
    await expect(p.sell({ market: M.open, outcome: 'no', shares: E18 })).rejects.toThrow(new RegExp(m.no, 'i'))
    await expect(p.merge({ market: M.open, shares: E18 })).rejects.toThrow(new RegExp(m.yes, 'i'))
    await expect(p.depositCollateral({ amount: 5n * E6 })).rejects.toThrow(new RegExp(USDC, 'i'))
    expect((await p.split({ market: M.open, amount: 5n * E6 })).shares).toBe(5n * E18)
  })
})
