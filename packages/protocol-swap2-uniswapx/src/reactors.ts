import type {UniswapXOrderType} from "./orders.js";

/**
 * The reactors an order may name, per chain and order type: the addresses of `@uniswap/uniswapx-sdk`'s
 * `REACTOR_ADDRESS_MAPPING` and UniswapX's `deployments.md`, each with code on its chain and `permit2()` returning the
 * canonical Permit2 (checked 2026-12-03, Arbitrum 2026-12-04). The Ethereum, Base, BNB Chain and Polygon V3 reactors
 * share one bytecode; Robinhood Chain's is the later Orbit build that reads `arbBlockNumber()` (`deployments.md`, and its
 * code hash). The Trading API serves Dutch V2 on Ethereum and Dutch V3 on the other chains here (live 2026-12-04).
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
});

/**
 * The cosigner an order must name, per chain: Uniswap Labs' cosigner, the one every Trading API order carried on every
 * chain above (live 2026-12-03 and 2026-12-04). The cosigner cannot raise the input or lower an output past what the
 * swapper signed, but it sets the decay start and the exclusive filler: another cosigner could hand every order to one
 * filler at the floor.
 */
export const UNISWAPX_COSIGNERS: Readonly<Record<number, string>> = Object.freeze({
  1: "0x4449Cd34d1eb1FEDCF02A1Be3834FfDe8E6A6180",
  8453: "0x4449Cd34d1eb1FEDCF02A1Be3834FfDe8E6A6180",
  42161: "0x4449Cd34d1eb1FEDCF02A1Be3834FfDe8E6A6180",
  56: "0x4449Cd34d1eb1FEDCF02A1Be3834FfDe8E6A6180",
  4663: "0x4449Cd34d1eb1FEDCF02A1Be3834FfDe8E6A6180",
});
