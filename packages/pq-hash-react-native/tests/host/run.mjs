#!/usr/bin/env node
/**
 * Host proof of cpp/lean_sphincs.c against the TypeScript implementation in @anywalletkit/pq-hash.
 *
 *   1. every vector of packages/pq-hash/vectors/lean-sphincs.json, byte for byte;
 *   2. random seeds and messages, both ways: the same public key and signature from C and from
 *      TypeScript, the C top tree rebuilt node by node up to the root in that public key, each
 *      side's signature accepted by the other's verifier, a flipped bit refused by both;
 *   3. all of it under -fsanitize=address,undefined;
 *   4. fault injection: a faulted signature that still verifies, refused by the checked signer;
 *   5. the stack: how much a call uses, and that no secret stays on it;
 *   6. the glue: ios/LeanSphincs.swift (needs swiftc) and the JNI layer on a desktop JVM (needs a
 *      JDK: JAVA_HOME), each against the signing vectors; skipped with a note when the tool is missing;
 *   7. timings on this machine;
 *   8. the conformance suite of every PqSigner (`describePqSigner`) against `nativeLeanSphincsSigner`
 *      with this C core making the keys and the signatures (tests/host/conformance.test.ts, under vitest).
 *
 * Needs a C compiler (CC, default clang) and the built packages: `pnpm build` first.
 *
 *   node tests/host/run.mjs [--count 200] [--jobs N] [--seed <hex>] [--bench 20]
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { availableParallelism, cpus, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { SANITIZE, buildHarness, cc, core, pkgDir } from './build.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const hex = (bytes) => Buffer.from(bytes).toString('hex')
const unhex = (text) => Uint8Array.from(Buffer.from(text.replace(/^0x/, ''), 'hex'))

async function loadPqHash() {
  try {
    return await import('@anywalletkit/pq-hash')
  } catch (err) {
    throw new Error(`@anywalletkit/pq-hash is not built (${err.message}). Run \`pnpm build\` at the repository root first.`)
  }
}

// ---------------------------------------------------------------------------------------------
// Worker: the TypeScript side of the cross-check.
// ---------------------------------------------------------------------------------------------
if (!isMainThread) {
  const { leanSphincsKeygen, leanSphincsSign } = await loadPqHash()
  const out = []
  for (const { seed, message } of workerData.cases) {
    const { publicKey, topTree } = leanSphincsKeygen(unhex(seed))
    const signature = leanSphincsSign(unhex(seed), unhex(message), topTree)
    out.push({ publicKey: hex(publicKey), signature: hex(signature) })
  }
  parentPort.postMessage(out)
} else {
  await main()
}

// ---------------------------------------------------------------------------------------------

function parseArgs(argv) {
  const args = { count: 200, jobs: Math.max(1, Math.min(availableParallelism(), 12)), seed: hex(randomBytes(16)), bench: 20 }
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i].replace(/^--/, '')
    if (!(name in args) || argv[i + 1] === undefined) throw new Error(`Unknown or incomplete option ${argv[i]}`)
    args[name] = name === 'seed' ? argv[++i] : Number(argv[++i])
  }
  if (!Number.isInteger(args.count) || args.count < 1) throw new Error('--count is a positive integer')
  return args
}

/** Run `harness batch` over `lines`, split across `jobs` processes. Resolves to one answer per line. */
async function batch(binary, lines, jobs, env = {}) {
  const size = Math.ceil(lines.length / Math.max(1, Math.min(jobs, lines.length)))
  const slices = []
  for (let i = 0; i < lines.length; i += size) slices.push(lines.slice(i, i + size))
  const answers = await Promise.all(
    slices.map(
      (slice) =>
        new Promise((done, fail) => {
          const child = spawn(binary, ['batch'], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
          const out = []
          let err = ''
          child.stdout.on('data', (chunk) => out.push(chunk))
          child.stderr.on('data', (chunk) => (err += chunk))
          child.on('error', fail)
          child.on('close', (code, signal) => {
            const stderr = err.replace(/^harness: \d+ commands\n/m, '')
            if (code !== 0 || stderr.trim() !== '') return fail(new Error(`${binary} batch: exit ${code ?? signal}\n${stderr}`))
            const got = Buffer.concat(out).toString('utf8').trimEnd().split('\n')
            if (got.length !== slice.length) return fail(new Error(`${binary} batch: ${got.length} answers for ${slice.length} commands`))
            done(got)
          })
          child.stdin.end(slice.join('\n') + '\n')
        }),
    ),
  )
  return answers.flat()
}

function runJson(binary, argv, env = {}) {
  let stdout
  try {
    stdout = execFileSync(binary, argv, { env: { ...process.env, ...env }, encoding: 'utf8', maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (err) {
    const text = `${err.stdout ?? ''}${err.stderr ?? ''}`.split('\n').map((line) => (line.length > 240 ? `${line.slice(0, 240)}…` : line)).join('\n')
    throw new Error(`${binary} ${argv[0]}: exit ${err.status}\n${text}`)
  }
  return JSON.parse(stdout)
}

/**
 * True when `topTree` (the 11 rows the C core returned, leaves first) is the top tree of
 * `publicKey`: every node above the leaves is the tweakable hash of the two nodes below it, and
 * the root is PK.root. With a public key that equals the TypeScript one, that is the whole tree:
 * a row that differed anywhere would hash to another root.
 *
 * @anywalletkit/pq-hash keeps its own top tree behind an opaque handle, so the two trees cannot be
 * compared byte for byte. The node hash is written out here instead, from the specification:
 * 16 bytes of Keccak-256(PK.seed ‖ layer ‖ 0 ‖ 0 ‖ tree ‖ type ‖ 0 ‖ height ‖ index ‖ left ‖ right),
 * each address word a big-endian uint32, with layer 2, tree 0 and type 2 (a tree node) for the top tree.
 */
function isTopTreeOf(publicKey, topTree, keccak256) {
  const N = 16
  const HEIGHT = 10
  if (publicKey.length !== 2 * N || topTree.length !== ((2 << HEIGHT) - 1) * N) return false
  const input = new Uint8Array(48 + 2 * N)
  const view = new DataView(input.buffer)
  input.set(publicKey.subarray(0, N), 0)
  view.setUint32(16, 2) // the top layer
  view.setUint32(32, 2) // a tree node
  let below = 0
  for (let z = 1; z <= HEIGHT; z++) {
    const row = below + (1 << (HEIGHT - z + 1)) * N
    for (let j = 0; j < 1 << (HEIGHT - z); j++) {
      view.setUint32(40, z)
      view.setUint32(44, j)
      input.set(topTree.subarray(below + 2 * j * N, below + (2 * j + 2) * N), 48)
      const node = keccak256(input)
      for (let i = 0; i < N; i++) if (node[i] !== topTree[row + j * N + i]) return false
    }
    below = row
  }
  for (let i = 0; i < N; i++) if (topTree[below + i] !== publicKey[N + i]) return false
  return true
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const { LEAN_SPHINCS_VERSION, keccak256, leanSphincsVerify } = await loadPqHash()
  const vectors = JSON.parse(readFileSync(resolve(pkgDir, '..', 'pq-hash', 'vectors', 'lean-sphincs.json'), 'utf8'))
  const failures = []
  const check = (ok, what) => {
    if (!ok) failures.push(what)
    return ok
  }
  const started = performance.now()

  // -- build ----------------------------------------------------------------------------------
  const out = mkdtempSync(join(tmpdir(), 'awk-pq-host-'))
  const build = (name, flags) => buildHarness(out, name, flags)
  const SAN_ENV = { ASAN_OPTIONS: 'detect_stack_use_after_return=1:strict_string_checks=1', UBSAN_OPTIONS: 'halt_on_error=1:print_stacktrace=1' }
  let report
  try {
    const optimized = build('harness-o2', ['-O2'])
    const sanitized = build('harness-san', ['-O1', ...SANITIZE])
    const hooked = build('harness-hooks', ['-O1', ...SANITIZE, '-DLEAN_SPHINCS_TEST_HOOKS'])
    const compiler = execFileSync(cc, ['--version'], { encoding: 'utf8' }).split('\n')[0]

    const version = execFileSync(optimized, ['version'], { encoding: 'utf8' }).trim()
    check(version === LEAN_SPHINCS_VERSION && vectors.scheme === version, `version: C ${version}, TypeScript ${LEAN_SPHINCS_VERSION}, vectors ${vectors.scheme}`)

    // -- 1. vectors ---------------------------------------------------------------------------
    const lines = []
    const expect = []
    const sig0 = unhex(vectors.sign[0].signature)
    for (const v of vectors.keygen) {
      lines.push(`K ${v.seed.slice(2)}`)
      expect.push({ what: `keygen ${v.name}`, test: (answer) => answer.split(' ')[0] === v.publicKey.slice(2) })
    }
    const publicKeyOf = Object.fromEntries(vectors.keygen.map((v) => [v.seed, v.publicKey.slice(2)]))
    for (const v of vectors.sign) {
      for (const mode of ['S', 'C', 'X']) {
        lines.push(`${mode} ${v.seed.slice(2)} ${v.message.slice(2)}`)
        expect.push({ what: `sign ${v.name} (${mode})`, test: (answer) => answer === v.signature.slice(2) })
      }
      lines.push(`V ${publicKeyOf[v.seed]} ${v.message.slice(2)} ${v.signature.slice(2)}`)
      expect.push({ what: `verify ${v.name}`, test: (answer) => answer === '1' })
    }
    // What verification must refuse: one flipped bit in each part of the signature, in the message
    // and in the public key, and a wrong length.
    const v0 = vectors.sign[0]
    const pk0 = publicKeyOf[v0.seed]
    for (const at of [0, 16, 40, 16 + 24 * 11 * 16, 16 + 24 * 11 * 16 + 4, sig0.length - 1]) {
      const bad = sig0.slice()
      bad[at] ^= 1
      lines.push(`V ${pk0} ${v0.message.slice(2)} ${hex(bad)}`)
      expect.push({ what: `refuse a flipped bit at signature byte ${at}`, test: (answer) => answer === '0' })
    }
    const flip = (text, at, bit) => {
      const bytes = unhex(text)
      bytes[at] ^= bit
      return hex(bytes)
    }
    lines.push(`V ${pk0} ${flip(v0.message, 31, 0x80)} ${v0.signature.slice(2)}`)
    expect.push({ what: 'refuse a flipped bit in the message', test: (answer) => answer === '0' })
    for (const at of [0, 16]) {
      lines.push(`V ${flip(pk0, at, 1)} ${v0.message.slice(2)} ${v0.signature.slice(2)}`)
      expect.push({ what: `refuse a flipped bit at public key byte ${at}`, test: (answer) => answer === '0' })
    }
    lines.push(`V ${pk0} ${v0.message.slice(2)} ${v0.signature.slice(4)}`)
    expect.push({ what: 'refuse a short signature', test: (answer) => answer === '0' })
    lines.push(`V ${pk0} ${v0.message.slice(2)} ${'00'.repeat(sig0.length)}`)
    expect.push({ what: 'refuse an all-zero signature', test: (answer) => answer === '0' })

    const vectorResults = {}
    for (const [name, binary, env] of [['optimized', optimized, {}], ['sanitized', sanitized, SAN_ENV]]) {
      const answers = await batch(binary, lines, args.jobs, env)
      let passed = 0
      expect.forEach((e, i) => {
        if (check(e.test(answers[i]), `${name}: ${e.what}`)) passed++
      })
      vectorResults[name] = `${passed}/${expect.length}`
    }
    const vectorCount = vectors.keygen.length + vectors.sign.length

    // -- 2. random cross-check, under the sanitizers --------------------------------------------
    const drbg = (label, i) => createHash('sha256').update(`${args.seed}/${label}/${i}`).digest()
    const cases = Array.from({ length: args.count }, (_, i) => ({ seed: hex(drbg('seed', i)), message: hex(drbg('message', i)) }))
    const per = Math.ceil(cases.length / Math.min(args.jobs, cases.length))
    const tsStart = performance.now()
    const tsPromise = Promise.all(
      Array.from({ length: Math.ceil(cases.length / per) }, (_, w) =>
        new Promise((done, fail) => {
          const worker = new Worker(new URL(import.meta.url), { workerData: { cases: cases.slice(w * per, (w + 1) * per) } })
          worker.once('message', done)
          worker.once('error', fail)
        }),
      ),
    ).then((parts) => parts.flat())
    const cLines = cases.flatMap((c) => [`K ${c.seed}`, `S ${c.seed} ${c.message}`, `C ${c.seed} ${c.message}`])
    const [ts, cAnswers] = await Promise.all([tsPromise, batch(sanitized, cLines, args.jobs, SAN_ENV)])
    const crossMs = performance.now() - tsStart

    const cross = { cases: cases.length, publicKey: 0, topTree: 0, signature: 0, signatureCached: 0, cSignTsVerify: 0, tsSignCVerify: 0, cRefusesFlip: 0, tsRefusesFlip: 0 }
    const verifyLines = []
    cases.forEach((c, i) => {
      const [cPublicKey, cTopTree] = cAnswers[3 * i].split(' ')
      const cSignature = cAnswers[3 * i + 1]
      const cCached = cAnswers[3 * i + 2]
      const t = ts[i]
      if (check(cPublicKey === t.publicKey, `case ${i}: public key differs (seed ${c.seed})`)) cross.publicKey++
      if (check(isTopTreeOf(unhex(cPublicKey), unhex(cTopTree), keccak256), `case ${i}: the C top tree is not the tree of its public key (seed ${c.seed})`)) cross.topTree++
      if (check(cSignature === t.signature, `case ${i}: signature differs (seed ${c.seed}, message ${c.message})`)) cross.signature++
      if (check(cCached === t.signature, `case ${i}: signature with the cached top tree differs (seed ${c.seed})`)) cross.signatureCached++
      // C sign -> TypeScript verify, and TypeScript refuses the C signature with one bit flipped.
      const fromC = unhex(cSignature)
      if (check(leanSphincsVerify(unhex(cPublicKey), unhex(c.message), fromC), `case ${i}: TypeScript refuses the C signature`)) cross.cSignTsVerify++
      const at = drbg('flip', i).readUInt32BE(0) % fromC.length
      fromC[at] ^= 1 << (drbg('flip', i)[4] & 7)
      if (check(!leanSphincsVerify(unhex(cPublicKey), unhex(c.message), fromC), `case ${i}: TypeScript accepts a flipped bit at byte ${at}`)) cross.tsRefusesFlip++
      // TypeScript sign -> C verify, and C refuses the TypeScript signature with one bit flipped.
      const fromTs = unhex(t.signature)
      verifyLines.push(`V ${t.publicKey} ${c.message} ${t.signature}`)
      fromTs[at] ^= 1 << (drbg('flip', i)[4] & 7)
      verifyLines.push(`V ${t.publicKey} ${c.message} ${hex(fromTs)}`)
    })
    const verifyAnswers = await batch(sanitized, verifyLines, args.jobs, SAN_ENV)
    cases.forEach((c, i) => {
      if (check(verifyAnswers[2 * i] === '1', `case ${i}: C refuses the TypeScript signature`)) cross.tsSignCVerify++
      if (check(verifyAnswers[2 * i + 1] === '0', `case ${i}: C accepts a flipped bit`)) cross.cRefusesFlip++
    })

    // -- 4. fault injection (sanitized build with the test hook) -----------------------------
    const fault = runJson(hooked, ['fault', v0.seed.slice(2), v0.message.slice(2)], SAN_ENV)
    const faultChecks = {
      faultedDiffers: fault.faultedDiffers && fault.faulted.every((f) => f.signature !== v0.signature.slice(2)),
      faultedVerifiesInC: fault.faultedVerifies,
      // The TypeScript verifier agrees with the C one on each faulted signature, and accepts one.
      faultedVerifiesInTypeScript:
        fault.faulted.every((f) => leanSphincsVerify(unhex(fault.publicKey), unhex(v0.message), unhex(f.signature)) === f.verifies) && fault.faulted.some((f) => f.verifies),
      checkedRefuses: fault.checkedRefuses,
      refusedIsZeroed: fault.refusedIsZeroed,
      checkedMatchesWithoutFault: fault.checkedMatchesWithoutFault,
    }
    for (const [name, ok] of Object.entries(faultChecks)) check(ok === true, `fault injection: ${name}`)

    // -- 5. the stack (optimized build: this reads below the stack pointer) -------------------
    const limit = Number(/#define LEAN_SPHINCS_STACK_BYTES (\d+)/.exec(readFileSync(join(pkgDir, 'cpp', 'lean_sphincs.h'), 'utf8'))?.[1])
    const stack = runJson(optimized, ['stack'])
    for (const [name, s] of Object.entries(stack)) {
      check(s.used <= limit, `stack: ${name} uses ${s.used} bytes, over LEAN_SPHINCS_STACK_BYTES (${limit})`)
      // What may stay: the saved frame pointers and return addresses of the frames on the way in.
      if (s.secret) check(s.unclean <= 256, `stack: ${name} leaves ${s.unclean} bytes that are neither untouched nor zero`)
    }
    const seed = drbg('residue-seed', 0)
    const skPrf = keccak256('leanSPHINCS', seed, Uint8Array.of(1))
    const residue = runJson(optimized, ['residue', hex(seed), hex(drbg('residue-message', 0)), hex(seed), hex(skPrf)])
    check(residue.control === true, 'stack: the scanner did not find a seed that was left on purpose')
    check(residue.found === false, `stack: a secret is left on the stack (${JSON.stringify(residue)})`)

    // -- 6. the glue around the C core ----------------------------------------------------------
    const glue = {}
    const sameAsVector = (name, got, v) => {
      check(got.version === version, `${name}: version ${got.version}`)
      check(got.publicKey === publicKeyOf[v.seed], `${name}: public key of ${v.name}`)
      for (const way of ['rebuilt', 'reused', 'checked']) check(got[way] === v.signature.slice(2), `${name}: signature of ${v.name} (${way})`)
      check(got.refusesWrongLengths === true, `${name}: wrong lengths are not refused`)
    }
    try {
      execFileSync('swiftc', ['--version'], { stdio: 'ignore' })
      const binary = join(out, 'glue-swift')
      execFileSync('swiftc', ['-O', '-import-objc-header', join(pkgDir, 'cpp', 'lean_sphincs.h'), join(pkgDir, 'ios', 'LeanSphincs.swift'), join(here, 'glue', 'main.swift'), join(out, 'harness-o2.o'), '-o', binary], { stdio: 'inherit' })
      for (const v of vectors.sign) {
        const got = runJson(binary, [v.seed.slice(2), v.message.slice(2)])
        sameAsVector('Swift', got, v)
        check(got.topTreeBytes === 32752 && got.wipeClearsEveryCopy === true, 'Swift: wipe does not clear every copy of the seed')
      }
      glue.swift = `${vectors.sign.length}/${vectors.sign.length} signing vectors through ios/LeanSphincs.swift, wipe clears every copy`
    } catch (err) {
      if (err.code === 'ENOENT') glue.swift = 'skipped: no swiftc'
      else check(false, `Swift glue: ${err.message.split('\n')[0]}`)
    }
    const javaHome = [process.env.JAVA_HOME, (() => { try { return execFileSync('/usr/libexec/java_home', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { return undefined } })()]
      .filter(Boolean)
      .find((home) => { try { execFileSync(join(home, 'bin', 'java'), ['-version'], { stdio: 'ignore' }); return true } catch { return false } })
    if (!javaHome) {
      glue.jni = 'skipped: no JDK that runs here (set JAVA_HOME)'
    } else {
      try {
        const classes = join(out, 'classes')
        const library = join(out, process.platform === 'darwin' ? 'libanywalletkit_pq_hash.dylib' : 'libanywalletkit_pq_hash.so')
        execFileSync(join(javaHome, 'bin', 'javac'), ['-d', classes, join(here, 'glue', 'tech', 'anywallet', 'pqhash', 'LeanSphincsNative.java'), join(here, 'glue', 'JniCheck.java')], { stdio: 'inherit' })
        execFileSync(cc, ['-std=c99', '-O2', '-Wall', '-Wextra', '-Werror', '-fPIC', '-fvisibility=hidden', '-shared', `-I${join(javaHome, 'include')}`, `-I${join(javaHome, 'include', process.platform)}`,
          `-I${join(pkgDir, 'cpp')}`, join(pkgDir, 'android', 'src', 'main', 'cpp', 'lean_sphincs_jni.c'), core, '-o', library], { stdio: 'inherit' })
        for (const v of vectors.sign) {
          // -Xcheck:jni prints a warning for every misuse of the JNI; any output besides the JSON fails the parse.
          const got = runJson(join(javaHome, 'bin', 'java'), ['-Xcheck:jni', '-cp', classes, 'JniCheck', library, v.seed.slice(2), v.message.slice(2)])
          sameAsVector('JNI', got, v)
          check(got.status.every((status) => status === 0) && got.leavesCallerArraysAlone === true, 'JNI: a call failed or changed an input array')
        }
        glue.jni = `${vectors.sign.length}/${vectors.sign.length} signing vectors through android/src/main/cpp/lean_sphincs_jni.c on a desktop JVM (-Xcheck:jni)`
      } catch (err) {
        check(false, `JNI glue: ${err.message.split('\n')[0]}`)
      }
    }

    // -- 7. timings ----------------------------------------------------------------------------
    const bench = runJson(optimized, ['bench', String(args.bench)])

    report = { compiler, version, vectorCount, vectorResults, cross, crossMs, faultChecks, stack, limit, residue, glue, bench }
  } finally {
    rmSync(out, { recursive: true, force: true })
  }

  // -- report -----------------------------------------------------------------------------------
  const r = report
  const ms = (v) => `${v.toFixed(v < 10 ? 2 : 1)} ms`
  console.log(`leanSPHINCS host proof (${r.version})`)
  console.log(`  compiler   ${r.compiler}`)
  console.log(`  machine    ${cpus()[0]?.model ?? 'unknown'}, ${process.platform} ${process.arch}, Node ${process.version}`)
  console.log(`  seed       ${args.seed} (rerun with --seed to repeat the random cases)`)
  console.log('')
  console.log(`1. Vectors: ${r.vectorCount} vectors (${vectors.keygen.length} key generation, ${vectors.sign.length} signing), each signature three ways (top tree rebuilt, cached, checked), plus refusals`)
  console.log(`     -O2 build        ${r.vectorResults.optimized} checks`)
  console.log(`     sanitized build  ${r.vectorResults.sanitized} checks`)
  console.log(`2. Random cross-check, ${r.cross.cases} seeds and messages, C under -fsanitize=address,undefined (${(r.crossMs / 1000).toFixed(1)} s)`)
  console.log(`     public key equal            ${r.cross.publicKey}/${r.cross.cases}`)
  console.log(`     top tree hashes to PK.root  ${r.cross.topTree}/${r.cross.cases}`)
  console.log(`     signature equal             ${r.cross.signature}/${r.cross.cases}`)
  console.log(`     signature equal (cached)    ${r.cross.signatureCached}/${r.cross.cases}`)
  console.log(`     C sign -> TypeScript verify ${r.cross.cSignTsVerify}/${r.cross.cases}`)
  console.log(`     TypeScript sign -> C verify ${r.cross.tsSignCVerify}/${r.cross.cases}`)
  console.log(`     flipped bit refused         TypeScript ${r.cross.tsRefusesFlip}/${r.cross.cases}, C ${r.cross.cRefusesFlip}/${r.cross.cases}`)
  console.log('3. Sanitizers: every command above ran in the sanitized build with no report (a report is a failure)')
  console.log('4. Fault injection (one flipped bit in one leaf while the bottom tree is built)')
  for (const [name, ok] of Object.entries(r.faultChecks)) console.log(`     ${name.padEnd(28)}${ok}`)
  console.log(`5. Stack, -O2 (limit LEAN_SPHINCS_STACK_BYTES = ${r.limit})`)
  for (const [name, s] of Object.entries(r.stack)) console.log(`     ${name.padEnd(20)}${String(s.used).padStart(7)} bytes used${s.secret ? `, ${s.unclean} bytes left that are neither untouched nor zero` : ''}`)
  console.log(`     seed or SK.prf left on the stack: ${r.residue.found} (scanner control: ${r.residue.control})`)
  console.log('6. Glue')
  console.log(`     Swift  ${r.glue.swift ?? 'FAILED'}`)
  console.log(`     JNI    ${r.glue.jni ?? 'FAILED'}`)
  console.log(`7. Timings, -O2, single thread, median of ${r.bench.runs} (min-max)`)
  for (const name of ['keygen', 'sign', 'signCached', 'signCachedChecked', 'verify']) {
    const t = r.bench[name]
    console.log(`     ${name.padEnd(20)}${ms(t.median).padStart(10)}  (${ms(t.min)} - ${ms(t.max)})`)
  }
  console.log('')
  if (failures.length) {
    console.error(`FAILED: ${failures.length} check(s)`)
    for (const f of failures.slice(0, 40)) console.error(`  - ${f}`)
    process.exit(1)
  }
  // -- 8. the conformance suite ---------------------------------------------------------------
  // After the proof, and only when it holds: the suite says nothing useful about a core that fails its vectors.
  console.log('8. describePqSigner (@anywalletkit/conformance) against nativeLeanSphincsSigner over the C core')
  const require = createRequire(import.meta.url)
  const vitest = require.resolve('vitest/package.json')
  const suite = spawnSync(process.execPath, [join(dirname(vitest), require(vitest).bin.vitest), 'run', '--config', 'vitest.host.config.ts'], { cwd: pkgDir, stdio: 'inherit' })
  if (suite.status !== 0) {
    console.error(`FAILED: the conformance suite against the C core (exit ${suite.status ?? suite.signal})`)
    process.exit(1)
  }
  console.log('')
  console.log(`PASSED in ${((performance.now() - started) / 1000).toFixed(1)} s`)
}
