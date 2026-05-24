// Token redaction for log/audit strings.
//
// Defence in depth: production code paths that surface an error string (audit rows,
// stdout/stderr logs) must NEVER leak a SmartAPI jwt / feed token. The `ws` library
// has been observed to include the request URL in some error messages, and a future
// wrapper change could introduce verbosity we don't control. Anywhere a token-shaped
// string is reachable, run it through this helper first.

export interface RedactableTokens {
  jwtToken?: string;
  feedToken?: string;
}

/**
 * Replace every non-empty token substring in `message` with `***`. Order-independent;
 * idempotent. `undefined` or empty-string token entries are skipped (defensive: a partial
 * session before login should still not crash here).
 */
export function redactTokens(message: string, tokens: RedactableTokens | null | undefined): string {
  if (!tokens) return message;
  let out = message;
  for (const token of [tokens.jwtToken, tokens.feedToken]) {
    if (token && token.length > 0) {
      out = out.split(token).join("***");
    }
  }
  return out;
}
