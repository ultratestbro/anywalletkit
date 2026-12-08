#!/usr/bin/env node
// Read-only check of the Trueo module against Base mainnet. Nothing is signed with a real key and
// nothing is sent: the only key is a throwaway one made for the run, and every "transaction" is an
// eth_call or an eth_simulateV1 against the live state with a state override.
//
//   1. Pins: code at every pinned address and its hash, the manager proxy's implementation and owner,
//      the market implementations' VERSION, the hooks' fee and PoolManager, the TYD vault's clone
//      code / apiVersion / asset, Uniswap's linkage, and Sourcify's verdict on Trueo's contracts.
//   2. Markets: every market the manager lists is an EIP-1167 clone of a pinned implementation; the
//      module lists the open ones; status, collateral and hook counts.
//   3. Quotes: buys of 1 / 10 / 100 TYD and a sell on several open markets, through the module.
//   4. Execution, from a throwaway address that holds only what a state override gives it:
//      a. eth_call with the token balance AND the allowances written by storage override (slots found
//         by probing): the module's own buy / sell / split / merge run end to end, signature included.
//      b. eth_simulateV1 with only the balance overridden: every transaction the module sends, approvals
//         first, in one simulated block, with balances read before and after. A buy and a sell must
//         spend exactly the input and return at least the minimum; split / merge / redeem / the
//         cancelled refund / the vault deposit and redemption must move the quoted amounts.
//
// A fact about third-party state that is not a module failure (a hook fee that moved, a pool too thin
// for a size, a Sourcify outage) prints `WARN … (third-party state, not a module failure)`, which
// scripts/watch/canary.mjs reports as a warning; the run still exits 0. A failed check exits 1.
//
// RPC: TRUEO_RPC (default https://base-rpc.publicnode.com, then https://mainnet.base.org). The
// endpoint must accept eth_call state overrides; eth_simulateV1 is used when it is there (both
// public endpoints have it, 2026-12-08). TRUEO_HOLDER names an address whose positions are read.
import { createMockAccount } from '@anywalletkit/conformance'
import {
  createPublicClient, decodeFunctionResult, encodeAbiParameters, encodeFunctionData, fallback, formatUnits, getAddress, http, keccak256, pad, parseAbi, toHex,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import {
  ERC20_ABI, HOOK_ABI, MANAGER_ABI, MARKET_ABI, MULTICALL3, OUTCOME_DECIMALS, PERMIT2_ABI, TRUEO_HOOKS, TRUEO_LEGACY_ROUTER, TRUEO_MANAGER, TRUEO_MANAGER_IMPLEMENTATION,
  TRUEO_MANAGER_IMPLEMENTATION_CODEHASH, TRUEO_MASTERCOPIES, TRUEO_OWNER_SAFE, TRUEO_UNISWAP, TYD, TYD_ABI, TYD_API_VERSION, TrueoPredictionProtocolEvm, TrueoRefusalError, USDC,
  YEARN_VAULT_V3, YEARN_VAULT_V3_CODEHASH, claimableOf, decodeTrade, eip1167Code,
} from '../dist/index.js'

const RPCS = process.env.TRUEO_RPC ? [process.env.TRUEO_RPC] : ['https://base-rpc.publicnode.com', 'https://mainnet.base.org']
const HOLDER = process.env.TRUEO_HOLDER
const base = createPublicClient({ transport: RPCS.length === 1 ? http(RPCS[0], { timeout: 30_000, retryCount: 3 }) : fallback(RPCS.map((u) => http(u, { timeout: 30_000, retryCount: 2 }))) })
const E6 = 10n ** 6n, E18 = 10n ** 18n
const tyd = (x) => formatUnits(x, 6), sh = (x) => Number(formatUnits(x, OUTCOME_DECIMALS)).toFixed(6)
let checks = 0, warnings = 0
const started = Date.now()
let lap = started
/** Prints how long a section took. */
const section = (name) => { console.log(`   [${name}: ${((Date.now() - lap) / 1000).toFixed(1)} s]`); lap = Date.now() }
const ok = (cond, what) => { checks++; if (!cond) throw new Error(`CHECK FAILED: ${what}`) }
const warn = (what) => { warnings++; console.log(`   WARN ${what} (third-party state, not a module failure)`) }
const sameAddr = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase()
const read = (address, abi, functionName, args = []) => base.readContract({ address, abi, functionName, args })
// ── 1. pins ──────────────────────────────────────────────────────────────────────────────────────
const head = await base.getBlock()
console.log(`--- Trueo on Base, block ${head.number} (${new Date(Number(head.timestamp) * 1000).toISOString()}), RPC ${RPCS.join(', ')}`)
ok((await base.getChainId()) === 8453, 'the RPC is on Base (8453)')

const codeHash = async (address) => { const code = await base.getCode({ address }); return code && code !== '0x' ? { code, hash: keccak256(code), size: (code.length - 2) / 2 } : { code: '0x', hash: '0x', size: 0 } }
const IMPL_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc'
const implSlot = await base.getStorageAt({ address: TRUEO_MANAGER, slot: IMPL_SLOT })
const liveImpl = getAddress(`0x${implSlot.slice(26)}`)
console.log('--- pins')
if (liveImpl !== TRUEO_MANAGER_IMPLEMENTATION) {
  // An upgrade is the Safe's to make and does not stop the module: it must be re-read by a person.
  warn(`the manager's implementation is ${liveImpl}, pinned ${TRUEO_MANAGER_IMPLEMENTATION}: the manager was upgraded; re-read it and re-pin`)
} else {
  ok((await codeHash(liveImpl)).hash === TRUEO_MANAGER_IMPLEMENTATION_CODEHASH, 'the manager implementation has the pinned code hash')
}
const [owner, managerToken, managerPaused, count] = await Promise.all([read(TRUEO_MANAGER, MANAGER_ABI, 'owner'), read(TRUEO_MANAGER, MANAGER_ABI, 'paymentToken'), read(TRUEO_MANAGER, MANAGER_ABI, 'paused'), read(TRUEO_MANAGER, MANAGER_ABI, 'numberOfActiveMarkets')])
if (!sameAddr(owner, TRUEO_OWNER_SAFE)) warn(`the manager's owner is ${owner}, pinned ${TRUEO_OWNER_SAFE}`)
const SAFE_ABI = parseAbi(['function getThreshold() view returns (uint256)', 'function getOwners() view returns (address[])'])
const [threshold, owners] = await Promise.all([read(owner, SAFE_ABI, 'getThreshold').catch(() => null), read(owner, SAFE_ABI, 'getOwners').catch(() => null)])
ok(sameAddr(managerToken, TYD), "the manager's paymentToken() is TYD")
console.log(`   manager ${TRUEO_MANAGER} → implementation ${liveImpl} · owner ${owner} (Safe ${threshold ?? '?'} of ${owners?.length ?? '?'}) · paused ${managerPaused} · ${count} markets`)
if (managerPaused) warn('the manager is paused: no split, merge or redeem')

const VERSION_ABI = parseAbi(['function VERSION() view returns (string)'])
for (const m of TRUEO_MASTERCOPIES) {
  const [c, version] = await Promise.all([codeHash(m.address), read(m.address, VERSION_ABI, 'VERSION')])
  ok(c.hash === m.codeHash, `market implementation ${m.version} has the pinned code hash`)
  ok(version === m.version, `market implementation ${m.address} answers VERSION ${m.version}`)
  console.log(`   market implementation ${m.version} (${m.kind}) ${m.address} · ${c.size} bytes · code hash ok`)
}
for (const h of TRUEO_HOOKS) {
  const [c, fee, pm, validator, orderManager, feeCollector] = await Promise.all([codeHash(h.address), read(h.address, HOOK_ABI, 'feeNumerator'), read(h.address, HOOK_ABI, 'poolManager'), read(h.address, HOOK_ABI, 'swapValidator'), read(h.address, HOOK_ABI, 'orderManager'), read(h.address, HOOK_ABI, 'feeCollector')])
  ok(c.hash === h.codeHash, `hook ${h.version} has the pinned code hash`)
  ok(sameAddr(pm, TRUEO_UNISWAP.poolManager), `hook ${h.version} is bound to the pinned PoolManager`)
  console.log(`   hook ${h.version} ${h.address} · ${c.size} bytes · feeNumerator ${fee} (${Number(fee) / 100} %) · validator ${validator} · orderManager ${orderManager} · feeCollector ${feeCollector}`)
  if (Number(fee) !== h.feeBpsAtPin) warn(`hook ${h.version} now takes ${Number(fee) / 100} %, it took ${h.feeBpsAtPin / 100} % when pinned`)
}
{
  const [clone, impl, apiVersion, asset, decimals, symbol, usdcDecimals] = await Promise.all([codeHash(TYD), codeHash(YEARN_VAULT_V3), read(TYD, TYD_ABI, 'apiVersion'), read(TYD, TYD_ABI, 'asset'), read(TYD, TYD_ABI, 'decimals'), read(TYD, TYD_ABI, 'symbol'), read(USDC, ERC20_ABI, 'decimals')])
  ok(clone.code.toLowerCase() === eip1167Code(YEARN_VAULT_V3), 'TYD is the EIP-1167 clone of the pinned Yearn VaultV3')
  ok(impl.hash === YEARN_VAULT_V3_CODEHASH, 'the Yearn VaultV3 implementation has the pinned code hash')
  ok(apiVersion === TYD_API_VERSION && sameAddr(asset, USDC) && decimals === 6 && symbol === 'TYD' && usdcDecimals === 6, 'TYD: apiVersion 3.0.4, asset USDC, 6 decimals, symbol TYD; USDC has 6 decimals')
  const [totalAssets, totalIdle, totalDebt, isShutdown, perOne] = await Promise.all([read(TYD, TYD_ABI, 'totalAssets'), read(TYD, TYD_ABI, 'totalIdle'), read(TYD, TYD_ABI, 'totalDebt'), read(TYD, TYD_ABI, 'isShutdown'), read(TYD, TYD_ABI, 'convertToAssets', [E6])])
  console.log(`   TYD ${TYD} · clone of ${YEARN_VAULT_V3} (${impl.size} bytes) · apiVersion ${apiVersion} · 1 TYD = ${tyd(perOne)} USDC · totalAssets ${tyd(totalAssets)} (idle ${tyd(totalIdle)}, lent ${tyd(totalDebt)}) · shutdown ${isShutdown}`)
  if (isShutdown) warn('TYD is shut down: deposits are refused')
}
{
  const LINK = parseAbi(['function poolManager() view returns (address)'])
  const [router, quoter, view, legacy, routerCode, permit2, multicall] = await Promise.all([
    read(TRUEO_UNISWAP.universalRouter, LINK, 'poolManager'), read(TRUEO_UNISWAP.quoter, LINK, 'poolManager'), read(TRUEO_UNISWAP.stateView, LINK, 'poolManager'), read(TRUEO_LEGACY_ROUTER, LINK, 'poolManager'),
    codeHash(TRUEO_UNISWAP.universalRouter), codeHash(TRUEO_UNISWAP.permit2), codeHash(MULTICALL3),
  ])
  ok([router, quoter, view, legacy].every((a) => sameAddr(a, TRUEO_UNISWAP.poolManager)), 'the routers, the quoter and the StateView are linked to the pinned PoolManager')
  ok(routerCode.hash === TRUEO_UNISWAP.routerCodehash, 'the Universal Router has the pinned code hash (2.1.2)')
  ok(permit2.size > 0 && multicall.size > 0, 'Permit2 and Multicall3 have code')
  console.log(`   Uniswap v4: router ${TRUEO_UNISWAP.universalRouter} (${routerCode.size} bytes, code hash ok), quoter, StateView → PoolManager ${TRUEO_UNISWAP.poolManager}; Permit2 ${permit2.size} bytes`)
}
// Sourcify's verdict on Trueo's own contracts (an outage is a warning, a lost match a failure).
{
  const expected = [[liveImpl, 'manager implementation'], ...TRUEO_MASTERCOPIES.map((m) => [m.address, `market implementation ${m.version}`]), ...TRUEO_HOOKS.map((h) => [h.address, `hook ${h.version}`])]
  const verdicts = []
  for (const [address, label] of expected) {
    try {
      const r = await fetch(`https://sourcify.dev/server/v2/contract/8453/${address}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15_000) })
      if (r.status === 404) { verdicts.push(`${label}: not on Sourcify`); if (address !== liveImpl || liveImpl === TRUEO_MANAGER_IMPLEMENTATION) ok(false, `${label} ${address} is verified on Sourcify`); continue }
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      const j = await r.json()
      ok(j.runtimeMatch === 'exact_match' || j.runtimeMatch === 'match', `${label} ${address} is verified on Sourcify (runtime ${j.runtimeMatch})`)
      verdicts.push(`${label}: ${j.runtimeMatch}`)
    } catch (e) {
      if (String(e.message).startsWith('CHECK FAILED')) throw e
      warn(`Sourcify did not answer for the ${label} (${String(e.message).slice(0, 60)})`)
    }
  }
  console.log(`   Sourcify · ${verdicts.join(' · ')}`)
}

section('pins')

// ── 2. markets ───────────────────────────────────────────────────────────────────────────────────
console.log('--- markets')
const n = Number(count)
const aggregate = async (calls, perCall = 300) => {
  const out = []
  for (let i = 0; i < calls.length; i += perCall) {
    const part = calls.slice(i, i + perCall)
    const res = await read(MULTICALL3, parseAbi(['struct Call3 { address target; bool allowFailure; bytes callData; }', 'struct Result { bool success; bytes returnData; }', 'function aggregate3(Call3[] calls) payable returns (Result[] returnData)']), 'aggregate3', [part.map((c) => ({ target: c.address, allowFailure: true, callData: encodeFunctionData({ abi: c.abi, functionName: c.functionName, args: c.args ?? [] }) }))])
    res.forEach((r, k) => out.push(r.success && r.returnData !== '0x' ? decodeFunctionResult({ abi: part[k].abi, functionName: part[k].functionName, data: r.returnData }) : undefined))
  }
  return out
}
const addresses = await aggregate(Array.from({ length: n }, (_, i) => ({ address: TRUEO_MANAGER, abi: MANAGER_ABI, functionName: 'getActiveMarketAddress', args: [BigInt(i)] })))
ok(addresses.every((a) => typeof a === 'string'), 'the manager answered every market address')
// The code hash of all the markets in a few calls: 1,500 eth_getCode one by one get a public endpoint to
// throttle, so a 12-byte helper (`EXTCODEHASH(calldataload(0))`), placed at an unused address by a state
// override, is asked through Multicall3. A clone's code hash is the hash of the 45 bytes the module checks.
const HELPER = '0x00000000000000000000000000000000c0de4a54'
const HASH_ABI = parseAbi(['function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)'])
const hashes = []
for (let i = 0; i < addresses.length; i += 500) {
  const data = encodeFunctionData({ abi: HASH_ABI, functionName: 'aggregate3', args: [addresses.slice(i, i + 500).map((a) => ({ target: HELPER, allowFailure: false, callData: pad(a) }))] })
  const raw = await base.request({ method: 'eth_call', params: [{ to: MULTICALL3, data }, toHex(head.number), { [HELPER]: { code: '0x6000353f60005260206000f3' } }] })
  hashes.push(...decodeFunctionResult({ abi: HASH_ABI, functionName: 'aggregate3', data: raw }).map((r) => r.returnData))
}
const cloneOf = new Map(TRUEO_MASTERCOPIES.map((m) => [keccak256(eip1167Code(m.address)), m]))
// The helper is held to eth_getCode on a sample, so the shortcut cannot pass on its own.
for (const i of [0, Math.floor(n / 2), n - 1]) ok(keccak256(await base.getCode({ address: addresses[i] })) === hashes[i], `EXTCODEHASH of market ${addresses[i]} equals the hash of its eth_getCode`)
const byVersion = {}
const strangers = []
hashes.forEach((hash, i) => { const m = cloneOf.get(hash); if (m) byVersion[m.version] = (byVersion[m.version] ?? 0) + 1; else strangers.push(addresses[i]) })
if (strangers.length > 0) warn(`${strangers.length} listed markets are not clones of a pinned implementation (the module refuses them): ${strangers.slice(0, 3).join(', ')}`)
ok(strangers.length < n / 10, 'at least nine markets in ten are clones of a pinned implementation')
const facts = await aggregate(addresses.flatMap((a) => [{ address: a, abi: MARKET_ABI, functionName: 'getCurrentStatus' }, { address: a, abi: MARKET_ABI, functionName: 'winningPosition' }, { address: a, abi: MARKET_ABI, functionName: 'paymentToken' }, { address: a, abi: MARKET_ABI, functionName: 'hookAddress' }]))
const tally = (f) => addresses.reduce((m, _a, i) => { const k = f(i); m[k] = (m[k] ?? 0) + 1; return m }, {})
const NAMES = ['Created', 'OpenForResolution', 'ResolutionProposed', 'DisputeRaised', 'SetByCouncil', 'ResetByCouncil', 'EscalatedDisputeRaised', 'Finalized']
const collateralName = (t) => (sameAddr(t, TYD) ? 'TYD' : sameAddr(t, USDC) ? 'USDC' : 'other')
console.log(`   ${n} markets · clones by implementation ${JSON.stringify(byVersion)} · status ${JSON.stringify(tally((i) => NAMES[facts[i * 4]] ?? '?'))}`)
console.log(`   collateral ${JSON.stringify(tally((i) => collateralName(facts[i * 4 + 2])))} · final results ${JSON.stringify(addresses.reduce((m, _a, i) => { if (facts[i * 4] === 7) { const k = ['none', 'YES', 'NO', 'cancelled'][Number(facts[i * 4 + 1])]; m[k] = (m[k] ?? 0) + 1 } return m }, {}))}`)
const openIdx = addresses.map((_a, i) => i).filter((i) => facts[i * 4] === 0)
console.log(`   open: ${openIdx.length} · by collateral ${JSON.stringify(openIdx.reduce((m, i) => { const k = collateralName(facts[i * 4 + 2]); m[k] = (m[k] ?? 0) + 1; return m }, {}))} · by hook ${JSON.stringify(openIdx.reduce((m, i) => { const k = TRUEO_HOOKS.find((h) => sameAddr(h.address, facts[i * 4 + 3]))?.version ?? String(facts[i * 4 + 3]); m[k] = (m[k] ?? 0) + 1; return m }, {}))}`)

const reader = (address, provider = base) => new TrueoPredictionProtocolEvm(createMockAccount({ chain: 'eip155:8453', address }).toReadOnlyAccount(), { provider: { request: (a) => provider.request(a) } })
const DEAD = '0x000000000000000000000000000000000000dEaD'
const lister = reader(DEAD)
const trading = await lister.getMarkets({ status: 'trading', limit: 100 })
const supportedOpen = openIdx.filter((i) => collateralName(facts[i * 4 + 2]) !== 'other').length
ok(trading.length === Math.min(100, supportedOpen), `the module lists the ${supportedOpen} open markets in TYD / USDC (it listed ${trading.length})`)
ok(trading.every((m) => m.status === 'trading' && m.kind === 'v2' && m.collateral.symbol === 'TYD'), 'every open market is a V2 market in TYD')
const untradable = trading.filter((m) => m.notTradable)
for (const m of untradable.slice(0, 5)) warn(`open market ${m.address} does not trade: ${m.notTradable.code}`)
const tradable = trading.filter((m) => !m.notTradable)
ok(tradable.length > 0, 'at least one open market trades')
console.log(`   the module lists ${trading.length} open markets, ${tradable.length} tradable; newest: ${tradable[0].address} "${tradable[0].question.slice(0, 60)}" YES ${tradable[0].outcomes[0].price?.toFixed(4)} NO ${tradable[0].outcomes[1].price?.toFixed(4)}`)
for (const m of tradable) {
  const sum = (m.outcomes[0].price ?? 0) + (m.outcomes[1].price ?? 0)
  ok(m.outcomes.every((o) => o.price > 0 && o.price < 1.5), `${m.address}: both outcome prices are read from the pools`)
  if (sum < 0.5 || sum > 1.5) warn(`${m.address}: YES + NO price is ${sum.toFixed(3)}`)
}
// The out-of-scope market kind is refused by name.
const nestedIdx = openIdx.find((i) => collateralName(facts[i * 4 + 2]) === 'other')
if (nestedIdx !== undefined) {
  const e = await lister.getMarket(addresses[nestedIdx]).then(() => null, (x) => x)
  ok(e instanceof TrueoRefusalError && e.code === 'UnsupportedCollateral', `a market paid in another market's token (${addresses[nestedIdx]}) is refused as UnsupportedCollateral`)
  console.log(`   ${addresses[nestedIdx]} (paid in ${facts[nestedIdx * 4 + 2]}) → refused: UnsupportedCollateral`)
}

section('markets')

// ── 3. quotes ────────────────────────────────────────────────────────────────────────────────────
console.log('--- quotes (through the module; the hook fee is inside every figure)')
const collateralOf = await aggregate(tradable.map((m) => ({ address: TYD, abi: ERC20_ABI, functionName: 'balanceOf', args: [m.address] })))
const bySize = tradable.map((m, i) => ({ m, held: collateralOf[i] ?? 0n })).sort((a, b) => (a.held > b.held ? -1 : a.held < b.held ? 1 : 0))
const oldHook = bySize.find((x) => x.m.pools.yes.hook === '1.1.0')
const at = (q) => tyd(bySize[Math.min(bySize.length - 1, Math.floor(bySize.length * q))].held)
console.log(`   collateral held by the ${bySize.length} tradable markets: largest ${at(0)}, upper quartile ${at(0.25)}, median ${at(0.5)}, lower quartile ${at(0.75)}, smallest ${tyd(bySize[bySize.length - 1].held)} TYD · sum ${tyd(bySize.reduce((a, x) => a + x.held, 0n))}`)
const sample = [...new Map([bySize[0], bySize[Math.floor(bySize.length / 2)], bySize[bySize.length - 1], oldHook].filter(Boolean).map((x) => [x.m.address, x])).values()]
let quoted = 0, thin = 0
/** A buy quote, or the name of the pool-state refusal: a pool too thin for a size is a fact, not a failure. */
const tryBuy = async (m, outcome, amount) => {
  try {
    return await lister.quoteBuy({ market: m.address, outcome, amount })
  } catch (e) {
    if (e instanceof TrueoRefusalError && e.code === 'InsufficientLiquidity') return 'too thin'
    if (e?.code === 'TickOutOfBounds') return 'outside the validator\'s bounds'
    throw e
  }
}
for (const { m, held } of sample) {
  console.log(`   ${m.address} · ${tyd(held)} TYD of collateral · hook ${m.pools.yes.hook} · pool fee ${m.pools.yes.key.fee} · "${m.question.slice(0, 56)}"`)
  for (const outcome of ['yes', 'no']) {
    const line = []
    let fees = ''
    for (const size of [1n, 10n, 100n]) {
      const q = await tryBuy(m, outcome, size * E6)
      if (typeof q === 'string') { thin++; line.push(`${size}→${q}`); continue }
      ok(q.shares > 0n && q.minShares === (q.shares * 9950n) / 10_000n && q.averagePrice > 0 && q.tradeFees.length === 2 && q.spotPrice > 0, `quoteBuy ${size} TYD ${outcome} on ${m.address} is consistent`)
      quoted++
      fees = q.tradeFees.map((f) => `${f.kind} ${f.bps / 100} %`).join(' + ')
      line.push(`${size}→${sh(q.shares)} (${q.averagePrice.toFixed(4)})`)
    }
    console.log(`     buy ${outcome.toUpperCase().padEnd(3)} TYD→shares (avg price), mid ${m.outcomes[outcome === 'yes' ? 0 : 1].price.toFixed(4)}: ${line.join('  ')}${fees ? `  · fees ${fees}` : ''}`)
  }
}
ok(quoted >= 4, 'the largest markets quote buys on both outcomes')
// How large a buy the open markets take: every tradable market's YES pool asked for each size, straight
// from Uniswap's quoter in a few batched calls (the same call the module makes).
const sizes = [1n, 10n, 100n, 1000n]
const QUOTER_ABI = parseAbi(['struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }', 'struct P { PoolKey poolKey; bool zeroForOne; uint128 exactAmount; bytes hookData; }', 'function quoteExactInputSingle(P params) returns (uint256 amountOut, uint256 gasEstimate)'])
const survey = await aggregate(tradable.flatMap((m) => sizes.map((size) => ({ address: TRUEO_UNISWAP.quoter, abi: QUOTER_ABI, functionName: 'quoteExactInputSingle', args: [{ poolKey: m.pools.yes.key, zeroForOne: sameAddr(m.pools.yes.key.currency0, TYD), exactAmount: size * E6, hookData: '0x' }] }))), 40)
const fills = sizes.map((_s, i) => tradable.filter((_m, k) => survey[k * sizes.length + i] !== undefined).length)
// The survey and the module agree on the one figure both have: the largest market's 1 TYD buy.
const direct = survey[tradable.indexOf(sample[0].m) * sizes.length]
const viaModule = await tryBuy(sample[0].m, 'yes', E6)
ok(typeof viaModule !== 'string' && direct && direct[0] === viaModule.shares, 'the quoter asked directly and the module agree on the largest market\'s 1 TYD buy')
console.log(`   ${quoted} buy quotes on the sample, ${thin} sizes refused by the pool · of ${tradable.length} tradable markets a YES buy quotes for ${sizes.map((x, i) => `${x} TYD: ${fills[i]}`).join(', ')}`)
if (fills[0] < tradable.length / 2) warn(`fewer than half of the tradable markets quote a 1 TYD buy (${fills[0]} of ${tradable.length})`)
section('quotes')

// ── 4. execution under a state override ──────────────────────────────────────────────────────────
console.log('--- execution from a throwaway address (state override; nothing is sent)')
const throwaway = privateKeyToAccount(generatePrivateKey())
const ME = throwaway.address
const pinned = toHex(head.number)
const word = (v) => pad(toHex(v))
const solidity = (slot, k) => keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [k, slot]))
const solidity2 = (slot, k1, k2) => keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }], [k2, solidity(slot, k1)]))
const vyper = (slot, k) => keccak256(encodeAbiParameters([{ type: 'uint256' }, { type: 'address' }], [slot, k]))
const vyper2 = (slot, k1, k2) => keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'address' }], [vyper(slot, k1), k2]))
const callWith = (tx, override) => base.request({ method: 'eth_call', params: override ? [tx, pinned, override] : [tx, pinned] })
/** The storage slot of a balance or an allowance, found by writing a marker and reading it back. */
async function findSlot(token, layouts, readData, label) {
  const MARK = 0x5ca1ab1e_c0ffeen
  for (const [name, at] of layouts) {
    for (let slot = 0n; slot < 40n; slot++) {
      const got = await callWith({ to: token, data: readData }, { [token]: { stateDiff: { [at(slot)]: word(MARK) } } }).catch(() => '0x')
      if (got !== '0x' && BigInt(got) === MARK) return { name, slot, at: at(slot) }
    }
  }
  throw new Error(`CHECK FAILED: no storage slot found for ${label} (storage layout changed, or the RPC ignores state overrides)`)
}
const balanceData = (who) => encodeFunctionData({ abi: ERC20_ABI, functionName: 'balanceOf', args: [who] })
const allowanceData = (o, s) => encodeFunctionData({ abi: ERC20_ABI, functionName: 'allowance', args: [o, s] })
const slotsOf = async (token, label, first = 'solidity') => {
  const layouts = [['solidity', (s) => solidity(s, ME)], ['vyper', (s) => vyper(s, ME)]]
  const balance = await findSlot(token, first === 'vyper' ? layouts.reverse() : layouts, balanceData(ME), `${label} balance`)
  const probe = TRUEO_UNISWAP.permit2
  const allowance = await findSlot(token, balance.name === 'vyper' ? [['vyper', (s) => vyper2(s, ME, probe)]] : [['solidity', (s) => solidity2(s, ME, probe)]], allowanceData(ME, probe), `${label} allowance`)
  const allowanceAt = (spender) => (balance.name === 'vyper' ? vyper2(allowance.slot, ME, spender) : solidity2(allowance.slot, ME, spender))
  return { layout: balance.name, balanceSlot: balance.slot, allowanceSlot: allowance.slot, balanceAt: balance.at, allowanceAt }
}
checks++
const tydSlots = await slotsOf(TYD, 'TYD', 'vyper') // a Vyper contract: mapping keys hash slot-first
const usdcSlots = await slotsOf(USDC, 'USDC')
console.log(`   throwaway ${ME} · storage found by probing: TYD ${tydSlots.layout} balance slot ${tydSlots.balanceSlot}, allowance slot ${tydSlots.allowanceSlot}; USDC ${usdcSlots.layout} balance slot ${usdcSlots.balanceSlot}, allowance slot ${usdcSlots.allowanceSlot}`)
let simulate = true
try { await base.request({ method: 'eth_simulateV1', params: [{ blockStateCalls: [{ calls: [{ from: ME, to: TYD, data: balanceData(ME) }] }] }, pinned] }) } catch { simulate = false }
if (!simulate) console.log('   NOTE this endpoint has no eth_simulateV1: balances before and after cannot be read in one block, so step (b) is skipped and only the eth_call proofs of step (a) run')

/** A signing account that records what it is asked to send and signs typed data with the throwaway key. */
const recorder = () => createMockAccount({ chain: 'eip155:8453', address: ME, signTypedData: (typed) => throwaway.signTypedData(typed) })
/** (a) Every eth_call runs at the pinned block against `override`. */
const overridden = (override) => ({ request: ({ method, params }) => (method === 'eth_call' ? callWith(params[0], override) : base.request({ method, params })) })
/**
 * (b) Every eth_call runs after the transactions the account has "sent" so far, in one simulated
 * block on top of the pinned one: the module sees its own approvals as mined.
 */
const pending = (override, account) => ({
  request: async ({ method, params }) => {
    if (method !== 'eth_call') return base.request({ method, params })
    const [tx] = params
    const calls = [...account.sent.map((t) => ({ from: ME, to: t.to, data: t.data })), { ...(tx.from ? { from: tx.from } : {}), to: tx.to, data: tx.data }]
    const [block] = await base.request({ method: 'eth_simulateV1', params: [{ blockStateCalls: [{ stateOverrides: override, calls }] }, pinned] })
    const last = block.calls[block.calls.length - 1]
    if (last.status !== '0x1') throw Object.assign(new Error('execution reverted'), { code: 3, data: last.returnData ?? last.error?.data ?? '0x' })
    return last.returnData
  },
})
/** The sent transactions in one simulated block, with `tokens` balances of the throwaway address read before and after. */
async function deltas(override, sent, tokens) {
  const reads = tokens.map((t) => ({ from: ME, to: t, data: balanceData(ME) }))
  const [block] = await base.request({ method: 'eth_simulateV1', params: [{ blockStateCalls: [{ stateOverrides: override, calls: [...reads, ...sent.map((t) => ({ from: ME, to: t.to, data: t.data })), ...reads] }] }, pinned] })
  const failed = block.calls.findIndex((c) => c.status !== '0x1')
  ok(failed === -1, `every simulated transaction succeeds (call ${failed} failed: ${block.calls[failed]?.error?.message ?? ''} ${block.calls[failed]?.returnData ?? ''})`)
  const gas = block.calls.slice(tokens.length, tokens.length + sent.length).map((c) => Number(BigInt(c.gasUsed)))
  return { change: tokens.map((_t, i) => BigInt(block.calls[tokens.length + sent.length + i].returnData) - BigInt(block.calls[i].returnData)), gas }
}
const gasOverride = { [ME]: { balance: toHex(E18) } }
const fund = (...parts) => Object.assign({}, gasOverride, ...parts)
const slotOverride = (token, diff) => ({ [token]: { stateDiff: diff } })
const outcomeSlots = new Map()
const outcomeSlotsOf = async (token) => { if (!outcomeSlots.has(token)) outcomeSlots.set(token, await slotsOf(token, `outcome token ${token}`)); return outcomeSlots.get(token) }

// One market per hook generation, the largest of each.
const tradeMarkets = [bySize.find((x) => x.m.pools.yes.hook === '2.0.0'), oldHook].filter(Boolean).map((x) => x.m)
for (const market of tradeMarkets) {
  const yesSlots = await outcomeSlotsOf(market.tokens.yes), noSlots = await outcomeSlotsOf(market.tokens.no)
  console.log(`   market ${market.address} (hook ${market.pools.yes.hook}) · outcome tokens: ${yesSlots.layout} balance slot ${yesSlots.balanceSlot}, allowance slot ${yesSlots.allowanceSlot}`)
  const amount = 5n * E6, shares = 5n * E18

  // (a) eth_call, balance and allowances by storage override: buy YES, sell NO, split, merge.
  {
    const account = recorder()
    const override = fund(slotOverride(TYD, { [tydSlots.balanceAt]: word(amount), [tydSlots.allowanceAt(TRUEO_UNISWAP.permit2)]: word(amount) }))
    const p = new TrueoPredictionProtocolEvm(account, { provider: overridden(override) })
    const res = await p.buy({ market: market.address, outcome: 'yes', amount })
    ok(account.sent.length === 1 && sameAddr(account.sent[0].to, TRUEO_UNISWAP.universalRouter), 'with the allowance in place a buy is one router call')
    const trade = decodeTrade(account.sent[0].data)
    ok(trade && trade.commands === '0x0a10' && trade.layout === '2.1' && trade.amountIn === amount && trade.minAmountOut === res.minShares && sameAddr(trade.permit.permitSingle.spender, TRUEO_UNISWAP.universalRouter) && trade.permit.permitSingle.details.amount === amount, 'the buy calldata is PERMIT2_PERMIT + V4_SWAP for the exact amount, to the pinned router')
    await callWith({ from: ME, to: account.sent[0].to, data: account.sent[0].data }, override) // throws on revert
    checks++
    console.log(`     (a) buy YES ${tyd(amount)} TYD: eth_call ok · quote ${sh(res.shares)} shares, minimum ${sh(res.minShares)}, deadline +${Number(trade.deadline - head.timestamp)} s, permit nonce ${trade.permit.permitSingle.details.nonce}`)
    // The same calldata without the allowance, and with a wrong signer, must revert: the proof is not vacuous.
    const noAllowance = fund(slotOverride(TYD, { [tydSlots.balanceAt]: word(amount) }))
    ok(await callWith({ from: ME, to: account.sent[0].to, data: account.sent[0].data }, noAllowance).then(() => false, () => true), 'the buy reverts without the ERC-20 allowance to Permit2')
    ok(await callWith({ from: DEAD, to: account.sent[0].to, data: account.sent[0].data }, override).then(() => false, () => true), 'the buy reverts from another sender (the permit is this key\'s)')
  }
  {
    const account = recorder()
    const override = fund(slotOverride(market.tokens.no, { [noSlots.balanceAt]: word(shares), [noSlots.allowanceAt(TRUEO_UNISWAP.permit2)]: word(shares) }))
    const p = new TrueoPredictionProtocolEvm(account, { provider: overridden(override) })
    const res = await p.sell({ market: market.address, outcome: 'no', shares })
    ok(account.sent.length === 1 && decodeTrade(account.sent[0].data)?.minAmountOut === res.minAmount, 'with the allowance in place a sell is one router call carrying the quoted minimum')
    await callWith({ from: ME, to: account.sent[0].to, data: account.sent[0].data }, override)
    checks++
    console.log(`     (a) sell NO ${sh(shares)} shares: eth_call ok · quote ${tyd(res.amount)} TYD, minimum ${tyd(res.minAmount)}`)
  }
  {
    const account = recorder()
    const override = fund(slotOverride(TYD, { [tydSlots.balanceAt]: word(amount), [tydSlots.allowanceAt(market.address)]: word(amount) }))
    const res = await new TrueoPredictionProtocolEvm(account, { provider: overridden(override) }).split({ market: market.address, amount })
    ok(account.sent.length === 1 && res.shares === amount * 10n ** 12n, 'with the allowance in place a split is one mint')
    const burnOverride = fund(slotOverride(market.tokens.yes, { [yesSlots.balanceAt]: word(shares), [yesSlots.allowanceAt(market.address)]: word(shares) }), slotOverride(market.tokens.no, { [noSlots.balanceAt]: word(shares), [noSlots.allowanceAt(market.address)]: word(shares) }))
    const burner = recorder()
    const merged = await new TrueoPredictionProtocolEvm(burner, { provider: overridden(burnOverride) }).merge({ market: market.address, shares })
    ok(burner.sent.length === 1 && merged.amount === shares / 10n ** 12n, 'with the allowances in place a merge is one burn')
    console.log(`     (a) split ${tyd(amount)} TYD and merge ${sh(shares)} shares: eth_call ok`)
  }

  // (b) eth_simulateV1, balance only: approvals as the module sends them, balances before and after.
  if (!simulate) continue
  {
    const account = recorder()
    const override = fund(slotOverride(TYD, { [tydSlots.balanceAt]: word(amount) }))
    const p = new TrueoPredictionProtocolEvm(account, { provider: pending(override, account) })
    const res = await p.buy({ market: market.address, outcome: 'yes', amount })
    ok(account.sent.length === 2 && sameAddr(account.sent[0].to, TYD) && sameAddr(account.sent[1].to, TRUEO_UNISWAP.universalRouter), 'a buy from scratch is an approval of TYD to Permit2, then the router call')
    const { change: [dTyd, dYes, dNo], gas } = await deltas(override, account.sent, [TYD, market.tokens.yes, market.tokens.no])
    ok(dTyd === -amount, `the buy spends exactly ${amount} TYD base units (spent ${-dTyd})`)
    ok(dYes >= res.minShares && dNo === 0n, `the buy returns at least the minimum (${dYes} ≥ ${res.minShares})`)
    ok(dYes === res.shares, `at the quoted block the buy returns exactly the quote (${dYes} vs ${res.shares})`)
    const left = await base.request({ method: 'eth_simulateV1', params: [{ blockStateCalls: [{ stateOverrides: override, calls: [...account.sent.map((t) => ({ from: ME, to: t.to, data: t.data })), { to: TYD, data: allowanceData(ME, TRUEO_UNISWAP.permit2) }, { to: TRUEO_UNISWAP.permit2, data: encodeFunctionData({ abi: PERMIT2_ABI, functionName: 'allowance', args: [ME, TYD, TRUEO_UNISWAP.universalRouter] }) }] }] }, pinned] })
    const after = left[0].calls.slice(-2)
    ok(BigInt(after[0].returnData) === 0n && decodeFunctionResult({ abi: PERMIT2_ABI, functionName: 'allowance', data: after[1].returnData })[0] === 0n, 'after the buy no allowance is left: not on TYD for Permit2, not in Permit2 for the router')
    console.log(`     (b) buy YES ${tyd(amount)} TYD: spent ${tyd(-dTyd)} TYD, received ${sh(dYes)} shares (minimum ${sh(res.minShares)}, average price ${res.averagePrice.toFixed(4)}) · gas approve ${gas[0]}, trade ${gas[1]} · allowances left 0`)
  }
  {
    // An account that cannot sign typed data: the router's Permit2 allowance is granted by a transaction.
    const account = createMockAccount({ chain: 'eip155:8453', address: ME })
    const override = fund(slotOverride(TYD, { [tydSlots.balanceAt]: word(amount) }))
    const res = await new TrueoPredictionProtocolEvm(account, { provider: pending(override, account) }).buy({ market: market.address, outcome: 'yes', amount })
    ok(account.sent.length === 3 && sameAddr(account.sent[1].to, TRUEO_UNISWAP.permit2) && decodeTrade(account.sent[2].data)?.commands === '0x10' && res.permit === 'transaction', 'without typed-data signing a buy is: approve, Permit2.approve, the router call without a permit')
    const { change: [dTyd, dYes], gas } = await deltas(override, account.sent, [TYD, market.tokens.yes])
    ok(dTyd === -amount && dYes === res.shares && dYes >= res.minShares, 'the Permit2.approve path spends exactly the input and returns the quote')
    console.log(`     (b) buy YES ${tyd(amount)} TYD without a signature (Permit2.approve by transaction): received ${sh(dYes)} shares · gas approve ${gas[0]}, Permit2.approve ${gas[1]}, trade ${gas[2]}`)
  }
  {
    const account = recorder()
    const override = fund(slotOverride(market.tokens.no, { [noSlots.balanceAt]: word(shares) }))
    const p = new TrueoPredictionProtocolEvm(account, { provider: pending(override, account) })
    const res = await p.sell({ market: market.address, outcome: 'no', shares })
    ok(account.sent.length === 2 && sameAddr(account.sent[0].to, market.tokens.no), 'a sell from scratch is an approval of the outcome token to Permit2, then the router call')
    const { change: [dTyd, dNo], gas } = await deltas(override, account.sent, [TYD, market.tokens.no])
    ok(dNo === -shares, `the sell spends exactly ${shares} share base units (spent ${-dNo})`)
    ok(dTyd >= res.minAmount && dTyd === res.amount, `the sell returns the quote, at least the minimum (${dTyd} ≥ ${res.minAmount})`)
    console.log(`     (b) sell NO ${sh(shares)} shares: received ${tyd(dTyd)} TYD (minimum ${tyd(res.minAmount)}) · gas approve ${gas[0]}, trade ${gas[1]}`)
  }
  {
    const account = recorder()
    const override = fund(slotOverride(TYD, { [tydSlots.balanceAt]: word(amount) }))
    const p = new TrueoPredictionProtocolEvm(account, { provider: pending(override, account) })
    const split = await p.split({ market: market.address, amount })
    const merged = await p.merge({ market: market.address, shares: split.shares })
    ok(account.sent.length === 5, 'split then merge from scratch: approve, mint, approve, approve, burn')
    const { change: [dTyd, dYes, dNo], gas } = await deltas(override, account.sent, [TYD, market.tokens.yes, market.tokens.no])
    ok(dTyd === 0n && dYes === 0n && dNo === 0n && merged.amount === amount, 'a split merged back returns every unit of collateral')
    const { change: half } = await deltas(override, account.sent.slice(0, 2), [TYD, market.tokens.yes, market.tokens.no])
    ok(half[0] === -amount && half[1] === split.shares && half[2] === split.shares, `the split alone moves ${amount} TYD into ${split.shares} YES and NO`)
    console.log(`     (b) split ${tyd(amount)} TYD → ${sh(split.shares)} YES + NO, merged back → ${tyd(merged.amount)} TYD · gas mint ${gas[1]}, burn ${gas[4]}`)
  }
}

// The other currency order: in the markets above both outcome tokens may sort below TYD (the token is
// currency0). A buy and a sell of an outcome whose token sorts above TYD, where TYD is currency0.
if (simulate) {
  const above = bySize.map((x) => x.m).flatMap((m) => ['yes', 'no'].filter((o) => BigInt(m.tokens[o]) > BigInt(TYD)).map((o) => ({ m, o })))[0]
  if (!above) warn('no tradable market has an outcome token that sorts above TYD: that currency order was not simulated')
  else {
    const { m: market, o: outcome } = above
    const token = market.tokens[outcome]
    const slots = await outcomeSlotsOf(token)
    const amount = 2n * E6
    const buyer = recorder()
    const buyOverride = fund(slotOverride(TYD, { [tydSlots.balanceAt]: word(amount) }))
    const bought = await new TrueoPredictionProtocolEvm(buyer, { provider: pending(buyOverride, buyer) }).buy({ market: market.address, outcome, amount })
    const { change: [dTyd, dToken] } = await deltas(buyOverride, buyer.sent, [TYD, token])
    ok(decodeTrade(buyer.sent[1].data).zeroForOne === true && dTyd === -amount && dToken === bought.shares && dToken >= bought.minShares, 'with TYD as currency0 a buy spends exactly the input and returns the quote')
    const seller = recorder()
    const sellOverride = fund(slotOverride(token, { [slots.balanceAt]: word(bought.shares) }))
    const sold = await new TrueoPredictionProtocolEvm(seller, { provider: pending(sellOverride, seller) }).sell({ market: market.address, outcome, shares: bought.shares })
    const { change: [sTyd, sToken] } = await deltas(sellOverride, seller.sent, [TYD, token])
    ok(decodeTrade(seller.sent[1].data).zeroForOne === false && sToken === -bought.shares && sTyd === sold.amount && sTyd >= sold.minAmount, 'with TYD as currency0 a sell spends exactly the shares and returns the quote')
    console.log(`   (b) other currency order, ${market.address} ${outcome.toUpperCase()} (token above TYD): buy ${tyd(amount)} TYD → ${sh(dToken)} shares; selling them → ${tyd(sTyd)} TYD (a round trip costs ${tyd(amount - sTyd)} TYD in fees and price impact)`)
  }
}

// Redeem on a final market, the cancelled refund, and the vault, each from scratch.
if (simulate) {
  const SETTLED_ABI = parseAbi(['function bondSettled() view returns (bool)'])
  /** A V2 market in TYD with that status that holds 20 TYD; `settled` picks one whose bonds are (not) settled yet. */
  const paysOut = async (status, settled) => {
    for (const m of await lister.getMarkets({ status, limit: 60 })) {
      if (m.kind !== 'v2' || m.collateral.symbol !== 'TYD' || m.paused) continue
      if ((await read(TYD, ERC20_ABI, 'balanceOf', [m.address])) < 20n * E6) continue
      if (settled === undefined || (await read(m.address, SETTLED_ABI, 'bondSettled')) === settled) return m
    }
    return null
  }
  /** Redeems overridden winning shares on a final market, from scratch, and checks every unit. */
  const redeemOn = async (resolved, label) => {
    const winner = resolved.winningOutcome, token = resolved.tokens[winner]
    const slots = await outcomeSlotsOf(token)
    const shares = 7n * E18 + 123_456_789n
    const override = fund(slotOverride(token, { [slots.balanceAt]: word(shares) }))
    const account = recorder()
    const p = new TrueoPredictionProtocolEvm(account, { provider: pending(override, account) })
    const [position] = await p.getPositions({ markets: [resolved.address] })
    const viewed = decodeFunctionResult({ abi: MARKET_ABI, functionName: 'getUserClaimableAmount', data: await callWith({ to: resolved.address, data: encodeFunctionData({ abi: MARKET_ABI, functionName: 'getUserClaimableAmount', args: [ME] }) }, override) })
    ok(position.claimable === 7n * E6 && position.claimable === viewed && position.claimable === claimableOf(resolved, winner === 'yes' ? shares : 0n, winner === 'no' ? shares : 0n), `the position's claimable amount is the market's own getUserClaimableAmount (${viewed})`)
    const res = await p.redeem({ market: resolved.address })
    const { change: [dTyd, dToken], gas } = await deltas(override, account.sent, [TYD, token])
    ok(account.sent.length === 2 && dTyd === res.amount && res.amount === 7n * E6 && dToken === -shares, `redeem pays ${res.amount} TYD base units for ${shares} winning share units`)
    console.log(`   (b) redeem on ${resolved.address} (${winner.toUpperCase()} won, ${label}): ${sh(shares)} shares → ${tyd(dTyd)} TYD · claimable matched the market's view · gas approve ${gas[0]}, redeem ${gas[1]}`)
  }
  const resolved = await paysOut('resolved', true)
  if (!resolved) warn('no final V2 market with settled bonds holds 20 TYD: that redeem was not simulated')
  else await redeemOn(resolved, 'bonds already settled')
  // The first redeem of a market also settles its bonds (the resolver's bond back, the reward out).
  const unsettled = await paysOut('resolved', false)
  if (!unsettled) console.log('   (b) no final V2 market with unsettled bonds holds 20 TYD: the first-redeem path was not simulated')
  else {
    try { await redeemOn(unsettled, 'first redeem: it settles the bonds') } catch (e) {
      if (String(e.message).startsWith('CHECK FAILED')) throw e
      warn(`the first redeem on ${unsettled.address} would revert while settling the market's bonds: ${String(e.message).slice(0, 160)}`)
    }
  }
  const cancelled = await paysOut('cancelled')
  if (!cancelled) warn('no cancelled V2 market holds 20 TYD: the cancelled refund was not simulated')
  else {
    const yes = await outcomeSlotsOf(cancelled.tokens.yes), no = await outcomeSlotsOf(cancelled.tokens.no)
    const y = 9n * E18, nn = 4n * E18 + 5n
    const override = fund(slotOverride(cancelled.tokens.yes, { [yes.balanceAt]: word(y) }), slotOverride(cancelled.tokens.no, { [no.balanceAt]: word(nn) }))
    const account = recorder()
    const p = new TrueoPredictionProtocolEvm(account, { provider: pending(override, account) })
    const res = await p.redeem({ market: cancelled.address })
    const { change: [dTyd, dYes, dNo], gas } = await deltas(override, account.sent, [TYD, cancelled.tokens.yes, cancelled.tokens.no])
    ok(account.sent.length === 3 && res.amount === 6_500_000n && dTyd === res.amount && dYes === -y && dNo === -nn, `the cancelled refund pays half a TYD per share (${dTyd}) and burns both balances`)
    console.log(`   (b) cancelled refund on ${cancelled.address}: ${sh(y)} YES + ${sh(nn)} NO → ${tyd(dTyd)} TYD · gas withdraw ${gas[2]}`)
  }
  {
    const usdcIn = 250n * E6
    const override = fund(slotOverride(USDC, { [usdcSlots.balanceAt]: word(usdcIn) }))
    const account = recorder()
    const p = new TrueoPredictionProtocolEvm(account, { provider: pending(override, account) })
    const before = await p.getCollateral()
    ok(before.usdc === usdcIn && before.tyd === 0n && before.usdcPerTyd > 1, 'getCollateral reads the overridden USDC balance and a TYD rate above 1')
    const dep = await p.depositCollateral({ amount: usdcIn })
    const { change: [dUsdc, dTydIn], gas } = await deltas(override, account.sent, [USDC, TYD])
    ok(account.sent.length === 2 && dUsdc === -usdcIn && dTydIn === dep.shares, `the deposit spends exactly ${usdcIn} USDC base units and mints the previewed ${dep.shares} TYD`)
    const held = await p.getCollateral() // read after the simulated deposit
    ok(held.tyd === dep.shares && held.usdc === 0n && held.tydInUsdc <= usdcIn && usdcIn - held.tydInUsdc <= 2n, 'after the deposit the account holds the TYD, worth the USDC it paid less rounding')
    const red = await p.redeemCollateral({ shares: 'max' })
    const { change: [dUsdcAll, dTydAll], gas: gasAll } = await deltas(override, account.sent, [USDC, TYD])
    ok(account.sent.length === 3 && red.shares === dep.shares && red.complete && dTydAll === 0n, 'redeeming everything leaves no TYD')
    ok(dUsdcAll <= 0n && -dUsdcAll <= 2n && usdcIn + dUsdcAll >= red.amount, `USDC → TYD → USDC returns all but ${-dUsdcAll} base units (two round-downs at most), at least the previewed ${red.amount}`)
    console.log(`   (b) vault: ${tyd(usdcIn)} USDC → ${tyd(dep.shares)} TYD (rate ${before.usdcPerTyd}) → ${tyd(usdcIn + dUsdcAll)} USDC · all of it redeemable at once: ${held.redeemable === dep.shares} · gas deposit ${gas[1]}, redeem ${gasAll[2]}`)
  }
}

section('execution')

// ── 5. a holder's positions ──────────────────────────────────────────────────────────────────────
if (HOLDER) {
  const t0 = Date.now()
  const positions = await reader(getAddress(HOLDER)).getPositions()
  console.log(`--- positions of ${HOLDER}: ${positions.length} markets in ${Date.now() - t0} ms`)
  for (const x of positions.slice(0, 8)) console.log(`   ${x.market.address} ${x.market.status.padEnd(9)} YES ${sh(x.balances[0].shares)} NO ${sh(x.balances[1].shares)} claimable ${tyd(x.claimable)} ${x.market.collateral.symbol}`)
} else {
  const t0 = Date.now()
  const positions = await lister.getPositions()
  checks++
  console.log(`--- positions scan over ${n} markets for ${DEAD}: ${positions.length} with shares, ${Date.now() - t0} ms`)
}

console.log(`ok: ${checks} checks passed, ${warnings} warnings · ${n} markets, ${trading.length} open, ${tradable.length} tradable · ${quoted} quotes · execution ${simulate ? 'by eth_call and eth_simulateV1' : 'by eth_call only'} · block ${head.number} · ${((Date.now() - started) / 1000).toFixed(0)} s`)
