// The socket protocol's error codes (README.md, "Errors") and the refusal that carries one. Its
// own module so config.ts can refuse with them and protocol.ts can use config.ts's checks.
export type ErrorCode =
  | "bad_request" | "too_large" | "unknown_method" | "bad_params" | "not_found"
  | "unavailable" | "config_set_off" | "conflict" | "internal" | "overloaded";

/** A refusal with its code; any other throw is `internal`. */
export class Fail extends Error {
  constructor(readonly code: ErrorCode, message: string) { super(message); }
}
