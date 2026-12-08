#!/usr/bin/env node
// Read-only check of the Lido Lend module against Ethereum mainnet. Nothing is signed with a real
// key and nothing is sent: the only keys are throwaway ones made for the run (only their addresses
// are used), and every "transaction" is an eth_simulateV1 call against the live state.
//
//   1. Pins: the code hash of every pinned address, each proxy's EIP-1967 implementation and admin
//      slots, the implementations' code hashes, the market's parameters and wiring (through the
//      module's own checkPins), the bundler adapters' wiring, Sourcify's verdict, and the
//      controller's activation records against what positionOf reports for live borrowers.
//   2. Reads: the market through the module; its interest accrual and share maths against the
//      controller's and the vault's own figures at the same block.
//   3. The module's own methods for throwaway addresses, by eth_simulateV1. Every transaction the
//      module "sends" is kept in a list and replayed before each later read, so the module sees
//      the state its earlier transactions left. Tokens come from transfers out of real holders
//      inside the simulation (Aave's aToken contracts), not from storage overrides. Simulated
//      time passes through block overrides. Balances are read before and after and compared
//      with the module's quotes.
//      a. Lender: supply, withdraw an amount, withdraw everything an hour later.
//      b. A second address posts collateral, waits out the activation delay and borrows almost
//         all free liquidity (plain calls); the lender is then refused by withdraw and exits by
//         fallbackExit, paid partly in wstETH.
//      c. Borrower rules, each compared with what the core itself answers to the same call:
//         minimum deposit, dust, the activation timer, the 48-hour guardian fallback, the
//         activation floor with debt, inactive collateral that must leave whole, repay, exit.
//      d. Collateral, a guardian heartbeat, a borrow; then pause, freeze and ban, applied inside
//         the simulation from the addresses that hold those powers, and the module's refusals.
//
// What the simulation is not: a transaction. Third parties are impersonated inside it where the
// protocol needs them (a guardian's heartbeat, the pauser, the freezer); gas, nonces, signatures
// and a wallet's own checks are not exercised; and the controller's storage cannot be read out of
// a simulation, so the guardian-fallback timer read is checked against live borrowers instead.
//
// A fact about third-party state that is not a module failure (a paused market, a holder without
// tokens, a Sourcify outage) prints `WARN … (third-party state, not a module failure)`, which
// scripts/watch/canary.mjs reports as a warning; the run still exits 0. A failed check exits 1.
//
// RPC: LIDO_LEND_RPC first when it is set, then https://ethereum-rpc.publicnode.com and
// https://ethereum.reth.rs/rpc; a request one node refuses (a node without eth_simulateV1) goes to
// the next. `--pins` stops after step 2.
import { decodeFunctionResult, encodeAbiParameters, encodeFunctionData, formatEther, getAddress, hexToBigInt, keccak256, parseAbi, toHex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import * as mod from '../dist/index.js'

const {
  LidoLendProtocolEvm, LidoLendRefusalError, LIDO_LEND_WETH_WSTETH: D, LIDO_DAO_AGENT, LIDO_LEND_BUNDLER3, LIDO_LEND_BUNDLER3_CODEHASH, LIDO_LEND_GENERAL_ADAPTER,
  LIDO_LEND_GENERAL_ADAPTER_CODEHASH, LIDO_LEND_VAULT_ADAPTER, LIDO_LEND_VAULT_ADAPTER_CODEHASH, EIP1967_IMPLEMENTATION_SLOT, EIP1967_ADMIN_SLOT, proxiesOf,
  CORE_ABI, VAULT_ABI, CONTROLLER_ABI, GUARDIAN_SIGNALS_ABI, ERC20_ABI, IRM_ABI, marketIdOf, accrue, toAssetsUp, toAssetsDown, collateralValue, maxDebt, decodeLidoLendRevert,
} = mod

const RPCS = [...new Set([process.env.LIDO_LEND_RPC, 'https://ethereum-rpc.publicnode.com', 'https://ethereum.reth.rs/rpc'].filter(Boolean))]
const PINS_ONLY = process.argv.includes('--pins')
// Real holders the simulation moves tokens out of: Aave v3's aToken contracts on Ethereum.
const WETH_HOLDER = '0x4d5F47FA6A74757f35C14fD3a6Ef8E3C9BC514E8' // aEthWETH
const WSTETH_HOLDER = '0x0B925eD163218f6662a35e0f0371Ac234f9E9371' // aEthwstETH
const E18 = 10n ** 18n
const fmt = (n) => formatEther(n)

let failures = 0, warnings = 0
const ok = (name, detail = '') => console.log(`ok   ${name}${detail ? ' · ' + detail : ''}`)
const fail = (name, detail = '') => { failures++; console.log(`FAIL ${name}${detail ? ' · ' + detail : ''}`) }
const check = (name, pass, detail = '') => (pass ? ok(name, detail) : fail(name, detail))
const warn = (text) => { warnings++; console.log(`WARN ${text} (third-party state, not a module failure)`) }
const eq = (name, a, b, detail = '') => check(name, a === b, a === b ? detail : `${a} != ${b}${detail ? ' · ' + detail : ''}`)

let rpcUrl = RPCS[0]
async function rpc(method, params) {
  let last
  for (let attempt = 0; attempt < 5; attempt++) {
    for (const url of [rpcUrl, ...RPCS.filter((u) => u !== rpcUrl)]) {
      try {
        const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(45_000) })
        const j = await r.json()
        if (j.error) {
          // A revert is the node's answer, not a failure of the node.
          if (j.error.code === 3 || /^execution reverted/i.test(j.error.message ?? '')) throw Object.assign(new Error(j.error.message), { code: 3, data: j.error.data, revert: true })
          last = new Error(`${method}: ${JSON.stringify(j.error).slice(0, 300)}`)
          continue
        }
        rpcUrl = url
        return j.result
      } catch (e) {
        if (e.revert) throw e
        last = e
      }
    }
    await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)))
  }
  throw last
}

const EXTRA = parseAbi([
  'function proxy__getIsOssified() view returns (bool)',
  'function BUNDLER3() view returns (address)', 'function MORPHO() view returns (address)',
  'function getGuardians() view returns (address[] guardians, address[] delegates)',
  'function settlementBorrowers(uint256 offset, uint256 maxCount) view returns (address[] borrowers, uint256[] keys)',
  'function managedSupplyShares() view returns (uint256)',
  'function getRoleMember(bytes32 role, uint256 index) view returns (address)', 'function getRoleMemberCount(bytes32 role) view returns (uint256)',
  'function PAUSER_ROLE() view returns (bytes32)', 'function FREEZER_ROLE() view returns (bytes32)',
  'function pauseFor(uint256 duration)', 'function freeze()',
  'struct BlockInfo { bytes32 hash; uint40 number; uint40 timestamp; }',
  'function heartbeat(address onBehalf, BlockInfo lastScannedBlock, bytes data)',
  'function flag(bytes32 marketId, address onBehalf, address[] accounts)',
  'function transfer(address to, uint256 amount) returns (bool)',
])
const enc = (abi, functionName, args = []) => encodeFunctionData({ abi, functionName, args })

// ── 1. Pins ──────────────────────────────────────────────────────────────────────────────────
console.log(`# Lido Lend verify-live · ${new Date().toISOString()} · rpc ${new URL(RPCS[0]).host}`)
const chainId = Number(await rpc('eth_chainId', []))
eq('the RPC is Ethereum mainnet', chainId, 1)
const head = BigInt(await rpc('eth_blockNumber', []))
const PIN = toHex(head - 2n)
const pinBlock = await rpc('eth_getBlockByNumber', [PIN, false])
const BASE_TIME = BigInt(pinBlock.timestamp)
console.log(`# pinned block ${head - 2n} · ${new Date(Number(BASE_TIME) * 1000).toISOString()}`)
const codeHash = async (address) => { const c = await rpc('eth_getCode', [address, PIN]); return c && c !== '0x' ? keccak256(c) : 'no code' }
const slotAddress = async (address, slot) => getAddress('0x' + (await rpc('eth_getStorageAt', [address, slot, PIN])).slice(-40))
const read = async (address, abi, functionName, args = []) => decodeFunctionResult({ abi, functionName, data: await rpc('eth_call', [{ to: address, data: enc(abi, functionName, args) }, PIN]) })

for (const [role, p] of proxiesOf(D)) {
  eq(`${role}: proxy code hash`, await codeHash(p.address), p.proxyCodehash, p.address)
  eq(`${role}: EIP-1967 implementation`, await slotAddress(p.address, EIP1967_IMPLEMENTATION_SLOT), p.implementation)
  eq(`${role}: implementation code hash`, await codeHash(p.implementation), p.implementationCodehash)
  eq(`${role}: EIP-1967 admin is the Lido DAO Agent`, await slotAddress(p.address, EIP1967_ADMIN_SLOT), LIDO_DAO_AGENT)
  const ossified = await read(p.address, EXTRA, 'proxy__getIsOssified').catch(() => null)
  if (ossified !== false) warn(`${role}: proxy__getIsOssified() answered ${ossified}: the pins' note "none is ossified" is out of date`)
}
eq('rate model code hash', await codeHash(D.rateModel.address), D.rateModel.codehash, D.rateModel.address)
eq('Bundler3 code hash (labelling only)', await codeHash(LIDO_LEND_BUNDLER3), LIDO_LEND_BUNDLER3_CODEHASH)
eq('general adapter code hash (labelling only)', await codeHash(LIDO_LEND_GENERAL_ADAPTER), LIDO_LEND_GENERAL_ADAPTER_CODEHASH)
eq('vault adapter code hash (labelling only)', await codeHash(LIDO_LEND_VAULT_ADAPTER), LIDO_LEND_VAULT_ADAPTER_CODEHASH)
eq('general adapter BUNDLER3()', await read(LIDO_LEND_GENERAL_ADAPTER, EXTRA, 'BUNDLER3'), LIDO_LEND_BUNDLER3)
eq('general adapter MORPHO() is the core', await read(LIDO_LEND_GENERAL_ADAPTER, EXTRA, 'MORPHO'), D.core.address)
eq('vault adapter BUNDLER3()', await read(LIDO_LEND_VAULT_ADAPTER, EXTRA, 'BUNDLER3'), LIDO_LEND_BUNDLER3)
for (const [name, a] of [['WETH', D.loan.address], ['wstETH', D.collateral.address], ['Multicall3', D.multicall3], ['Lido DAO Agent', LIDO_DAO_AGENT]]) check(`${name} has code`, (await codeHash(a)) !== 'no code', a)
eq('the pinned market parameters hash to the pinned market id', marketIdOf(D.marketParams), D.marketId)

// The module's own comparison of the chain with its pins, through a plain provider.
const plain = { request: ({ method, params }) => rpc(method, params ?? []) }
const reader = new LidoLendProtocolEvm({ chain: 'eip155:1', getAddress: async () => '0x000000000000000000000000000000000000dEaD', quoteSendTransaction: async () => ({ fee: 0n }), getTransactionReceipt: async () => undefined }, { provider: plain })
const issues = await reader.checkPins()
check("the module's checkPins() finds no difference", issues.length === 0, issues.length ? JSON.stringify(issues) : 'six implementation slots, 13 code hashes, 15 wiring reads')

// Sourcify's verdict on what it lists (the controller and oracle implementations are not on it).
for (const [name, address] of [['core implementation', D.core.implementation], ['vault implementation', D.vault.implementation], ['rate router implementation', D.irmRouter.implementation], ['guardian registry implementation', D.guardianSignals.implementation], ['rate model', D.rateModel.address]]) {
  try {
    const j = await (await fetch(`https://sourcify.dev/server/v2/contract/1/${address}`, { signal: AbortSignal.timeout(20_000) })).json()
    if (j.match === 'match' || j.match === 'exact_match') ok(`Sourcify: ${name}`, `${j.match} (${address})`)
    else warn(`Sourcify lists ${name} ${address} as ${JSON.stringify(j.match)}`)
  } catch (e) {
    warn(`Sourcify did not answer for ${name}: ${String(e.message).slice(0, 80)}`)
  }
}

// The controller's activation records: for every borrower in the settlement queue, the record the
// module would read equals what positionOf reports, and its start + delay is the unlock time.
const [borrowers] = await read(D.controller.address, EXTRA, 'settlementBorrowers', [0n, 100n])
let timers = 0, records = 0
for (const b of borrowers) {
  const s = await read(D.controller.address, CONTROLLER_ABI, 'positionOf', [b])
  const base = hexToBigInt(keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [b, hexToBigInt(D.activationSlot)])))
  const w0 = hexToBigInt(await rpc('eth_getStorageAt', [D.controller.address, toHex(base, { size: 32 }), PIN]))
  const w1 = hexToBigInt(await rpc('eth_getStorageAt', [D.controller.address, toHex(base + 1n, { size: 32 }), PIN]))
  const dust = w0 & ((1n << 128n) - 1n), activating = w0 >> 128n, start = w1 & ((1n << 40n) - 1n), delay = (w1 >> 40n) & ((1n << 32n) - 1n)
  records++
  if (dust !== s.dust || activating !== s.activating) fail(`activation record of ${b}`, `storage ${dust}/${activating}, positionOf ${s.dust}/${s.activating}`)
  if (s.activating > 0n) {
    timers++
    const timer = await reader.getActivationTimer(b)
    // No flags or suspect reports on these accounts → no surcharge: start + delay is the unlock time.
    check(`activation timer of ${b}: storage agrees with positionOf, and the module reads it`, !s.banned && start + delay === s.unlockTime && timer?.start === start && timer?.delay === delay, `start ${start} + delay ${delay} = unlock ${s.unlockTime}`)
  }
}
ok('activation records of the borrowers in the settlement queue match positionOf', `${records} borrowers, ${timers} with a stored timer`)
if (timers === 0) warn('no borrower holds a stored activation timer right now: the timer layout could not be checked on live data')

// ── 2. Reads ─────────────────────────────────────────────────────────────────────────────────
const market = await reader.getMarket()
console.log(`# market: supplied ${fmt(market.state.totalSupplyAssets)} WETH, borrowed ${fmt(market.state.totalBorrowAssets)}, free ${fmt(market.liquidity)}, utilisation ${(market.utilization * 100).toFixed(2)} %`)
console.log(`# rates: borrow ${market.borrowApy.toFixed(4)} % APY, supply ${market.supplyApy.toFixed(4)} % APY, fee ${market.fee * 100} % · price ${fmt(market.price / E18)} WETH per wstETH · cap ${fmt(market.supplyCap)}, room ${market.supplyRoom === null ? 'no cap' : fmt(market.supplyRoom)}`)
console.log(`# state: paused ${market.isPaused}, frozen ${market.isFrozen}, bad debt ${market.hasBadDebt} · guardians ${market.guardians.count}, quorum ${market.guardians.quorum}, frontier ${new Date(Number(market.guardians.frontier) * 1000).toISOString()}`)
console.log(`# activation: delay ${market.activation.minActivationDelay} to ${market.activation.maxActivationDelay} s, min deposit ${fmt(market.activation.minDepositAmount)}, threshold ${fmt(market.activation.minActivationAmount)}, lock ${market.activation.activatingLockDuration} s, guardian fallback ${market.activation.maxGuardiansQuorumDelay} s`)
check('the market reports a price, a rate and an LLTV of 98 %', market.price > 0n && market.borrowRate > 0n && market.lltv === 0.98)
{
  // The module's accrual against the chain's own, at one block: the controller's debt figure for
  // the riskiest borrower and the vault's totalAssets both come from the core's totals with
  // pending interest, computed by the contracts.
  const root = borrowers[0]
  const at = [PIN]
  const call = async (address, abi, functionName, args = []) => decodeFunctionResult({ abi, functionName, data: await rpc('eth_call', [{ to: address, data: enc(abi, functionName, args) }, ...at]) })
  const m = await call(D.core.address, CORE_ABI, 'market', [D.marketId])
  const raw = { totalSupplyAssets: m[0], totalSupplyShares: m[1], totalBorrowAssets: m[2], totalBorrowShares: m[3], lastUpdate: m[4], fee: m[5] }
  const rate = await call(D.irmRouter.address, IRM_ABI, 'borrowRateView', [D.marketParams, raw])
  const state = accrue(raw, rate, BASE_TIME)
  if (root) {
    const pos = await call(D.core.address, CORE_ABI, 'position', [D.marketId, root])
    const stored = await call(D.controller.address, CONTROLLER_ABI, 'positionOf', [root])
    eq("accrual: the module's debt of the riskiest borrower equals the controller's", toAssetsUp(pos[1], state.totalBorrowAssets, state.totalBorrowShares), stored.debtAssets, `${fmt(stored.debtAssets)} WETH, ${BASE_TIME - raw.lastUpdate} s of interest`)
    const p = await reader.getBorrowPosition(root)
    console.log(`# riskiest borrower ${root}: debt ${fmt(p.debt)} WETH, collateral ${fmt(p.collateral)} wstETH, LTV ${(p.ltv * 100).toFixed(2)} %, health ${p.healthFactor.toFixed(4)}, next to settle ${p.isNextToSettle}, cut ${fmt(p.settlementCut)} WETH`)
    check('the riskiest borrower is healthy and next to settle', p.healthFactor > 1 && p.isNextToSettle)
  }
  const managed = await call(D.vault.address, EXTRA, 'managedSupplyShares')
  eq("accrual: the module's value of the vault's supply equals the vault's totalAssets()", toAssetsDown(managed, state.totalSupplyAssets, state.totalSupplyShares), await call(D.vault.address, VAULT_ABI, 'totalAssets'))
}

if (PINS_ONLY) finish()
if (market.isPaused) { warn('the market is paused: no action can be simulated'); finish() }
if (market.pinIssues.length > 0) finish()

// ── 3. The module's own methods, by eth_simulateV1 ───────────────────────────────────────────
const revertError = (r) => Object.assign(new Error('execution reverted'), { code: 3, data: r.error?.data ?? r.returnData ?? '0x' })

/** A copy of mainnet at the pinned block, plus every transaction "sent" into it so far. */
function makeWorld() {
  /** Transactions in order, each with the simulated second it was sent at. */
  const history = []
  const world = { clock: 12n, history }
  const blocksFor = (calls) => {
    const blocks = []
    for (const h of history) {
      const last = blocks.at(-1)
      if (last && last.at === h.at) last.calls.push(h.call)
      else blocks.push({ at: h.at, calls: [h.call] })
    }
    const last = blocks.at(-1)
    if (last && last.at === world.clock) last.calls.push(...calls)
    else blocks.push({ at: world.clock, calls: [...calls] })
    return blocks
  }
  /** Runs `calls` after the history at the current simulated time; returns their results. */
  world.sim = async (calls) => {
    const blocks = blocksFor(calls)
    const out = await rpc('eth_simulateV1', [{ blockStateCalls: blocks.map((b) => ({ blockOverrides: { time: toHex(BASE_TIME + b.at) }, calls: b.calls })), validation: false }, PIN])
    const flat = out.flatMap((b) => b.calls)
    flat.slice(0, history.length).forEach((r, i) => { if (r.status !== '0x1') throw new Error(`history transaction ${i} (${history[i].label}) no longer succeeds: ${JSON.stringify(r.error)}`) })
    return flat.slice(history.length)
  }
  /** Adds a transaction to the history after checking that it succeeds there. */
  world.push = async (label, from, to, data) => {
    const [r] = await world.sim([{ from, to, input: data }])
    if (r.status !== '0x1') throw revertError(r)
    history.push({ at: world.clock, label, call: { from, to, input: data } })
    return r
  }
  /** What the core, a token or the controller answers at the current simulated state. */
  world.read = async (address, abi, functionName, args = [], from = '0x000000000000000000000000000000000000dEaD') => {
    const [r] = await world.sim([{ from, to: address, input: enc(abi, functionName, args) }])
    if (r.status !== '0x1') throw revertError(r)
    return decodeFunctionResult({ abi, functionName, data: r.returnData })
  }
  /** The name of the error the chain answers to a call, or null when it succeeds. */
  world.refusalOf = async (from, to, data) => {
    const [r] = await world.sim([{ from, to, input: data }])
    if (r.status === '0x1') return null
    const d = decodeLidoLendRevert(r.error?.data ?? r.returnData ?? '0x')
    return d.code ?? d.message
  }
  world.balance = (token, who) => world.read(token, ERC20_ABI, 'balanceOf', [who])
  world.fund = (token, holder, to, amount) => world.push(`fund ${fmt(amount)}`, holder, token, enc(EXTRA, 'transfer', [to, amount]))
  /** Every guardian reports having scanned up to the current simulated time. */
  world.heartbeat = async () => {
    const [guardians] = await read(D.guardianSignals.address, EXTRA, 'getGuardians')
    for (const g of guardians) await world.push('guardian heartbeat', g, D.guardianSignals.address, enc(EXTRA, 'heartbeat', [g, { hash: pinBlock.hash, number: Number(BigInt(PIN)), timestamp: Number(BASE_TIME + world.clock) }, '0x']))
    return guardians
  }
  /** An EIP-1193 provider over the simulated state, for the module. */
  world.provider = {
    request: async ({ method, params }) => {
      if (method === 'eth_call') {
        const c = params[0]
        const [r] = await world.sim([{ from: c.from ?? '0x000000000000000000000000000000000000dEaD', to: c.to, input: c.data ?? c.input }])
        if (r.status !== '0x1') throw revertError(r)
        return r.returnData
      }
      if (method === 'eth_simulateV1') {
        // The module's own "approval, then action" check: its calls run after the history.
        const calls = params[0].blockStateCalls.flatMap((b) => b.calls)
        return [{ calls: await world.sim(calls) }]
      }
      // Code and the implementation slots do not change inside the simulation. The controller's
      // storage does, and cannot be read out of it: a timer read answers the real chain's record.
      if (method === 'eth_getCode') return rpc(method, [params[0], PIN])
      if (method === 'eth_getStorageAt') return rpc(method, [params[0], params[1], PIN])
      if (method === 'eth_chainId') return rpc(method, [])
      if (method === 'eth_blockNumber') return PIN
      throw new Error('the harness does not serve ' + method)
    },
  }
  /** A throwaway account whose transactions go into the history. */
  world.account = () => {
    const address = privateKeyToAccount(generatePrivateKey()).address
    const sent = []
    const account = {
      chain: 'eip155:1', address, sent,
      getAddress: async () => address,
      quoteSendTransaction: async () => ({ fee: 0n }),
      getTransactionReceipt: async (hash) => ({ hash, status: 1 }),
      sendTransaction: async (tx) => {
        if (tx.value && BigInt(tx.value) !== 0n) throw new Error('the module tried to send value')
        const res = await world.push(`module tx ${sent.length}`, address, tx.to, tx.data)
        sent.push({ to: tx.to, data: tx.data, gasUsed: BigInt(res.gasUsed) })
        return { hash: keccak256(toHex(`tx-${history.length}`)), fee: 0n }
      },
      toReadOnlyAccount: () => ({ chain: 'eip155:1', getAddress: async () => address, quoteSendTransaction: async () => ({ fee: 0n }), getTransactionReceipt: async () => undefined }),
    }
    return { address, account, sent, lend: new LidoLendProtocolEvm(account, { provider: world.provider }) }
  }
  return world
}
const refused = async (name, run, code, detail = () => '') => {
  try {
    await run()
    fail(name, 'the module did not refuse')
  } catch (e) {
    const got = e instanceof LidoLendRefusalError ? e.code : e?.code ?? e?.message
    check(name, got === code, got === code ? detail(e) : `got ${got}: ${String(e?.message).slice(0, 160)}`)
    return e
  }
}
const params = D.marketParams
const WETH = D.loan.address, WSTETH = D.collateral.address, CORE = D.core.address, VAULT = D.vault.address

try {
  // ── a. Lender ──────────────────────────────────────────────────────────────────────────────
  console.log('# a. lender: supply, withdraw, withdraw everything (eth_simulateV1, throwaway address)')
  const w = makeWorld()
  const me = w.account()
  await w.fund(WETH, WETH_HOLDER, me.address, 30n * E18)
  eq('funded 30 WETH by a transfer out of a real holder inside the simulation', await w.balance(WETH, me.address), 30n * E18)
  const sq = await me.lend.quoteSupply({ amount: 10n * E18 })
  check('quoteSupply(10 WETH): one approval, proven by simulating approval + deposit', sq.approvals === 1 && sq.proven === 'simulated' && me.sent.length === 0, `shares ${fmt(sq.shares)}`)
  await me.lend.supply({ amount: 10n * E18 })
  eq('supply: two transactions (approve, deposit)', me.sent.length, 2, `gas ${me.sent.map((t) => t.gasUsed).join(' + ')}`)
  eq('supply: WETH left the wallet exactly', await w.balance(WETH, me.address), 20n * E18)
  eq('supply: shares minted equal the quote', await w.balance(VAULT, me.address), sq.shares)
  eq('supply: no allowance is left to the vault', await w.read(WETH, ERC20_ABI, 'allowance', [me.address, VAULT]), 0n)
  const lp = await me.lend.getLendPosition()
  check('getLendPosition: all of it is withdrawable now', lp.shares === sq.shares && lp.withdrawable === lp.assets && lp.fallbackOnly === 0n, `worth ${fmt(lp.assets)} WETH`)
  const wq = await me.lend.quoteWithdraw({ amount: 4n * E18 })
  await me.lend.withdraw({ amount: 4n * E18 })
  eq('withdraw(4 WETH): the wallet received exactly 4 WETH', await w.balance(WETH, me.address), 24n * E18)
  eq('withdraw(4 WETH): shares burned equal the quote', sq.shares - (await w.balance(VAULT, me.address)), wq.shares)
  w.clock += 3600n
  const mq = await me.lend.quoteWithdraw({ amount: 'max' })
  await me.lend.withdraw({ amount: 'max' })
  eq('an hour later, withdraw(max): the wallet received what the quote said', (await w.balance(WETH, me.address)) - 24n * E18, mq.assets, `${fmt(mq.assets)} WETH for 6 deposited (interest)`)
  eq('withdraw(max): no shares are left', await w.balance(VAULT, me.address), 0n)
  check('withdraw(max) paid at least the 6 WETH that were left', mq.assets >= 6n * E18 - 2n)

  // ── b. A shortage, then the fallback exit ──────────────────────────────────────────────────
  console.log('# b. a second address borrows almost all free liquidity; the lender exits by fallbackExit')
  await me.lend.supply({ amount: 10n * E18 })
  // The second address acts by plain calls to the token and the core: this step only prepares the shortage.
  const drainer = w.account().address
  const liquidityBefore = (await me.lend.getMarket()).liquidity
  // Collateral for the whole liquidity at about 55 % LTV, so this address is not the riskiest borrower.
  const collateral = ((liquidityBefore * E18 * E18) / (market.price / E18) / (6n * E18 / 10n) / E18 + 10n) * E18
  if ((await w.balance(WSTETH, WSTETH_HOLDER)) < collateral) throw Object.assign(new Error('the wstETH holder no longer holds enough'), { thirdParty: true })
  await w.fund(WSTETH, WSTETH_HOLDER, drainer, collateral)
  await w.push('approve', drainer, WSTETH, enc(ERC20_ABI, 'approve', [CORE, collateral]))
  await w.push('supplyCollateral', drainer, CORE, enc(CORE_ABI, 'supplyCollateral', [params, collateral, drainer, '0x']))
  let dp = await me.lend.getBorrowPosition(drainer)
  check('getBorrowPosition of the second address: its collateral is activating, with an unlock time', dp.activating === collateral && dp.active === 0n && dp.maturity === 'waiting-time' && dp.unlockTime > BASE_TIME + w.clock, `${fmt(collateral)} wstETH, unlock in ${dp.unlockTime - BASE_TIME - w.clock} s`)
  w.clock = dp.unlockTime - BASE_TIME + 60n
  const guardians = await w.heartbeat()
  console.log(`# simulated: ${w.clock} s later, ${guardians.length} guardian(s) report a heartbeat (impersonated inside the simulation)`)
  dp = await me.lend.getBorrowPosition(drainer)
  check('after the delay and a guardian heartbeat the module counts the collateral as active', dp.maturity === 'matured' && dp.active === collateral && dp.stored.activating === collateral, `maturity ${dp.maturity}; the controller still stores it as activating`)
  const free = (await me.lend.getMarket()).liquidity
  const take = free - 3n * E18
  eq('getBorrowPosition: what it could borrow is capped by the free liquidity', dp.maxBorrow, free)
  await w.push('borrow', drainer, CORE, enc(CORE_ABI, 'borrow', [params, take, 0n, drainer, drainer]))
  eq('the second address borrowed all free liquidity but 3 WETH', await w.balance(WETH, drainer), take, `${fmt(take)} WETH of ${fmt(free)} free`)
  const price = (await me.lend.getMarket()).price

  const short = await me.lend.getLendPosition()
  check('the lender can now withdraw only part of its position', short.withdrawable < short.assets && short.fallbackOnly === short.assets - short.withdrawable, `worth ${fmt(short.assets)} WETH, withdrawable ${fmt(short.withdrawable)}, fallback only ${fmt(short.fallbackOnly)}`)
  const e = await refused('withdraw(max) is refused with ExceedsWithdrawable and names fallbackExit', () => me.lend.quoteWithdraw({ amount: 'max' }), 'ExceedsWithdrawable', (x) => `withdrawable ${fmt(x.withdrawable)}, alternative ${x.alternative}`)
  check('… the refusal states the withdrawable amount and the alternative', e?.withdrawable === short.withdrawable && e?.alternative === 'fallbackExit')
  eq('… and the vault refuses the same redeem', await w.refusalOf(me.address, VAULT, enc(VAULT_ABI, 'redeem', [short.shares, me.address, me.address])), 'ERC4626ExceededMaxRedeem')
  const sentBefore = me.sent.length
  const fq = await me.lend.quoteFallbackExit({ shares: 'max' })
  check('quoteFallbackExit: WETH for the free liquidity, wstETH for the rest', fq.loanAssets === short.withdrawable && fq.collateralSeized > 0n && fq.complete && me.sent.length === sentBefore, `${fmt(fq.loanAssets)} WETH + ${fmt(fq.collateralSeized)} wstETH for ${fmt(fq.debtCanceled)} WETH of cancelled debt`)
  const worth = fq.loanAssets + collateralValue(fq.collateralSeized, price)
  check('quoteFallbackExit: at the oracle rate the payout is worth the shares', short.assets - worth >= 0n && (short.assets - worth) * 1_000_000n < short.assets, `worth ${fmt(worth)} WETH for shares worth ${fmt(short.assets)}`)
  await refused('a floor above the proof refuses the exit (FloorNotMet)', () => me.lend.quoteFallbackExit({ shares: 'max', minLoanAssets: fq.loanAssets + 1n }), 'FloorNotMet')
  const wethBefore = await w.balance(WETH, me.address), wstBefore = await w.balance(WSTETH, me.address)
  await me.lend.fallbackExit({ shares: 'max', minLoanAssets: fq.loanAssets, minSharesBurned: fq.sharesBurned })
  eq('fallbackExit: one transaction', me.sent.length, sentBefore + 1, `gas ${me.sent.at(-1).gasUsed}`)
  eq('fallbackExit: WETH received equals the quote', (await w.balance(WETH, me.address)) - wethBefore, fq.loanAssets)
  eq('fallbackExit: wstETH received equals the quote', (await w.balance(WSTETH, me.address)) - wstBefore, fq.collateralSeized)
  eq('fallbackExit: every share is burned', await w.balance(VAULT, me.address), 0n)

  // ── c. Borrower rules ──────────────────────────────────────────────────────────────────────
  console.log('# c. borrower rules, each against what the core answers to the same call')
  const w2 = makeWorld()
  const b = w2.account()
  await w2.fund(WSTETH, WSTETH_HOLDER, b.address, 40n * E18)
  await w2.fund(WETH, WETH_HOLDER, b.address, 5n * E18)
  const raw = (fn, args) => enc(CORE_ABI, fn, args)
  const approveCore = (amount) => w2.push('approve', b.address, WSTETH, enc(ERC20_ABI, 'approve', [CORE, amount]))
  await approveCore(100n * E18) // so the core's own answer to a collateral call is about the rule, not the allowance
  const half = E18 / 2n
  await refused('supplyCollateral(0.5 wstETH): the module refuses DepositTooSmall', () => b.lend.quoteSupplyCollateral({ amount: half }), 'DepositTooSmall', (x) => `minimum ${fmt(x.limit)}`)
  eq('… and the core refuses it', await w2.refusalOf(b.address, CORE, raw('supplyCollateral', [params, half, b.address, '0x'])), 'DepositTooSmall')
  const dq = await b.lend.quoteSupplyCollateral({ amount: 2n * E18 })
  check('quoteSupplyCollateral(2 wstETH): held as dust, with a warning', dq.bucket === 'dust' && dq.unlockTime === null && dq.warnings.length === 1 && dq.proven === 'call')
  await b.lend.supplyCollateral({ amount: 2n * E18 })
  let pos = await w2.read(D.controller.address, CONTROLLER_ABI, 'positionOf', [b.address])
  check('supplyCollateral(2): the controller holds 2 wstETH as dust', pos.dust === 2n * E18 && pos.activating === 0n && pos.active === 0n)
  await refused('3 more onto the dust: the module refuses DustNotResolved', () => b.lend.quoteSupplyCollateral({ amount: 3n * E18 }), 'DustNotResolved', (x) => `at least ${fmt(x.limit)}`)
  eq('… and the core refuses it', await w2.refusalOf(b.address, CORE, raw('supplyCollateral', [params, 3n * E18, b.address, '0x'])), 'DustNotResolved')
  const aq = await b.lend.quoteSupplyCollateral({ amount: 10n * E18 })
  await b.lend.supplyCollateral({ amount: 10n * E18 })
  pos = await w2.read(D.controller.address, CONTROLLER_ABI, 'positionOf', [b.address])
  check('10 more: dust and deposit enter the timer together (12 wstETH activating)', pos.activating === 12n * E18 && pos.dust === 0n && aq.bucket === 'activating')
  eq("… the controller's unlock time equals the module's estimate", pos.unlockTime, aq.unlockTime, `delay ${aq.delay} s`)
  await refused('a partial withdrawal of activating collateral: the module refuses InactiveCollateralNotCleared', () => b.lend.quoteWithdrawCollateral({ amount: E18 }), 'InactiveCollateralNotCleared', (x) => `at least ${fmt(x.limit)}`)
  eq('… and the core refuses it', await w2.refusalOf(b.address, CORE, raw('withdrawCollateral', [params, E18, b.address, b.address])), 'InactiveCollateralNotCleared')

  // No heartbeat from here on: the guardians' frontier stays where mainnet left it.
  w2.clock = aq.unlockTime - BASE_TIME + 3600n
  let bp = await b.lend.getBorrowPosition()
  check('an hour after the unlock time without a guardian heartbeat the collateral is not active', bp.maturity !== 'matured' && bp.active === 0n && bp.maxBorrow === 0n, `maturity ${bp.maturity} (the simulation cannot serve the controller's storage, so the timer's start is unknown to the module here)`)
  const early = await b.lend.quoteBorrow({ amount: E18 }).then(() => null, (x) => x)
  check('… a borrow is refused: by the module, or by its eth_call proof with the core\'s error', early?.code === 'CollateralNotMatured' || early?.code === 'InsufficientActiveCollateral', `code ${early?.code}`)
  eq('… and the core refuses it', await w2.refusalOf(b.address, CORE, raw('borrow', [params, E18, 0n, b.address, b.address])), 'InsufficientActiveCollateral')
  w2.clock = aq.unlockTime - aq.delay - BASE_TIME + market.activation.maxGuardiansQuorumDelay + 60n
  console.log(`# simulated: ${w2.clock} s after the pinned block (the ${market.activation.maxGuardiansQuorumDelay} s guardian fallback has passed), no heartbeat`)
  const fbq = await b.lend.quoteBorrow({ amount: 2n * E18 })
  await b.lend.borrow({ amount: 2n * E18 })
  eq('after the guardian fallback the borrow goes through without a heartbeat', (await w2.balance(WETH, b.address)) - 5n * E18, 2n * E18, `health ${fbq.healthAfter.toFixed(3)}`)
  pos = await w2.read(D.controller.address, CONTROLLER_ABI, 'positionOf', [b.address])
  check('… and the controller now counts the 12 wstETH as active', pos.active === 12n * E18 && pos.activating === 0n)

  await refused('withdrawCollateral(5) would leave 7 active with debt: the module refuses BelowActivationFloor', () => b.lend.quoteWithdrawCollateral({ amount: 5n * E18 }), 'BelowActivationFloor', (x) => `at most ${fmt(x.limit)}`)
  eq('… and the core refuses it', await w2.refusalOf(b.address, CORE, raw('withdrawCollateral', [params, 5n * E18, b.address, b.address])), 'InsufficientActiveCollateral')
  await refused('borrow above the active collateral: the module refuses InsufficientCollateral', () => b.lend.quoteBorrow({ amount: 13n * E18 }), 'InsufficientCollateral', (x) => `at most ${fmt(x.limit)} more`)
  eq('… and the core refuses it', await w2.refusalOf(b.address, CORE, raw('borrow', [params, 13n * E18, 0n, b.address, b.address])), 'InsufficientActiveCollateral')
  bp = await b.lend.getBorrowPosition()
  eq('getBorrowPosition: at most 2 wstETH can leave (the 10 wstETH floor binds)', bp.maxWithdrawCollateral, 2n * E18)
  eq('… and the core accepts exactly that', await w2.refusalOf(b.address, CORE, raw('withdrawCollateral', [params, 2n * E18, b.address, b.address])), null)

  // A top-up under the threshold is dust even on a position with active collateral.
  const tq = await b.lend.quoteSupplyCollateral({ amount: 5n * E18 })
  await b.lend.supplyCollateral({ amount: 5n * E18 })
  pos = await w2.read(D.controller.address, CONTROLLER_ABI, 'positionOf', [b.address])
  check('a 5 wstETH top-up onto 12 active is held as dust, as the module said', tq.bucket === 'dust' && pos.dust === 5n * E18 && pos.active === 12n * E18)
  await refused('… after which a withdrawal of 1 wstETH is refused (the dust must leave whole)', () => b.lend.quoteWithdrawCollateral({ amount: E18 }), 'InactiveCollateralNotCleared')
  eq('… and the core refuses it', await w2.refusalOf(b.address, CORE, raw('withdrawCollateral', [params, E18, b.address, b.address])), 'InactiveCollateralNotCleared')

  await refused('repay above the debt: the module refuses ExceedsDebt', () => b.lend.quoteRepay({ amount: 3n * E18 }), 'ExceedsDebt')
  w2.clock += 30n * 86_400n
  const rq = await b.lend.quoteRepay({ amount: 'max' })
  const wethB = await w2.balance(WETH, b.address)
  const before = b.sent.length
  const rr = await b.lend.repay({ amount: 'max' })
  check('30 days later, repay(max): approve, repay by shares, revoke', b.sent.length === before + 3 && rr.revokeHash !== undefined, `debt ${fmt(rq.debt)} WETH`)
  eq('repay(max): the wallet paid exactly the debt of that block', wethB - (await w2.balance(WETH, b.address)), rq.debt)
  eq('repay(max): no borrow shares are left', (await w2.read(CORE, CORE_ABI, 'position', [D.marketId, b.address]))[1], 0n)
  eq('repay(max): no WETH allowance is left to the core', await w2.read(WETH, ERC20_ABI, 'allowance', [b.address, CORE]), 0n)
  const xq = await b.lend.quoteWithdrawCollateral({ amount: 'max' })
  await b.lend.withdrawCollateral({ amount: 'max' })
  check('withdrawCollateral(max) without debt returns all 17 wstETH, dust included', xq.amount === 17n * E18 && xq.inactiveCleared === 5n * E18 && (await w2.balance(WSTETH, b.address)) === 40n * E18)

  // ── d. Pause, freeze, ban ──────────────────────────────────────────────────────────────────
  console.log('# d. collateral, heartbeat, borrow; then ban, freeze and pause applied inside the simulation by the addresses that hold those powers')
  const w3 = makeWorld()
  const g = w3.account()
  await w3.fund(WSTETH, WSTETH_HOLDER, g.address, 20n * E18)
  await w3.fund(WETH, WETH_HOLDER, g.address, 20n * E18)
  await g.lend.supply({ amount: 5n * E18 })
  const gq = await g.lend.quoteSupplyCollateral({ amount: 20n * E18 })
  check('quoteSupplyCollateral(20 wstETH): one approval, proven by simulating approval + deposit', gq.approvals === 1 && gq.proven === 'simulated' && gq.bucket === 'activating')
  await g.lend.supplyCollateral({ amount: 20n * E18 })
  eq('supplyCollateral: no wstETH allowance is left to the core', await w3.read(WSTETH, ERC20_ABI, 'allowance', [g.address, CORE]), 0n)
  const unlock = (await g.lend.getBorrowPosition()).unlockTime
  eq("supplyCollateral: the controller's unlock time equals the module's estimate", unlock, gq.unlockTime, `delay ${gq.delay} s`)
  await refused('borrow before the delay has passed: the module refuses CollateralNotMatured', () => g.lend.quoteBorrow({ amount: E18 }), 'CollateralNotMatured', (x) => `until ${x.until}`)
  eq('… and the core refuses it', await w3.refusalOf(g.address, CORE, enc(CORE_ABI, 'borrow', [params, E18, 0n, g.address, g.address])), 'InsufficientActiveCollateral')
  w3.clock = unlock - BASE_TIME + 60n
  const signers = await w3.heartbeat()
  const gp = await g.lend.getBorrowPosition()
  check('after the delay and a guardian heartbeat the collateral is active for the module', gp.maturity === 'matured' && gp.active === 20n * E18 && gp.maxBorrow > 0n, `could borrow ${fmt(gp.maxBorrow)} WETH`)
  const gb = await g.lend.quoteBorrow({ amount: 7n * E18 })
  const wethG = await w3.balance(WETH, g.address)
  await g.lend.borrow({ amount: 7n * E18 })
  eq('borrow(7 WETH): the wallet received exactly the amount', (await w3.balance(WETH, g.address)) - wethG, 7n * E18)
  const gAfter = await w3.read(D.controller.address, CONTROLLER_ABI, 'positionOf', [g.address])
  eq("borrow: the controller's debt equals the module's debtAfter", gAfter.debtAssets, gb.debtAfter)
  eq('borrow: the controller applied the maturity (nothing is stored as activating)', gAfter.activating, 0n)
  check('borrow: healthAfter matches the collateral and debt on chain', Math.abs(gb.healthAfter - Number(maxDebt(20n * E18, (await g.lend.getMarket()).price, params.lltv) * 1_000_000n / gAfter.debtAssets) / 1e6) < 1e-5, `health ${gb.healthAfter.toFixed(4)}, LTV ${(gb.ltvAfter * 100).toFixed(2)} %`)
  const role = async (name) => read(D.controller.address, EXTRA, 'getRoleMember', [await read(D.controller.address, EXTRA, name), 0n])
  const freezer = await role('FREEZER_ROLE'), pauser = await role('PAUSER_ROLE')
  // Ban: the guardians flag the address (quorum reached → banned).
  const banned = makeWorldFrom(w3)
  for (const s of signers) await banned.push('flag', s, D.guardianSignals.address, enc(EXTRA, 'flag', [D.marketId, s, [g.address]]))
  const gl = (world) => new LidoLendProtocolEvm(g.account, { provider: world.provider })
  check('ban: getBorrowPosition reports it', (await gl(banned).getBorrowPosition()).banned === true)
  await refused('ban: the module refuses a borrow with AddressBanned', () => gl(banned).quoteBorrow({ amount: E18 }), 'AddressBanned')
  eq('… and the core refuses it', await banned.refusalOf(g.address, CORE, enc(CORE_ABI, 'borrow', [params, E18, 0n, g.address, g.address])), 'AddressBanned')
  check('ban: a repayment is still quoted', (await gl(banned).quoteRepay({ amount: E18 })).repaid === E18)
  // Freeze.
  const frozen = makeWorldFrom(w3)
  await frozen.push('freeze', freezer, D.controller.address, enc(EXTRA, 'freeze'))
  check('freeze: getMarket reports it', (await gl(frozen).getMarket()).isFrozen === true, `frozen by ${freezer}`)
  await refused('freeze: the module refuses a borrow with MarketFrozen', () => gl(frozen).quoteBorrow({ amount: E18 }), 'MarketFrozen')
  eq('… and the core refuses it', await frozen.refusalOf(g.address, CORE, enc(CORE_ABI, 'borrow', [params, E18, 0n, g.address, g.address])), 'MarketIsFrozen')
  await refused('freeze: the module refuses a collateral withdrawal while debt remains', () => gl(frozen).quoteWithdrawCollateral({ amount: E18 }), 'MarketFrozen')
  eq('… and the core refuses it', await frozen.refusalOf(g.address, CORE, enc(CORE_ABI, 'withdrawCollateral', [params, E18, g.address, g.address])), 'MarketIsFrozen')
  check('freeze: a withdrawal from the vault is still quoted', (await gl(frozen).quoteWithdraw({ amount: E18 })).assets === E18)
  // Pause.
  const paused = makeWorldFrom(w3)
  await paused.push('pause', pauser, D.controller.address, enc(EXTRA, 'pauseFor', [3600n]))
  const pm = await gl(paused).getMarket()
  check('pause: getMarket reports it with its end', pm.isPaused && pm.pausedUntil === BASE_TIME + paused.clock + 3600n && pm.supplyRoom === 0n, `paused by ${pauser}`)
  for (const [name, run] of [['withdraw', () => gl(paused).quoteWithdraw({ amount: E18 })], ['fallbackExit', () => gl(paused).quoteFallbackExit({ shares: 'max' })], ['repay', () => gl(paused).quoteRepay({ amount: E18 })], ['supply', () => gl(paused).quoteSupply({ amount: E18 })], ['borrow', () => gl(paused).quoteBorrow({ amount: E18 })]]) {
    await refused(`pause: the module refuses ${name} with MarketPaused`, run, 'MarketPaused')
  }
  eq('… and the vault refuses a redeem', await paused.refusalOf(g.address, VAULT, enc(VAULT_ABI, 'redeem', [E18, g.address, g.address])), 'ERC4626ExceededMaxRedeem')
  eq('… and the core refuses a repayment', await paused.refusalOf(g.address, CORE, enc(CORE_ABI, 'repay', [params, 0n, 1_000_000n, g.address, '0x'])), 'ResumedExpected')
} catch (e) {
  if (e?.thirdParty) warn(String(e.message))
  else { fail('the simulated run stopped', String(e?.stack ?? e).slice(0, 600)) }
}
finish()

/** A world that starts with another world's history and clock (a branch of it). */
function makeWorldFrom(other) {
  const w = makeWorld()
  w.history.push(...other.history)
  w.clock = other.clock
  return w
}

function finish() {
  console.log(`# ${failures === 0 ? 'all checks passed' : `${failures} check(s) FAILED`}${warnings ? `, ${warnings} warning(s)` : ''} · no transaction was sent, nothing was signed`)
  process.exit(failures === 0 ? 0 : 1)
}
