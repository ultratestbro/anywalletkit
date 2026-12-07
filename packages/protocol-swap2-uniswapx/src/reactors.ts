import type {UniswapXOrderType} from "./orders.js";

/**
 * The reactors an order may name, per chain and order type: the addresses of `@uniswap/uniswapx-sdk`'s
 * `REACTOR_ADDRESS_MAPPING` and UniswapX's `deployments.md`, each with code on its chain and `permit2()` returning the
 * canonical Permit2 (checked 2026-12-03, Arbitrum 2026-12-04, Avalanche and Arc 2026-12-07). The Ethereum, Base, BNB
 * Chain, Avalanche, Arc and Polygon V3 reactors share one bytecode (Avalanche's and Arc's code hash is Ethereum's,
 * `0x8bdf6c73…7c4e30`); Robinhood Chain's is the later Orbit build that reads `arbBlockNumber()` (`deployments.md`, and
 * its code hash). The Trading API serves Dutch V2 on Ethereum and Dutch V3 on the other chains here (live 2026-12-04;
 * Avalanche and Arc 2026-12-08).
 *
 * Avalanche and Arc count blocks with `block.number` (UniswapX `BlockNumberish.sol` reads ArbSys only on Arbitrum
 * and Robinhood Chain). On Arc an order may not pay the native coin: {@link UNISWAPX_NO_NATIVE_OUTPUT}.
 *
 * Polygon (137, V3 reactor `0x00000000bAB6E234db8AD638B6A6395b7c499Bc4`) is not shipped: the API answers
 * `UniswapXNotSupportedOnChainError` there (2026-12-03 and 2026-12-04).
 */
export const UNISWAPX_REACTORS: Readonly<Record<number, Readonly<Partial<Record<UniswapXOrderType, string>>>>> = Object.freeze({
  1: {Dutch_V2: "0x00000011F84B9aa48e5f8aA8B9897600006289Be", Dutch_V3: "0x0000000015757c461808EA25Eb309638B62681cf"},
  8453: {Dutch_V3: "0x000000008a8330B5d1F43A62Bf4C673A49f27ba0"},
  42161: {Dutch_V3: "0xB274d5F4b833b61B340b654d600A864fB604a87c"},
  56: {Dutch_V3: "0x00000000a55e50C71b70Db3C8B58749cd1E18eB2"},
  4663: {Dutch_V3: "0x000000007A1C8e570011EeDF86A2A35593013cBA"},
  43114: {Dutch_V3: "0x00000000862cCF095823fc7576Fa6C7e6b7385ef"},
  5042: {Dutch_V3: "0x0000000015134054eA82AE0bb9fda66b36402C36"},
});

/**
 * The cosigner an order must name, per chain: Uniswap Labs' cosigner, the one every Trading API order carried on every
 * chain of the first five (live 2026-12-03 and 2026-12-04). The cosigner cannot raise the input or lower an output past
 * what the swapper signed, but it sets the decay start and the exclusive filler: another cosigner could hand every order
 * to one filler at the floor.
 *
 * Avalanche and Arc: read from the chain on 2026-12-07, and from the API's own orders on 2026-12-08 (five pairs through
 * `scripts/verify-live.mjs`, each naming this cosigner and the pinned reactor). On the chain, every order filled through the
 * pinned reactor in the days before (Avalanche: 14 fills since 2026-12-05; Arc: 5 since 2026-12-03) was cut out of its
 * fill transaction, decoded with this module, hashed to the order hash of the reactor's `Fill` event, and named this
 * cosigner with a cosignature that recovers to it. `scripts/verify-live.mjs` prints the cosigner of the API's own
 * orders; one that names another is refused.
 */
export const UNISWAPX_COSIGNERS: Readonly<Record<number, string>> = Object.freeze({
  1: "0x4449Cd34d1eb1FEDCF02A1Be3834FfDe8E6A6180",
  8453: "0x4449Cd34d1eb1FEDCF02A1Be3834FfDe8E6A6180",
  42161: "0x4449Cd34d1eb1FEDCF02A1Be3834FfDe8E6A6180",
  56: "0x4449Cd34d1eb1FEDCF02A1Be3834FfDe8E6A6180",
  4663: "0x4449Cd34d1eb1FEDCF02A1Be3834FfDe8E6A6180",
  43114: "0x4449Cd34d1eb1FEDCF02A1Be3834FfDe8E6A6180",
  5042: "0x4449Cd34d1eb1FEDCF02A1Be3834FfDe8E6A6180",
});

/**
 * Chains where an order may not pay the native coin (an output whose token is the zero address), with what to ask
 * for instead.
 *
 * Arc (5042): the native coin is USDC. The chain counts it in 18 decimals (`eth_getBalance`, `msg.value`), and in 6
 * through its ERC-20 interface at `0x3600000000000000000000000000000000000000`, the token every venue and the SDK's
 * catalog address (one balance, two views). The reactor would pay a zero-address output as the coin, in 18-decimal
 * units, where every amount of the swap is a 6-decimal one: a 10^12 mismatch. UniswapX's rollout notes for Arc say
 * to reject the zero-address output at the API (`playbook/chains/arc.md`, "Native-sentinel policy"); this module
 * refuses it itself, before any request, in the provider and in the checks an app runs on a backend's order. The
 * orders filled on Arc pay and sell USDC as that ERC-20 (the five fills read on 2026-12-07; none pays the coin).
 */
export const UNISWAPX_NO_NATIVE_OUTPUT: Readonly<Record<number, string>> = Object.freeze({
  5042: "Arc's native coin is USDC; ask for its ERC-20, 0x3600000000000000000000000000000000000000 (6 decimals)",
});
