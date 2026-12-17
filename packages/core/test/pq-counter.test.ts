import { describe, expect, it } from 'vitest'
import { PqLimitError, SignerError, pqSignCounter, pqSignKeyId, type PqSignCount, type PqSignCounterStorage } from '../src/index.js'

const KEY = pqSignKeyId('lean-sphincs/e03316d', new Uint8Array(36).fill(7))

/** A storage over a Map that records every save, in order. */
function mapStorage(): PqSignCounterStorage & { map: Map<string, PqSignCount>; saves: PqSignCount[] } {
  const map = new Map<string, PqSignCount>()
  const saves: PqSignCount[] = []
  return {
    map,
    saves,
    async load(key) {
      return map.get(key) ?? null
    },
    async save(key, count) {
      saves.push(count)
      map.set(key, { ...count })
    },
  }
}

describe('pqSignKeyId', () => {
  it('names a key by its version and its public key', () => {
    expect(pqSignKeyId('lean-sphincs/e03316d', Uint8Array.of(0, 0xab, 0xff))).toBe('lean-sphincs/e03316d:00abff')
    expect(() => pqSignKeyId('has space', Uint8Array.of(1))).toThrow(SignerError)
    expect(() => pqSignKeyId('v', new Uint8Array(0))).toThrow(SignerError)
  })
})

describe('pqSignCounter', () => {
  it('refuses at half the limit by default, and counts nothing it refuses', async () => {
    const storage = mapStorage()
    const counter = pqSignCounter({ storage })
    await counter.fresh(KEY)
    for (let i = 0; i < 5; i++) await counter.reserve({ key: KEY, limit: 10, requests: 1 })
    const refused = await counter.reserve({ key: KEY, limit: 10, requests: 1 }).catch((e: unknown) => e)
    expect(refused).toBeInstanceOf(PqLimitError)
    expect(refused).toBeInstanceOf(SignerError)
    expect((refused as PqLimitError).status).toMatchObject({ count: 5, known: true, limit: 10, refuseAt: 5, remaining: 0 })
    expect(storage.map.get(KEY)).toEqual({ count: 5, known: true })
  })

  it('takes another share of the limit, and refuses a share outside (0, 1]', async () => {
    const counter = pqSignCounter({ refuseAt: 0.9 })
    expect((await counter.status(KEY, 340_000)).refuseAt).toBe(306_000)
    expect(pqSignCounter({ refuseAt: 1 })).toBeDefined()
    for (const bad of [0, -0.1, 1.01, Number.NaN, '0.5']) expect(() => pqSignCounter({ refuseAt: bad as never })).toThrow(SignerError)
  })

  it('refuses a request of two that would pass the threshold, even with one left', async () => {
    const counter = pqSignCounter()
    await counter.reserve({ key: KEY, limit: 10, requests: 2 })
    await counter.reserve({ key: KEY, limit: 10, requests: 2 })
    await expect(counter.reserve({ key: KEY, limit: 10, requests: 2 })).rejects.toThrow(PqLimitError)
    expect(await counter.reserve({ key: KEY, limit: 10, requests: 1 })).toMatchObject({ count: 5, remaining: 0 })
  })

  it('stores the new count before it resolves: the signature comes after the write', async () => {
    const order: string[] = []
    const storage: PqSignCounterStorage = {
      async load() {
        return { count: 0, known: true }
      },
      async save() {
        await new Promise((r) => setTimeout(r, 5))
        order.push('saved')
      },
    }
    const counter = pqSignCounter({ storage })
    await counter.reserve({ key: KEY, limit: 100, requests: 1 })
    order.push('signed')
    expect(order).toEqual(['saved', 'signed'])
  })

  it('refuses when the count cannot be read or stored', async () => {
    const unreadable = pqSignCounter({ storage: { load: async () => { throw new Error('disk') }, save: async () => {} } })
    await expect(unreadable.reserve({ key: KEY, limit: 100, requests: 1 })).rejects.toThrow(/could not be read.*nothing was signed/)
    const unwritable = pqSignCounter({ storage: { load: async () => null, save: async () => { throw new Error('full') } } })
    await expect(unwritable.reserve({ key: KEY, limit: 100, requests: 1 })).rejects.toThrow(/could not be stored.*nothing was signed/)
  })

  it('counts requests in flight one after another', async () => {
    const storage = mapStorage()
    const slow: PqSignCounterStorage = {
      async load(key) {
        await new Promise((r) => setTimeout(r, 2))
        return storage.load(key)
      },
      save: (key, count) => storage.save(key, count),
    }
    const counter = pqSignCounter({ storage: slow })
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => counter.reserve({ key: KEY, limit: 12, requests: 1 })))
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(6)
    expect(results.filter((r) => r.status === 'rejected' && r.reason instanceof PqLimitError)).toHaveLength(2)
    expect(storage.map.get(KEY)?.count).toBe(6)
  })

  it('treats a key with no count, or a broken one, as not known, and asks onUnknown before counting', async () => {
    const storage = mapStorage()
    const seen: { key: string; known: boolean; count: number }[] = []
    const counter = pqSignCounter({ storage, onUnknown: (key, status) => void seen.push({ key, known: status.known, count: status.count }) })
    expect(await counter.status(KEY, 100)).toMatchObject({ count: 0, known: false })
    await counter.reserve({ key: KEY, limit: 100, requests: 1 })
    expect(seen).toEqual([{ key: KEY, known: false, count: 0 }])
    expect(storage.map.get(KEY)).toEqual({ count: 1, known: false })
    for (const broken of [{ count: -1, known: true }, { count: 1.5, known: true }, { count: '3', known: true }, 'x']) {
      storage.map.set(KEY, broken as never)
      expect(await counter.status(KEY, 100)).toMatchObject({ count: 0, known: false })
    }
  })

  it('lets onUnknown refuse: then nothing is counted', async () => {
    const storage = mapStorage()
    const counter = pqSignCounter({ storage, onUnknown: () => { throw new SignerError('restored key: replace it first') } })
    await expect(counter.reserve({ key: KEY, limit: 100, requests: 1 })).rejects.toThrow('restored key')
    expect(storage.saves).toEqual([])
  })

  it('never resets a count with fresh(), and restore() never lowers one', async () => {
    const storage = mapStorage()
    const counter = pqSignCounter({ storage })
    await counter.fresh(KEY)
    await counter.reserve({ key: KEY, limit: 100, requests: 3 })
    await expect(counter.fresh(KEY)).rejects.toThrow(/never reset/)
    await counter.restore(KEY, { count: 1, known: true })
    expect(storage.map.get(KEY)).toEqual({ count: 3, known: true })
    await counter.restore(KEY, { count: 40, known: true })
    expect(storage.map.get(KEY)).toEqual({ count: 40, known: true })
    await expect(counter.restore(KEY, { count: -1, known: true })).rejects.toThrow(SignerError)
    await expect(counter.restore(KEY, { count: 1, known: 'yes' } as never)).rejects.toThrow(SignerError)
  })

  it('restore(): the higher count decides whether the result is known', async () => {
    const storage = mapStorage()
    const counter = pqSignCounter({ storage })
    // A restored phrase signed 500 times here; an older backup that knew 100 does not vouch for them.
    storage.map.set(KEY, { count: 500, known: false })
    await counter.restore(KEY, { count: 100, known: true })
    expect(storage.map.get(KEY)).toEqual({ count: 500, known: false })
    // A backup of every wallet past the stored count does.
    await counter.restore(KEY, { count: 600, known: true })
    expect(storage.map.get(KEY)).toEqual({ count: 600, known: true })
    // One past it that is not known makes the result not known.
    await counter.restore(KEY, { count: 700, known: false })
    expect(storage.map.get(KEY)).toEqual({ count: 700, known: false })
    // Of two equal counts, one that is known will do.
    await counter.restore(KEY, { count: 700, known: true })
    expect(storage.map.get(KEY)).toEqual({ count: 700, known: true })
    await counter.restore(KEY, { count: 700, known: false })
    expect(storage.map.get(KEY)).toEqual({ count: 700, known: true })
    // No stored count: the backup's.
    await counter.restore('lean-sphincs/e03316d:00', { count: 0, known: true })
    expect(storage.map.get('lean-sphincs/e03316d:00')).toEqual({ count: 0, known: true })
  })

  it('checks every request it is handed', async () => {
    const counter = pqSignCounter()
    await expect(counter.reserve({ key: '', limit: 100, requests: 1 })).rejects.toThrow(SignerError)
    await expect(counter.reserve({ key: KEY, limit: 0, requests: 1 })).rejects.toThrow(/limit/)
    await expect(counter.reserve({ key: KEY, limit: 1.5, requests: 1 })).rejects.toThrow(/limit/)
    await expect(counter.reserve({ key: KEY, limit: 100, requests: 0 })).rejects.toThrow(/computations/)
    await expect(counter.reserve({ key: KEY, limit: 100, requests: 17 })).rejects.toThrow(/computations/)
    await expect(counter.reserve(undefined as never)).rejects.toThrow(SignerError)
  })

  it('reads a reservation once', async () => {
    const counter = pqSignCounter()
    let reads = 0
    const request = { key: KEY, limit: 10, get requests() { reads++; return reads === 1 ? 1 : 100 } }
    expect(await counter.reserve(request)).toMatchObject({ count: 1 })
  })
})
