// Every address and code hash this module trusts, as constants. Nothing here comes from the API at runtime: the API's
// answer is compared with these, never the other way round.
//
// How each router below was verified, on 2026-12-09 (12:49–13:20 UTC), per chain:
//   1. the address is the `RouterAddress` of that chain in `GET https://api.nordstern.finance/chains` (79 chains listed);
//   2. `eth_chainId` and `eth_getCode` were read from public RPCs of two operators (Elysium has one public RPC; its
//      single endpoint was read twice) and the keccak256 of the runtime code is one of the four builds below;
//   3. the code before the compiler's metadata trailer is byte for byte what solc 0.8.26 produces from the published
//      `AggregatorGuard` source (the Sourcify records of Ethereum, Base and Robinhood) with the settings named on each
//      build — compiled here, offline;
//   4. not a proxy and not mutable: the EIP-1967 implementation / admin / beacon slots and storage slots 0–3 are empty,
//      and the code has no DELEGATECALL, CALLCODE, SELFDESTRUCT, CREATE, CREATE2, SSTORE or SLOAD opcode;
//   5. its rules were run on live quotes for a throwaway address on one chain per build (Base, Monad and Plasma,
//      Ethereum, Robinhood): the header's minimum, recipient, amount and value are obeyed exactly as the source says.
// `scripts/verify-live.mjs` repeats 1, 2 and a live swap simulation per chain; the module checks the code hash again
// before every swap it lets through.
import type {Address, Hex} from "viem";

/** The router's one entry point: `IceCreamSwap()`, taking packed calldata (not ABI-encoded arguments). */
export const NORDSTERN_SWAP_SELECTOR = "0x3f0bde25";
/** The router's native-coin sentinel in the header and in the API; this SDK uses the zero address. */
export const NORDSTERN_NATIVE: Address = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
/**
 * `AggregatedTrade(uint16 indexed id, address indexed user, address tokenIn, address tokenOut, address executor,
 * uint256 amountIn, uint256 amountOut, uint256 minAmountOut)`: the router's only event, emitted once per swap.
 */
export const NORDSTERN_TRADE_TOPIC: Hex = "0x97d8fe5395a5423bef64e2004851e9b3f60f7848835afa581b4a0a8e84bc662d";

/**
 * The router's four bytecode builds. One source logic (`AggregatorGuard`): read the packed header, pull `amountIn` of
 * `tokenIn` from `msg.sender` only, call the executor the header names, and revert with "Insufficient output" unless
 * the recipient's `tokenOut` balance grew by at least `minAmountOut`. No owner, no roles, no pause, no storage.
 * - `A`: the source that calls the input token through OpenZeppelin's `IERC20` (optimizer 1,000,000 runs, EVM paris).
 * - `A2`: the same code as `A` with another metadata hash (the last 53 bytes differ, nothing else).
 * - `B`: the source that calls the input token through `IERC20Unsafe` (no return value expected; optimizer 200 runs).
 * - `C`: the `B` source compiled with 1,000,000 optimizer runs (EVM paris).
 */
export type NordsternRouterBuild = "A" | "A2" | "B" | "C";

/** What is pinned of a build. */
export interface NordsternRouterBuildPin {
  /** keccak256 of the runtime code. */
  codeHash: Hex;
  /** Runtime code size in bytes. */
  size: number;
  /**
   * How the router calls `transferFrom` on the input token. `IERC20`: it expects a `bool` back, so an input token whose
   * `transferFrom` returns nothing (USDT on Ethereum is the known one) reverts in this build. `IERC20Unsafe`: no return
   * value is read. Read from the source; the module's simulation before signing is what refuses such a swap.
   */
  tokenInterface: "IERC20" | "IERC20Unsafe";
}

export const NORDSTERN_ROUTER_BUILDS: Readonly<Record<NordsternRouterBuild, NordsternRouterBuildPin>> = Object.freeze({
  A: Object.freeze({codeHash: "0x82283131c353db5424a182420658a0bdbf9c9f9e9ab8224686078053f38ece8d", size: 1852, tokenInterface: "IERC20"}),
  A2: Object.freeze({codeHash: "0x10508111f2e0c4d5c7cc9c87c7dd6f5066a472bde300c4a3cd0e29556ad7487d", size: 1852, tokenInterface: "IERC20"}),
  B: Object.freeze({codeHash: "0x881d4feedb636f36bc1bf2a40e65088653490ac02711c628aced65d5a68624c7", size: 1305, tokenInterface: "IERC20Unsafe"}),
  C: Object.freeze({codeHash: "0x5c9dd55aa2b736702f8cc44aef400fca06ea1b708f35f32978bc4ba37ec4d30f", size: 1775, tokenInterface: "IERC20Unsafe"}),
} as const);

/** One chain the module quotes on. */
export interface NordsternChainPin {
  name: string;
  /** The router: the only call target and the only approval spender on this chain. */
  router: Address;
  build: NordsternRouterBuild;
}

const pin = (name: string, router: Address, build: NordsternRouterBuild): NordsternChainPin => Object.freeze({name, router, build});

/**
 * Every chain this module quotes on: the chains of Nordstern's `/chains` that are in the SDK's swap catalog, each with
 * its router verified as the header of this file says. The same address is a router on one chain and something else
 * on another (`0x603206D6…3346` is Robinhood's router and Optimism's executor), so a router is only ever looked up by
 * chain id.
 *
 * In the catalog but not served by Nordstern on 2026-12-09: X Layer (196), zkSync Era (324), MegaETH (4326), Arc
 * (5042), Plume (98866).
 */
export const NORDSTERN_CHAINS: Readonly<Record<number, NordsternChainPin>> = Object.freeze({
  1: pin("Ethereum", "0xa929c559E5e6537359680F39CB4E3708E1a14dd1", "B"),
  10: pin("Optimism", "0xa575f37e869e6887564F87c07e2885e08D542C4a", "A"),
  14: pin("Flare", "0xC87De04e2EC1F4282dFF2933A2D58199f688fC3d", "A"),
  56: pin("BNB Smart Chain", "0x1a3304cBef66de00FbE1548CC4C6585aD22FbCFf", "A"),
  100: pin("Gnosis", "0xC87De04e2EC1F4282dFF2933A2D58199f688fC3d", "A"),
  130: pin("Unichain", "0x3FFc2315A992b01dc4B3f79C8EEa1921091Ee24f", "A"),
  137: pin("Polygon", "0x99bA7d569EA69671B399A7cC488b687515F7EC23", "A"),
  143: pin("Monad", "0xC87De04e2EC1F4282dFF2933A2D58199f688fC3d", "A2"),
  146: pin("Sonic", "0x0a354845411CC1212cfb33Acc6A52Fcd4A80e3Ae", "A"),
  480: pin("World Chain", "0xC87De04e2EC1F4282dFF2933A2D58199f688fC3d", "A"),
  999: pin("HyperEVM", "0x2fF506ed9729580EF8Bf04429614beB1baE5F76D", "A"),
  1329: pin("Sei", "0xC87De04e2EC1F4282dFF2933A2D58199f688fC3d", "A"),
  2818: pin("Morph", "0xC87De04e2EC1F4282dFF2933A2D58199f688fC3d", "A"),
  4663: pin("Robinhood Chain", "0x603206D6105217DD972E4Ab30676A220CA393346", "C"),
  5000: pin("Mantle", "0x3FFc2315A992b01dc4B3f79C8EEa1921091Ee24f", "A"),
  8453: pin("Base", "0xC87De04e2EC1F4282dFF2933A2D58199f688fC3d", "A"),
  9745: pin("Plasma", "0xC87De04e2EC1F4282dFF2933A2D58199f688fC3d", "A2"),
  42161: pin("Arbitrum", "0x57f96440f1b1cAD53B40A8924BD540b1279A491c", "A"),
  42220: pin("Celo", "0x911a744ab8eccB504173fBCAbBD7C34648F2A773", "A"),
  43114: pin("Avalanche", "0xa575f37e869e6887564F87c07e2885e08D542C4a", "A"),
  57073: pin("Ink", "0xC87De04e2EC1F4282dFF2933A2D58199f688fC3d", "A"),
  59144: pin("Linea", "0x2fF506ed9729580EF8Bf04429614beB1baE5F76D", "A"),
  80094: pin("Berachain", "0x3FFc2315A992b01dc4B3f79C8EEa1921091Ee24f", "A"),
  99901: pin("Elysium", "0x6af335771d1DdF7dD1501eCC89e978455Fe5c6Dd", "C"),
  534352: pin("Scroll", "0xC87De04e2EC1F4282dFF2933A2D58199f688fC3d", "A"),
  747474: pin("Katana", "0xC87De04e2EC1F4282dFF2933A2D58199f688fC3d", "A"),
});

/** The chain entry for an id, never an inherited property. */
export function nordsternChain(chainId: number): NordsternChainPin | undefined {
  return Object.prototype.hasOwnProperty.call(NORDSTERN_CHAINS, chainId) ? NORDSTERN_CHAINS[chainId] : undefined;
}

/** The code hash the router on `chainId` must have, or undefined for a chain without a pin. */
export function nordsternRouterCodeHash(chainId: number): Hex | undefined {
  const chain = nordsternChain(chainId);
  return chain ? NORDSTERN_ROUTER_BUILDS[chain.build].codeHash : undefined;
}

/** An executor the API named on a chain, as it was read there. */
export interface NordsternObservedExecutor {
  address: Address;
  /** keccak256 of its runtime code on that chain (the same address holds different code on different chains). */
  codeHash: Hex;
  size: number;
}

const seen = (address: Address, codeHash: Hex, size: number): NordsternObservedExecutor => Object.freeze({address, codeHash, size});
// The five code sizes seen: one address can carry different code on different chains, and one code sits at several addresses.
const E8801: Hex = "0xe8ec6bfea9ac1acfef5301228078f96883f0b03d0a608e7c566527805edb0d69";
const E14684: Hex = "0xe5c51d3e63dbb0561a56e0d7539dd90e19cb845f8415043df4e3cc6960c1c1cf";
const E15922: Hex = "0xe6f88715d32dade718dc512d1e229d83602144f99a017b9833342197dfd1ccd7";
const E18084: Hex = "0xf62462f55af820dc8659dfd7808ee7ff42db74c3a1ed9e457fd1abe9c60bb752";
const E18084_PLASMA: Hex = "0xafd196865af82b317f0c21014bbb4dc7733e9205a16e45ad2da1e1624488e20e";

/**
 * NOT pins. The executor each chain's API answers named on 2026-12-09, with the code that sat there: closed-source
 * contracts (no source is published) with one entry point, `executeSwap(bytes)`, chosen per quote by the API. The
 * module does not hold a swap to this list — the API can name another executor tomorrow, and the router's minimum
 * check holds whatever the executor does. The list is what `scripts/verify-live.mjs` and the module watch compare
 * against, so a new executor is reported the day it appears.
 */
export const NORDSTERN_EXECUTORS_OBSERVED: Readonly<Record<number, NordsternObservedExecutor>> = Object.freeze({
  1: seen("0xe6eeDa550918638529c6CF2EA14f9eA0572d6F88", E18084, 18084),
  10: seen("0x603206D6105217DD972E4Ab30676A220CA393346", E15922, 15922),
  14: seen("0xE578184bC88EB48485Bba23a37B5509578d2aE38", E8801, 8801),
  56: seen("0xe6eeDa550918638529c6CF2EA14f9eA0572d6F88", E18084, 18084),
  100: seen("0xE578184bC88EB48485Bba23a37B5509578d2aE38", E8801, 8801),
  130: seen("0x2fF506ed9729580EF8Bf04429614beB1baE5F76D", E14684, 14684),
  137: seen("0x9a972D8C3a8DD27E5811CbCB75EbdaC924FB53a1", E15922, 15922),
  143: seen("0xe6eeDa550918638529c6CF2EA14f9eA0572d6F88", E18084, 18084),
  146: seen("0xFABbD5f4a53725266a4fA84D4140276794572cD6", E8801, 8801),
  480: seen("0xf8ac4BEB2F75d2cFFb588c63251347fdD629B92c", E14684, 14684),
  999: seen("0x683AEf20fcE9Ba3b2c56B6126433a2BA0404AE39", "0x26a394e20a38bf9bd558b19a081ccade8a354edb705addd9f2581b2bdfdb833d", 12713),
  1329: seen("0xE578184bC88EB48485Bba23a37B5509578d2aE38", E8801, 8801),
  2818: seen("0xE578184bC88EB48485Bba23a37B5509578d2aE38", E8801, 8801),
  4663: seen("0xe6eeDa550918638529c6CF2EA14f9eA0572d6F88", "0xcd8cb1275a6761a8824540024b8cbc3c750ac17a6aa02cb1e64cc100cb44038c", 18084),
  5000: seen("0xa575f37e869e6887564F87c07e2885e08D542C4a", E8801, 8801),
  8453: seen("0x939E398d2c31b0757d009222de99c6e461d3de15", "0xef4f32ad23a03d9b230864f701e7ac16c37b2dcd771ceaefb2d156f6dfe1dc90", 18084),
  9745: seen("0x939E398d2c31b0757d009222de99c6e461d3de15", E18084_PLASMA, 18084),
  42161: seen("0xe6eeDa550918638529c6CF2EA14f9eA0572d6F88", "0x1dbbfd9333c81a88a60e874b44cd760d25beef4cee3344dd51fa7e27479f4dc0", 18084),
  42220: seen("0xf9e41C21F27AEA8780b39Eca105FfAF328f1879a", E14684, 14684),
  43114: seen("0xe6eeDa550918638529c6CF2EA14f9eA0572d6F88", E18084, 18084),
  57073: seen("0xE578184bC88EB48485Bba23a37B5509578d2aE38", E8801, 8801),
  59144: seen("0x0a354845411CC1212cfb33Acc6A52Fcd4A80e3Ae", E8801, 8801),
  80094: seen("0xa575f37e869e6887564F87c07e2885e08D542C4a", E8801, 8801),
  99901: seen("0x939E398d2c31b0757d009222de99c6e461d3de15", E18084_PLASMA, 18084),
  534352: seen("0xf8ac4BEB2F75d2cFFb588c63251347fdD629B92c", E14684, 14684),
  747474: seen("0xE578184bC88EB48485Bba23a37B5509578d2aE38", E8801, 8801),
});
