import { describe, expect, it } from 'vitest'
import { Keyring, type AccountMeta, type KeyringState } from '../src/index.js'
import { ABANDON } from './helpers.js'
import { evmOnly, freshPq, pinned, record, vector, watched } from './pq-helpers.js'

// The stored state stays version 1: `AccountMeta.pq` is an optional field. A build that does not
// know it leaves it alone, a state without it is not touched, and a record that is not well-formed
// is treated as absent. Stored metadata can be written without the seed, so nothing in it may stop
// the wallet from opening.

const PK = '0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318'
type Loose = Record<string, unknown>

/**
 * A stored wallet: two accounts of the abandon seed and one imported key. Account 0 carries the
 * pinned records of the EVM and the Tron family. `edit` changes the stored state before it is loaded.
 */
async function stored(edit: (state: KeyringState) => void = () => undefined) {
  const watch = watched(pinned())
  const made = await freshPq(watch.provider)
  const { source, accounts } = await made.keyring.importMnemonic(ABANDON)
  await made.keyring.addAccount(source.id)
  const imported = await made.keyring.importPrivateKey('evm', PK)
  const state = made.storage.state!
  state.accounts[0]!.pq = { evm: record('evm', 0), tron: record('tron', 0) }
  edit(state)
  const saves = made.storage.saves
  const before = structuredClone(made.storage.state!)
  return { ...made, watch, source, first: accounts[0]!, imported: imported.account, saves, before }
}

/** The stored EVM record of account 0, as an object anything can be written to. */
const evmRecord = (state: KeyringState): Loose => (state.accounts[0]!.pq as unknown as Record<string, Loose>).evm!

describe('the state stays version 1, and a state without post-quantum records is left as it is', () => {
  it('a state without `pq` loads without a change and without a write', async () => {
    const watch = watched()
    const { keyring, storage, open } = await freshPq(watch.provider)
    const { source } = await keyring.importMnemonic(ABANDON)
    await keyring.addAccount(source.id)
    await keyring.importPrivateKey('evm', PK)
    const before = structuredClone(storage.state!)
    const saves = storage.saves
    const again = await open()
    expect(storage.saves).toBe(saves)
    expect(storage.state).toEqual(before)
    // Byte for byte, key order included: nothing was added, not even an empty field.
    expect(JSON.stringify(again.state)).toBe(JSON.stringify(before))
    expect(again.listAccounts({ includeHidden: true }).some((a) => 'pq' in a)).toBe(false)
    // And a change that has nothing to do with post-quantum keys writes no `pq` either.
    await again.renameAccount(again.listAccounts()[0]!.id, 'Main')
    expect(JSON.stringify(storage.state)).not.toContain('"pq"')
    expect(storage.state!.version).toBe(1)
    expect(watch.total()).toBe(0)
  })

  it('a state with records is still version 1, loads without a write, and survives a change that is not about them', async () => {
    const w = await stored()
    const keyring = await w.open()
    expect(w.storage.saves).toBe(w.saves)
    expect(keyring.state).toEqual(w.before)
    expect(keyring.state.version).toBe(1)
    await keyring.renameAccount(w.first.id, 'Main')
    await keyring.setHidden(keyring.listAccounts()[1]!.id, true)
    expect(w.storage.state!.accounts[0]!.pq).toEqual({ evm: record('evm', 0), tron: record('tron', 0) })
    expect(w.watch.total()).toBe(0)
  })
})

describe('a post-quantum record that is not well-formed is treated as absent, and the wallet still opens', () => {
  /** Loads the edited state and checks that the wallet is whole: no write, every account listed, signing works. */
  async function open(edit: (state: KeyringState) => void) {
    const w = await stored(edit)
    const keyring = await w.open()
    expect(w.storage.saves, 'the load writes nothing').toBe(w.saves)
    expect(keyring.listAccounts({ includeHidden: true })).toHaveLength(3)
    await expect(keyring.withAccount(w.first.id, 'evm', (account) => account.getAddress())).resolves.toBe(w.first.addresses.evm)
    return { ...w, keyring, pq: keyring.getAccountMeta(w.first.id).pq }
  }

  const WHOLE_FIELD: Array<[string, unknown]> = [
    ['null', null],
    ['a string', 'lean-sphincs'],
    ['a number', 42],
    ['true', true],
    ['an empty array', []],
    ['an array of records', [record('evm', 0)]],
    ['an empty object', {}],
  ]
  it.each(WHOLE_FIELD)('the whole `pq` field is %s: the account has no post-quantum keys', async (_, value) => {
    const { keyring, first, pq } = await open((state) => {
      ;(state.accounts[0] as unknown as Loose).pq = value
    })
    expect(pq).toBeUndefined()
    expect('pq' in keyring.getAccountMeta(first.id)).toBe(false)
    await expect(keyring.getPqSigner(first.id, 'evm')).rejects.toMatchObject({ code: 'not-found' })
  })

  const ONE_RECORD: Array<[string, (state: KeyringState) => void]> = [
    ['null', (s) => { (s.accounts[0]!.pq as unknown as Loose).evm = null }],
    ['a string', (s) => { (s.accounts[0]!.pq as unknown as Loose).evm = vector('evm', 0).publicKey }],
    ['a number', (s) => { (s.accounts[0]!.pq as unknown as Loose).evm = 1 }],
    ['an array', (s) => { (s.accounts[0]!.pq as unknown as Loose).evm = [record('evm', 0)] }],
    ['an empty object', (s) => { (s.accounts[0]!.pq as unknown as Loose).evm = {} }],
    ...(['algorithm', 'version', 'derivation', 'keyType', 'account', 'publicKey'] as const).map((field): [string, (s: KeyringState) => void] => [`without ${field}`, (s) => { delete evmRecord(s)[field] }]),
    ['of another scheme', (s) => { evmRecord(s).algorithm = 'slh-dsa-sha2-128s' }],
    ['with the scheme in another spelling', (s) => { evmRecord(s).algorithm = 'LEAN-SPHINCS' }],
    ['with a number for the scheme', (s) => { evmRecord(s).algorithm = 7 }],
    ['with an empty version', (s) => { evmRecord(s).version = '' }],
    ['with a space in the version', (s) => { evmRecord(s).version = 'lean sphincs' }],
    ['with a version of 65 characters', (s) => { evmRecord(s).version = 'v'.repeat(65) }],
    ['with a version that is not a string', (s) => { evmRecord(s).version = null }],
    ['of a derivation this build does not run', (s) => { evmRecord(s).derivation = 'HBKD/v2' }],
    ['with no derivation named', (s) => { evmRecord(s).derivation = 'none' }],
    ['with an empty key type', (s) => { evmRecord(s).keyType = '' }],
    ['with a space in the key type', (s) => { evmRecord(s).keyType = 'anywallet.tech/lean sphincs' }],
    ['with a key type of 256 characters', (s) => { evmRecord(s).keyType = `a/${'k'.repeat(254)}` }],
    ['with a key type that has no definer', (s) => { evmRecord(s).keyType = 'SLH-DSA-SHA2-128s' }],
    ['with a key type that starts with a slash', (s) => { evmRecord(s).keyType = '/lean-sphincs/evm' }],
    ['with a key type that is not a string', (s) => { evmRecord(s).keyType = 3 }],
    ['of another account than the one it is stored on', (s) => { evmRecord(s).account = 1 }],
    ['with the account as a string', (s) => { evmRecord(s).account = '0' }],
    ['with a fraction for the account', (s) => { evmRecord(s).account = 0.5 }],
    ['with no account', (s) => { evmRecord(s).account = null }],
    ['with a public key in capitals', (s) => { evmRecord(s).publicKey = vector('evm', 0).publicKey.toUpperCase() }],
    ['with a public key of 31 bytes', (s) => { evmRecord(s).publicKey = vector('evm', 0).publicKey.slice(0, 62) }],
    ['with a public key of 65 bytes', (s) => { evmRecord(s).publicKey = vector('evm', 0).publicKey.padEnd(130, '0') }],
    ['with a public key of an odd number of hex digits', (s) => { evmRecord(s).publicKey = `${vector('evm', 0).publicKey}0` }],
    ['with a profile in capitals', (s) => { evmRecord(s).profile = 'STANDARD' }],
    ['with a profile that is not a string', (s) => { evmRecord(s).profile = 1 }],
    ['with a public key that is not hex', (s) => { evmRecord(s).publicKey = 'zz'.repeat(32) }],
    ['with a 0x in front of the public key', (s) => { evmRecord(s).publicKey = `0x${vector('evm', 0).publicKey.slice(2)}` }],
    ['with an empty public key', (s) => { evmRecord(s).publicKey = '' }],
    ['with the public key as a list of bytes', (s) => { evmRecord(s).publicKey = Array.from({ length: 32 }, () => 7) }],
    ['with a number for the public key', (s) => { evmRecord(s).publicKey = 12 }],
  ]
  it.each(ONE_RECORD)('one record is %s: that record is absent, the one beside it stays', async (_, edit) => {
    const { keyring, first, pq, watch } = await open(edit)
    expect(pq).toEqual({ tron: record('tron', 0) })
    await expect(keyring.getPqSigner(first.id, 'evm')).rejects.toMatchObject({ code: 'not-found' })
    expect(watch.calls).toMatchObject({ publicKey: 0, signer: 0 })
  })

  // A later build may add a field (the RFC plans `addresses`). This build must keep the key and
  // read nothing from the field: dropping the record would lose the key on the way back.
  it.each([
    ['addresses', { evm: '0x000000000000000000000000000000000000dEaD' }],
    ['topTree', 'aa'],
  ] as const)('a record with a field this build does not know (%s) stays, without that field', async (field, value) => {
    const { keyring, first, pq, watch } = await open((s) => { evmRecord(s)[field] = value })
    expect(pq).toEqual({ evm: record('evm', 0), tron: record('tron', 0) })
    expect(Object.keys(pq!.evm!)).toEqual(Object.keys(record('evm', 0)))
    expect(field in (keyring.getAccountMeta(first.id).pq!.evm as unknown as Loose)).toBe(false)
    expect(watch.calls).toMatchObject({ publicKey: 0, signer: 0 })
    // The record is still a working one: the signer is made from the seed and compared with it.
    const handle = await keyring.getPqSigner(first.id, 'evm')
    handle.dispose()
  })

  it('a record for a chain family the keyring does not have is left out, and a key named __proto__ changes nothing', async () => {
    const { pq } = await open((state) => {
      const raw = JSON.parse(`{"__proto__": ${JSON.stringify(record('evm', 0))}, "doge": ${JSON.stringify(record('evm', 0))}, "constructor": ${JSON.stringify(record('evm', 0))}, "tron": ${JSON.stringify(record('tron', 0))}}`) as AccountMeta['pq']
      state.accounts[0]!.pq = raw!
    })
    expect(pq).toEqual({ tron: record('tron', 0) })
    expect(Object.keys(pq!)).toEqual(['tron'])
    expect(({} as Loose).algorithm).toBeUndefined()
  })

  it('a record on an account that has no seed behind it is absent: an imported key, and a seed account whose source is not a seed', async () => {
    const w = await stored((state) => {
      state.accounts.find((a) => a.index === null)!.pq = { evm: record('evm', 0) }
      // The source of the seed accounts, rewritten to say it is one private key.
      state.sources[0]!.type = 'privateKey'
    })
    const keyring = await w.open()
    expect(w.storage.saves).toBe(w.saves)
    expect(keyring.getAccountMeta(w.imported.id).pq).toBeUndefined()
    expect(keyring.getAccountMeta(w.first.id).pq).toBeUndefined()
    await expect(keyring.getPqSigner(w.first.id, 'evm')).rejects.toMatchObject({ code: 'unsupported' })
    await expect(keyring.addPqKey(w.imported.id, 'evm')).rejects.toMatchObject({ code: 'unsupported' })
  })

  it('a state that is broken beyond its records fails where it did before, not in the load', async () => {
    const w = await stored((state) => {
      ;(state as unknown as Loose).accounts = [null, 7, 'x', { id: 'a', pq: { evm: record('evm', 0) } }]
    })
    const keyring = await w.open()
    expect(keyring.state.accounts[3]).toEqual({ id: 'a' })
    const noLists = await stored((state) => {
      ;(state as unknown as Loose).accounts = null
      ;(state as unknown as Loose).sources = 'none'
    })
    await expect(noLists.open()).resolves.toBeInstanceOf(Keyring)
  })

  it('the next write of the state leaves the record out for good, and addPqKey makes the key again', async () => {
    const { keyring, storage, first } = await open((state) => {
      evmRecord(state).publicKey = 'not a key'
    })
    expect((storage.state!.accounts[0]!.pq as unknown as Record<string, Loose>).evm!.publicKey).toBe('not a key') // not rewritten by the load
    await keyring.renameAccount(first.id, 'Main')
    expect(storage.state!.accounts[0]!.pq).toEqual({ tron: record('tron', 0) })
    expect(await keyring.addPqKey(first.id, 'evm')).toEqual(record('evm', 0))
    expect(storage.state!.accounts[0]!.pq).toEqual({ tron: record('tron', 0), evm: record('evm', 0) })
  })

  it('an unknown version of the state is still refused: a record does not change that', async () => {
    const w = await stored((state) => {
      ;(state as unknown as Loose).version = 2
    })
    await expect(Keyring.load({ storage: w.storage, secrets: w.secrets, chains: evmOnly })).rejects.toMatchObject({ code: 'unsupported' })
  })
})
