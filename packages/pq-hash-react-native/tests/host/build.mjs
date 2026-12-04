/**
 * Compiles cpp/lean_sphincs.c and the host harness. Used by run.mjs (the host proof) and by
 * setup.mjs (the conformance suite against the C core).
 */
import { execFileSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

/** The package directory. */
export const pkgDir = resolve(here, '..', '..')
/** The C core. */
export const core = join(pkgDir, 'cpp', 'lean_sphincs.c')
/** The C compiler: `$CC`, or clang. */
export const cc = process.env.CC ?? 'clang'

export const STRICT = ['-std=c99', '-Wall', '-Wextra', '-Wpedantic', '-Wshadow', '-Wconversion', '-Wstrict-prototypes', '-Wcast-qual', '-Werror']
export const SANITIZE = ['-fsanitize=address,undefined', '-fno-sanitize-recover=all', '-fno-omit-frame-pointer', '-g']

/**
 * Build the core with the strict flags and link the harness against it. Leaves `<name>.o` (the
 * core alone) and `<name>` (the harness) in `out`, and returns the path of the harness.
 */
export function buildHarness(out, name, flags) {
  const object = join(out, `${name}.o`)
  const binary = join(out, name)
  try {
    execFileSync(cc, [...STRICT, ...flags, '-c', core, '-o', object], { stdio: 'inherit' })
    execFileSync(cc, ['-std=c99', '-D_POSIX_C_SOURCE=200809L', '-Wall', '-Wextra', '-Werror', ...flags, join(here, 'harness.c'), object, '-o', binary], { stdio: 'inherit' })
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error(`No C compiler: '${cc}' was not found. Install clang, or set CC.`)
    throw err
  }
  return binary
}
