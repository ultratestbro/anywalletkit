import {cctpProvider, cctpVerifyClaim, cctpVerifyQuote} from '@anywalletkit/protocol-swap2-cctp/provider'
import {
  CLAIM_LOOKUP_TABLE, associatedTokenAddress, bytesOfHex, cctpSolanaAccounts, compile, createAtaIdempotent, decodeSolanaTx, depositForBurn, eventKeypair,
  evmBytes32, parseCctpMessage, receiveMessage, setComputeUnitLimit, setComputeUnitPrice, signWith, tokenPairPda, validSignature, wireOf,
} from '@anywalletkit/protocol-swap2-cctp/solana'
import {decodeSolanaWire} from '@anywalletkit/protocol-swap2-core'
import recorded from '../../packages/protocol-swap2-cctp/tests/fixtures-live/iris-base-to-solana-fast.json'

/**
 * CCTP V2 ↔ Solana in the VM: PDAs (noble sha256 + the ed25519 curve check), the burn co-signed by a fresh event key,
 * the claim compressed with the pinned lookup table, both decoders and both device checks. No network: the provider is
 * built with a Solana RPC URL only to switch the routes on.
 */
export async function smokeCctpSolana(check: (what: string, ok: boolean, detail?: string) => void) {
  const a = cctpSolanaAccounts()
  check('cctp/solana: PDAs = mainnet (custody, receiver authority)', a.custody === '6xTBTqJMBr5m7BKqVxmW2x11DfqUwtD3TJsqpxELx72L' && a.receiverAuthority === 'DsAdX23SVpTPYhKP2ua1mx8gTPqLyzx7a43cyxYjS2up', `${a.custody} ${a.receiverAuthority}`)
  check('cctp/solana: token pair Base USDC', tokenPairPda(6, evmBytes32('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913')) === '3udrkuozTYGBVMyMdxmXWVTUrnpmSh7kEZiq67A8jTws')
  const owner = 'HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk'
  const lifetime = {blockhash: '4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM', lastValidBlockHeight: 100n}
  const event = eventKeypair()
  const burnIx = depositForBurn({owner, eventAccount: event.address, amount: 10_000_000n, destinationDomain: 6, mintRecipient: evmBytes32('0x3333333333333333333333333333333333333333'), maxFee: 0n, minFinalityThreshold: 2000})
  const burn = wireOf(signWith(compile(owner, lifetime, [setComputeUnitLimit(120_000), setComputeUnitPrice(100_000n), burnIx]), event))
  const d = decodeSolanaTx(burn)
  check('cctp/solana: burn co-signed by its event key (noble ed25519)', d.signers.length === 2 && d.signers[0]!.signature === null && validSignature(d.messageBytes, event.address, d.signers[1]!.signature!))
  const params = {sourceChain: 'solana:mainnet', sourceToken: 'USDC', destChain: 'eip155:8453', destToken: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', amountIn: '10000000', destAddress: '0x3333333333333333333333333333333333333333', dry: false, sender: owner, routeId: 'standard'}
  const quote = {provider: 'cctp', routeId: 'standard', intentId: 'cctp:5:6:2000:0x3333333333333333333333333333333333333333:10000000', depositAddress: '', depositMemo: null, txRequest: {serializedTx: burn, value: '0'}, sourceAmount: '10000000', destAmount: '10000000', minDestAmount: '10000000', feeUsd: 0, etaSeconds: 57, reliability: 0.99, validUntilMs: Date.now() + 30_000, providerData: {maxFee: '0'}}
  check('cctp/solana: cctpVerifyQuote passes the burn', cctpVerifyQuote(params, quote) === null, String(cctpVerifyQuote(params, quote)))
  const core = decodeSolanaWire(burn)
  check('cctp/solana: the engine reader agrees', core.requiredSignatures === 2 && core.instructions[2]!.program === d.instructions[2]!.program)

  const msg = (recorded as {messages: Array<{message: string}>}).messages[0]!
  const message = bytesOfHex(msg.message).slice(0, 376)
  const m = parseCctpMessage(message)
  check('cctp/solana: message parsed (u256 amounts as bigint)', !!m && m.body.amount === 20_000_000n && m.sourceDomain === 6)
  const recipientTa = associatedTokenAddress(owner)
  const claimIxs = [setComputeUnitLimit(300_000), setComputeUnitPrice(100_000n), createAtaIdempotent(owner, owner), receiveMessage({payer: owner, message, attestation: new Uint8Array(130), recipientTokenAccount: recipientTa, feeRecipientTokenAccount: '6zNSMmZGMhNyqZMHkx2L63DLuqh5qoqBhaQJPJD7Fvt3'})]
  const claim = wireOf(compile(owner, lifetime, claimIxs, {lookupTable: true}))
  const c = decodeSolanaTx(claim)
  check('cctp/solana: claim compressed with the pinned table', c.version === 0 && c.lookupTables[0] === CLAIM_LOOKUP_TABLE)
  // The recorded message mints to another account: the device check refuses it for our intent.
  const refusal = cctpVerifyClaim({intentId: `cctp:6:5:1000:${owner}:20000000`, claimer: owner}, {chain: 'solana:mainnet', to: 'CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC', value: '0', serializedTx: claim})
  check('cctp/solana: cctpVerifyClaim refuses a message minting elsewhere', typeof refusal === 'string' && /destination caller|mints to/.test(refusal), String(refusal))
  const p = cctpProvider({rpcUrls: {'solana:mainnet': 'https://example.invalid'}})
  check('cctp/solana: routes on with a Solana RPC', p.supportsRoute({chain: 'solana:mainnet', token: 'USDC'}, {chain: 'eip155:8453', token: 'USDC'}))
}
