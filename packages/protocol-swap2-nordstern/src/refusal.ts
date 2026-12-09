import {withReason, type Swap2RefusalInput, type Swap2RefusalReason} from "@anywalletkit/protocol-swap2-core/errors";

/**
 * The check a refusal comes from. `reason` (a `Swap2RefusalReason` of `@anywalletkit/protocol-swap2-core`) is the class
 * an app switches on; the code names the one check, so a log line or a test can tell two `policy_refused` apart.
 */
export type NordsternRefusalCode =
  // the request
  | "chain-unpinned"
  | "request-invalid"
  | "same-token"
  | "wrap"
  | "native-unsupported"
  | "amount-too-large"
  | "slippage-invalid"
  | "floor-invalid"
  | "recipient-zero"
  | "recipient-is-router"
  | "no-rpc"
  // the API's answer
  | "api-unreachable"
  | "api-rate-limited"
  | "api-chain"
  | "api-no-route"
  | "api-liquidity"
  | "api-unknown-token"
  | "api-simulation"
  | "api-refused"
  | "api-error"
  | "response-shape"
  | "fee-field"
  | "echo-src"
  | "echo-dst"
  | "echo-amount"
  | "response-amounts"
  // the transaction
  | "router-mismatch"
  | "calldata-malformed"
  | "calldata-length"
  | "selector"
  | "amount-in"
  | "token-in"
  | "token-out"
  | "recipient"
  | "recipient-is-executor"
  | "executor-alias"
  | "minimum-zero"
  | "minimum-slippage"
  | "minimum-floor"
  | "minimum-mismatch"
  | "native-value"
  | "native-receiver"
  | "token-value"
  | "approval-spender"
  | "quote-amounts"
  | "quote-not-executable"
  | "tx-mismatch"
  // the chain
  | "router-code"
  | "executor-code"
  | "simulation-reverted"
  | "simulation-minimum"
  | "simulation-output"
  | "simulation-input"
  | "rpc-unavailable";

/** A refusal of this module: `nordstern: <what> [<code>]`, with the engine's `reason` on it. */
export class NordsternRefusal extends Error {
  readonly code: NordsternRefusalCode;
  declare readonly reason?: Swap2RefusalReason;
  declare readonly retryAfterMs?: number;
  declare readonly httpStatus?: number;
  constructor(code: NordsternRefusalCode, detail: string, reason: Swap2RefusalReason | Swap2RefusalInput) {
    super(`nordstern: ${detail} [${code}]`);
    this.name = "NordsternRefusal";
    this.code = code;
    withReason(this, reason);
  }
}
/** A new refusal: `throw fail(code, detail, reason)`. */
export const fail = (code: NordsternRefusalCode, detail: string, reason: Swap2RefusalReason | Swap2RefusalInput): NordsternRefusal => new NordsternRefusal(code, detail, reason);
