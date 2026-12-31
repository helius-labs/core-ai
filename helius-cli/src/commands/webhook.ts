import chalk from "chalk";
import { setupClient, type ResolveOptions } from "../lib/helius.js";
import { formatEnumLabel } from "../lib/formatters.js";
import { outputJson, exitWithError, handleCommandError, createSpinner, withRetry, confirmDestructive, type OutputOptions, type RetryOptions } from "../lib/output.js";
import { validateSolanaAddresses } from "../lib/validation.js";

interface WebhookOptions extends OutputOptions, ResolveOptions, RetryOptions {
  dryRun?: boolean;
  yes?: boolean;
}

/**
 * Read the webhook auth header from the environment variable the caller names.
 * It is a secret, so it is never taken as a flag value, which shells save.
 */
function readAuthHeader(options: WebhookOptions & { authHeaderEnv?: string }): string | undefined {
  if (options.authHeaderEnv === undefined) return undefined;
  if (!options.authHeaderEnv.trim()) {
    exitWithError("INVALID_INPUT", "--auth-header-env needs the name of an environment variable.", undefined, !!options.json);
  }
  const value = process.env[options.authHeaderEnv]?.trim();
  if (!value) {
    exitWithError("INVALID_INPUT", `Environment variable ${options.authHeaderEnv} is not set or is empty.`, undefined, !!options.json);
  }
  return value;
}

/** The API leaves the auth header out of its responses. Drop it anyway, so a secret can never reach stdout. */
function withoutAuthHeader(webhook: object): object {
  const { authHeader: _authHeader, ...rest } = webhook as { authHeader?: string };
  return rest;
}

/**
 * Redact the auth header from text, and also its credential alone, without the
 * scheme ("Bearer"). An API error body is usually JSON, so the JSON-escaped form
 * of each goes too.
 */
function redactAuthHeader(text: string, authHeader: string): string {
  const credential = authHeader.replace(/^\S+\s+/, "");
  return [authHeader, credential]
    .flatMap((secret) => [secret, JSON.stringify(secret).slice(1, -1)])
    .reduce((out, secret) => out.replaceAll(secret, "[redacted]"), text);
}

/**
 * Run an API call that sends the auth header, and redact the header from any
 * error it throws. This wraps the call itself because the retry spinner and the
 * --debug stack print the error too.
 */
async function redactingAuthHeader<T>(authHeader: string | undefined, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (!authHeader) throw error;
    if (!(error instanceof Error)) throw redactAuthHeader(String(error), authHeader);
    // Edited in place to keep the error's class, which decides the exit code.
    const { message, stack } = error;
    error.message = redactAuthHeader(message, authHeader);
    if (stack) error.stack = redactAuthHeader(stack, authHeader);
    throw error;
  }
}

export async function webhookListCommand(options: WebhookOptions = {}): Promise<void> {
  const spinner = createSpinner(options);
  try {
    const helius = await setupClient(spinner, options, "Fetching webhooks...");
    const result = await withRetry(() => helius.webhooks.getAll(), options, spinner);
    spinner?.stop();

    if (options.json) { outputJson(result); return; }

    const webhooks = Array.isArray(result) ? result : [];
    if (webhooks.length === 0) {
      console.log(chalk.yellow("\nNo webhooks found."));
      return;
    }

    console.log(chalk.bold(`\nWebhooks (${webhooks.length}):\n`));
    for (const wh of webhooks) {
      console.log(`  ${chalk.cyan(wh.webhookID)}`);
      console.log(`    ${chalk.gray("URL:")}   ${wh.webhookURL || "N/A"}`);
      console.log(`    ${chalk.gray("Type:")}  ${wh.webhookType ? formatEnumLabel(wh.webhookType) : "N/A"}`);
      console.log(`    ${chalk.gray("Types:")} ${(wh.transactionTypes || []).map(formatEnumLabel).join(", ") || "ANY"}`);
      console.log();
    }
  } catch (error) {
    handleCommandError(error, options, spinner);
  }
}

export async function webhookGetCommand(webhookId: string, options: WebhookOptions = {}): Promise<void> {
  const spinner = createSpinner(options);
  try {
    const helius = await setupClient(spinner, options, "Fetching webhook...");
    const result = await withRetry(() => helius.webhooks.get(webhookId), options, spinner) as any;
    spinner?.stop();

    if (options.json) { outputJson(result); return; }

    console.log(chalk.bold(`\nWebhook ${chalk.cyan(webhookId)}:\n`));
    console.log(`  ${chalk.gray("URL:")}      ${result.webhookURL || "N/A"}`);
    console.log(`  ${chalk.gray("Type:")}     ${result.webhookType ? formatEnumLabel(result.webhookType) : "N/A"}`);
    console.log(`  ${chalk.gray("Addresses:")}`);
    for (const addr of (result.accountAddresses || []).slice(0, 10)) {
      console.log(`    ${addr}`);
    }
    if ((result.accountAddresses || []).length > 10) {
      console.log(chalk.gray(`    ... and ${result.accountAddresses!.length - 10} more`));
    }
    console.log(`  ${chalk.gray("Tx Types:")} ${(result.transactionTypes || []).map(formatEnumLabel).join(", ") || "ANY"}`);
  } catch (error) {
    handleCommandError(error, options, spinner);
  }
}

export async function webhookCreateCommand(options: WebhookOptions & {
  url: string; accounts: string; types: string; webhookType?: string; authHeaderEnv?: string;
}): Promise<void> {
  const spinner = createSpinner(options);
  try {
    // Validate addresses before sending to API
    const addrErr = validateSolanaAddresses(options.accounts);
    if (addrErr) exitWithError("INVALID_INPUT", addrErr, undefined, !!options.json);

    const accountAddresses = options.accounts.split(",").map((s: string) => s.trim()).filter(Boolean);
    const transactionTypes = options.types.split(",").map((s: string) => s.trim()).filter(Boolean);
    const webhookType = (options.webhookType || "enhanced") as any;
    const authHeader = readAuthHeader(options);

    if (options.dryRun) {
      spinner?.succeed("Dry run — webhook not created");
      const preview = { webhookURL: options.url, accountAddresses, transactionTypes, webhookType: options.webhookType || "enhanced", ...(authHeader ? { authHeader: "[redacted]" } : {}) };
      if (options.json) { outputJson({ dryRun: true, ...preview }); return; }
      console.log(chalk.yellow("\n  Dry run — webhook would be created with:"));
      console.log(`    ${chalk.gray("URL:")}      ${preview.webhookURL}`);
      console.log(`    ${chalk.gray("Accounts:")} ${accountAddresses.length} address(es)`);
      console.log(`    ${chalk.gray("Types:")}    ${transactionTypes.join(", ")}`);
      console.log(`    ${chalk.gray("Type:")}     ${formatEnumLabel(preview.webhookType)}`);
      if (preview.authHeader) console.log(`    ${chalk.gray("Auth:")}     ${preview.authHeader}`);
      return;
    }

    const helius = await setupClient(spinner, options, "Creating webhook...");
    const result = await withRetry(() => redactingAuthHeader(authHeader, () => helius.webhooks.create({
      webhookURL: options.url,
      accountAddresses,
      transactionTypes: transactionTypes as any,
      webhookType,
      ...(authHeader ? { authHeader } : {}),
    })), options, spinner) as any;
    spinner?.stop();

    if (options.json) { outputJson(withoutAuthHeader(result)); return; }

    console.log(chalk.green("\nWebhook created successfully!\n"));
    console.log(`  ${chalk.gray("ID:")}   ${chalk.cyan(result.webhookID)}`);
    console.log(`  ${chalk.gray("URL:")}  ${result.webhookURL}`);
    console.log(`  ${chalk.gray("Type:")} ${result.webhookType ? formatEnumLabel(result.webhookType) : "N/A"}`);
  } catch (error) {
    handleCommandError(error, options, spinner);
  }
}

export async function webhookUpdateCommand(webhookId: string, options: WebhookOptions & {
  url?: string; accounts?: string; types?: string; authHeaderEnv?: string;
}): Promise<void> {
  const spinner = createSpinner(options);
  try {
    const params: any = {};
    // Validate addresses if provided
    if (options.accounts) {
      const addrErr = validateSolanaAddresses(options.accounts);
      if (addrErr) exitWithError("INVALID_INPUT", addrErr, undefined, !!options.json);
    }
    if (options.url) params.webhookURL = options.url;
    if (options.accounts) params.accountAddresses = options.accounts.split(",").map((s: string) => s.trim()).filter(Boolean);
    if (options.types) params.transactionTypes = options.types.split(",").map((s: string) => s.trim()).filter(Boolean);
    const authHeader = readAuthHeader(options);
    if (authHeader) params.authHeader = authHeader;

    if (Object.keys(params).length === 0) {
      spinner?.stop();
      exitWithError("INVALID_INPUT", "Nothing to update. Pass --url, --accounts, --types, or --auth-header-env.", undefined, !!options.json);
    }

    if (options.dryRun) {
      spinner?.succeed("Dry run — webhook not updated");
      // The auth header is a secret, so the preview only says that it would change.
      const changes = params.authHeader ? { ...params, authHeader: "[redacted]" } : params;
      if (options.json) { outputJson({ dryRun: true, webhookID: webhookId, changes }); return; }
      console.log(chalk.yellow(`\n  Dry run — webhook ${webhookId} would be updated with:`));
      if (params.webhookURL) console.log(`    ${chalk.gray("URL:")}      ${params.webhookURL}`);
      if (params.accountAddresses) console.log(`    ${chalk.gray("Accounts:")} ${params.accountAddresses.length} address(es)`);
      if (params.transactionTypes) console.log(`    ${chalk.gray("Types:")}    ${params.transactionTypes.join(", ")}`);
      if (changes.authHeader) console.log(`    ${chalk.gray("Auth:")}     ${changes.authHeader}`);
      return;
    }

    const helius = await setupClient(spinner, options, "Updating webhook...");
    // The API replaces the whole webhook and rejects a partial body, so fill in
    // whatever the caller did not change. An omitted authHeader keeps the saved one.
    const existing = await withRetry(() => helius.webhooks.get(webhookId), options, spinner);
    const result = await withRetry(() => redactingAuthHeader(authHeader, () => helius.webhooks.update(webhookId, {
      webhookURL: existing.webhookURL,
      webhookType: existing.webhookType,
      accountAddresses: existing.accountAddresses,
      transactionTypes: existing.transactionTypes,
      ...params,
    })), options, spinner);
    spinner?.stop();

    if (options.json) { outputJson(withoutAuthHeader(result)); return; }

    console.log(chalk.green(`\nWebhook ${webhookId} updated successfully!`));
  } catch (error) {
    handleCommandError(error, options, spinner);
  }
}

export async function webhookDeleteCommand(webhookId: string, options: WebhookOptions = {}): Promise<void> {
  const spinner = createSpinner(options);
  try {
    if (options.dryRun) {
      spinner?.succeed("Dry run — webhook not deleted");
      if (options.json) { outputJson({ dryRun: true, webhookID: webhookId }); return; }
      console.log(chalk.yellow(`\n  Dry run — webhook ${webhookId} would be deleted.`));
      return;
    }

    if (!(await confirmDestructive(
      chalk.yellow(`\n  Delete webhook ${webhookId}? This cannot be undone. (y/N) `),
      options,
    ))) {
      console.log(chalk.gray("  Cancelled."));
      return;
    }

    const helius = await setupClient(spinner, options, "Deleting webhook...");
    await withRetry(() => helius.webhooks.delete(webhookId), options, spinner);
    spinner?.stop();

    if (options.json) { outputJson({ success: true, webhookID: webhookId }); return; }

    console.log(chalk.green(`\nWebhook ${webhookId} deleted successfully.`));
  } catch (error) {
    handleCommandError(error, options, spinner);
  }
}
