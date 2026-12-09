#!/usr/bin/env node
// Shows that every check has a test that fails when the check is removed. Offline; touches only this package's src/,
// one line at a time, and puts every file back (also on Ctrl-C).
//
// A check is a line of the form `if (<condition>) throw fail("<code>", …)` / `return noted("<code>", …)` /
// `throw new NordsternRefusal("<code>", …)` in src/router.ts, src/provider.ts or src/chain.ts. For each one the
// condition is replaced by `false` — the check can no longer refuse — and the package's whole test suite is run. The
// run must fail: a check whose removal no test notices is reported as SURVIVED and the script exits 1. The calls that
// are not such a line (the on-chain reads, the simulations, the call into the header check) are removed by the named
// mutations in EXTRA, the same way.
//
//   node scripts/check-mutations.mjs [--only REGEX]
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const FILES = ["src/router.ts", "src/provider.ts", "src/chain.ts"];
const ONLY = process.argv.includes("--only") ? new RegExp(process.argv[process.argv.indexOf("--only") + 1]) : null;
const REPORT = join(mkdtempSync(join(tmpdir(), "nordstern-mutations-")), "report.json");
const CHECK = /^(\s*)if \((.+)\) (throw fail|return noted|throw new NordsternRefusal)\("([a-z0-9-]+)"/;

// Removals that are not an `if` line. `from` must occur exactly once in the file.
const EXTRA = [
  {file: "src/provider.ts", name: "execution quote: the header is not checked against the request", from: "const header = checkNordsternTransaction(a.tx, {chainId: r.chainId, tokenIn: r.tokenIn, tokenOut: r.tokenOut, amountIn: r.amountIn, recipient, slippageMinimum, ...(r.floor !== undefined ? {floor: r.floor} : {}), minToAmount: a.minToAmount});", to: "const header = decodeNordsternHeader(a.tx.data);"},
  {file: "src/provider.ts", name: "execution quote: the router's code hash is not read", from: "await Promise.all([chain.assertRouterCode(r.chainId), chain.assertExecutorCode(r.chainId, header.executor)]);\n    // The exact call", to: "await Promise.all([chain.assertExecutorCode(r.chainId, header.executor)]);\n    // The exact call"},
  {file: "src/provider.ts", name: "execution quote: the executor's code is not read", from: "await Promise.all([chain.assertRouterCode(r.chainId), chain.assertExecutorCode(r.chainId, header.executor)]);\n    // The exact call", to: "await Promise.all([chain.assertRouterCode(r.chainId)]);\n    // The exact call"},
  {file: "src/provider.ts", name: "execution quote: a native-coin swap is not simulated", from: "out = await chain.callSwap(r.chainId, sender, pinned.router, a.tx.data, a.tx.value, true);", to: "out = a.toAmount;"},
  {file: "src/provider.ts", name: "execution quote: a token sale is not simulated", from: "const ran = await chain.simulateTokenSwap(r.chainId, sender, r.tokenIn, r.amountIn, pinned.router, a.tx.data);", to: "const ran = null as Awaited<ReturnType<typeof chain.simulateTokenSwap>>;"},
  {file: "src/provider.ts", name: "execution quote: the answer's router address is used instead of the pin (call target)", from: "        to: pinned.router,\n        data: a.tx.data,", to: "        to: a.tx.to,\n        data: a.tx.data,"},
  {file: "src/provider.ts", name: "execution quote: the answer's router address is used instead of the pin (approval spender)", from: "...(r.tokenIn === ZERO ? {} : {approvalAddress: pinned.router}),\n      },", to: "...(r.tokenIn === ZERO ? {} : {approvalAddress: a.tx.to}),\n      },"},
  {file: "src/provider.ts", name: "dry quote: the spender shown is not the pin", from: "{...providerData, approvalAddress: pinned.router}", to: "{...providerData, approvalAddress: a.tx.to}"},
  {file: "src/provider.ts", name: "the answer is not read by readNordsternAnswer (no echo / fee / shape check)", from: "if (res.ok) return readNordsternAnswer(body, {tokenIn, tokenOut, amountIn});", to: "if (res.ok) { const b = body as {toAmount: string; minToAmount: string; gasEstimate: string; tx: {to: string; data: string; value: string}}; return {toAmount: BigInt(b.toAmount), minToAmount: BigInt(b.minToAmount), gasEstimate: b.gasEstimate, sources: [], tx: {to: b.tx.to, data: b.tx.data, value: BigInt(b.tx.value)}}; }"},
  {file: "src/provider.ts", name: "pre-signing: the router's code hash is not read again", from: "await Promise.all([chain.assertRouterCode(chainId), chain.assertExecutorCode(chainId, header.executor)]);\n      let out: bigint;", to: "await Promise.all([chain.assertExecutorCode(chainId, header.executor)]);\n      let out: bigint;"},
  {file: "src/provider.ts", name: "pre-signing: the executor's code is not read again", from: "await Promise.all([chain.assertRouterCode(chainId), chain.assertExecutorCode(chainId, header.executor)]);\n      let out: bigint;", to: "await Promise.all([chain.assertRouterCode(chainId)]);\n      let out: bigint;"},
  {file: "src/provider.ts", name: "pre-signing: the swap is not simulated from the account", from: "out = await chain.callSwap(chainId, sender, pinned.router, quoted.data, value, false);", to: "out = header.minAmountOut;"},
  {file: "src/provider.ts", name: "pre-signing: a revert of the simulation is swallowed", from: "        if (e instanceof NordsternRevert) throw revertRefusal(e);\n        throw e;\n      }\n      if (out < header.minAmountOut) throw fail(\"simulation-output\", `the simulated swap paid ${out}, under its minimum ${header.minAmountOut}. Nothing was sent`", to: "        if (e instanceof NordsternRevert) return;\n        throw e;\n      }\n      if (out < header.minAmountOut) throw fail(\"simulation-output\", `the simulated swap paid ${out}, under its minimum ${header.minAmountOut}. Nothing was sent`"},
  {file: "src/provider.ts", name: "pre-signing: the router's minimum revert is not told apart from a missing input", from: "        if (e instanceof NordsternRevert && /insufficient output/i.test(revertString(e) ?? \"\")) throw revertRefusal(e);\n", to: ""},
  {file: "src/provider.ts", name: "execution quote: a revert of the simulation is swallowed", from: "      if (e instanceof NordsternRevert) throw revertRefusal(e);\n      throw e;\n    }\n    if (out !== null && out < header.minAmountOut)", to: "      if (!(e instanceof NordsternRevert)) throw e;\n    }\n    if (out !== null && out < header.minAmountOut)"},
  {file: "src/provider.ts", name: "a fee parameter is sent to the API", from: "recipient, slippage: nordsternSlippageParam(bps)});", to: "recipient, slippage: nordsternSlippageParam(bps), convenienceFee: \"0\"});"},
  {file: "src/provider.ts", name: "a Referer is sent when the app set none", from: "...(referer !== undefined ? {Referer: referer} : {})};", to: "Referer: referer ?? \"https://default.example\"};"},
  {file: "src/provider.ts", name: "the provider is on without `enabled: true`", from: "enabled: () => config.enabled === true,", to: "enabled: () => config.enabled !== false,"},
  {file: "src/provider.ts", name: "the shown output is the quote even when the simulation paid less", from: "destAmount: (out !== null && out < a.toAmount ? out : a.toAmount).toString(),", to: "destAmount: a.toAmount.toString(),"},
  {file: "src/provider.ts", name: "tracking: a successful receipt without the router's event reads completed", from: "return traded ? {state: \"completed\", destTxHash: ref.sourceTxHash} : {state: \"failed\"};", to: "return {state: \"completed\", destTxHash: ref.sourceTxHash};"},
  {file: "src/chain.ts", name: "the simulated block keeps the node's default time", from: "blockStateCalls: [{...(time !== null ? {blockOverrides: {time: hex(time + 1n)}} : {}), calls}]", to: "blockStateCalls: [{calls}]"},
  {file: "src/chain.ts", name: "a node's own error is read as the chain's revert", from: "if (isRevert(body.error)) throw new NordsternRevert(", to: "if (true) throw new NordsternRevert("},
  {file: "src/chain.ts", name: "the swap's return value is not read", from: "    const out = amountOutOf(result);\n    if (out === null) throw new NordsternRefusal(\"simulation-output\"", to: "    const out = amountOutOf(result) ?? 10n ** 40n;\n    if (out === null) throw new NordsternRefusal(\"simulation-output\""},
  {file: "src/chain.ts", name: "an EIP-7702 delegated account passes for a contract", from: "if (bytes === 0 || (typeof code === \"string\" && /^0xef0100/i.test(code))) throw", to: "if (bytes === 0) throw"},
  {file: "src/router.ts", name: "remote pins: the build is not held to the quoted transaction", from: "if (!sameText(tx.to, quoted.to) || !sameText(tx.data ?? \"\", quoted.data) || uint(tx.value || \"0\") !== uint(quoted.value ?? \"0\")) return noted(\"tx-mismatch\"", to: "if (false) return noted(\"tx-mismatch\""},
  {file: "src/router.ts", name: "remote pins: the router's code hash is not read on the device", from: "await Promise.all([chain.assertRouterCode(chainId), chain.assertExecutorCode(chainId, header.executor)]);\n        return null;", to: "await Promise.all([chain.assertExecutorCode(chainId, header.executor)]);\n        return null;"},
  {file: "src/router.ts", name: "remote pins: the executor's code is not read on the device", from: "await Promise.all([chain.assertRouterCode(chainId), chain.assertExecutorCode(chainId, header.executor)]);\n        return null;", to: "await Promise.all([chain.assertRouterCode(chainId)]);\n        return null;"},
  {file: "src/router.ts", name: "verifyQuote: the transaction is not checked against the request", from: "    checkNordsternTransaction({to: tx.to, data: tx.data, value}, {\n", to: "    void ({to: tx.to, data: tx.data, value}, {\n"},
  {file: "src/router.ts", name: "the minimum is rounded down instead of up", from: "return (toAmount * keep + 9_999n) / 10_000n;", to: "return (toAmount * keep) / 10_000n;"},
  {file: "src/activity.ts", name: "activity: any call to the router is a swap, whatever its selector", from: "if (!matchesCall(tx, [chain.router], [NORDSTERN_SWAP_SELECTOR])) return null;", to: "if (!matchesCall(tx, [chain.router])) return null;"},
  {file: "src/activity.ts", name: "activity: a call to any pinned router address on any chain is a swap", from: "if (!matchesCall(tx, [chain.router], [NORDSTERN_SWAP_SELECTOR])) return null;", to: "if (!matchesCall(tx, Object.values(NORDSTERN_CHAINS).map((c) => c.router), [NORDSTERN_SWAP_SELECTOR])) return null;", also: {from: "import {NORDSTERN_SWAP_SELECTOR, nordsternChain} from \"./pins.js\";", to: "import {NORDSTERN_CHAINS, NORDSTERN_SWAP_SELECTOR, nordsternChain} from \"./pins.js\";"}},
];

const originals = new Map([...FILES, "src/activity.ts"].map((f) => [f, readFileSync(`${root}${f}`, "utf8")]));
const restore = () => { for (const [f, text] of originals) writeFileSync(`${root}${f}`, text); };
process.on("SIGINT", () => { restore(); process.exit(130); });

/**
 * Runs the package's tests: how many tests failed. `broken`: nothing failed by an assertion but a test file did not
 * load or the run gave no report — the mutant itself is wrong, which proves nothing.
 */
function failedTests() {
  spawnSync("npx", ["vitest", "run", "--reporter=json", `--outputFile=${REPORT}`], {cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024});
  try {
    const report = JSON.parse(readFileSync(REPORT, "utf8"));
    rmSync(REPORT, {force: true});
    const failed = report.testResults.flatMap((t) => t.assertionResults.filter((a) => a.status === "failed").map(() => t.name.split("/tests/")[1]));
    return {failed: failed.length, files: [...new Set(failed)], broken: failed.length === 0 && (report.numFailedTestSuites > 0 || !report.success)};
  } catch {
    return {failed: 0, files: [], broken: true};
  }
}

const baseline = failedTests();
if (baseline.failed !== 0 || baseline.broken) { console.log(`the unmutated suite does not pass (${baseline.failed} failed): fix that first`); process.exit(1); }

const mutants = [];
for (const file of FILES) {
  const lines = originals.get(file).split("\n");
  lines.forEach((line, i) => {
    const m = CHECK.exec(line);
    if (!m) return;
    const end = line.indexOf(`) ${m[3]}("${m[4]}"`);
    mutants.push({file, name: `${m[4]}`, where: `${file}:${i + 1}`, apply: () => { const copy = [...lines]; copy[i] = `${m[1]}if (false) ${line.slice(end + 2)}`; return {[file]: copy.join("\n")}; }});
  });
}
for (const x of EXTRA) {
  const text = originals.get(x.file);
  if (text.split(x.from).length !== 2) { console.log(`EXTRA "${x.name}": its text occurs ${text.split(x.from).length - 1} times in ${x.file} (must be once)`); process.exit(1); }
  mutants.push({file: x.file, name: x.name, where: x.file, apply: () => { let t = text.replace(x.from, x.to); if (x.also) t = t.replace(x.also.from, x.also.to); return {[x.file]: t}; }});
}

let survived = 0, n = 0;
try {
  for (const mutant of mutants.filter((x) => !ONLY || ONLY.test(`${x.name} ${x.where}`))) {
    for (const [f, text] of Object.entries(mutant.apply())) writeFileSync(`${root}${f}`, text);
    const r = failedTests();
    restore();
    n++;
    if (r.failed === 0) survived++;
    console.log(`${r.broken ? "BROKEN  " : r.failed === 0 ? "SURVIVED" : "killed  "} ${mutant.name.padEnd(28)} ${mutant.where.padEnd(22)} ${r.broken ? "the mutated source did not load: the mutation is wrong" : r.failed === 0 ? "no test failed" : `${r.failed} test(s) failed in ${r.files.join(", ")}`}`);
  }
} finally {
  restore();
}
console.log(survived ? `\n${survived} of ${n} removed checks went unnoticed` : `\nall ${n} removed checks were noticed by a failing test`);
process.exit(survived ? 1 : 0);
