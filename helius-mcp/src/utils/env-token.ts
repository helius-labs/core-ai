/**
 * The credential set in this server's environment: `HELIUS_API_TOKEN`, else
 * the deprecated `HELIUS_API_KEY`, which keeps working until the next major
 * release. Only the variable's name changes; a key or token works in either.
 */
let warnedDeprecatedEnv = false;

export function envApiToken(): string | undefined {
  const token = process.env.HELIUS_API_TOKEN;
  if (token) return token;
  const key = process.env.HELIUS_API_KEY;
  if (!key) return undefined;
  if (!warnedDeprecatedEnv) {
    warnedDeprecatedEnv = true;
    // stderr: on stdio, stdout carries the MCP protocol.
    console.error(
      'helius-mcp: HELIUS_API_KEY is deprecated and will be removed in the next major release. '
      + 'Set HELIUS_API_TOKEN instead; the value stays the same.',
    );
  }
  return key;
}

/** For tests. */
export function resetEnvTokenWarning(): void {
  warnedDeprecatedEnv = false;
}
