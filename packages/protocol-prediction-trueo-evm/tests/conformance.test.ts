import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getAddress } from 'viem'
import { createMockAccount, describeProtocolModule, type ActivityFixtureJson } from '@anywalletkit/conformance'
import { TYD, TrueoPredictionProtocolEvm } from '../src/index.js'
import { E18, E6, FakeTrueo, M } from './fake-trueo.js'

const dir = fileURLToPath(new URL('../fixtures/activity/', import.meta.url))
const load = (sub: string): ActivityFixtureJson[] =>
  readdirSync(join(dir, sub)).filter((f) => f.endsWith('.json')).sort().map((f) => JSON.parse(readFileSync(join(dir, sub, f), 'utf8')) as ActivityFixtureJson)

// The suite's own mock account is on eip155:1: it must construct, describe activity and refuse
// writes there. Reads and quotes run over an account on Base that holds a little of everything.
const WALLET = getAddress('0x00000000000000000000000000000000000000B0')
const chain = new FakeTrueo()
chain.fund(TYD, WALLET, 100n * E6)
chain.fund(chain.market(M.open).yes, WALLET, 10n * E18)
chain.fund(chain.market(M.open).no, WALLET, 10n * E18)
chain.fund(chain.market(M.resolved).yes, WALLET, 5n * E18)
chain.fund(TYD, M.resolved, 100n * E6)

describeProtocolModule('protocol-prediction-trueo-evm', {
  type: 'prediction',
  Protocol: TrueoPredictionProtocolEvm as never,
  config: { provider: chain.provider },
  account: () => createMockAccount({ chain: 'eip155:8453', address: WALLET }),
  samples: {
    getMarkets: [{ status: 'trading' }],
    getMarket: [M.open],
    getPositions: [],
    quoteBuy: [{ market: M.open, outcome: 'yes', amount: E6 }],
    quoteSell: [{ market: M.open, outcome: 'no', shares: E18 }],
    quoteSplit: [{ market: M.open, amount: E6 }],
    quoteMerge: [{ market: M.open, shares: E18 }],
    quoteRedeem: [{ market: M.resolved }],
    buy: [{ market: M.open, outcome: 'yes', amount: E6 }],
    sell: [{ market: M.open, outcome: 'no', shares: E18 }],
    split: [{ market: M.open, amount: E6 }],
    merge: [{ market: M.open, shares: E18 }],
    redeem: [{ market: M.resolved }],
  },
  mustResolve: ['getMarkets', 'getMarket', 'getPositions', 'quoteBuy', 'quoteSell', 'quoteSplit', 'quoteMerge', 'quoteRedeem'],
  activity: { fixtures: load('.'), negatives: load('negatives') },
})
