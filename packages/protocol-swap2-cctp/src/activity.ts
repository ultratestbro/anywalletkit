/**
 * Activity recognition for Circle CCTP V2 on every domain in `config.ts`:
 * `depositForBurn` on TokenMessengerV2 is our source leg ("Bridged USDC"), and
 * `receiveMessage` on MessageTransmitterV2 is the claim that mints on the
 * destination ("Received USDC via CCTP") — whoever paid the gas, the USDC lands
 * on the `mintRecipient`. Both are `bridge`; the other leg's hash is only known
 * through the kit's journal / Circle's attestation API, so `related` stays empty.
 * On Solana (domain 5) the same two steps: `deposit_for_burn` on TokenMessengerMinterV2 and `receive_message` on
 * MessageTransmitterV2, told apart from the programs' other instructions by their Anchor discriminators.
 */
import type {ActivityItem, ChainTx, DescribeActivityContext} from "@anywalletkit/core";
import {chainLabel, describeSwapLike, matchesCall} from "@anywalletkit/protocol-swap2-core/activity";
import {getBase58Encoder} from "@solana/kit";
import {CCTP_DOMAINS, CCTP_SOLANA, SOLANA_MAINNET} from "./config.js";
import {DEPOSIT_FOR_BURN, RECEIVE_MESSAGE, hexOf} from "./solana.js";

export const CCTP_MODULE = "@anywalletkit/protocol-swap2-cctp";

/** depositForBurn(uint256,uint32,bytes32,address,bytes32,uint256,uint32) — TokenMessengerV2 */
export const CCTP_DEPOSIT_FOR_BURN = "0x8e0250ee";
/** receiveMessage(bytes,bytes) — MessageTransmitterV2 */
export const CCTP_RECEIVE_MESSAGE = "0x57ecfd28";

/** Solana mainnet as the swap2 engine names it and by its genesis hash (CAIP-2), as wallet-solana's history may. */
const SOLANA_CHAINS: ReadonlySet<string> = new Set([SOLANA_MAINNET, "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"]);

/** The Anchor discriminator of a Solana call's first instruction data (base58), or null. */
function discriminatorOf(data: string | undefined): string | null {
  if (!data) return null;
  try {
    const bytes = getBase58Encoder().encode(data);
    return bytes.length >= 8 ? hexOf(Uint8Array.from(bytes.subarray(0, 8))) : null;
  } catch {
    return null;
  }
}

export function describeCctpActivity(tx: ChainTx, ctx: DescribeActivityContext): ActivityItem | null {
  if (SOLANA_CHAINS.has(tx.chain)) {
    const subtitle = "CCTP · Solana";
    const discriminator = discriminatorOf(tx.call?.data);
    if (tx.call?.to === CCTP_SOLANA.tokenMessengerMinter && discriminator === DEPOSIT_FOR_BURN) {
      return describeSwapLike(tx, ctx, {protocol: CCTP_MODULE, subtitle, kind: "bridge", title: "Bridged USDC"});
    }
    if (tx.call?.to === CCTP_SOLANA.messageTransmitter && discriminator === RECEIVE_MESSAGE) {
      return describeSwapLike(tx, ctx, {protocol: CCTP_MODULE, subtitle, kind: "bridge", title: "Received USDC via CCTP"});
    }
    return null;
  }
  const domain = CCTP_DOMAINS[tx.chain];
  if (!domain) return null;
  const subtitle = `CCTP · ${chainLabel(tx.chain)}`;
  if (matchesCall(tx, [domain.tokenMessenger], [CCTP_DEPOSIT_FOR_BURN])) {
    return describeSwapLike(tx, ctx, {protocol: CCTP_MODULE, subtitle, kind: "bridge", title: "Bridged USDC"});
  }
  if (matchesCall(tx, [domain.messageTransmitter], [CCTP_RECEIVE_MESSAGE])) {
    return describeSwapLike(tx, ctx, {protocol: CCTP_MODULE, subtitle, kind: "bridge", title: "Received USDC via CCTP"});
  }
  return null;
}
