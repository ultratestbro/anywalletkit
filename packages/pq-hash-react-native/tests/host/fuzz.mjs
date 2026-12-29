#!/usr/bin/env node
/**
 * Mutation fuzzing of lean_sphincs_verify (cpp/lean_sphincs.c), alone and against the TypeScript
 * verifier of @anywalletkit/pq-hash. tests/host/fuzz.c makes the keys, the signatures and the
 * mutations; see there for what is changed.
 *
 *   1. C alone, built with -fsanitize=address,undefined, in the pinned set and in 160-v1: no
 *      sanitizer report, and no mutated case verifies unless it equals a signed triple;
 *   2. C against TypeScript: further mutated cases of the pinned set, each verified by both
 *      (the C side sanitized); the answers must agree.
 *
 * Needs a C compiler (CC, default clang) and the built packages: `pnpm build` first.
 *
 *   node tests/host/fuzz.mjs [--cases 1000000] [--diff 20000] [--jobs N] [--seed <16 hex digits>]
 */
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { SANITIZE, STRICT, cc, core } from './build.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const unhex = (text) => Uint8Array.from(Buffer.from(text, 'hex'))

/** Runs `binary` and resolves to its stdout, or fails with its stderr. `onLine` sees each line. */
function run(binary, argv, onLine) {
  return new Promise((done, fail) => {
    const child = spawn(binary, argv, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    let last = ''
    child.stderr.on('data', (chunk) => (stderr += chunk))
    const closed = new Promise((settle) => child.on('close', (code, signal) => settle(code ?? signal)))
    child.on('error', fail)
    ;(async () => {
      for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
        if (line.startsWith('{')) last = line
        else if (onLine) onLine(line)
      }
      const code = await closed
      if (code !== 0 || stderr.trim() !== '') return fail(new Error(`${binary} ${argv.join(' ')}: exit ${code}\n${stderr.slice(0, 4000)}`))
      done(JSON.parse(last))
    })().catch(fail)
  })
}

// ---------------------------------------------------------------------------------------------
// Worker: one stream of cases, verified again in TypeScript.
// ---------------------------------------------------------------------------------------------
if (!isMainThread) {
  const { leanSphincsVerify } = await import('@anywalletkit/pq-hash')
  const { binary, cases, seed, stream } = workerData
  let verified = 0
  let mismatch = null
  const summary = await run(binary, [String(cases), seed, String(stream), 'dump'], (line) => {
    const [c, pk, msg, sig] = line.split(' ')
    const ts = leanSphincsVerify(unhex(pk), unhex(msg), sig === '-' ? new Uint8Array(0) : unhex(sig))
    if (ts) verified++
    if (ts !== (c === '1') && mismatch === null) mismatch = { c: c === '1', ts, pk, msg, signatureBytes: sig === '-' ? 0 : sig.length / 2, sig }
  })
  parentPort.postMessage({ summary, verified, mismatch })
} else {
  await main()
}

// ---------------------------------------------------------------------------------------------

function parseArgs(argv) {
  const args = { cases: 1_000_000, diff: 20_000, jobs: Math.max(1, Math.min(availableParallelism(), 12)), seed: randomBytes(8).toString('hex') }
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i].replace(/^--/, '')
    if (!(name in args) || argv[i + 1] === undefined) throw new Error(`Unknown or incomplete option ${argv[i]}`)
    args[name] = name === 'seed' ? argv[++i] : Number(argv[++i])
  }
  if (!/^[0-9a-f]{16}$/.test(args.seed)) throw new Error('--seed is 16 hex digits')
  for (const name of ['cases', 'diff', 'jobs']) {
    if (!Number.isInteger(args[name]) || args[name] < (name === 'jobs' ? 1 : 0)) throw new Error(`--${name} is a whole number`)
  }
  return args
}

function build(out, name, flags) {
  const object = join(out, `${name}.o`)
  const binary = join(out, name)
  execFileSync(cc, [...STRICT, '-O1', ...SANITIZE, ...flags, '-c', core, '-o', object], { stdio: 'inherit' })
  execFileSync(cc, ['-std=c99', '-Wall', '-Wextra', '-Wpedantic', '-Wshadow', '-Wconversion', '-Werror', '-O1', ...SANITIZE, ...flags, join(here, 'fuzz.c'), object, '-o', binary], { stdio: 'inherit' })
  return binary
}

/** Splits `cases` over `jobs` streams, numbered from `first`. */
function streams(cases, jobs, first) {
  const out = []
  const size = Math.ceil(cases / jobs)
  for (let i = 0, left = cases; left > 0; i++, left -= size) out.push({ stream: first + i, cases: Math.min(size, left) })
  return out
}

function sumKinds(summaries) {
  const kinds = {}
  for (const s of summaries) for (const [k, v] of Object.entries(s.kinds)) kinds[k] = (kinds[k] ?? 0) + v
  return kinds
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const out = mkdtempSync(join(tmpdir(), 'lean-sphincs-fuzz-'))
  let failed = false
  console.log('leanSPHINCS verification fuzzing')
  console.log(`  seed       ${args.seed} (rerun with --seed to repeat)`)
  try {
    const pinned = build(out, 'fuzz-san', [])
    const set160 = build(out, 'fuzz-160-san', ['-DLEAN_SPHINCS_SET_160_V1'])

    // 1. C alone.
    for (const [label, binary, cases] of [['pinned set', pinned, args.cases], ['160-v1', set160, Math.ceil(args.cases / 10)]]) {
      if (cases === 0) continue
      const started = performance.now()
      const summaries = await Promise.all(streams(cases, args.jobs, 0).map(({ stream, cases: n }) => run(binary, [String(n), args.seed, String(stream)])))
      const total = summaries.reduce((s, x) => s + x.cases, 0)
      const equal = summaries.reduce((s, x) => s + x.equalToSigned, 0)
      console.log(`1. C alone, ${label}, sanitized: ${total} mutated cases, none verified but the ${equal} equal to a signed triple (${((performance.now() - started) / 1000).toFixed(1)} s)`)
      console.log(`     per mutation ${JSON.stringify(sumKinds(summaries))}`)
    }

    // 2. C against TypeScript, on streams the first part did not use.
    if (args.diff > 0) {
      const started = performance.now()
      const results = await Promise.all(
        streams(args.diff, args.jobs, 1_000_000).map(
          ({ stream, cases }) =>
            new Promise((done, fail) => {
              const worker = new Worker(fileURLToPath(import.meta.url), { workerData: { binary: pinned, cases, seed: args.seed, stream } })
              worker.once('message', done)
              worker.once('error', fail)
            }),
        ),
      )
      const total = results.reduce((s, r) => s + r.summary.cases, 0)
      const verified = results.reduce((s, r) => s + r.verified, 0)
      const mismatch = results.find((r) => r.mismatch)?.mismatch
      console.log(`2. C against TypeScript: ${total} mutated cases, answers agree ${mismatch ? 'NOT in every case' : 'in every case'}; ${verified} verified in both, each equal to a signed triple (${((performance.now() - started) / 1000).toFixed(1)} s)`)
      if (mismatch) {
        failed = true
        console.log(`     C ${mismatch.c}, TypeScript ${mismatch.ts}, signature ${mismatch.signatureBytes} bytes`)
        console.log(`     pk ${mismatch.pk}\n     msg ${mismatch.msg}\n     sig ${mismatch.sig}`)
      }
    }
  } catch (err) {
    failed = true
    console.log(`FAILED: ${err.message}`)
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
  console.log(failed ? 'FAILED' : 'PASSED')
  process.exitCode = failed ? 1 : 0
}
