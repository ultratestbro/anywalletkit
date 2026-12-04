/**
 * Permit2 signature transfers as a swap's payment (`UnsignedTx.permit2Transfer`).
 *
 * A router that pulls the input through Permit2's `permitTransferFrom` (0x Settler) needs one
 * EIP-712 signature per swap: a `PermitTransferFrom` naming the token, the amount, the spender
 * (the router) and a one-time nonce. The signature travels inside the swap's own calldata, and
 * Permit2 takes the token from the `msg.sender` of the router call — so it is worth something only
 * in a transaction this account sends itself.
 *
 * What a backend or an API says the account should sign is never signed as given. This file reads
 * the payload strictly, holds every field to the swap, and returns a payload REBUILT from local
 * constants (domain, types) and the checked values; that rebuilt payload is what goes to
 * `signTypedData`.
 */
import {Swap2ValidationError, type Swap2RefusalReason} from "./errors.js";

/** Canonical Permit2 — the same address on every chain it is deployed to. */
export const PERMIT2_ADDRESS = "0x000000000022D473030F116dDEE9F6B43aC78BA3";

/** The longest a swap's Permit2 signature may stay valid from now. 0x signs about five minutes ahead. */
export const PERMIT2_MAX_DEADLINE_SECONDS = 3600;

/** The Permit2 `PermitTransferFrom` schema (no witness), field order as in the contract's type hash. */
export const PERMIT2_TRANSFER_TYPES = Object.freeze({
  PermitTransferFrom: Object.freeze([
    Object.freeze({name: "permitted", type: "TokenPermissions"}),
    Object.freeze({name: "spender", type: "address"}),
    Object.freeze({name: "nonce", type: "uint256"}),
    Object.freeze({name: "deadline", type: "uint256"}),
  ]),
  TokenPermissions: Object.freeze([
    Object.freeze({name: "token", type: "address"}),
    Object.freeze({name: "amount", type: "uint256"}),
  ]),
});
const DOMAIN_TYPE = [
  {name: "name", type: "string"},
  {name: "chainId", type: "uint256"},
  {name: "verifyingContract", type: "address"},
];

/** What the swap allows the signature to say. */
export interface Permit2TransferExpectation {
  /** EVM chain id of the source chain. */
  chainId: number;
  /** The source token (ERC-20). */
  token: string;
  /** Exactly the swap's input, base units. */
  amount: bigint;
  /** The contract the swap calls — the only address that may pull through this signature. */
  spender: string;
  /** Clock for the deadline check (tests); defaults to `Date.now()`. */
  nowMs?: number;
}

/** A checked `PermitTransferFrom`, rebuilt locally: `domain`, `types`, `primaryType` and `message` go to `signTypedData`. */
export interface Permit2Transfer {
  domain: {name: "Permit2"; chainId: number; verifyingContract: string};
  types: typeof PERMIT2_TRANSFER_TYPES;
  primaryType: "PermitTransferFrom";
  /** uint256 values as decimal strings. */
  message: {permitted: {token: string; amount: string}; spender: string; nonce: string; deadline: string};
  nonce: bigint;
  /** Unix seconds. */
  deadline: bigint;
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const UINT256_MAX = (1n << 256n) - 1n;

function uint(v: unknown): bigint | null {
  if (typeof v === "string" && /^(?:0x[0-9a-fA-F]{1,64}|[0-9]{1,78})$/.test(v)) {
    const n = BigInt(v);
    return n <= UINT256_MAX ? n : null;
  }
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  return null;
}
const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const onlyKeys = (o: Record<string, unknown>, keys: readonly string[]) => {
  const have = Object.keys(o);
  return have.length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(o, k));
};
const sameFields = (got: unknown, want: readonly {name: string; type: string}[]) =>
  Array.isArray(got) && got.length === want.length && got.every((f: unknown, i) => plain(f) && onlyKeys(f, ["name", "type"]) && f.name === want[i]!.name && f.type === want[i]!.type);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Read a JSON EIP-712 `PermitTransferFrom` and hold it to the swap; throws {@link Swap2ValidationError} for anything
 * else. Accepted: exactly the Permit2 schema (no witness, no extra types or fields), the Permit2 domain on
 * `expected.chainId` with the canonical contract, the expected token, EXACTLY the expected amount, the expected
 * spender, a uint256 nonce, and a deadline in the future but no further than {@link PERMIT2_MAX_DEADLINE_SECONDS}.
 */
export function readPermit2Transfer(json: string, expected: Permit2TransferExpectation): Permit2Transfer {
  // Each refusal carries a reason (CS-13): the payload names another contract or domain → vault_mismatch, another
  // token or amount → price_check_failed, a passed deadline → quote_expired, any other shape → policy_refused. A
  // request that names no chain, token, spender or amount is the caller's own error and stays unclassified.
  const fail = (why: string, reason?: Swap2RefusalReason) => new Swap2ValidationError(`swap2: Permit2 transfer refused — ${why}`, reason ? {reason} : undefined);
  if (typeof json !== "string" || json.length > 20_000) throw fail("the typed data is not a JSON string of a sane size", "policy_refused");
  if (!Number.isSafeInteger(expected.chainId) || expected.chainId <= 0) throw fail("the source chain has no EVM chain id");
  if (!ADDRESS.test(expected.token) || !ADDRESS.test(expected.spender)) throw fail("the swap names no token or no spender");
  if (expected.amount <= 0n || expected.amount > UINT256_MAX) throw fail("the swap amount is not a positive uint256");
  if (same(expected.spender, PERMIT2_ADDRESS) || same(expected.spender, expected.token) || /^0x0{40}$/.test(expected.spender)) {
    throw fail("the spender is Permit2, the token itself or the zero address", "vault_mismatch");
  }
  let parsed: unknown;
  try { parsed = JSON.parse(json); } catch { throw fail("the typed data is not JSON", "policy_refused"); }
  if (!plain(parsed) || !onlyKeys(parsed, ["domain", "types", "primaryType", "message"])) throw fail("the typed data is not {domain, types, primaryType, message}", "policy_refused");
  if (parsed.primaryType !== "PermitTransferFrom") throw fail(`primaryType ${String(parsed.primaryType).slice(0, 40)} is not PermitTransferFrom`, "policy_refused");

  const types = parsed.types;
  if (!plain(types)) throw fail("it carries no types", "policy_refused");
  for (const name of Object.keys(types)) {
    if (name !== "EIP712Domain" && name !== "PermitTransferFrom" && name !== "TokenPermissions") throw fail(`unexpected type ${name.slice(0, 40)} (witness transfers are not signed)`, "policy_refused");
  }
  if (!sameFields(types.PermitTransferFrom, PERMIT2_TRANSFER_TYPES.PermitTransferFrom) || !sameFields(types.TokenPermissions, PERMIT2_TRANSFER_TYPES.TokenPermissions)) {
    throw fail("the types are not Permit2's PermitTransferFrom / TokenPermissions", "policy_refused");
  }
  if (types.EIP712Domain !== undefined && !sameFields(types.EIP712Domain, DOMAIN_TYPE)) throw fail("the EIP712Domain type is not Permit2's", "policy_refused");

  const domain = parsed.domain;
  if (!plain(domain) || !onlyKeys(domain, ["name", "chainId", "verifyingContract"])) throw fail("the domain is not {name, chainId, verifyingContract}", "vault_mismatch");
  if (domain.name !== "Permit2") throw fail("the domain name is not Permit2", "vault_mismatch");
  if (uint(domain.chainId) !== BigInt(expected.chainId)) throw fail(`the domain chainId is not the source chain ${expected.chainId}`, "vault_mismatch");
  if (typeof domain.verifyingContract !== "string" || !same(domain.verifyingContract, PERMIT2_ADDRESS)) throw fail("the verifying contract is not Permit2", "vault_mismatch");

  const message = parsed.message;
  if (!plain(message) || !onlyKeys(message, ["permitted", "spender", "nonce", "deadline"])) throw fail("the message is not {permitted, spender, nonce, deadline}", "policy_refused");
  const permitted = message.permitted;
  if (!plain(permitted) || !onlyKeys(permitted, ["token", "amount"])) throw fail("the message permits something other than {token, amount}", "policy_refused");
  if (typeof permitted.token !== "string" || !ADDRESS.test(permitted.token) || !same(permitted.token, expected.token)) throw fail("the permitted token is not the source token", "price_check_failed");
  const amount = uint(permitted.amount);
  if (amount === null || amount !== expected.amount) throw fail(`the permitted amount is not the swap's ${expected.amount}`, "price_check_failed");
  if (typeof message.spender !== "string" || !ADDRESS.test(message.spender) || !same(message.spender, expected.spender)) throw fail("the spender is not the contract the swap calls", "vault_mismatch");
  const nonce = uint(message.nonce);
  if (nonce === null) throw fail("the nonce is not a uint256", "policy_refused");
  const deadline = uint(message.deadline);
  const now = BigInt(Math.floor((expected.nowMs ?? Date.now()) / 1000));
  if (deadline === null || deadline <= now) throw fail("the deadline has passed or is not a uint256", deadline === null ? "policy_refused" : "quote_expired");
  if (deadline > now + BigInt(PERMIT2_MAX_DEADLINE_SECONDS)) throw fail(`the deadline is more than ${PERMIT2_MAX_DEADLINE_SECONDS} s away`, "policy_refused");

  // The provider's address strings are not passed on: a mixed-case address with a wrong checksum would pass the
  // case-insensitive checks above and then make the signer throw (after the approval). Lowercase means the same.
  return {
    domain: {name: "Permit2", chainId: expected.chainId, verifyingContract: PERMIT2_ADDRESS},
    types: PERMIT2_TRANSFER_TYPES,
    primaryType: "PermitTransferFrom",
    message: {
      permitted: {token: permitted.token.toLowerCase(), amount: amount.toString()},
      spender: message.spender.toLowerCase(),
      nonce: nonce.toString(),
      deadline: deadline.toString(),
    },
    nonce,
    deadline,
  };
}

/**
 * A Permit2 witness order (UniswapX), `UnsignedTx.typedData` with primary type `PermitWitnessTransferFrom`: one
 * signature both lets the order's reactor pull the input through Permit2 and commits to the order (the witness).
 * Permit2 checks the signature against the permit and the witness HASH only, so the spender can redeem it without
 * executing any order: the spender must be a contract the provider pins (`permit2OrderSpenders`), never one a build
 * names, and the order itself is the provider's to check (`verifyPermit2Order`). The engine signs one only for a
 * provider that has both.
 */
export const PERMIT2_WITNESS_PRIMARY_TYPE = "PermitWitnessTransferFrom";
/** UniswapX `OrderInfo`, the first field of every order type (OrderInfoLib's `ORDER_INFO_TYPE`). */
const PERMIT2_ORDER_INFO_TYPE = Object.freeze([
  Object.freeze({name: "reactor", type: "address"}),
  Object.freeze({name: "swapper", type: "address"}),
  Object.freeze({name: "nonce", type: "uint256"}),
  Object.freeze({name: "deadline", type: "uint256"}),
  Object.freeze({name: "additionalValidationContract", type: "address"}),
  Object.freeze({name: "additionalValidationData", type: "bytes"}),
]);
const RESERVED_TYPES = ["EIP712Domain", PERMIT2_WITNESS_PRIMARY_TYPE, "TokenPermissions", "OrderInfo"];

export interface Permit2WitnessOrderExpectation extends Permit2TransferExpectation {
  /** The signing account: the order's swapper, and never the spender. */
  self: string;
}

type TypeFields = readonly {name: string; type: string}[];

/** A checked witness order: the payload to sign, every value in canonical form (addresses lowercase, uints decimal). */
export interface Permit2WitnessOrder {
  domain: {name: "Permit2"; chainId: number; verifyingContract: string};
  /** Without `EIP712Domain`. */
  types: Record<string, TypeFields>;
  primaryType: "PermitWitnessTransferFrom";
  message: {permitted: {token: string; amount: string}; spender: string; nonce: string; deadline: string; witness: Record<string, unknown>};
  /** The witness struct's type name (the order type, e.g. `V3DutchOrder`). */
  witnessType: string;
  nonce: bigint;
  deadline: bigint;
}

/** A provider's `verifyPermit2Order` answer: the witness rebuilt from the provider's own types and the values it checked. */
export interface Permit2OrderWitness {
  /** The witness struct's type name. */
  type: string;
  /** The witness struct and every struct it uses (not Permit2's own types). */
  types: Record<string, TypeFields>;
  witness: Record<string, unknown>;
}

/** Whether `json` is a typed payload whose primary type is Permit2's witness transfer (cheap; the check is below). */
export function isPermit2WitnessOrder(json: string): boolean {
  try {
    const p = JSON.parse(json) as {primaryType?: unknown};
    return !!p && typeof p === "object" && p.primaryType === PERMIT2_WITNESS_PRIMARY_TYPE;
  } catch {
    return false;
  }
}

/** Every struct type `root` uses, transitively (array suffixes dropped). */
function reachableTypes(types: Record<string, unknown>, root: string): Set<string> {
  const seen = new Set<string>();
  const visit = (name: string) => {
    if (seen.has(name) || !Object.prototype.hasOwnProperty.call(types, name)) return;
    seen.add(name);
    for (const f of types[name] as {type: string}[]) visit(f.type.replace(/(\[\d*\])+$/, ""));
  };
  visit(root);
  return seen;
}

/**
 * `value` as EIP-712 encodes `type`, in canonical form, or a throw: exactly the declared fields of a struct (none
 * missing, none extra, recursively), addresses lowercased, uints and ints as decimal strings in range, bytes as
 * lowercase hex of the declared size, booleans and strings as such. Nothing the signature does not cover reaches the
 * review sheet, and no value makes the signer throw after the approval.
 */
function canonicalValue(types: Record<string, TypeFields>, type: string, value: unknown, fail: (why: string) => Error, depth = 0): unknown {
  if (depth > 8) throw fail("the order nests too deep");
  const array = /^(.*)\[(\d*)\]$/.exec(type);
  if (array) {
    if (!Array.isArray(value) || value.length > 64 || (array[2] !== "" && value.length !== Number(array[2]))) throw fail(`a ${type} value is not an array of its declared length`);
    return value.map((v) => canonicalValue(types, array[1]!, v, fail, depth + 1));
  }
  if (Object.prototype.hasOwnProperty.call(types, type)) {
    const fields = types[type]!;
    if (!plain(value) || !onlyKeys(value, fields.map((f) => f.name))) throw fail(`a ${type} value does not carry exactly its declared fields`);
    return Object.fromEntries(fields.map((f) => [f.name, canonicalValue(types, f.type, value[f.name], fail, depth + 1)]));
  }
  if (type === "address") {
    if (typeof value !== "string" || !ADDRESS.test(value)) throw fail("an address is malformed");
    return value.toLowerCase();
  }
  const int = /^(u?)int(\d{1,3})$/.exec(type);
  if (int) {
    const bits = Number(int[2]);
    if (bits < 8 || bits > 256 || bits % 8 !== 0) throw fail(`type ${type} is not an EIP-712 integer`);
    const text = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
    if (typeof text !== "string" || !/^-?(?:0|[1-9][0-9]{0,77})$/.test(text)) throw fail(`a ${type} value is not a decimal integer`);
    const n = BigInt(text);
    const ok = int[1] ? n >= 0n && n < 1n << BigInt(bits) : n >= -(1n << BigInt(bits - 1)) && n < 1n << BigInt(bits - 1);
    if (!ok) throw fail(`a ${type} value is out of range`);
    return n.toString();
  }
  const bytes = /^bytes(\d{0,2})$/.exec(type);
  if (bytes) {
    const size = bytes[1] ? Number(bytes[1]) : null;
    if (size !== null && (size < 1 || size > 32)) throw fail(`type ${type} is not an EIP-712 bytes type`);
    if (typeof value !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(value) || (size !== null && value.length !== 2 + size * 2)) throw fail(`a ${type} value is not hex bytes of its size`);
    return value.toLowerCase();
  }
  if (type === "bool") {
    if (typeof value !== "boolean") throw fail("a bool value is not a boolean");
    return value;
  }
  if (type === "string") {
    if (typeof value !== "string" || value.length > 1_000) throw fail("a string value is malformed");
    return value;
  }
  throw fail(`type ${type} is not defined`);
}

/** EIP-712's atomic and dynamic type names: never a struct's name. */
const ATOMIC_TYPE = /^(?:address|bool|string|bytes\d*|u?int\d*)$/;

/**
 * Read a JSON EIP-712 `PermitWitnessTransferFrom` and hold its money side to the swap; throws
 * {@link Swap2ValidationError} for anything else. Accepted: the Permit2 domain on `expected.chainId`; Permit2's own
 * `PermitWitnessTransferFrom` and `TokenPermissions` types and the witness struct types the payload uses (no other
 * type, none named as Permit2's or `OrderInfo`); every value with exactly its declared fields, in canonical form;
 * EXACTLY the expected token and amount; `expected.spender` (a reactor the provider pins: the caller checks the list)
 * as spender, never the account itself; a deadline in the future but no further than
 * {@link PERMIT2_MAX_DEADLINE_SECONDS}; and a witness whose first field is a UniswapX `OrderInfo` naming the same
 * reactor, this account as swapper, and the permit's own nonce and deadline. What the order pays and to whom are the
 * provider's to check (`verifyPermit2Order`).
 */
export function readPermit2WitnessOrder(json: string, expected: Permit2WitnessOrderExpectation): Permit2WitnessOrder {
  const fail = (why: string, reason?: Swap2RefusalReason) => new Swap2ValidationError(`swap2: Permit2 witness order refused — ${why}`, reason ? {reason} : undefined);
  if (typeof json !== "string" || json.length > 50_000) throw fail("the typed data is not a JSON string of a sane size", "policy_refused");
  if (!Number.isSafeInteger(expected.chainId) || expected.chainId <= 0) throw fail("the source chain has no EVM chain id");
  if (!ADDRESS.test(expected.token) || !ADDRESS.test(expected.spender) || !ADDRESS.test(expected.self)) throw fail("the swap names no token, spender or account");
  if (expected.amount <= 0n || expected.amount > UINT256_MAX) throw fail("the swap amount is not a positive uint256");
  if (same(expected.spender, PERMIT2_ADDRESS) || same(expected.spender, expected.token) || same(expected.spender, expected.self) || /^0x0{40}$/.test(expected.spender)) {
    throw fail("the spender is Permit2, the token, this account or the zero address", "vault_mismatch");
  }
  let parsed: unknown;
  try { parsed = JSON.parse(json); } catch { throw fail("the typed data is not JSON", "policy_refused"); }
  if (!plain(parsed) || !onlyKeys(parsed, ["domain", "types", "primaryType", "message"])) throw fail("the typed data is not {domain, types, primaryType, message}", "policy_refused");
  if (parsed.primaryType !== PERMIT2_WITNESS_PRIMARY_TYPE) throw fail(`primaryType ${String(parsed.primaryType).slice(0, 40)} is not ${PERMIT2_WITNESS_PRIMARY_TYPE}`, "policy_refused");

  const declared = parsed.types;
  if (!plain(declared)) throw fail("it carries no types", "policy_refused");
  if (declared.EIP712Domain !== undefined && !sameFields(declared.EIP712Domain, DOMAIN_TYPE)) throw fail("the EIP712Domain type is not Permit2's", "policy_refused");
  if (Object.keys(declared).length > 16) throw fail("it declares too many types", "policy_refused");
  for (const [name, fields] of Object.entries(declared)) {
    if (!/^[A-Za-z][A-Za-z0-9]{0,63}$/.test(name) || !Array.isArray(fields) || fields.length > 32) throw fail("a type is malformed", "policy_refused");
    // A struct under an atomic type's name would change how every field of that type is read.
    if (ATOMIC_TYPE.test(name)) throw fail(`a struct is named ${name}, an atomic type`, "policy_refused");
    for (const f of fields) {
      if (!plain(f) || !onlyKeys(f, ["name", "type"]) || typeof f.name !== "string" || typeof f.type !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(f.name) || !/^[A-Za-z][A-Za-z0-9]{0,63}(\[\d*\])*$/.test(f.type)) {
        throw fail(`a field of ${name} is malformed`, "policy_refused");
      }
    }
    if (new Set((fields as {name: string}[]).map((f) => f.name)).size !== fields.length) throw fail(`${name} declares a field twice`, "policy_refused");
  }
  const types = Object.fromEntries(Object.entries(declared).filter(([n]) => n !== "EIP712Domain")) as Record<string, TypeFields>;
  const permitFields = types[PERMIT2_WITNESS_PRIMARY_TYPE];
  const witnessType = Array.isArray(permitFields) && permitFields.length === 5 ? permitFields[4]!.type : "";
  const expectedPermit = [...PERMIT2_TRANSFER_TYPES.PermitTransferFrom, {name: "witness", type: witnessType}];
  if (!witnessType || !sameFields(permitFields, expectedPermit)) throw fail("the types are not Permit2's PermitWitnessTransferFrom (permitted, spender, nonce, deadline, witness)", "policy_refused");
  if (!sameFields(types.TokenPermissions, PERMIT2_TRANSFER_TYPES.TokenPermissions)) throw fail("the TokenPermissions type is not Permit2's", "policy_refused");
  if (RESERVED_TYPES.includes(witnessType) || !Array.isArray(types[witnessType])) throw fail("the witness is not an order struct defined in the payload", "policy_refused");
  const witnessFields = types[witnessType]!;
  if (witnessFields[0]?.name !== "info" || witnessFields[0]?.type !== "OrderInfo" || !sameFields(types.OrderInfo, PERMIT2_ORDER_INFO_TYPE)) throw fail("the witness does not start with a UniswapX OrderInfo", "policy_refused");
  const used = reachableTypes(types, PERMIT2_WITNESS_PRIMARY_TYPE);
  for (const name of Object.keys(types)) if (!used.has(name)) throw fail(`type ${name} is not used by the order`, "policy_refused");

  const domain = parsed.domain;
  if (!plain(domain) || !onlyKeys(domain, ["name", "chainId", "verifyingContract"])) throw fail("the domain is not {name, chainId, verifyingContract}", "vault_mismatch");
  if (domain.name !== "Permit2") throw fail("the domain name is not Permit2", "vault_mismatch");
  if (uint(domain.chainId) !== BigInt(expected.chainId)) throw fail(`the domain chainId is not the source chain ${expected.chainId}`, "vault_mismatch");
  if (typeof domain.verifyingContract !== "string" || !same(domain.verifyingContract, PERMIT2_ADDRESS)) throw fail("the verifying contract is not Permit2", "vault_mismatch");

  if (!plain(parsed.message) || !onlyKeys(parsed.message, ["permitted", "spender", "nonce", "deadline", "witness"])) throw fail("the message is not {permitted, spender, nonce, deadline, witness}", "policy_refused");
  if (!plain(parsed.message.permitted) || !onlyKeys(parsed.message.permitted, ["token", "amount"])) throw fail("the message permits something other than {token, amount}", "policy_refused");
  const message = canonicalValue(types, PERMIT2_WITNESS_PRIMARY_TYPE, parsed.message, (why) => fail(why, "policy_refused")) as Permit2WitnessOrder["message"];
  if (!same(message.permitted.token, expected.token)) throw fail("the permitted token is not the source token", "price_check_failed");
  if (BigInt(message.permitted.amount) !== expected.amount) throw fail(`the permitted amount is not the swap's ${expected.amount}`, "price_check_failed");
  if (!same(message.spender, expected.spender)) throw fail("the spender is not the reactor the swap names", "vault_mismatch");
  const nonce = BigInt(message.nonce);
  const deadline = BigInt(message.deadline);
  const now = BigInt(Math.floor((expected.nowMs ?? Date.now()) / 1000));
  if (deadline <= now) throw fail("the deadline has passed", "quote_expired");
  if (deadline > now + BigInt(PERMIT2_MAX_DEADLINE_SECONDS)) throw fail(`the deadline is more than ${PERMIT2_MAX_DEADLINE_SECONDS} s away`, "policy_refused");

  const info = message.witness.info as Record<string, string>;
  if (!same(info.reactor!, expected.spender)) throw fail("the order names another reactor than the spender", "vault_mismatch");
  if (!same(info.swapper!, expected.self)) throw fail("the swapper is not this account", "policy_refused");
  if (info.nonce !== message.nonce || info.deadline !== message.deadline) throw fail("the order's nonce or deadline is not the permit's", "policy_refused");

  return {
    domain: {name: "Permit2", chainId: expected.chainId, verifyingContract: PERMIT2_ADDRESS},
    types,
    primaryType: PERMIT2_WITNESS_PRIMARY_TYPE,
    message,
    witnessType,
    nonce,
    deadline,
  };
}

/**
 * The payload of a checked order with the witness a provider rebuilt (`verifyPermit2Order`): Permit2's own domain and
 * types, the checked permit, and the provider's witness types and values. Read it back with
 * {@link readPermit2WitnessOrder} before signing it.
 */
export function permit2WitnessOrderJson(order: Pick<Permit2WitnessOrder, "domain" | "message">, rebuilt: Permit2OrderWitness): string {
  const {permitted, spender, nonce, deadline} = order.message;
  return JSON.stringify({
    domain: order.domain,
    types: {
      [PERMIT2_WITNESS_PRIMARY_TYPE]: [...PERMIT2_TRANSFER_TYPES.PermitTransferFrom, {name: "witness", type: rebuilt.type}],
      TokenPermissions: PERMIT2_TRANSFER_TYPES.TokenPermissions,
      ...rebuilt.types,
    },
    primaryType: PERMIT2_WITNESS_PRIMARY_TYPE,
    message: {permitted, spender, nonce, deadline, witness: rebuilt.witness},
  });
}

/** Whether two checked orders sign the same thing: the same types (in any order of declaration) and the same values. */
export function samePermit2WitnessOrder(a: Permit2WitnessOrder, b: Permit2WitnessOrder): boolean {
  const names = Object.keys(a.types);
  return names.length === Object.keys(b.types).length && names.every((n) => sameFields(b.types[n], a.types[n]!))
    && a.witnessType === b.witnessType && JSON.stringify(a.message) === JSON.stringify(b.message);
}

/** Permit2 `invalidateUnorderedNonces(uint256 wordPos, uint256 mask)`: the call that cancels an order by its nonce. */
export function permit2InvalidateNonceData(nonce: bigint): string {
  if (nonce < 0n || nonce > UINT256_MAX) throw new Swap2ValidationError("swap2: a Permit2 nonce is a uint256");
  const word = (nonce >> 8n).toString(16).padStart(64, "0");
  const mask = (1n << (nonce & 0xffn)).toString(16).padStart(64, "0");
  return `0x3ff9dcb1${word}${mask}`;
}

/** The canonical JSON of a checked transfer (EIP712Domain type included, as wallets expect on the wire). */
export function permit2TransferJson(t: Pick<Permit2Transfer, "domain" | "message">): string {
  return JSON.stringify({
    domain: {name: t.domain.name, chainId: t.domain.chainId, verifyingContract: t.domain.verifyingContract},
    types: {EIP712Domain: DOMAIN_TYPE, PermitTransferFrom: PERMIT2_TRANSFER_TYPES.PermitTransferFrom, TokenPermissions: PERMIT2_TRANSFER_TYPES.TokenPermissions},
    primaryType: "PermitTransferFrom",
    message: {
      permitted: {token: t.message.permitted.token, amount: t.message.permitted.amount},
      spender: t.message.spender,
      nonce: t.message.nonce,
      deadline: t.message.deadline,
    },
  });
}

/**
 * `calldata ++ uint256(signature length) ++ signature` — where a 0x Settler quote expects the Permit2 signature
 * (its first action's `sig` offset points at the end of the calldata the API returned). A signature is 64–65 bytes
 * for an EOA; a contract account's may be longer, up to 2048 bytes here.
 */
export function appendPermit2Signature(data: string, signature: string): string {
  if (!/^0x(?:[0-9a-fA-F]{2}){4,}$/.test(data)) throw new Swap2ValidationError("swap2: Permit2 transfer refused — the calldata is not hex bytes", {reason: "policy_refused"});
  if (typeof signature !== "string" || !/^0x(?:[0-9a-fA-F]{2}){64,2048}$/.test(signature)) {
    throw new Swap2ValidationError("swap2: Permit2 transfer refused — the account returned no usable signature");
  }
  const length = ((signature.length - 2) / 2).toString(16).padStart(64, "0");
  return `${data}${length}${signature.slice(2)}`;
}
