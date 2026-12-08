// Shared by verify-twins.mjs and verify-builds.mjs: read-only helpers for proving what a contract's runtime code is.
// Nothing here signs or sends; the only network calls are eth_chainId / eth_getCode and Sourcify's public API.
import {createHash} from "node:crypto";
import {encodeAbiParameters, getAddress, keccak256, padHex, stringToHex, toHex} from "viem";

/** Two public operators per chain. `RPC_<chainId>=url[,url]` replaces a chain's list. */
const PUBLIC_RPCS = {
  130: ["https://mainnet.unichain.org", "https://unichain-rpc.publicnode.com"],
  143: ["https://rpc.monad.xyz", "https://monad.drpc.org"],
  146: ["https://rpc.soniclabs.com", "https://sonic-rpc.publicnode.com"],
  999: ["https://rpc.hyperliquid.xyz/evm", "https://hyperliquid.drpc.org"],
  5042: ["https://rpc.mainnet.arc.io", "https://arc-rpc.publicnode.com"],
  43114: ["https://avalanche-c-chain-rpc.publicnode.com", "https://api.avax.network/ext/bc/C/rpc"],
};
const rpcsOf = (chainId) => process.env[`RPC_${chainId}`]?.split(",").map((s) => s.trim()).filter(Boolean) ?? PUBLIC_RPCS[chainId] ?? [];

async function rpc(url, method, params) {
  const res = await fetch(url, {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({jsonrpc: "2.0", id: 1, method, params}), signal: AbortSignal.timeout(30_000)});
  const body = await res.json();
  if (body.error) throw new Error(String(body.error.message).slice(0, 120));
  return body.result;
}

/**
 * The runtime code at `address`, read from every operator of the chain: each must be on the chain and all must answer
 * the same bytes. Returns the code and the operators' host names.
 */
export async function onchainCode(chainId, address) {
  const urls = rpcsOf(chainId);
  if (!urls.length) throw new Error(`no RPC for chain ${chainId}: set RPC_${chainId}`);
  let code;
  for (const url of urls) {
    const host = new URL(url).host;
    if (parseInt(await rpc(url, "eth_chainId", []), 16) !== chainId) throw new Error(`${host} is not chain ${chainId}`);
    const got = Buffer.from((await rpc(url, "eth_getCode", [address, "latest"])).slice(2), "hex");
    if (!got.length) throw new Error(`${host}: no code at ${address} on chain ${chainId}`);
    if (code && !code.equals(got)) throw new Error(`the operators of chain ${chainId} disagree on the code at ${address}`);
    code = got;
  }
  return {code, operators: urls.map((u) => new URL(u).host)};
}

/**
 * A Sourcify record whose runtime code is an exact match: Sourcify compiled the verified source and got the code on the
 * chain byte for byte, metadata hash included. Returns that code, where its immutables sit, and the record's metadata,
 * sources and settings; throws for a missing record or a weaker match.
 */
export async function sourcifyExact(chainId, address) {
  const res = await fetch(`https://sourcify.dev/server/v2/contract/${chainId}/${address}?fields=all`, {signal: AbortSignal.timeout(90_000)});
  if (res.status !== 200) throw new Error(`Sourcify has no record of ${address} on chain ${chainId} (HTTP ${res.status})`);
  const r = await res.json();
  if (r.match !== "exact_match" || r.runtimeMatch !== "exact_match") throw new Error(`Sourcify's record of ${address} on chain ${chainId} is "${r.runtimeMatch}", not an exact match`);
  return {
    chainId, address,
    code: Buffer.from(r.runtimeBytecode.onchainBytecode.slice(2), "hex"),
    refs: r.runtimeBytecode.immutableReferences ?? {},
    metadata: r.metadata, sources: r.sources, compilation: r.compilation,
    label: `Sourcify exact_match · ${r.compilation.fullyQualifiedName} · solc ${r.compilation.compilerVersion}`,
  };
}

// --- immutables ---------------------------------------------------------------------------------------------------

const word = (hex) => padHex(hex, {size: 32}).toLowerCase();
/** OpenZeppelin ShortString: the bytes left-aligned, the length in the last byte. */
const shortString = (text) => {
  const bytes = stringToHex(text).slice(2);
  return `0x${bytes.padEnd(62, "0")}${(bytes.length / 2).toString(16).padStart(2, "0")}`;
};
/** The seven words OpenZeppelin's EIP712 keeps as immutables, for a contract at `address` on `chainId`. */
function eip712Words(name, version, chainId, address) {
  const nameHash = keccak256(stringToHex(name)), versionHash = keccak256(stringToHex(version));
  const typeHash = keccak256(stringToHex("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"));
  const separator = keccak256(encodeAbiParameters([{type: "bytes32"}, {type: "bytes32"}, {type: "bytes32"}, {type: "uint256"}, {type: "address"}], [typeHash, nameHash, versionHash, BigInt(chainId), address]));
  return [
    ["cached EIP-712 domain separator", separator.toLowerCase()],
    [`chain id ${chainId}`, word(toHex(chainId))],
    ["the contract's own address", word(address)],
    [`hash of the name "${name}"`, nameHash.toLowerCase()],
    [`hash of the version "${version}"`, versionHash.toLowerCase()],
    ["the name as a short string", shortString(name)],
    ["the version as a short string", shortString(version)],
  ];
}
/** role → expected word, in a fixed role order, for each kind of contract. The i-th role is the same role on every chain. */
export const routerWords = (chainId, address, wrappedNative) => [...eip712Words("1inch Aggregation Router", "6", chainId, address), [`the wrapped native coin ${getAddress(wrappedNative)}`, word(wrappedNative)]];
export const settlementWords = (router, wrappedNative, accessToken) => [
  [`the Limit Order Protocol (the pinned router) ${getAddress(router)}`, word(router)],
  [`the wrapped native coin ${getAddress(wrappedNative)}`, word(wrappedNative)],
  [`the access token ${getAddress(accessToken)}`, word(accessToken)],
];
export const accessTokenWords = (chainId, address) => eip712Words("Resolver Access Token", "1", chainId, address);

/** The word at every occurrence of each immutable; a problem when two occurrences of one differ. */
function immutablesAt(code, refs, problems) {
  const found = new Map();
  for (const [id, places] of Object.entries(refs)) {
    const words = places.map(({start, length}) => `0x${code.subarray(start, start + length).toString("hex")}`);
    if (new Set(words).size !== 1) problems.push(`immutable ${id} holds different words at its ${places.length} occurrences`);
    found.set(id, words[0]);
  }
  return found;
}

/**
 * Checks the immutables of `code` (laid out as `refs`) role by role. The role of an immutable id is read from a
 * reference contract of the same source (`reference`: its code, its layout and the words it must hold), so a word
 * sitting in another immutable's place is caught, not only a missing or unexpected word. `expected[i]` is the word
 * role `i` must hold in `code`.
 */
export function checkImmutables(code, refs, reference, expected, problems) {
  const lines = [];
  const before = problems.length;
  const refFound = immutablesAt(reference.code, reference.refs, problems);
  const roleOf = new Map();
  for (const [id, value] of refFound) {
    const role = reference.words.findIndex(([, w]) => w === value);
    if (role < 0) problems.push(`the reference holds an unexpected word in immutable ${id}`);
    else if ([...roleOf.values()].includes(role)) problems.push(`two immutables of the reference hold ${reference.words[role][0]}`);
    else roleOf.set(id, role);
  }
  if (roleOf.size !== reference.words.length) problems.push("the reference does not hold every expected immutable");
  const found = immutablesAt(code, refs, problems);
  if (found.size !== refFound.size || [...found.keys()].some((id) => !refFound.has(id))) problems.push("the immutables are not the reference's");
  for (const [id, value] of found) {
    const role = roleOf.get(id);
    if (role === undefined) continue;
    const [what, want] = expected[role];
    const ok = value === want;
    if (!ok) problems.push(`immutable ${id} holds ${value}, not ${what}`);
    lines.push(`  ${id}${refs[id].length > 1 ? ` ×${refs[id].length}` : ""}: ${ok ? what : `✗ ${value}`}`);
  }
  return {lines, ok: problems.length === before};
}

// --- code and metadata --------------------------------------------------------------------------------------------

/**
 * The CBOR metadata solc appends: `a2 64 "ipfs" 58 22 12 20 <32-byte hash> 64 "solc" 43 <version> 00 33`. Returns where
 * it starts, where the hash sits, the hash and the compiler version; throws on any other shape.
 */
export function metadataOf(code) {
  const length = code.readUInt16BE(code.length - 2) + 2;
  const start = code.length - length;
  const m = /^a2646970667358221220([0-9a-f]{64})64736f6c6343([0-9a-f]{6})0033$/.exec(code.subarray(start).toString("hex"));
  if (!m) throw new Error("the code does not end with solc's ipfs + solc metadata");
  const v = Buffer.from(m[2], "hex");
  return {start, hashStart: start + 10, hash: m[1], solc: `${v[0]}.${v[1]}.${v[2]}`};
}

/** Byte ranges of the immutables, as a set of offsets. */
export function immutableOffsets(refs) {
  const set = new Set();
  for (const places of Object.values(refs)) for (const {start, length} of places) for (let i = start; i < start + length; i++) set.add(i);
  return set;
}

/** Whether `a` and `b` are the same bytes outside `masked` offsets and, when `exceptHashAt` is given, outside those 32 bytes. */
export function sameCode(a, b, masked, exceptHashAt) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (masked.has(i) || (exceptHashAt !== undefined && i >= exceptHashAt && i < exceptHashAt + 32)) continue;
    if (a[i] !== b[i]) return false;
  }
  return true;
}

const varint = (n) => {
  const out = [];
  let v = BigInt(n);
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    out.push(b);
  } while (v > 0n);
  return Buffer.from(out);
};
const field = (tag, bytes) => Buffer.concat([Buffer.from([tag]), varint(bytes.length), bytes]);
const sortKeys = (v) => (Array.isArray(v) ? v.map(sortKeys) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v);

/**
 * The hash solc puts in the code for a metadata object: the IPFS (CIDv0, sha2-256) hash of the metadata JSON as solc
 * prints it — keys sorted, no white space, non-ASCII characters as \u escapes. Only a single-chunk file (under 256 KiB,
 * as every metadata here) is supported.
 */
export function metadataHash(metadata) {
  const json = JSON.stringify(sortKeys(metadata)).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  const data = Buffer.from(json, "utf8");
  if (data.length > 262_144) throw new Error("metadata over one IPFS chunk");
  const unixfs = Buffer.concat([Buffer.from([0x08, 0x02]), field(0x12, data), Buffer.from([0x18]), varint(data.length)]);
  return createHash("sha256").update(field(0x0a, unixfs)).digest("hex");
}
