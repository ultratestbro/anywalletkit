// The signing counts of post-quantum keys: kept in the keyring's state, written before every signature,
// known from the start only for a phrase the keyring generated, and reset by nothing but removing the source.
import { describe, expect, it } from 'vitest'
import { PqLimitError, SignerError, type PqSignStatus } from '@anywalletkit/core'
import { KeyringError } from '../src/errors.js'
import { leanSphincsVerifyHash } from '@anywalletkit/pq-hash'
import { Keyring, type KeyringOptions } from '../src/index.js'
import { ABANDON, MemorySecrets, MemoryStorage } from './helpers.js'
import { PQ, bytes, evmOnly, pinned, vector } from './pq-helpers.js'

const TX = new Uint8Array(32).fill(0xab)
const FRAME = { context: 'evm-frame', chain: 'eip155:11155111' }
const KEY_ID = `${PQ.version}:${vector('evm', 0).publicKey}`

/** A keyring over memory storage, with the pinned provider; `open` reads the same storage again. */
async function make(pqSigning?: KeyringOptions['pqSigning']) {
  const storage = new MemoryStorage()
  const secrets = new MemorySecrets()
  const open = (signing = pqSigning) => Keyring.load({ storage, secrets, chains: evmOnly, pq: pinned(), ...(signing ? { pqSigning: signing } : {}) })
  return { keyring: await open(), storage, secrets, open }
}

describe('signing counts in the keyring', () => {
  it('a key of an imported phrase starts at 0, not known; every signature is counted in the state before it is returned', async () => {
    const { keyring, storage, open } = await make()
    const { accounts } = await keyring.importMnemonic(ABANDON)
    const id = accounts[0]!.id
    expect(await keyring.addPqKey(id, 'evm')).toMatchObject({ profile: 'standard', version: 'lean-sphincs/e03316d' })
    expect(storage.state!.pqCounts).toEqual({ [KEY_ID]: { sourceId: accounts[0]!.sourceId, count: 0, known: false } })
    expect(await keyring.pqKeyStatus(id, 'evm')).toEqual({ key: KEY_ID, count: 0, known: false, limit: 340_000, refuseAt: 170_000, remaining: 170_000 })
    const counts: number[] = []
    await keyring.withPqSigner(id, 'evm', async (signer) => {
      for (let i = 0; i < 2; i++) {
        const signature = await signer.sign(TX, FRAME)
        // Stored before the signature came back.
        counts.push(storage.state!.pqCounts![KEY_ID]!.count)
        expect(leanSphincsVerifyHash(bytes(vector('evm', 0).publicKey), TX, signature)).toBe(true)
      }
    })
    expect(counts).toEqual([1, 2])
    // Read again from storage: the count is there.
    expect(await (await open()).pqKeyStatus(id, 'evm')).toMatchObject({ count: 2, known: false, remaining: 169_998 })
  })

  it('a key of a phrase the keyring generated is known from its start', async () => {
    const { keyring, storage } = await make()
    const { source, account } = await keyring.createMnemonic()
    expect(source.generated).toBe(true)
    expect(storage.state!.sources[0]!.generated).toBe(true)
    await keyring.addPqKey(account.id, 'evm')
    expect(await keyring.pqKeyStatus(account.id, 'evm')).toMatchObject({ count: 0, known: true })
    await keyring.withPqSigner(account.id, 'evm', (signer) => signer.sign(TX, FRAME))
    expect(await keyring.pqKeyStatus(account.id, 'evm')).toMatchObject({ count: 1, known: true })
  }, 60_000)

  it('asks onUnknown before a request of a key whose count is not known, and lets it refuse', async () => {
    const seen: PqSignStatus[] = []
    const asking = await make({ onUnknown: (_, status) => void seen.push(status) })
    const { accounts } = await asking.keyring.importMnemonic(ABANDON)
    await asking.keyring.addPqKey(accounts[0]!.id, 'evm')
    await asking.keyring.withPqSigner(accounts[0]!.id, 'evm', (signer) => signer.sign(TX, FRAME))
    expect(seen).toMatchObject([{ count: 0, known: false }])

    const strict = await make({ onUnknown: () => { throw new SignerError('This key comes from an imported phrase: replace it first.') } })
    const imported = await strict.keyring.importMnemonic(ABANDON)
    await strict.keyring.addPqKey(imported.accounts[0]!.id, 'evm')
    await expect(strict.keyring.withPqSigner(imported.accounts[0]!.id, 'evm', (signer) => signer.sign(TX, FRAME))).rejects.toThrow(/replace it first/)
    expect(strict.storage.state!.pqCounts![KEY_ID]!.count).toBe(0)
  })

  it('refuses at the share of the limit the app sets, and nothing past it is signed or counted', async () => {
    const { keyring, storage } = await make({ refuseAt: 2.5 / 340_000 })
    const { accounts } = await keyring.importMnemonic(ABANDON)
    const id = accounts[0]!.id
    await keyring.addPqKey(id, 'evm')
    await keyring.withPqSigner(id, 'evm', async (signer) => {
      await signer.sign(TX, FRAME)
      await signer.sign(TX, FRAME)
      const refused = await signer.sign(TX, FRAME).catch((e: unknown) => e)
      expect(refused).toBeInstanceOf(PqLimitError)
      expect((refused as PqLimitError).status).toMatchObject({ count: 2, refuseAt: 2, remaining: 0 })
    })
    expect(storage.state!.pqCounts![KEY_ID]!.count).toBe(2)
    expect(await keyring.pqKeyStatus(id, 'evm')).toMatchObject({ count: 2, remaining: 0 })
  })

  it('refuses pqSigning options that are not what they say when the keyring is loaded', async () => {
    for (const refuseAt of [0, 1.5, -1, Number.NaN, '0.5']) await expect(make({ refuseAt } as never)).rejects.toMatchObject({ name: 'KeyringError', code: 'invalid-input' })
    for (const onUnknown of [true, 'warn', {}]) await expect(make({ onUnknown } as never)).rejects.toMatchObject({ name: 'KeyringError', code: 'invalid-input' })
    await expect(make('yes' as never)).rejects.toBeInstanceOf(KeyringError)
  })

  it('signs nothing when the count cannot be stored', async () => {
    const { keyring, storage } = await make()
    const { accounts } = await keyring.importMnemonic(ABANDON)
    await keyring.addPqKey(accounts[0]!.id, 'evm')
    await keyring.withPqSigner(accounts[0]!.id, 'evm', async (signer) => {
      storage.failNext = true
      await expect(signer.sign(TX, FRAME)).rejects.toThrow(/could not be stored.*nothing was signed/)
      // The next one is stored, and counted once.
      await signer.sign(TX, FRAME)
    })
    expect(storage.state!.pqCounts![KEY_ID]!.count).toBe(1)
  })

  it('making a key again, or removing its record and making it again, keeps its count', async () => {
    const { keyring, storage } = await make()
    const { accounts } = await keyring.importMnemonic(ABANDON)
    const id = accounts[0]!.id
    await keyring.addPqKey(id, 'evm')
    await keyring.withPqSigner(id, 'evm', (signer) => signer.sign(TX, FRAME))
    await keyring.addPqKey(id, 'evm')
    expect(storage.state!.pqCounts![KEY_ID]!.count).toBe(1)
    await keyring.removePqKey(id, 'evm')
    expect(storage.state!.pqCounts![KEY_ID]!.count).toBe(1)
    await keyring.addPqKey(id, 'evm')
    expect(await keyring.pqKeyStatus(id, 'evm')).toMatchObject({ count: 1, known: false })
  })

  it('removing the source removes its counts; imported again, its keys count from 0 as not known', async () => {
    const { keyring, storage } = await make()
    const { source, accounts } = await keyring.importMnemonic(ABANDON)
    await keyring.addPqKey(accounts[0]!.id, 'evm')
    await keyring.withPqSigner(accounts[0]!.id, 'evm', (signer) => signer.sign(TX, FRAME))
    await keyring.removeSource(source.id)
    expect(storage.state!.pqCounts).toBeUndefined()
    const again = await keyring.importMnemonic(ABANDON)
    await keyring.addPqKey(again.accounts[0]!.id, 'evm')
    expect(await keyring.pqKeyStatus(again.accounts[0]!.id, 'evm')).toMatchObject({ count: 0, known: false })
  })

  it('a stored count that is not well-formed is left out: the key counts as not known', async () => {
    const { keyring, storage, open } = await make()
    const { account } = await keyring.createMnemonic()
    const id = account.id
    await keyring.addPqKey(id, 'evm')
    const { key, known } = await keyring.pqKeyStatus(id, 'evm')
    expect(known).toBe(true)
    // Each count stays at what it says when that is a count, and is not known.
    const records: [unknown, number][] = [
      [{ sourceId: 'x', count: -1, known: true }, 0],
      [{ sourceId: 'x', count: 1.5, known: true }, 0],
      [{ sourceId: 'x', count: 3, known: 'yes' }, 3],
      [{ sourceId: 'x', known: true }, 0],
      [{ count: 3, known: true }, 3],
      [7, 0],
      [null, 0],
    ]
    for (const [broken, count] of records) {
      storage.state!.pqCounts = { [key]: broken as never }
      const reopened = await open()
      expect(await reopened.pqKeyStatus(id, 'evm'), JSON.stringify(broken)).toMatchObject({ count, known: false })
      // The key's count was named: the phrase stays generated.
      expect(reopened.state.sources[0]!.generated).toBe(true)
    }
    storage.state!.pqCounts = 'all of them' as never
    expect((await open()).state.pqCounts).toBeUndefined()
    storage.state!.pqCounts = { __proto__: { sourceId: 'x', count: 1, known: true } } as never
    expect((await open()).state.pqCounts).toBeUndefined()
  }, 60_000)

  it('a key of a generated phrase that was stored before and lost its count is not known when made again', async () => {
    const { keyring, storage, open } = await make()
    const { account } = await keyring.createMnemonic()
    await keyring.addPqKey(account.id, 'evm')
    await keyring.withPqSigner(account.id, 'evm', (signer) => signer.sign(TX, FRAME))
    // An app migration wrote the state back without the counts and kept the keys.
    delete storage.state!.pqCounts
    const reopened = await open()
    await reopened.addPqKey(account.id, 'evm')
    expect(await reopened.pqKeyStatus(account.id, 'evm')).toMatchObject({ count: 0, known: false })
  }, 60_000)

  it('a lost count whose key cannot be named makes no key of any phrase new', async () => {
    const { keyring, storage, open } = await make()
    const { source, account } = await keyring.createMnemonic()
    await keyring.addPqKey(account.id, 'evm')
    // The record of a key no stored account has (its record removed with removePqKey), broken.
    await keyring.removePqKey(account.id, 'evm')
    const key = Object.keys(storage.state!.pqCounts!)[0]!
    storage.state!.pqCounts = { [key]: { sourceId: source.id, count: 'many' } as never }
    const reopened = await open()
    expect(reopened.state.sources[0]!.generated).toBeUndefined()
    expect(reopened.state.pqCounts).toBeUndefined()
    await reopened.addPqKey(account.id, 'evm')
    expect(await reopened.pqKeyStatus(account.id, 'evm')).toMatchObject({ count: 0, known: false })
    const next = await reopened.addAccount(source.id)
    await reopened.addPqKey(next.id, 'evm')
    expect(await reopened.pqKeyStatus(next.id, 'evm')).toMatchObject({ count: 0, known: false })
  }, 60_000)

  it('a request that waited while its wallet was removed signs nothing and leaves no count', async () => {
    const { keyring, storage } = await make()
    const { source, accounts } = await keyring.importMnemonic(ABANDON)
    await keyring.addPqKey(accounts[0]!.id, 'evm')
    const handle = await keyring.getPqSigner(accounts[0]!.id, 'evm')
    try {
      // removeSource takes the queue first and holds it while its state is saved.
      let release!: () => void
      const gate = new Promise<void>((done) => (release = done))
      const save = storage.save.bind(storage)
      storage.save = async (s) => {
        storage.save = save
        await gate
        return save(s)
      }
      const removed = keyring.removeSource(source.id)
      await new Promise((done) => setTimeout(done, 10))
      const signed = handle.signer.sign(TX, FRAME)
      await new Promise((done) => setTimeout(done, 10))
      release()
      await removed
      await expect(signed).rejects.toThrow(/wallet of this post-quantum key was removed.*nothing was signed/)
      expect(storage.state!.pqCounts).toBeUndefined()
      expect(keyring.state.pqCounts).toBeUndefined()
    } finally {
      handle.dispose()
    }
  })

  it('createMnemonic stores the source and its mark in one save: on a failed save nothing is kept', async () => {
    const { keyring, storage, secrets } = await make()
    const saves = storage.saves
    await keyring.createMnemonic()
    expect(storage.saves - saves).toBe(1)
    expect(storage.state!.sources[0]!.generated).toBe(true)

    const failing = await make()
    failing.storage.failNext = true
    await expect(failing.keyring.createMnemonic()).rejects.toThrow(/disk full/)
    expect(failing.keyring.state.sources).toEqual([])
    expect(failing.storage.state?.sources ?? []).toEqual([])
    expect(failing.secrets.map.size).toBe(0)
    expect(secrets.map.size).toBe(1)
  })

  it('a record of the old parameter set is kept, and the keyring says it is another key', async () => {
    const { keyring, storage, open } = await make()
    const { accounts } = await keyring.importMnemonic(ABANDON)
    const id = accounts[0]!.id
    // What 0.1.x of the keyring and pq-hash stored: no profile, a 32-byte key, the draft-0 key type.
    storage.state!.accounts[0]!.pq = {
      evm: { algorithm: 'lean-sphincs', version: 'lean-sphincs/v0+c4474ed', derivation: 'HBKD/v1', keyType: 'anywallet.tech/lean-sphincs/draft-0-testnet/evm', account: 0, publicKey: '4edf2036350a91a424df1b77ee84708d4a55aa05156edb8aa89072aa66acd4a7' },
    }
    const reopened = await open()
    expect(reopened.getAccountMeta(id).pq?.evm?.version).toBe('lean-sphincs/v0+c4474ed')
    const refused = await reopened.getPqSigner(id, 'evm').catch((e: unknown) => e)
    expect(refused).toMatchObject({ code: 'unsupported' })
    expect((refused as Error).message).toMatch(/made as 'lean-sphincs\/v0\+c4474ed' under the key type 'anywallet.tech\/lean-sphincs\/draft-0-testnet\/evm'; the provider makes 'lean-sphincs\/e03316d' \(standard\)/)
    await expect(reopened.pqKeyStatus(id, 'evm')).rejects.toMatchObject({ code: 'unsupported' })
    // Making the key again replaces the record with the key of the pinned set.
    expect(await reopened.addPqKey(id, 'evm')).toMatchObject({ version: 'lean-sphincs/e03316d', profile: 'standard', publicKey: vector('evm', 0).publicKey })
  })
})
