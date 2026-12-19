/**
 * A Solana wire transaction read just far enough for the engine to judge a claim on its own, without a Solana
 * dependency: who must sign, who pays, which programs run with which data. Legacy and version 0 messages; accounts
 * a version 0 message loads from lookup tables stay unresolved (`null`) — a program id can never be one of them (the
 * runtime refuses a program loaded from a table, and so does this reader).
 */

export interface SolanaWireInstruction {
  /** The program (base58): always a static key. */
  program: string;
  /** The instruction's accounts: base58 for a static key, null for one loaded from a lookup table. */
  accounts: (string | null)[];
  data: Uint8Array;
}

export interface SolanaWireTx {
  version: "legacy" | 0;
  /** Signatures in signer order, 64 bytes each (all zero when not signed yet). */
  signatures: Uint8Array[];
  /** `numRequiredSignatures`: the first this many static keys sign; the first of them pays the fee. */
  requiredSignatures: number;
  staticKeys: string[];
  instructions: SolanaWireInstruction[];
  /** Number of lookup tables the message names (version 0). */
  lookupTables: number;
}

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Base58 (Bitcoin alphabet) of bytes. */
export function base58Encode(bytes: Uint8Array): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  const digits: number[] = [];
  for (let i = zeros; i < bytes.length; i++) {
    let carry = bytes[i]!;
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j]! << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) { digits.push(carry % 58); carry = (carry / 58) | 0; }
  }
  let out = "1".repeat(zeros);
  for (let k = digits.length - 1; k >= 0; k--) out += ALPHABET[digits[k]!];
  return out;
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
/** Standard base64 (padding optional) to bytes; throws on any other character. */
export function base64Decode(text: string): Uint8Array {
  const s = text.replace(/=+$/, "");
  if (!/^[A-Za-z0-9+/]*$/.test(s) || s.length % 4 === 1) throw new Error("not base64");
  const out = new Uint8Array(Math.floor((s.length * 3) / 4));
  let bits = 0, value = 0, o = 0;
  for (const ch of s) {
    value = (value << 6) | B64.indexOf(ch);
    bits += 6;
    if (bits >= 8) { bits -= 8; out[o++] = (value >> bits) & 0xff; }
  }
  return out;
}

/**
 * Decode a base64 wire transaction. Throws for anything malformed: a short buffer, trailing bytes, a signature count
 * that is not the message's, a version above 0, an index out of range, a program id from a lookup table.
 */
export function decodeSolanaWire(serialized: string): SolanaWireTx {
  const b = base64Decode(serialized);
  let o = 0;
  const need = (n: number) => { if (o + n > b.length) throw new Error("solana transaction is truncated"); };
  const byte = () => { need(1); return b[o++]!; };
  const shortVec = () => {
    let len = 0;
    for (let shift = 0; shift < 21; shift += 7) {
      const x = byte();
      len |= (x & 0x7f) << shift;
      if ((x & 0x80) === 0) return len;
    }
    throw new Error("solana transaction has a malformed length");
  };
  const take = (n: number) => { need(n); const out = b.slice(o, o + n); o += n; return out; };

  const sigCount = shortVec();
  const signatures: Uint8Array[] = [];
  for (let i = 0; i < sigCount; i++) signatures.push(take(64));
  let version: "legacy" | 0 = "legacy";
  need(1);
  if ((b[o]! & 0x80) !== 0) {
    const v = byte() & 0x7f;
    if (v !== 0) throw new Error(`solana transaction version ${v} is not supported`);
    version = 0;
  }
  const requiredSignatures = byte();
  byte(); // readonly signed
  byte(); // readonly unsigned
  if (requiredSignatures !== sigCount) throw new Error("solana transaction carries another number of signatures than it requires");
  const keyCount = shortVec();
  const staticKeys: string[] = [];
  for (let i = 0; i < keyCount; i++) staticKeys.push(base58Encode(take(32)));
  if (requiredSignatures < 1 || requiredSignatures > keyCount) throw new Error("solana transaction has no fee payer");
  take(32); // recent blockhash or nonce
  const ixCount = shortVec();
  const raw: {program: number; accounts: number[]; data: Uint8Array}[] = [];
  for (let i = 0; i < ixCount; i++) {
    const program = byte();
    const n = shortVec();
    const accounts: number[] = [];
    for (let j = 0; j < n; j++) accounts.push(byte());
    const data = take(shortVec());
    raw.push({program, accounts, data});
  }
  let lookupTables = 0;
  let loaded = 0;
  if (version === 0) {
    lookupTables = shortVec();
    for (let i = 0; i < lookupTables; i++) {
      take(32);
      const w = shortVec(); take(w);
      const r = shortVec(); take(r);
      loaded += w + r;
    }
  }
  if (o !== b.length) throw new Error("solana transaction has trailing bytes");
  const instructions = raw.map((ix) => {
    if (ix.program >= staticKeys.length) throw new Error("solana transaction loads a program id from a lookup table");
    return {
      program: staticKeys[ix.program]!,
      accounts: ix.accounts.map((a) => {
        if (a < staticKeys.length) return staticKeys[a]!;
        if (a < staticKeys.length + loaded) return null;
        throw new Error("solana transaction names an account index out of range");
      }),
      data: ix.data,
    };
  });
  return {version, signatures, requiredSignatures, staticKeys, instructions, lookupTables};
}
