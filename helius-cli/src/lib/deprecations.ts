import chalk from "chalk";

/**
 * The CLI's credential names moved from "API key" to "API token". The old
 * names keep working, with a warning, until the next major release:
 *
 * - `--api-key` → `--api-token`
 * - `HELIUS_API_KEY` → `HELIUS_API_TOKEN`
 * - `helius config set-api-key` → `helius config set-api-token`
 * - `helius apikeys` → `helius apitokens`
 *
 * Only the names change. A key or token set under an old name still works.
 */

const warned = new Set<string>();

/**
 * Warn once per run that `name` is deprecated. The warning goes to stderr, so
 * `--json` output on stdout stays parseable.
 */
export function warnDeprecated(name: string, replacement: string): void {
  if (warned.has(name)) return;
  warned.add(name);
  console.error(chalk.yellow(
    `Warning: ${name} is deprecated and will be removed in the next major release. Use ${replacement} instead.`,
  ));
}

/** The credential set in the environment: `HELIUS_API_TOKEN`, else the deprecated `HELIUS_API_KEY`. */
export function envApiToken(): string | undefined {
  if (process.env.HELIUS_API_TOKEN) return process.env.HELIUS_API_TOKEN;
  if (process.env.HELIUS_API_KEY) {
    warnDeprecated("HELIUS_API_KEY", "HELIUS_API_TOKEN");
    return process.env.HELIUS_API_KEY;
  }
  return undefined;
}

/** For tests: forget which warnings were shown. */
export function resetDeprecationWarnings(): void {
  warned.clear();
}
