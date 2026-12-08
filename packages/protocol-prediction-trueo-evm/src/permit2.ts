// The one thing the account signs off-chain for a trade: a Permit2 `PermitSingle` that lets the
// pinned Universal Router pull exactly the trade's input, until the trade's deadline. Built here
// from constants and the trade's own values; nothing a server says is ever signed.
import { bigintToNumber } from '@anywalletkit/core'
import { getAddress, type Address } from 'viem'
import { TRUEO_CHAIN_ID, TRUEO_UNISWAP } from './pins.js'
import type { PermitSingle } from './v4.js'

/** Permit2's `PermitSingle` schema (IAllowanceTransfer / PermitHash), field order as in its type hash. */
export const PERMIT_SINGLE_TYPES = Object.freeze({
  PermitSingle: Object.freeze([
    Object.freeze({ name: 'details', type: 'PermitDetails' }),
    Object.freeze({ name: 'spender', type: 'address' }),
    Object.freeze({ name: 'sigDeadline', type: 'uint256' }),
  ]),
  PermitDetails: Object.freeze([
    Object.freeze({ name: 'token', type: 'address' }),
    Object.freeze({ name: 'amount', type: 'uint160' }),
    Object.freeze({ name: 'expiration', type: 'uint48' }),
    Object.freeze({ name: 'nonce', type: 'uint48' }),
  ]),
})

/** EIP-712 typed data as `signTypedData` of a `wallet-evm` account takes it. */
export interface PermitTypedData {
  domain: { name: 'Permit2'; chainId: number; verifyingContract: Address }
  types: { PermitSingle: Array<{ name: string; type: string }>; PermitDetails: Array<{ name: string; type: string }> }
  primaryType: 'PermitSingle'
  /** Integers as decimal strings. */
  message: { details: { token: Address; amount: string; expiration: string; nonce: string }; spender: Address; sigDeadline: string }
}

const UINT160_MAX = (1n << 160n) - 1n
const UINT48_MAX = (1n << 48n) - 1n

/**
 * The permit for one trade: `amount` of `token` (exactly the trade's input) to the pinned router,
 * valid until `deadline` (both the allowance's expiry and the signature's deadline), with the
 * nonce Permit2 holds for (owner, token, router). The router address is not a parameter.
 */
export function permitFor(p: { token: Address; amount: bigint; nonce: number; deadline: bigint }): PermitSingle {
  if (p.amount <= 0n || p.amount > UINT160_MAX) throw new Error('a Permit2 amount is a positive uint160')
  if (p.deadline <= 0n || p.deadline > UINT48_MAX) throw new Error('a Permit2 expiration is a uint48 unix time')
  if (!Number.isSafeInteger(p.nonce) || p.nonce < 0) throw new Error('a Permit2 nonce is a uint48')
  return {
    details: { token: getAddress(p.token), amount: p.amount, expiration: bigintToNumber(p.deadline), nonce: p.nonce },
    spender: TRUEO_UNISWAP.universalRouter,
    sigDeadline: p.deadline,
  }
}

/** The typed data of a permit, on Permit2's own domain on Base. */
export function permitTypedData(permit: PermitSingle): PermitTypedData {
  return {
    domain: { name: 'Permit2', chainId: TRUEO_CHAIN_ID, verifyingContract: TRUEO_UNISWAP.permit2 },
    types: { PermitSingle: PERMIT_SINGLE_TYPES.PermitSingle.map((f) => ({ ...f })), PermitDetails: PERMIT_SINGLE_TYPES.PermitDetails.map((f) => ({ ...f })) },
    primaryType: 'PermitSingle',
    message: {
      details: { token: getAddress(permit.details.token), amount: permit.details.amount.toString(), expiration: String(permit.details.expiration), nonce: String(permit.details.nonce) },
      spender: getAddress(permit.spender),
      sigDeadline: permit.sigDeadline.toString(),
    },
  }
}
