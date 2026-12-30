/**
 * 1inch Aggregation Router V6 — the only contract a 1inch Classic Swap quote may settle through. This file pins the
 * router per chain and checks the transaction 1inch's `/swap` endpoint encoded against the request before anything is
 * approved or sent.
 *
 * Two families of router entry points are accepted (verified source, AggregationRouterV6 on Sourcify, 2026-12-02):
 *
 * - The generic `swap(executor, desc, data)`. Its `SwapDescription` names the input and output tokens, the amount, the
 *   receiver and the minimum, and the router itself guarantees the receiver gets at least `minReturnAmount` of
 *   `dstToken` (`GenericRouter.swap`). The route in `data` and the executor are opaque: they can only spend the input.
 * - The pool-direct `unoswap*` / `ethUnoswap*` (`UnoswapRouter`): one to three pools in a row, each a packed `uint256`
 *   (pool address, protocol, direction, flags). Their calldata names no output token, and the router trusts the pools:
 *   for a UniswapV2 pool it reads the reserves the pool reports and checks nothing after, for a UniswapV3 pool it checks
 *   the pool's factory only where the user pays. So this file checks what the calldata states (receiver, input,
 *   amount, minimum, value, every pool's protocol and flags), and `pools.ts` proves on-chain that every pool is a
 *   genuine pool of a pinned factory and that they chain from the input to the output (`verifyOneInchPools`).
 *
 * Refused by name: `clipperSwap*` (the router hands the input to whatever Clipper exchange the calldata names), the
 * Limit Order Protocol fills and `permitAndCall`. Curve pools inside `unoswap*` are refused too: their coins are named by
 * index and their pools are not CREATE2 children of one factory.
 */
import type {Quote, QuoteParams, RemotePins} from "@anywalletkit/protocol-swap2-core/types";
import {sourceAssetOf} from "@anywalletkit/protocol-swap2-core/util";
import {refusalNotes, refusalOf, withReason, type Swap2RefusalReason} from "@anywalletkit/protocol-swap2-core/errors";
import {slippageFloor} from "@anywalletkit/protocol-swap2-core/validate";
import {ccAssetByToken} from "@anywalletkit/swap2-assets";
import {decodeFunctionData, encodeFunctionData, getAddress, parseAbi, toFunctionSelector, type Hex} from "viem";

/**
 * AggregationRouterV6 (which is also the Limit Order Protocol v4) at its canonical address: the router 1inch's API
 * settles through on Ethereum, Base, BNB Chain and Polygon (`/approve/spender`, live 2026-12-02). Code read on-chain
 * 2026-12-02 (`eth_getCode`, `swap()` selector present). The build differs per chain by its hard-coded wrapped-native
 * constant.
 *
 * Also on Arbitrum, Optimism, Gnosis and Linea (`/approve/spender`, live 2026-12-08). There the code was read on
 * 2026-12-08 from two RPC operators per chain: the `swap()` selector is present, `paused()` is false, and
 * `eip712Domain()` answers "1inch Aggregation Router" / "6" with this address and the chain's id. On each of the four the
 * source is an exact match on Sourcify (creation and runtime code) as `AggregationRouterV6`, solc 0.8.23.
 *
 * Also on Avalanche, Sonic, Unichain and Monad (`/approve/spender`, live 2026-12-08; code read that day from two RPC
 * operators per chain, with the same `swap()`, `paused()` and `eip712Domain()` answers):
 * - Avalanche and Sonic: an exact match on Sourcify (`AggregationRouterV6.avax.sol`, `AggregationRouterV6.sonic.sol`,
 *   solc 0.8.23).
 * - Unichain: no Sourcify record. Its code is Optimism's verified build byte for byte outside the immutables and the
 *   32-byte metadata hash, and that hash is the hash of Optimism's verified metadata with the source file named
 *   `contracts/AggregationRouterV6.unichain.sol`: the same source text and settings under another file name
 *   (`scripts/verify-twins.mjs`, 2026-12-08).
 * - Monad: no Sourcify record. Its code is HyperEVM's verified source (below) with only the `_WETH` constant set to
 *   WMON, compiled with that record's settings: byte for byte apart from the immutables and the metadata hash
 *   (`scripts/verify-builds.mjs`, 2026-12-08).
 * In both scripts every immutable holds the word expected on its chain: the chain id, the address itself, the EIP-712
 * name and version, the cached domain separator and the wrapped native coin.
 */
export const ONEINCH_ROUTER_V6 = "0x111111125421cA6dc452d289314280a0f8842A65";
/**
 * The router 1inch's API settles through on Robinhood Chain (`/approve/spender` for 4663, 1inch's help center): a
 * chain-specific V6 deployment, not the canonical address (which also has code there, under another owner, and is not
 * what the API encodes). Its own source is not published, but its runtime code is proven to be the verified
 * `AggregationRouterV6.robinhood.sol` (Sourcify, the canonical address on 4663: solc 0.8.30, viaIR) with both
 * `_PERMIT2` constants set to the zero address: compiled so, it matches byte for byte apart from the immutables
 * (chain id 4663, itself, the EIP-712 name "1inch Aggregation Router" and version "6", Robinhood's WETH) and the
 * metadata hash (`scripts/verify-robinhood-router.mjs`, 2026-12-04). `swap()` keeps its minimum check and the `dex`
 * word its layout; every Permit2 path reverts there (Permit2 flags are refused anyway).
 */
export const ONEINCH_ROUTER_ROBINHOOD = "0x5A705DE8982235a7fa45bB83dCaCf03a211389C7";
/**
 * The router 1inch's API settles through on HyperEVM (`/approve/spender` for 999, live 2026-12-08; also the Limit Order
 * Protocol address of 1inch's limit-order-sdk there): a chain-specific deployment, and the canonical address has no
 * code on HyperEVM. Its source is an exact match on Sourcify (creation and runtime code) as `AggregationRouterV6`,
 * `AggregationRouterV6.hyperevm.sol`, solc 0.8.30. That source keeps the canonical build's `swap()` checks (written
 * with `require` and the same errors), its `unoswap*` code and its `dex` word constants; it names the wrapped native
 * coin twice, as the `_WETH` constant and as the constructor's immutable. Code read on 2026-12-08 from two RPC operators:
 * `swap()` present, not paused, `eip712Domain()` "1inch Aggregation Router" / "6" at this address on chain 999.
 */
export const ONEINCH_ROUTER_HYPEREVM = "0x5281602aDc446A94eb48D055f514A6d8D5bee176";
/**
 * The router 1inch's API settles through on Arc (`/approve/spender` for 5042, live 2026-12-08; also the Limit Order
 * Protocol address of 1inch's limit-order-sdk there): a chain-specific deployment, and the canonical address has no
 * code on Arc. Sourcify has no record of it. Its runtime code is proven to be HyperEVM's verified source with only the
 * `_WETH` constant set to Arc's wrapped coin (WUSDC), compiled with that record's settings (solc 0.8.30): byte for
 * byte apart from the immutables and the metadata hash, every immutable holding the word expected on Arc (chain id
 * 5042, itself, the EIP-712 name and version, the cached domain separator, WUSDC): `scripts/verify-builds.mjs`,
 * 2026-12-08, from two RPC operators.
 */
export const ONEINCH_ROUTER_ARC = "0xE08CAb0828a67291EC4Af1FB3e7f867e206A6bdA";
/** The router's (and the API's) native-coin sentinel; this SDK uses the zero address. */
export const ONEINCH_NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
const ZERO = "0x0000000000000000000000000000000000000000";

/** A factory whose pools `unoswap*` may route through: a pool is genuine when it is this factory's CREATE2 child. */
export interface OneInchPoolFactory {
  name: string;
  factory: string;
  /** keccak256 of the pool's creation code (the factory's `pairCodeHash` / `POOL_INIT_CODE_HASH`). */
  initCodeHash: string;
}

/** The UniswapV3 pool creation-code hash, the router's own `_POOL_INIT_CODE_HASH` in every build (read 2026-12-03). */
export const UNISWAP_V3_POOL_INIT_CODE_HASH = "0xe34f199b19b2b4f47f68442619d555527d244f78a3297ea89325f843f87b8b54";
const UNISWAP_V2_PAIR = "0x96e8ac4277198ff8b6f785478aa9a39f403cb768dd02cbee326c3e7da348845f";
/**
 * SushiSwap's `pairCodeHash()`, read from its factory on Ethereum, Base, BNB Chain and Polygon (2026-12-03) and on
 * Arbitrum, Optimism, Gnosis, Linea, Avalanche and Sonic (2026-12-08).
 */
const SUSHI_V2_PAIR = "0xe18a34eb0e04b04f7a0ac29a6e80748dca96319b42c54d679cb821dca90c6303";
const PANCAKE_V2_PAIR = "0x00fb7f630766e6a796048ea87d01acd3068e8ff67d078148a3fa3f4a84f69bd5";

export interface OneInchChain {
  name: string;
  /** The one router a swap on the chain may call and approve — the one 1inch's API settles through there. */
  router: string;
  /** The router build's hard-coded wrapped native coin (`_WETH`): what `ethUnoswap*` wraps into and an unwrap pays out. */
  wrappedNative: string;
  /**
   * The UniswapV3 factory the router's swap callback derives its pools from (`_FF_FACTORY`); none where that address is
   * not a UniswapV3 factory (no code there, or another contract).
   */
  uniswapV3?: OneInchPoolFactory;
  /** UniswapV2-style factories whose pairs `unoswap*` may route through. */
  uniswapV2: readonly OneInchPoolFactory[];
}

/**
 * Every chain this module quotes on, with its router (code checked on-chain), the router build's
 * wrapped native coin, and the factories whose pools an `unoswap*` route may use. Each factory and creation-code hash
 * was checked on-chain on 2026-12-03: the factory's first and last pair (`allPairs`), or four UniswapV3 pools of the
 * wrapped native and a stablecoin, are its CREATE2 children with that hash. The UniswapV3 factories are the router's
 * own constants. On Robinhood Chain the router's UniswapV3 factory has no code and no UniswapV2 factory is pinned, so
 * `unoswap*` is refused there.
 *
 * Arbitrum, Optimism, Gnosis and Linea were added on 2026-12-08, every value read that day (Sourcify, and two RPC
 * operators per chain):
 * - `router`: the canonical address (see `ONEINCH_ROUTER_V6`).
 * - `wrappedNative`: the build's constructor argument and its `_WETH` immutable in the Sourcify record
 *   (`AggregationRouterV6.arbitrum.sol`, `.optimistic.sol`, `.xdai.sol`, `.linea.sol`), present in the code on-chain. It
 *   is also the chain's entry in 1inch's fusion-sdk (`CHAIN_TO_WRAPPER`) and in protocol-swap2-wrap's `WRAPPED_NATIVE`.
 * - `uniswapV3` (Arbitrum, Optimism): the router's `_FF_FACTORY` constant, read from its code. The address answers
 *   `feeAmountTickSpacing(3000)` with 60, its four wrapped-native / USDC pools (fees 100, 500, 3000, 10000) are its
 *   CREATE2 children with the hash, and Uniswap's deployments.json lists it as the chain's UniswapV3Factory. On Gnosis
 *   and Linea the constant is the same address, which is no factory there: no code on Gnosis, a `Recover` contract on
 *   Linea (Sourcify). Neither has a `uniswapV3` entry, so a UniswapV3 pool of an `unoswap*` route is refused there.
 * - `uniswapV2`: Uniswap's own UniswapV2Factory where its deployments.json lists one (Arbitrum, Optimism, Linea), and
 *   SushiSwap's factory from the `deployments/` of sushiswap/v2-core (all four; `pairCodeHash()` read from each). For
 *   every one, `allPairs(0)` and the last pair are CREATE2 children with the hash and answer the factory in `factory()`.
 *
 * Avalanche, Sonic, Unichain, Monad, HyperEVM and Arc were added on 2026-12-08, every value read that day (Sourcify,
 * and two RPC operators per chain):
 * - `router`: see `ONEINCH_ROUTER_V6`, `ONEINCH_ROUTER_HYPEREVM` and `ONEINCH_ROUTER_ARC` for how each is verified.
 * - `wrappedNative`: the router's constructor argument and `_WETH` immutable in the Sourcify record on Avalanche,
 *   Sonic and HyperEVM; on Unichain, Monad and Arc the word the proof scripts require in that immutable (on Monad and
 *   Arc also the `_WETH` constant the code is compiled with). Each is the chain's entry in 1inch's fusion-sdk
 *   (`CHAIN_TO_WRAPPER`), and outside Arc in protocol-swap2-wrap's `WRAPPED_NATIVE`. Arc's is WUSDC, an 18-decimal
 *   wrapper of the native USDC; the catalog lists no native coin on Arc, so native-coin swaps are refused there.
 * - `uniswapV3` (Avalanche only): the router's `_FF_FACTORY` constant there, 0x740b…1baD. It answers
 *   `feeAmountTickSpacing(3000)` with 60, its four WAVAX / USDC pools (fees 100, 500, 3000, 10000) are its CREATE2
 *   children with the hash, and Uniswap's deployments.json lists it as Avalanche's UniswapV3Factory. On the other five
 *   the constant is the Ethereum address 0x1F98…F984, which is no factory there (no code on Sonic, another contract
 *   on Unichain, Monad, HyperEVM and Arc): no `uniswapV3` entry.
 * - `uniswapV2`: Uniswap's own UniswapV2Factory from its deployments.json (Avalanche, Unichain, Monad, HyperEVM, Arc)
 *   and SushiSwap's factory from the `deployments/` of sushiswap/v2-core (Avalanche, Sonic; `pairCodeHash()` read from
 *   each), every one by the same `allPairs` rule.
 */
export const ONEINCH_CHAINS: Readonly<Record<number, OneInchChain>> = Object.freeze({
  1: {name: "Ethereum", router: ONEINCH_ROUTER_V6, wrappedNative: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
    uniswapV3: {name: "Uniswap V3", factory: "0x1F98431c8aD98523631AE4a59f267346ea31F984", initCodeHash: UNISWAP_V3_POOL_INIT_CODE_HASH},
    uniswapV2: [
      {name: "Uniswap V2", factory: "0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f", initCodeHash: UNISWAP_V2_PAIR},
      {name: "SushiSwap", factory: "0xC0AEe478e3658e2610c5F7A4A2E1777cE9e4f2Ac", initCodeHash: SUSHI_V2_PAIR},
    ]},
  8453: {name: "Base", router: ONEINCH_ROUTER_V6, wrappedNative: "0x4200000000000000000000000000000000000006",
    uniswapV3: {name: "Uniswap V3", factory: "0x33128a8fC17869897dcE68Ed026d694621f6FDfD", initCodeHash: UNISWAP_V3_POOL_INIT_CODE_HASH},
    uniswapV2: [
      {name: "Uniswap V2", factory: "0x8909Dc15e40173Ff4699343b6eB8132c65e18eC6", initCodeHash: UNISWAP_V2_PAIR},
      {name: "SushiSwap", factory: "0x71524B4f93c58fcbF659783284E38825f0622859", initCodeHash: SUSHI_V2_PAIR},
    ]},
  56: {name: "BNB Chain", router: ONEINCH_ROUTER_V6, wrappedNative: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c",
    uniswapV3: {name: "Uniswap V3", factory: "0xdB1d10011AD0Ff90774D0C6Bb92e5C5c8b4461F7", initCodeHash: UNISWAP_V3_POOL_INIT_CODE_HASH},
    uniswapV2: [
      {name: "PancakeSwap V2", factory: "0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73", initCodeHash: PANCAKE_V2_PAIR},
      {name: "Uniswap V2", factory: "0x8909Dc15e40173Ff4699343b6eB8132c65e18eC6", initCodeHash: UNISWAP_V2_PAIR},
      {name: "SushiSwap", factory: "0xc35DADB65012eC5796536bD9864eD8773aBc74C4", initCodeHash: SUSHI_V2_PAIR},
    ]},
  137: {name: "Polygon", router: ONEINCH_ROUTER_V6, wrappedNative: "0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270",
    uniswapV3: {name: "Uniswap V3", factory: "0x1F98431c8aD98523631AE4a59f267346ea31F984", initCodeHash: UNISWAP_V3_POOL_INIT_CODE_HASH},
    uniswapV2: [
      {name: "QuickSwap V2", factory: "0x5757371414417b8C6CAad45bAeF941aBc7d3Ab32", initCodeHash: UNISWAP_V2_PAIR},
      {name: "SushiSwap", factory: "0xc35DADB65012eC5796536bD9864eD8773aBc74C4", initCodeHash: SUSHI_V2_PAIR},
      {name: "Uniswap V2", factory: "0x9e5A52f57b3038F1B8EeE45F28b3C1967e22799C", initCodeHash: UNISWAP_V2_PAIR},
    ]},
  4663: {name: "Robinhood Chain", router: ONEINCH_ROUTER_ROBINHOOD, wrappedNative: "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73", uniswapV2: []},
  42161: {name: "Arbitrum", router: ONEINCH_ROUTER_V6, wrappedNative: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1",
    uniswapV3: {name: "Uniswap V3", factory: "0x1F98431c8aD98523631AE4a59f267346ea31F984", initCodeHash: UNISWAP_V3_POOL_INIT_CODE_HASH},
    uniswapV2: [
      {name: "Uniswap V2", factory: "0xf1D7CC64Fb4452F05c498126312eBE29f30Fbcf9", initCodeHash: UNISWAP_V2_PAIR},
      {name: "SushiSwap", factory: "0xc35DADB65012eC5796536bD9864eD8773aBc74C4", initCodeHash: SUSHI_V2_PAIR},
    ]},
  10: {name: "Optimism", router: ONEINCH_ROUTER_V6, wrappedNative: "0x4200000000000000000000000000000000000006",
    uniswapV3: {name: "Uniswap V3", factory: "0x1F98431c8aD98523631AE4a59f267346ea31F984", initCodeHash: UNISWAP_V3_POOL_INIT_CODE_HASH},
    uniswapV2: [
      {name: "Uniswap V2", factory: "0x0c3c1c532F1e39EdF36BE9Fe0bE1410313E074Bf", initCodeHash: UNISWAP_V2_PAIR},
      {name: "SushiSwap", factory: "0xFbc12984689e5f15626Bad03Ad60160Fe98B303C", initCodeHash: SUSHI_V2_PAIR},
    ]},
  100: {name: "Gnosis", router: ONEINCH_ROUTER_V6, wrappedNative: "0xe91D153E0b41518A2Ce8Dd3D7944Fa863463a97d",
    uniswapV2: [
      {name: "SushiSwap", factory: "0xc35DADB65012eC5796536bD9864eD8773aBc74C4", initCodeHash: SUSHI_V2_PAIR},
    ]},
  59144: {name: "Linea", router: ONEINCH_ROUTER_V6, wrappedNative: "0xe5D7C2a44FfDDf6b295A15c148167daaAf5Cf34f",
    uniswapV2: [
      {name: "Uniswap V2", factory: "0x114A43DF6C5f54EBB8A9d70Cd1951D3dD68004c7", initCodeHash: UNISWAP_V2_PAIR},
      {name: "SushiSwap", factory: "0xFbc12984689e5f15626Bad03Ad60160Fe98B303C", initCodeHash: SUSHI_V2_PAIR},
    ]},
  43114: {name: "Avalanche", router: ONEINCH_ROUTER_V6, wrappedNative: "0xB31f66AA3C1e785363F0875A1B74E27b85FD66c7",
    uniswapV3: {name: "Uniswap V3", factory: "0x740b1c1de25031C31FF4fC9A62f554A55cdC1baD", initCodeHash: UNISWAP_V3_POOL_INIT_CODE_HASH},
    uniswapV2: [
      {name: "Uniswap V2", factory: "0x9e5A52f57b3038F1B8EeE45F28b3C1967e22799C", initCodeHash: UNISWAP_V2_PAIR},
      {name: "SushiSwap", factory: "0xc35DADB65012eC5796536bD9864eD8773aBc74C4", initCodeHash: SUSHI_V2_PAIR},
    ]},
  146: {name: "Sonic", router: ONEINCH_ROUTER_V6, wrappedNative: "0x039e2fB66102314Ce7b64Ce5Ce3E5183bc94aD38",
    uniswapV2: [
      {name: "SushiSwap", factory: "0xB45e53277a7e0F1D35f2a77160e91e25507f1763", initCodeHash: SUSHI_V2_PAIR},
    ]},
  130: {name: "Unichain", router: ONEINCH_ROUTER_V6, wrappedNative: "0x4200000000000000000000000000000000000006",
    uniswapV2: [
      {name: "Uniswap V2", factory: "0x1F98400000000000000000000000000000000002", initCodeHash: UNISWAP_V2_PAIR},
    ]},
  143: {name: "Monad", router: ONEINCH_ROUTER_V6, wrappedNative: "0x3bd359C1119dA7Da1D913D1C4D2B7c461115433A",
    uniswapV2: [
      {name: "Uniswap V2", factory: "0x182a927119D56008d921126764bF884221b10f59", initCodeHash: UNISWAP_V2_PAIR},
    ]},
  999: {name: "HyperEVM", router: ONEINCH_ROUTER_HYPEREVM, wrappedNative: "0x5555555555555555555555555555555555555555",
    uniswapV2: [
      {name: "Uniswap V2", factory: "0x89e5DB8B5aA49aA85AC63f691524311AEB649eba", initCodeHash: UNISWAP_V2_PAIR},
    ]},
  5042: {name: "Arc", router: ONEINCH_ROUTER_ARC, wrappedNative: "0x1111161B5aF064893d1A88E467293ecF660EEeee",
    uniswapV2: [
      {name: "Uniswap V2", factory: "0x89e5DB8B5aA49aA85AC63f691524311AEB649eba", initCodeHash: UNISWAP_V2_PAIR},
    ]},
});

/** The chain entry for an id, never an inherited property. */
export function oneInchChain(chainId: number): (typeof ONEINCH_CHAINS)[number] | undefined {
  return Object.prototype.hasOwnProperty.call(ONEINCH_CHAINS, chainId) ? ONEINCH_CHAINS[chainId] : undefined;
}

/** The pinned router on a chain this module serves, or undefined. */
export function oneInchRouter(chainId: number): string | undefined {
  return oneInchChain(chainId)?.router;
}

/** Whether a swap may take or pay the chain's native coin: only where the token catalog lists one. */
export function oneInchNativeSwaps(chainId: number): boolean {
  return !!ccAssetByToken(`eip155:${chainId}`, ZERO);
}

/** `swap(IAggregationExecutor, SwapDescription, bytes)` — the one router entry point this module accepts. */
export const ONEINCH_ROUTER_ABI = parseAbi([
  "struct SwapDescription { address srcToken; address dstToken; address srcReceiver; address dstReceiver; uint256 amount; uint256 minReturnAmount; uint256 flags; }",
  "function swap(address executor, SwapDescription desc, bytes data) payable returns (uint256 returnAmount, uint256 spentAmount)",
]);
export const ONEINCH_SWAP_SELECTOR = toFunctionSelector("swap(address,(address,address,address,address,uint256,uint256,uint256),bytes)");

/** The router's own revert when the route pays under the minimum: `RouterErrors.ReturnAmountIsNotEnough(uint256,uint256)`. */
export const ONEINCH_RETURN_NOT_ENOUGH = toFunctionSelector("ReturnAmountIsNotEnough(uint256,uint256)");

/**
 * The pool-direct entry points: `To` takes the receiver (else the caller is paid), `eth` takes the native coin as
 * `msg.value` (no token / amount arguments), the digit is the number of pools in a row. Arguments in order:
 * `[to], [token, amount], minReturn, dex…`, every one a `uint256` (UnoswapRouter).
 */
export interface OneInchUnoswapEntry {
  name: string;
  to: boolean;
  eth: boolean;
  pools: 1 | 2 | 3;
}
const UNOSWAP_ENTRIES: readonly OneInchUnoswapEntry[] = (["", "To"] as const).flatMap((to) => ([false, true] as const).flatMap((eth) => ([1, 2, 3] as const).map((pools) => ({
  name: `${eth ? "ethUnoswap" : "unoswap"}${to}${pools > 1 ? pools : ""}`, to: to === "To", eth, pools,
}))));
const argCount = (e: OneInchUnoswapEntry): number => (e.to ? 1 : 0) + (e.eth ? 0 : 2) + 1 + e.pools;
/** Selector → the unoswap entry point it calls. */
export const ONEINCH_UNOSWAP_SELECTORS: Readonly<Record<string, OneInchUnoswapEntry>> = Object.freeze(
  Object.fromEntries(UNOSWAP_ENTRIES.map((e) => [toFunctionSelector(`${e.name}(${Array(argCount(e)).fill("uint256").join(",")})`), Object.freeze(e)])),
);

const ORDER = "(uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256)";
/** The router's other value-moving entry points, refused by name. */
const REFUSED_SIGNATURES = [
  "clipperSwap(address,uint256,address,uint256,uint256,uint256,bytes32,bytes32)",
  "clipperSwapTo(address,address,uint256,address,uint256,uint256,uint256,bytes32,bytes32)",
  `fillOrder(${ORDER},bytes32,bytes32,uint256,uint256)`,
  `fillOrderArgs(${ORDER},bytes32,bytes32,uint256,uint256,bytes)`,
  `fillContractOrder(${ORDER},bytes,uint256,uint256)`,
  `fillContractOrderArgs(${ORDER},bytes,uint256,uint256,bytes)`,
  "permitAndCall(bytes,bytes)",
] as const;
/** Selector → name of every refused router entry point. */
export const ONEINCH_REFUSED_SELECTORS: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(REFUSED_SIGNATURES.map((s) => [toFunctionSelector(s), s.slice(0, s.indexOf("("))])),
);

/**
 * `SwapDescription.flags` bits the router reads (GenericRouter): `_PARTIAL_FILL` (1, the swap may spend less and pay
 * proportionally less), `_REQUIRES_EXTRA_ETH` (2, native value beyond the input) and `_USE_PERMIT2` (4, the input
 * through Permit2 instead of the allowance this module approves). Every one is refused, as is any other bit: the
 * flags must be 0.
 */
export const ONEINCH_FLAGS = Object.freeze({partialFill: 1n, requiresExtraEth: 2n, usePermit2: 4n});

/**
 * The packed `dex` word of an `unoswap*` pool (ProtocolLib, UnoswapRouter): the pool address in the low 160 bits, the
 * protocol in bits 253–255 (0 UniswapV2, 1 UniswapV3, 2 Curve), the swap direction in bit 247 (`zeroForOne`: token0 in,
 * token1 out), a UniswapV2 fee numerator in bits 160–191 (out of 1e9; 0 means the default 997e6), and flags: 252 unwrap
 * the output into the native coin, 251 do not wrap the native input, 250 pull the input through Permit2.
 */
export const ONEINCH_DEX_BITS = Object.freeze({
  address: (1n << 160n) - 1n,
  v2Numerator: 0xffffffffn << 160n,
  zeroForOne: 1n << 247n,
  usePermit2: 1n << 250n,
  notWrap: 1n << 251n,
  unwrapWeth: 1n << 252n,
  protocol: 7n << 253n,
});
const V2_DENOMINATOR = 1_000_000_000n;

export type OneInchPoolProtocol = "uniswap-v2" | "uniswap-v3";
export interface OneInchUnoswapHop {
  protocol: OneInchPoolProtocol;
  pool: string;
  /** token0 in, token1 out (else the reverse). */
  zeroForOne: boolean;
  /** The output of this (last) pool is unwrapped into the native coin. */
  unwrapWeth: boolean;
}

export class OneInchTransactionError extends Error {
  constructor(message: string) {
    super(`1inch: ${message}`);
    this.name = "OneInchTransactionError";
  }
}
const fail = (message: string, reason: Swap2RefusalReason): OneInchTransactionError => withReason(new OneInchTransactionError(message), reason);
/** A refusal of a 1inch transaction with its reason (for `pools.ts`). */
export const oneInchRefusal = fail;
const notes = refusalNotes();

export interface ExpectedOneInchSwap {
  chainId: number;
  /** ERC-20 address, or the zero address for the native coin. */
  tokenIn: string;
  tokenOut: string;
  amountIn: bigint;
  /** The account that sends the transaction (the router pays it when `dstReceiver` is the zero address). */
  sender: string;
  /** Who must receive the output (the request's recipient). */
  receiver: string;
  /** The least `minReturnAmount` the calldata may name: the slippage floor of the quote and the caller's floor. */
  minAmountOut: bigint;
}

export interface EncodedTx {
  to: string;
  value: bigint;
  data: string;
}

export interface DecodedOneInchSwap {
  kind: "swap";
  executor: string;
  srcToken: string;
  dstToken: string;
  srcReceiver: string;
  dstReceiver: string;
  amount: bigint;
  minReturnAmount: bigint;
  flags: bigint;
  /** The API's tag appended after the ABI encoding, when there is one. */
  tag?: string;
}

/** An `unoswap*` / `ethUnoswap*` call as far as its calldata states it; its pools still need `verifyOneInchPools`. */
export interface DecodedOneInchUnoswap {
  kind: "unoswap";
  entry: OneInchUnoswapEntry;
  /** Who the router pays: `to`, or the caller. */
  receiver: string;
  amount: bigint;
  minReturnAmount: bigint;
  hops: readonly OneInchUnoswapHop[];
  tag?: string;
}

export type DecodedOneInchCall = DecodedOneInchSwap | DecodedOneInchUnoswap;

/**
 * How many bytes may follow the canonical ABI encoding of `swap()` and `unoswap*`: none, or the tag 1inch's API appends.
 * - 8 bytes since about 2026-12-09 (the last 4-byte answer recorded here is of 12-08; the 8-byte one was live by 12-10):
 *   four bytes that differ on every answer, then the four fixed per API key (`798ae8bc` for the key the fixtures were
 *   recorded with, the same value its Fusion quotes carry as `source`). So were all 30 answers of 2026-12-14, on all
 *   fifteen chains, API v6.0 and v6.1, any sender or parameters. On-chain that day, 106 of 111 recent `swap()` /
 *   `unoswap*` calls to the router (Ethereum, Base, Arbitrum; many integrators) ended in such 8 bytes, 4 in those 8
 *   plus 4 more (an integrator's own suffix: refused here), 1 in none, and none in 4 bytes alone.
 * - 4 bytes before that: the per-key four alone (`c6d1a0e9`, `798ae8bc`; 2026-12-02 … 12-08). Still accepted.
 * - None: the bare canonical encoding.
 * 1inch does not document the tag.
 *
 * Why a tail cannot change the swap (AggregationRouterV6, the verified source of the pinned router): no function on
 * these paths reads `msg.data`, `_msgData()` or `calldatasize`. `swap()` reads `desc` from its fixed words and copies
 * `data` into the executor's call by `data`'s own offset and length (`_execute`: `calldatacopy(…, data.offset,
 * data.length)`), so the executor never sees the tail. `unoswap*` / `ethUnoswap*` take only fixed `uint256` words,
 * and the router's only raw calldata reads there (`uniswapV3SwapCallback`: `calldataload(0x84)`, `(0xa4)`) read the
 * pool's callback, not the wallet's call. Bytes past the last argument are never read: who is paid, which tokens, the
 * amount and the minimum are what the decoded arguments say. Exactly these lengths are accepted, whatever their
 * value; any other length is refused, including a whole extra ABI word.
 */
export const ONEINCH_TAG_LENGTHS: readonly number[] = Object.freeze([0, 4, 8]);

/** @deprecated The API's tag is 8 bytes since December 2026 and was 4 before: see {@link ONEINCH_TAG_LENGTHS}. */
export const ONEINCH_TAG_BYTES = 4;

const TAG_RULE = "plus nothing, or the API's 4- or 8-byte tag";
/** A tail of `hexChars` hex digits after the canonical encoding is one {@link ONEINCH_TAG_LENGTHS} allows. */
const tagAllowed = (hexChars: number): boolean => hexChars % 2 === 0 && ONEINCH_TAG_LENGTHS.includes(hexChars / 2);

const isAddr = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);
const same = (a: string, b: string): boolean => isAddr(a) && isAddr(b) && a.toLowerCase() === b.toLowerCase();
const routerToken = (t: string): string => (same(t, ZERO) ? ONEINCH_NATIVE : t);
/** The calldata may be large and comes from an untrusted source: names in refusals are addresses only. */
const named = (a: unknown): string => (isAddr(a) ? a : "something that is not an address");
/** At most this much calldata is decoded (a routed swap is a few KB). */
const MAX_CALLDATA_BYTES = 64 * 1024;

/**
 * Refuses (throws {@link OneInchTransactionError}) unless `tx` is exactly the swap the wallet asked for, as far as its
 * calldata says. An `unoswap*` call passes only with its pools still to prove (`verifyOneInchPools` in `pools.ts`):
 * nothing may sign it before that.
 */
export function checkOneInchTransaction(tx: EncodedTx, expected: ExpectedOneInchSwap): DecodedOneInchCall {
  const chain = oneInchChain(expected.chainId);
  if (!chain) throw fail(`chain ${expected.chainId} has no pinned 1inch router`, "unsupported_pair");
  if (!same(tx.to, chain.router)) throw fail(`the transaction targets ${named(tx.to)}, not the 1inch router on ${chain.name}`, "vault_mismatch");
  if (!isAddr(expected.receiver) || same(expected.receiver, ZERO) || same(expected.receiver, chain.router)) throw fail("invalid receiver", "recipient_mismatch");
  if (!isAddr(expected.sender) || same(expected.sender, ZERO)) throw fail("invalid sender", "policy_refused");
  const nativeIn = same(expected.tokenIn, ZERO), nativeOut = same(expected.tokenOut, ZERO);
  if ((nativeIn || nativeOut) && !oneInchNativeSwaps(expected.chainId)) throw fail(`the native coin on ${chain.name} is not a catalog asset here; swap its ERC-20 instead`, "unsupported_pair");
  if (same(expected.tokenIn, expected.tokenOut)) throw fail("same token in and out", "unsupported_pair");
  if (expected.amountIn <= 0n || expected.minAmountOut <= 0n) throw fail("invalid quote amounts", "price_check_failed");
  if (typeof tx.data !== "string" || !/^0x(?:[0-9a-fA-F]{2}){4,}$/.test(tx.data)) throw fail("malformed calldata", "policy_refused");
  if (tx.data.length > 2 + 2 * MAX_CALLDATA_BYTES) throw fail("calldata is larger than any routed swap", "policy_refused");
  const selector = tx.data.slice(0, 10).toLowerCase();
  const refused = Object.prototype.hasOwnProperty.call(ONEINCH_REFUSED_SELECTORS, selector) ? ONEINCH_REFUSED_SELECTORS[selector] : undefined;
  if (refused) throw fail(`the transaction calls ${refused}, which this module does not accept`, "policy_refused");
  const unoswap = Object.prototype.hasOwnProperty.call(ONEINCH_UNOSWAP_SELECTORS, selector) ? ONEINCH_UNOSWAP_SELECTORS[selector] : undefined;
  if (unoswap) return checkUnoswap(tx, expected, chain, unoswap);
  if (selector !== ONEINCH_SWAP_SELECTOR) throw fail("not a router swap() call", "policy_refused");

  let executor: string;
  let tag: string | undefined;
  let d: {srcToken: string; dstToken: string; srcReceiver: string; dstReceiver: string; amount: bigint; minReturnAmount: bigint; flags: bigint};
  try {
    const call = decodeFunctionData({abi: ONEINCH_ROUTER_ABI, data: tx.data as Hex});
    const [e, desc, data] = call.args as readonly [string, typeof d, Hex];
    // Strict: the calldata must be exactly the canonical encoding of what was decoded (no odd offsets or padding), plus
    // nothing or the API's tag (see ONEINCH_TAG_LENGTHS).
    const again = encodeFunctionData({abi: ONEINCH_ROUTER_ABI, functionName: "swap", args: [e as Hex, desc as never, data]}).toLowerCase();
    const got = tx.data.toLowerCase();
    if (!got.startsWith(again) || !tagAllowed(got.length - again.length)) throw new Error("non-canonical");
    if (got.length > again.length) tag = `0x${got.slice(again.length)}`;
    executor = e;
    d = desc;
  } catch {
    throw fail(`the calldata is not a canonical router swap() encoding (${TAG_RULE})`, "policy_refused");
  }
  if (same(executor, ZERO) || same(executor, chain.router)) throw fail(`the swap runs through ${named(executor)}, not an executor contract`, "policy_refused");
  if (!same(d.srcToken, routerToken(expected.tokenIn)) || !same(d.dstToken, routerToken(expected.tokenOut))) throw fail("calldata swaps other tokens than requested", "policy_refused");
  if (d.amount !== expected.amountIn) throw fail(`calldata spends ${d.amount}, not ${expected.amountIn}`, "price_check_failed");
  if (nativeIn) {
    if (tx.value !== expected.amountIn) throw fail("native value does not match the input", "price_check_failed");
  } else if (tx.value !== 0n) {
    throw fail("a token swap must not send the native coin", "price_check_failed");
  }
  // The router pays `dstReceiver`, or the caller when it is the zero address.
  const paid = same(d.dstReceiver, ZERO) ? expected.sender : d.dstReceiver;
  if (!same(paid, expected.receiver)) throw fail(`calldata pays ${named(paid)}, not ${expected.receiver}`, "recipient_mismatch");
  if (d.minReturnAmount <= 0n) throw fail("the swap names no minimum", "price_check_failed");
  if (d.minReturnAmount < expected.minAmountOut) throw fail(`calldata guarantees ${d.minReturnAmount}, under the quoted minimum ${expected.minAmountOut}`, "price_check_failed");
  if (d.flags !== 0n) {
    const which = [d.flags & ONEINCH_FLAGS.partialFill ? "partial fill" : "", d.flags & ONEINCH_FLAGS.requiresExtraEth ? "extra native value" : "", d.flags & ONEINCH_FLAGS.usePermit2 ? "Permit2" : ""].filter(Boolean);
    throw fail(`calldata sets router flags 0x${d.flags.toString(16).slice(0, 16)}${which.length ? ` (${which.join(", ")})` : ""}; only 0 is accepted`, "policy_refused");
  }
  return {kind: "swap", executor, srcToken: d.srcToken, dstToken: d.dstToken, srcReceiver: d.srcReceiver, dstReceiver: d.dstReceiver, amount: d.amount, minReturnAmount: d.minReturnAmount, flags: d.flags, ...(tag ? {tag} : {})};
}

/** An address argument packed in a `uint256` (`Address`): no bit above the low 160. */
function addressWord(w: bigint, what: string): string {
  if (w >> 160n !== 0n) throw fail(`the ${what} carries flags`, "policy_refused");
  return getAddress(`0x${w.toString(16).padStart(40, "0")}`);
}

/** The pools of an `unoswap*` call, each checked for what its word may say. */
function unoswapHops(words: readonly bigint[], chain: OneInchChain, nativeIn: boolean, nativeOut: boolean): OneInchUnoswapHop[] {
  return words.map((w, i) => {
    const last = i === words.length - 1;
    const protocolId = (w & ONEINCH_DEX_BITS.protocol) >> 253n;
    if (protocolId === 2n) throw fail(`pool ${i + 1} is a Curve pool, which this module does not verify`, "policy_refused");
    if (protocolId > 2n) throw fail(`pool ${i + 1} names an unknown protocol`, "policy_refused");
    const protocol: OneInchPoolProtocol = protocolId === 0n ? "uniswap-v2" : "uniswap-v3";
    if (w & ONEINCH_DEX_BITS.usePermit2) throw fail(`pool ${i + 1} pulls the input through Permit2; this module approves the router`, "policy_refused");
    // The router reads "do not wrap" only when it takes the native coin (ethUnoswap*, first pool); 1inch's API sets it on
    // token routes too (live 2026-12-03), where it is ignored. A UniswapV2/V3 pool needs the wrapped coin, so on the
    // first pool of an ethUnoswap route it would only make the swap revert: refused there.
    if (nativeIn && i === 0 && (w & ONEINCH_DEX_BITS.notWrap)) throw fail("the route takes the native coin but does not wrap it for a Uniswap pool", "policy_refused");
    const allowed = ONEINCH_DEX_BITS.address | ONEINCH_DEX_BITS.zeroForOne | ONEINCH_DEX_BITS.notWrap | ONEINCH_DEX_BITS.unwrapWeth | ONEINCH_DEX_BITS.protocol | (protocol === "uniswap-v2" ? ONEINCH_DEX_BITS.v2Numerator : 0n);
    if (w & ~allowed) throw fail(`pool ${i + 1} sets bits this module does not read`, "policy_refused");
    if (protocol === "uniswap-v2" && ((w & ONEINCH_DEX_BITS.v2Numerator) >> 160n) > V2_DENOMINATOR) throw fail(`pool ${i + 1} names a fee numerator above 1e9`, "policy_refused");
    const unwrapWeth = (w & ONEINCH_DEX_BITS.unwrapWeth) !== 0n;
    if (unwrapWeth && !last) throw fail(`pool ${i + 1} unwraps its output, but it is not the last pool`, "policy_refused");
    if (last && unwrapWeth !== nativeOut) throw fail(nativeOut ? "the route does not pay the native coin (its last pool does not unwrap)" : "the route unwraps its output into the native coin, which was not asked for", "policy_refused");
    if (protocol === "uniswap-v3" && !chain.uniswapV3) throw fail(`no UniswapV3 factory is pinned on ${chain.name}`, "policy_refused");
    if (protocol === "uniswap-v2" && chain.uniswapV2.length === 0) throw fail(`no UniswapV2 factory is pinned on ${chain.name}`, "policy_refused");
    const pool = getAddress(`0x${(w & ONEINCH_DEX_BITS.address).toString(16).padStart(40, "0")}`);
    if (same(pool, ZERO) || same(pool, chain.router)) throw fail(`pool ${i + 1} is not a pool`, "policy_refused");
    return {protocol, pool, zeroForOne: (w & ONEINCH_DEX_BITS.zeroForOne) !== 0n, unwrapWeth};
  });
}

function checkUnoswap(tx: EncodedTx, expected: ExpectedOneInchSwap, chain: OneInchChain, entry: OneInchUnoswapEntry): DecodedOneInchUnoswap {
  const n = argCount(entry);
  const body = tx.data.slice(10).toLowerCase();
  // Every argument is a uint256, so any 32-byte word decodes: the calldata is canonical exactly when it has n words,
  // plus nothing or the API's tag (see ONEINCH_TAG_LENGTHS).
  if (body.length < 64 * n || !tagAllowed(body.length - 64 * n)) throw fail(`the calldata is not a canonical ${entry.name}() encoding (${TAG_RULE})`, "policy_refused");
  const words = Array.from({length: n}, (_, i) => BigInt(`0x${body.slice(64 * i, 64 * i + 64)}`));
  const tag = body.length > 64 * n ? `0x${body.slice(64 * n)}` : undefined;
  let k = 0;
  const receiver = entry.to ? addressWord(words[k++]!, "receiver") : getAddress(expected.sender);
  const nativeIn = same(expected.tokenIn, ZERO), nativeOut = same(expected.tokenOut, ZERO);
  if (entry.eth !== nativeIn) throw fail(entry.eth ? "the route sells the native coin, which was not asked for" : "the route sells a token, but the native coin was asked for", "policy_refused");
  let amount: bigint;
  if (entry.eth) {
    amount = tx.value;
    if (tx.value !== expected.amountIn) throw fail("native value does not match the input", "price_check_failed");
  } else {
    const token = addressWord(words[k++]!, "input token");
    amount = words[k++]!;
    if (!same(token, expected.tokenIn)) throw fail("calldata sells another token than requested", "policy_refused");
    if (amount !== expected.amountIn) throw fail(`calldata spends ${amount}, not ${expected.amountIn}`, "price_check_failed");
    if (tx.value !== 0n) throw fail("a token swap must not send the native coin", "price_check_failed");
  }
  const minReturnAmount = words[k++]!;
  if (!same(receiver, expected.receiver)) throw fail(`calldata pays ${receiver}, not ${expected.receiver}`, "recipient_mismatch");
  if (minReturnAmount <= 0n) throw fail("the swap names no minimum", "price_check_failed");
  if (minReturnAmount < expected.minAmountOut) throw fail(`calldata guarantees ${minReturnAmount}, under the quoted minimum ${expected.minAmountOut}`, "price_check_failed");
  const hops = unoswapHops(words.slice(k), chain, nativeIn, nativeOut);
  return {kind: "unoswap", entry, receiver, amount, minReturnAmount, hops, ...(tag ? {tag} : {})};
}

/** The slippage a quote is asked for and held to when the request names none. */
export const ONEINCH_DEFAULT_SLIPPAGE_BPS = 50;
/** 1inch caps slippage at 50 %; this module at 20 %, as the other aggregators. */
export const ONEINCH_MAX_SLIPPAGE_BPS = 2_000;

/**
 * The least minimum a quote may carry for `amountOut` at `bps` slippage: the swap2 engine's own floor
 * (`slippageFloor`, which leaves one basis point for rounding), so a minimum this module accepts is never one the
 * engine refuses. 1inch is asked for exactly the user's slippage.
 */
export function oneInchMinimumFloor(amountOut: bigint, bps: number): bigint {
  return slippageFloor(amountOut, bps);
}

const chainIdOf = (caip2: string): number => (/^eip155:[0-9]+$/.test(caip2) ? Number(caip2.slice(7)) : NaN);

/**
 * The app's own check of a 1inch quote (behind `remoteProvider`, or on any quote): one chain, the exact input, a
 * minimum at or under the expected output, at or above the slippage floor and the caller's floor, 1inch's fee
 * itemized; an execution quote's transaction must pass {@link checkOneInchTransaction} against this app's request.
 * An `unoswap*` transaction cannot be finished here (its pools are proven on-chain): `oneInchPins` refuses it, and
 * `oneInchRemotePins({rpcUrls})` accepts it for its `verifyBuild` to prove. The reason it fails, or null.
 */
export function oneInchVerifyQuote(params: QuoteParams, quote: Quote): string | null {
  return verifyOneInchQuote(params, quote, {unoswap: false});
}

export function verifyOneInchQuote(params: QuoteParams, quote: Quote, opts: {unoswap: boolean; defaultSlippageBps?: number}): string | null {
  if (params.sourceChain !== params.destChain) return notes.note("same-chain swaps only", "unsupported_pair");
  try {
    const chainId = chainIdOf(params.sourceChain);
    if (!oneInchChain(chainId)) return notes.note(`no pinned 1inch router on ${params.sourceChain}`, "unsupported_pair");
    const src = sourceAssetOf(params);
    if (!src) return notes.note(`unknown source token ${params.sourceToken}`, "unsupported_pair");
    if (quote.sourceAmount !== params.amountIn) return notes.note("the quote prices another amount", "price_check_failed");
    const min = BigInt(quote.minDestAmount), out = BigInt(quote.destAmount);
    if (min <= 0n || min > out) return notes.note("invalid quote amounts", "price_check_failed");
    if (params.minAmountOut !== undefined && min < BigInt(params.minAmountOut)) return notes.note("the quote's minimum is under the floor", "price_check_failed");
    // Always held to a slippage: the request's, else the default (the engine names one only when the caller sets it),
    // so the backend's own minimum is never taken as is.
    const bps = params.slippageBps ?? opts.defaultSlippageBps ?? ONEINCH_DEFAULT_SLIPPAGE_BPS;
    if (!Number.isInteger(bps) || bps < 0 || bps >= ONEINCH_MAX_SLIPPAGE_BPS) return notes.note("invalid slippage", "price_check_failed");
    if (min < oneInchMinimumFloor(out, bps)) return notes.note("the quote's minimum allows more slippage than requested", "price_check_failed");
    // 1inch's fee must be itemized (the app's fee caps read it): protocol fees in the input token, already out of the
    // output, never above the input. The amount is the backend's word: only a backend with the key can read /quote.
    if (!Array.isArray(quote.fees)) return notes.note("the quote does not itemize 1inch's fee", "policy_refused");
    const input = src.contract ? src.contract.toLowerCase() : "native";
    for (const fee of quote.fees) {
      if (fee.type !== "protocol" || fee.included !== true || String(fee.token).toLowerCase() !== input || !/^\d{1,78}$/.test(fee.amount) || BigInt(fee.amount) > BigInt(params.amountIn)) {
        return notes.note("the quote's fee is not 1inch's fee on the input", "policy_refused");
      }
    }
    const tx = quote.txRequest;
    if (!tx) return params.dry === false ? notes.note("the quote carries no router transaction", "policy_refused") : null;
    if (!tx.to || !tx.data) return notes.note("the quote carries no router transaction", "policy_refused");
    if (tx.approvalAddress !== undefined && !same(tx.approvalAddress, oneInchRouter(chainId)!)) return notes.note("the quote asks to approve another spender", "vault_mismatch");
    // The sender is the app's own account (an execution always names it), never the backend's word.
    if (params.dry === false && !isAddr(params.sender)) return notes.note("the signing account is not known", "policy_refused");
    const sender = params.sender;
    const decoded = checkOneInchTransaction({to: tx.to, data: tx.data, value: BigInt(tx.value ?? "0")}, {
      chainId,
      tokenIn: src.contract ? getAddress(src.contract) : ZERO,
      tokenOut: /^0x0+$/.test(params.destToken) ? ZERO : getAddress(params.destToken),
      amountIn: BigInt(params.amountIn),
      sender: isAddr(sender) ? sender : params.destAddress,
      receiver: getAddress(params.destAddress),
      minAmountOut: min,
    });
    if (decoded.kind === "unoswap" && !opts.unoswap) return notes.note(`an ${decoded.entry.name}() route's pools must be proven on-chain: use oneInchRemotePins({rpcUrls})`, "policy_refused");
    return null;
  } catch (e) {
    const text = e instanceof Error ? e.message.replace(/^1inch: /, "") : String(e);
    const info = refusalOf(e);
    return info ? notes.note(text, info) : text;
  }
}

function routerFor(chain: string): readonly string[] {
  const router = oneInchRouter(chainIdOf(chain));
  return router ? [router] : [];
}

/**
 * The provider's `exactAllowanceOnly` (protocol-swap2-core): true on every chain. The router is also the Limit Order
 * Protocol v4, so an allowance left on it can be spent by any order the account ever signs for it; the engine
 * approves exactly the input and revokes it when the swap does not spend it, whatever the app's `allowanceReuse` /
 * `revokeUnspentApproval` say.
 */
export function oneInchExactAllowanceOnly(_chain: string): boolean {
  return true;
}

/**
 * The router a 1inch swap calls and approves, and {@link oneInchVerifyQuote}: the app's side of
 * `remoteProvider({name: "oneinch", baseUrl, ...oneInchPins})`, so a backend's quote is checked against the pinned
 * router and the app's own request, never against itself. The API key stays on the backend.
 */
export const oneInchPins: RemotePins = Object.freeze({
  // As the provider: the engine dry-runs the exact call from the account and sends its own gas limit, never the backend's.
  ownGasEstimate: true,
  callTargets: routerFor,
  spenders: routerFor,
  exactAllowanceOnly: oneInchExactAllowanceOnly,
  verifyQuote: oneInchVerifyQuote,
  reasonOf: (refusal: string) => notes.reasonOf(refusal),
});
