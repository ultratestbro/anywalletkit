/**
 * Signing-request counts for post-quantum keys whose scheme has a signature limit.
 *
 * A leanSPHINCS key keeps its security level up to a fixed number of signing requests (340,000 for
 * a standard key of the pinned set). The scheme is stateless and does not count: whoever signs
 * does. Every request counts, repeated and failed ones included, so a signer counts a request
 * before it signs and stores the new count before the signature exists (write-ahead). A crash after
 * the count leaves one request too many on record, never one too few.
 *
 * The signers of the SDK take a {@link PqSignCounter} and cannot be made without one. They refuse
 * once a share of the limit is used ({@link PqSignCounterOptions.refuseAt}, half by default), which
 * leaves room for the requests this device cannot see: a phrase restored on another device counts
 * there, not here.
 *
 * A count is per device. When this device cannot know every request of a key (the key comes from a
 * phrase that was restored, or the stored count was lost), the count is not `known`. The signers
 * still sign then, unless {@link PqSignCounterOptions.onUnknown} refuses; the app should warn and
 * offer a new key. ERC-8499 asks a wallet that may reach the limit to sign with such a key only
 * what replaces it.
 */
import { SignerError } from './errors.js'

/** What a counter has stored for one key. Public data: no secret. */
export interface PqSignCount {
  /** Signing requests counted for the key on this device. */
  readonly count: number
  /**
   * True when the key was made on this device from a fresh secret and every request since went
   * through this count. False after a restore from a phrase, or when the stored count was lost:
   * the key may have signed where this device did not count.
   */
  readonly known: boolean
}

/** A key's count against its limit. */
export interface PqSignStatus extends PqSignCount {
  /** Signing requests the key's type allows (the scheme's limit for the key's profile). */
  readonly limit: number
  /** The count past which the counter refuses: `floor(limit × refuseAt)`. */
  readonly refuseAt: number
  /** Requests left before the counter refuses. */
  readonly remaining: number
}

/** One request to count, as a signer makes it before it signs. */
export interface PqSignReservation {
  /** The key's id: `<version>:<public key in hex>`, see {@link pqSignKeyId}. */
  readonly key: string
  /** The key's limit. */
  readonly limit: number
  /** How many signatures of the key the request uses: 1 for one signature. A signer that computes one signature twice to catch faults still uses 1. */
  readonly requests: number
}

/**
 * Counts the signing requests of post-quantum keys. A signer calls {@link PqSignCounter.reserve}
 * before every signature and signs only once it resolves.
 */
export interface PqSignCounter {
  /**
   * Count `requests` more requests of `key` and store the new count before resolving.
   *
   * @throws {@link PqLimitError} when the count would pass `refuseAt`; {@link SignerError} when the
   * count cannot be stored, and whatever `onUnknown` throws. Nothing is counted or signed then.
   */
  reserve(request: PqSignReservation): Promise<PqSignStatus>
  /** The key's count against `limit`, without counting anything. */
  status(key: string, limit: number): Promise<PqSignStatus>
}

/** Where a counter keeps its counts. Plain storage is fine: counts are public. */
export interface PqSignCounterStorage {
  /** The stored count of `key`, or `null` when there is none (the key then counts as not known). */
  load(key: string): Promise<PqSignCount | null | undefined>
  /** Store the count of `key`. Resolve only once it is durable: the signature follows. */
  save(key: string, count: PqSignCount): Promise<void>
}

/** Options of {@link pqSignCounter}. */
export interface PqSignCounterOptions {
  /**
   * Where the counts are kept. Without one they live in memory and are gone when the process ends:
   * every key starts again as not known. Use that for tests and for one-off processes only.
   */
  storage?: PqSignCounterStorage
  /**
   * The share of a key's limit after which signing is refused: more than 0, at most 1. Default 0.5,
   * which leaves the other half to the devices and restores this count does not see.
   */
  refuseAt?: number
  /**
   * Called before a request of a key whose count is not known, with its status. Throw to refuse
   * the request; return to let it go on (the default does nothing). This is where an app asks the
   * user, or refuses outright as ERC-8499 recommends for a wallet that may reach the limit.
   */
  onUnknown?: (key: string, status: PqSignStatus) => void | Promise<void>
}

/** A request refused because the key has used its share of the limit. Offer the user a new key. */
export class PqLimitError extends SignerError {
  /** The key's id. */
  readonly key: string
  /** The key's status when the request was refused. */
  readonly status: PqSignStatus
  constructor(key: string, status: PqSignStatus, requests: number) {
    super(
      `This post-quantum key has made ${status.count} of the ${status.refuseAt} signing requests this wallet allows it (${status.limit} is the limit of its key type); ${requests === 1 ? 'one more' : `${requests} more`} would pass that. Nothing was signed. Move to a new key.`,
    )
    this.name = 'PqLimitError'
    this.key = key
    this.status = status
  }
}

const HEX = '0123456789abcdef'

/** The id a counter knows a key by: `<version>:<public key in lowercase hex>`. */
export function pqSignKeyId(version: string, publicKey: Uint8Array): string {
  if (typeof version !== 'string' || !/^[\x21-\x7e]{1,64}$/.test(version)) throw new SignerError('A key version is 1 to 64 printable ASCII characters without a space.')
  if (!(publicKey instanceof Uint8Array) || publicKey.length === 0) throw new SignerError('A public key is a non-empty Uint8Array.')
  let hex = ''
  for (let i = 0; i < publicKey.length; i++) hex += HEX[publicKey[i]! >> 4]! + HEX[publicKey[i]! & 15]!
  return `${version}:${hex}`
}

function isLimit(limit: unknown): limit is number {
  return typeof limit === 'number' && Number.isFinite(limit) && limit >= 1 && Number.isInteger(limit) && limit <= Number.MAX_SAFE_INTEGER
}

/** A stored count as a checked one: anything else is a count that is not known. */
function readCount(raw: unknown): PqSignCount {
  if (raw === null || typeof raw !== 'object') return { count: 0, known: false }
  const { count, known } = raw as Record<string, unknown>
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return { count: 0, known: false }
  return { count, known: known === true }
}

/**
 * A {@link PqSignCounter} over `storage`, with a refusal threshold. Requests of one key are counted
 * one after another, so two signatures in flight cannot both read the same count. Use one counter
 * per storage: two counters over one storage do not see each other's requests in flight.
 *
 * @throws {@link SignerError} for a `refuseAt` that is not more than 0 and at most 1.
 */
export function pqSignCounter(options: PqSignCounterOptions = {}): PqSignCounter & {
  /**
   * Record a key that was just made on this device from a fresh secret: its count is 0 and known.
   * Refused for a key that already has a count: a known count is never reset.
   */
  fresh(key: string): Promise<void>
  /**
   * Take a backup of a key's count that covers every wallet holding the key (ERC-8499, "Signature
   * counts"). Never lowers the stored count. The higher count decides whether the result is
   * known: a backup below the stored count cannot vouch for the signatures after it.
   */
  restore(key: string, count: PqSignCount): Promise<void>
} {
  const { storage, onUnknown } = options
  const share = options.refuseAt ?? 0.5
  if (typeof share !== 'number' || !(share > 0 && share <= 1)) throw new SignerError(`refuseAt is a share of the limit, more than 0 and at most 1; got ${String(share)}.`)
  const memory = new Map<string, PqSignCount>()
  const queues = new Map<string, Promise<unknown>>()

  const load = async (key: string): Promise<PqSignCount> => {
    if (!storage) return memory.get(key) ?? { count: 0, known: false }
    let raw: unknown
    try {
      raw = await storage.load(key)
    } catch (error) {
      throw new SignerError(`The signing count of this post-quantum key could not be read (${error instanceof Error ? error.message : String(error)}); nothing was signed.`)
    }
    return readCount(raw)
  }
  const save = async (key: string, count: PqSignCount): Promise<void> => {
    const value = Object.freeze({ count: count.count, known: count.known })
    if (!storage) {
      memory.set(key, value)
      return
    }
    try {
      await storage.save(key, value)
    } catch (error) {
      throw new SignerError(`The signing count of this post-quantum key could not be stored (${error instanceof Error ? error.message : String(error)}); nothing was signed.`)
    }
  }
  const statusOf = (stored: PqSignCount, limit: number): PqSignStatus => {
    const refuseAt = Math.floor(limit * share)
    return Object.freeze({ count: stored.count, known: stored.known, limit, refuseAt, remaining: Math.max(0, refuseAt - stored.count) })
  }
  /** Run `fn` after every earlier call for `key` has settled. */
  const serial = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const before = queues.get(key) ?? Promise.resolve()
    const run = before.then(fn, fn)
    const settled = run.then(() => undefined, () => undefined)
    queues.set(key, settled)
    void settled.then(() => {
      if (queues.get(key) === settled) queues.delete(key)
    })
    return run
  }
  const keyOrThrow = (key: unknown): string => {
    if (typeof key !== 'string' || key === '' || key.length > 512) throw new SignerError('A counted key is named by its id (pqSignKeyId).')
    return key
  }

  return Object.freeze({
    async reserve(request: PqSignReservation): Promise<PqSignStatus> {
      // Read once: what is checked is what is counted.
      const { key, limit, requests } = request ?? ({} as PqSignReservation)
      keyOrThrow(key)
      if (!isLimit(limit)) throw new SignerError('A signature limit is a positive safe integer.')
      if (!Number.isSafeInteger(requests) || requests < 1 || requests > 16) throw new SignerError('A signing request counts 1 to 16 computations.')
      return serial(key, async () => {
        const stored = await load(key)
        const before = statusOf(stored, limit)
        if (stored.count + requests > before.refuseAt) throw new PqLimitError(key, before, requests)
        if (!stored.known) await onUnknown?.(key, before)
        const next = { count: stored.count + requests, known: stored.known }
        await save(key, next)
        return statusOf(next, limit)
      })
    },
    async status(key: string, limit: number): Promise<PqSignStatus> {
      keyOrThrow(key)
      if (!isLimit(limit)) throw new SignerError('A signature limit is a positive safe integer.')
      return serial(key, async () => statusOf(await load(key), limit))
    },
    async fresh(key: string): Promise<void> {
      keyOrThrow(key)
      return serial(key, async () => {
        let raw: unknown
        try {
          raw = storage ? await storage.load(key) : memory.get(key)
        } catch (error) {
          throw new SignerError(`The signing count of this post-quantum key could not be read (${error instanceof Error ? error.message : String(error)}).`)
        }
        if (raw !== null && raw !== undefined) throw new SignerError('This key already has a signing count; a count is never reset.')
        await save(key, { count: 0, known: true })
      })
    },
    async restore(key: string, count: PqSignCount): Promise<void> {
      keyOrThrow(key)
      const given: unknown = count === null || typeof count !== 'object' ? undefined : count.count
      if (typeof given !== 'number' || !Number.isSafeInteger(given) || given < 0 || typeof count.known !== 'boolean') throw new SignerError('A count is a non-negative safe integer with a known flag.')
      const backup = { count: given, known: count.known }
      return serial(key, async () => {
        const stored = await load(key)
        // The higher count decides whether it is known: a backup older than the stored count cannot
        // vouch for the signatures after it. Of two equal counts, either one that is known will do.
        const known = backup.count > stored.count ? backup.known : backup.count < stored.count ? stored.known : backup.known || stored.known
        await save(key, { count: Math.max(stored.count, backup.count), known })
      })
    },
  })
}
