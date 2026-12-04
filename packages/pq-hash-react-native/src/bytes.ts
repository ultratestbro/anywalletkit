const fill = Uint8Array.prototype.fill

type TagGetter = (this: unknown) => string | undefined
let tagGetter: TagGetter | null | undefined

/**
 * The `%TypedArray%` tag of `value`: `'Uint8Array'` for a `Uint8Array`, `undefined` for anything
 * that is not a typed array. The getter is looked up on first use, not when the module loads: a
 * runtime without it then refuses every byte array here, and importing the package still works.
 */
function tagOf(value: unknown): string | undefined {
  if (tagGetter === undefined) {
    const typedArray = Object.getPrototypeOf(Uint8Array.prototype) as object
    tagGetter = (Object.getOwnPropertyDescriptor(typedArray, Symbol.toStringTag)?.get as TagGetter | undefined) ?? null
  }
  return tagGetter ? tagGetter.call(value) : undefined
}

/**
 * A plain copy of the bytes of a `Uint8Array` (a Node `Buffer` and any subclass included), or
 * `undefined` for anything else. The same rule as `plainBytes` in `@anywalletkit/pq-hash`, which
 * does not export it.
 *
 * It reads the array's own storage and nothing a caller, or a native module, can put on the
 * object: `instanceof`, `length`, `slice`, `subarray` and the iterator (which `Uint8Array.from`
 * copies through) are all properties. Everything in this package that checks bytes and then uses
 * them works on a copy made here, so what was checked is what is used. The copy has a buffer of
 * its own: it is never a view of memory the native module still holds.
 */
export function plainBytes(value: unknown): Uint8Array | undefined {
  try {
    if (tagOf(value) !== 'Uint8Array') return undefined
    return new Uint8Array(value as Uint8Array)
  } catch {
    return undefined
  }
}

/**
 * Overwrite the bytes a `Uint8Array` holds with zeros: the array's own storage, whatever a `fill`
 * on the object would do. Anything that is not a `Uint8Array` is left alone.
 */
export function wipe(value: unknown): void {
  try {
    if (tagOf(value) === 'Uint8Array') fill.call(value as Uint8Array, 0)
  } catch {
    // A detached buffer holds nothing.
  }
}

/** True when `a` and `b` hold the same bytes. Both are copies of this package's own. */
export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!
  return diff === 0
}
