import { describe, expect, it } from 'vitest'
import { createMockAccount } from '@anywalletkit/conformance'
import { applyPolicies, PolicyViolationError, type Policies, type WriteIntent } from '../src/index.js'

// A UniswapX order (a Permit2 PermitWitnessTransferFrom whose witness is the order) is a grant of exactly the input to
// the reactor: the policies read it as an approval to that spender, so an allowlist must name the reactor.

const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3'
const REACTOR = '0x000000008a8330b5d1f43a62bf4c673a49f27ba0' // Base V3DutchOrderReactor
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const ME = '0x4444444444444444444444444444444444444444'
const curve = { relativeBlocks: '0', relativeAmounts: [] }
const order = {
  domain: { name: 'Permit2', chainId: 8453, verifyingContract: PERMIT2 },
  primaryType: 'PermitWitnessTransferFrom',
  types: {
    PermitWitnessTransferFrom: [{ name: 'permitted', type: 'TokenPermissions' }, { name: 'spender', type: 'address' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }, { name: 'witness', type: 'V3DutchOrder' }],
    TokenPermissions: [{ name: 'token', type: 'address' }, { name: 'amount', type: 'uint256' }],
    V3DutchOrder: [{ name: 'info', type: 'OrderInfo' }, { name: 'cosigner', type: 'address' }, { name: 'startingBaseFee', type: 'uint256' }, { name: 'baseInput', type: 'V3DutchInput' }, { name: 'baseOutputs', type: 'V3DutchOutput[]' }],
    OrderInfo: [{ name: 'reactor', type: 'address' }, { name: 'swapper', type: 'address' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }, { name: 'additionalValidationContract', type: 'address' }, { name: 'additionalValidationData', type: 'bytes' }],
    V3DutchInput: [{ name: 'token', type: 'address' }, { name: 'startAmount', type: 'uint256' }, { name: 'curve', type: 'NonlinearDutchDecay' }, { name: 'maxAmount', type: 'uint256' }, { name: 'adjustmentPerGweiBaseFee', type: 'uint256' }],
    V3DutchOutput: [{ name: 'token', type: 'address' }, { name: 'startAmount', type: 'uint256' }, { name: 'curve', type: 'NonlinearDutchDecay' }, { name: 'recipient', type: 'address' }, { name: 'minAmount', type: 'uint256' }, { name: 'adjustmentPerGweiBaseFee', type: 'uint256' }],
    NonlinearDutchDecay: [{ name: 'relativeBlocks', type: 'uint256' }, { name: 'relativeAmounts', type: 'int256[]' }],
  },
  message: {
    permitted: { token: USDC, amount: '1000000' }, spender: REACTOR, nonce: '7', deadline: '9999999999',
    witness: {
      info: { reactor: REACTOR, swapper: ME, nonce: '7', deadline: '9999999999', additionalValidationContract: '0x0000000000000000000000000000000000000000', additionalValidationData: '0x' },
      cosigner: '0x4449cd34d1eb1fedcf02a1be3834ffde8e6a6180', startingBaseFee: '0',
      baseInput: { token: USDC, startAmount: '1000000', curve, maxAmount: '1000000', adjustmentPerGweiBaseFee: '0' },
      baseOutputs: [{ token: '0x4200000000000000000000000000000000000006', startAmount: '400000000000000', curve, recipient: ME, minAmount: '396000000000000', adjustmentPerGweiBaseFee: '0' }],
    },
  },
}

async function sign(policies: Policies): Promise<WriteIntent | undefined> {
  let seen: WriteIntent | undefined
  const acc = Object.assign(createMockAccount({ chain: 'eip155:8453' }), { signTypedData: async () => '0xsig' })
  const g = applyPolicies(acc, { ...policies, confirm: (i) => { seen = i; return true } }, 'eip155:8453') as unknown as { signTypedData: (t: unknown) => Promise<unknown> }
  await g.signTypedData(order)
  return seen
}

describe('a UniswapX order under the signing policies', () => {
  it('is an approval of exactly the input to the reactor, never unlimited', async () => {
    expect(await sign({})).toMatchObject({ kind: 'approval', to: REACTOR, token: USDC, amount: 1_000_000n, unlimited: false, deadline: 9_999_999_999n })
  })

  it('passes an allowlist that names the reactor, and is refused by one that does not', async () => {
    expect(await sign({ allowlist: { 'eip155:8453': [REACTOR, PERMIT2, USDC] } })).toMatchObject({ to: REACTOR })
    await expect(sign({ allowlist: { 'eip155:8453': [PERMIT2, USDC] } })).rejects.toBeInstanceOf(PolicyViolationError)
  })
})
