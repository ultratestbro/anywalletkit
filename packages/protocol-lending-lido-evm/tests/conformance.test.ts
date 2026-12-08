import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createMockAccount, describeProtocolModule, type ActivityFixtureJson } from '@anywalletkit/conformance'
import { LidoLendProtocolEvm } from '../src/index.js'
import { ADDR, FAKE_CHAIN_ID, FAKE_DEPLOYMENT } from './fake-chain.js'
import { E18, USER, act, makeWorld } from './fixture.js'

// USER on the fake chain with a position on both sides: 20 WETH in the vault, 30 wstETH of active
// collateral and 5 WETH of debt (the borrower's writes are not built yet: the suite holds them to NotImplementedError).
const { chain } = makeWorld()
act.deposit(chain, USER, 20n * E18)
act.supplyCollateral(chain, USER, 30n * E18)
act.mature(chain)
act.borrow(chain, USER, 5n * E18)

const dir = fileURLToPath(new URL('../fixtures/activity/', import.meta.url))
const load = (sub: string): ActivityFixtureJson[] =>
  readdirSync(join(dir, sub)).filter((f) => f.endsWith('.json')).sort().map((f) => JSON.parse(readFileSync(join(dir, sub, f), 'utf8')) as ActivityFixtureJson)

describeProtocolModule('protocol-lending-lido-evm', {
  type: 'lending',
  Protocol: LidoLendProtocolEvm as never,
  config: { deployment: FAKE_DEPLOYMENT, provider: chain.provider },
  account: () => createMockAccount({ chain: `eip155:${FAKE_CHAIN_ID}`, address: USER }),
  samples: {
    supply: [{ token: ADDR.weth, amount: E18 }], quoteSupply: [{ token: ADDR.weth, amount: E18 }],
    withdraw: [{ token: ADDR.weth, amount: E18 }], quoteWithdraw: [{ token: ADDR.weth, amount: E18 }],
    borrow: [{ token: ADDR.weth, amount: E18 }], quoteBorrow: [{ token: ADDR.weth, amount: E18 }],
    repay: [{ token: ADDR.weth, amount: E18 }], quoteRepay: [{ token: ADDR.weth, amount: E18 }],
  },
  notImplemented: ['borrow', 'repay', 'quoteBorrow', 'quoteRepay'],
  mustResolve: ['quoteSupply', 'quoteWithdraw'],
  activity: { fixtures: load('.'), negatives: load('negatives') },
})
