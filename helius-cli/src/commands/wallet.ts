import chalk from "chalk";
import { resolveApiKey, restRequest, type ResolveOptions } from "../lib/helius.js";
import { formatAddress, formatTable, formatEnumLabel, formatTimestamp, type TableColumn } from "../lib/formatters.js";
import { outputJson, exitWithError, handleCommandError, createSpinner, withRetry, type OutputOptions, type RetryOptions } from "../lib/output.js";
import { validateAddress, validateAddressOrDomain, validateAddressesOrDomains, validateSlot } from "../lib/validation.js";

interface WalletOptions extends OutputOptions, ResolveOptions, RetryOptions {}

export async function walletIdentityCommand(address: string, options: WalletOptions = {}): Promise<void> {
  const spinner = createSpinner(options);
  try {
    const addrErr = validateAddressOrDomain(address);
    if (addrErr) exitWithError("INVALID_ADDRESS", addrErr, undefined, !!options.json);
    spinner?.start("Resolving API key...");
    const apiKey = await resolveApiKey(options);
    spinner?.start("Looking up wallet identity...");
    const result = await withRetry(() => restRequest(`/v1/wallet/${address}/identity`, apiKey), options, spinner);
    spinner?.stop();
    if (options.json) { outputJson(result); return; }
    const resolved = result?.address || address;
    const header = result?.inputDomain && result?.address
      ? `${chalk.cyan(result.inputDomain)} ${chalk.gray("→")} ${chalk.cyan(result.address)}`
      : chalk.cyan(resolved);
    if (!result || (!result.name && !result.type)) {
      console.log(chalk.yellow(`\nNo known identity for ${header}`));
      return;
    }
    console.log(chalk.bold(`\nWallet Identity for ${header}:\n`));
    if (result.name) console.log(`  ${chalk.gray("Name:")}     ${chalk.green(result.name)}`);
    if (result.type) console.log(`  ${chalk.gray("Type:")}     ${formatEnumLabel(result.type)}`);
    if (result.category) console.log(`  ${chalk.gray("Category:")} ${result.category}`);
    if (result.tags?.length) console.log(`  ${chalk.gray("Tags:")}     ${result.tags.join(", ")}`);
  } catch (error) {
    handleCommandError(error, options, spinner);
  }
}

export async function walletIdentityBatchCommand(addresses: string[], options: WalletOptions = {}): Promise<void> {
  const spinner = createSpinner(options);
  try {
    const addrErr = validateAddressesOrDomains(addresses);
    if (addrErr) exitWithError("INVALID_ADDRESS", addrErr, undefined, !!options.json);
    spinner?.start("Resolving API key...");
    const apiKey = await resolveApiKey(options);
    spinner?.start(`Looking up ${addresses.length} wallet(s)...`);
    const result = await withRetry(() => restRequest("/v1/wallet/batch-identity", apiKey, {
      method: "POST",
      body: JSON.stringify({ addresses }),
    }), options, spinner);
    spinner?.stop();
    if (options.json) { outputJson(result); return; }
    const identities = Array.isArray(result) ? result : [];
    console.log(chalk.bold(`\nWallet Identities (${identities.length}):\n`));
    for (const id of identities) {
      if (id.unresolved) continue;
      const subject = id.inputDomain && id.address
        ? `${chalk.cyan(id.inputDomain)} ${chalk.gray("→")} ${chalk.cyan(id.address)}`
        : chalk.cyan(id.address || id.inputDomain || "?");
      const hasIdentity = id.name || (id.type && id.type !== "unknown");
      if (hasIdentity) {
        console.log(`  ${subject} - ${chalk.green(id.name || "Unknown")} (${id.type ? formatEnumLabel(id.type) : "N/A"})`);
      } else if (id.inputDomain) {
        console.log(`  ${subject} - ${chalk.gray("no known identity")}`);
      }
    }
    const unresolved = identities.filter((i: any) => i.unresolved);
    if (unresolved.length) {
      console.log(chalk.yellow(`\n  ${unresolved.length} domain(s) could not be resolved:`));
      for (const id of unresolved) {
        console.log(chalk.yellow(`    ${id.inputDomain || "?"}`));
      }
    }
    const unknown = identities.filter((i: any) => !i.unresolved && !i.inputDomain && !i.name && (!i.type || i.type === "unknown"));
    if (unknown.length) {
      console.log(chalk.gray(`\n  ${unknown.length} wallet(s) have no known identity`));
    }
  } catch (error) {
    handleCommandError(error, options, spinner);
  }
}

export async function walletBalancesCommand(address: string, options: WalletOptions & { showNfts?: boolean } = {}): Promise<void> {
  const spinner = createSpinner(options);
  try {
    const addrErr = validateAddress(address);
    if (addrErr) exitWithError("INVALID_ADDRESS", addrErr, undefined, !!options.json);
    spinner?.start("Resolving API key...");
    const apiKey = await resolveApiKey(options);
    const params = new URLSearchParams();
    if (options.showNfts) params.set("showNfts", "true");
    const qs = params.toString();
    spinner?.start("Fetching wallet balances...");
    const result = await withRetry(() => restRequest(`/v1/wallet/${address}/balances${qs ? "?" + qs : ""}`, apiKey), options, spinner);
    spinner?.stop();
    if (options.json) { outputJson(result); return; }
    console.log(chalk.bold(`\nBalances for ${chalk.cyan(address)}:\n`));
    const balances = result?.balances || [];
    const solEntry = balances.find(
      (b: any) =>
        b.mint === "So11111111111111111111111111111111111111111" ||
        (b.mint === "So11111111111111111111111111111111111111112" && b.symbol === "SOL"),
    );
    if (solEntry) {
      console.log(`  ${chalk.gray("SOL:")} ${chalk.green(solEntry.balance + " SOL")}`);
      if (solEntry.usdValue != null) {
        console.log(`       ${chalk.gray("$" + solEntry.usdValue.toFixed(2) + " USD")}`);
      }
    }
    const tokens = balances.filter((b: any) => b !== solEntry);
    if (tokens.length > 0) {
      console.log(chalk.bold("\n  Tokens:"));
      const columns: TableColumn[] = [
        { key: "symbol", label: "Symbol", width: 10 },
        { key: "amount", label: "Amount", align: "right", width: 20 },
        { key: "usd", label: "USD", align: "right", width: 12 },
        { key: "mint", label: "Mint", width: 14, format: (v: string) => v ? formatAddress(v) : "" },
      ];
      const rows = tokens.map((t: any) => ({
        symbol: t.symbol || "???",
        amount: t.balance?.toString() || "0",
        usd: t.usdValue != null ? "$" + t.usdValue.toFixed(2) : "N/A",
        mint: t.mint || "",
      }));
      console.log(formatTable(rows, columns));
    }
    const nfts = Array.isArray(result?.nfts) ? result.nfts : [];
    if (nfts.length > 0) {
      console.log(chalk.bold(`\n  NFTs (${nfts.length}):`));
      for (const nft of nfts) {
        const name = nft.name || (nft.mint ? formatAddress(nft.mint) : "Unknown");
        const details: string[] = [];
        if (nft.collectionName) details.push(nft.collectionName);
        if (nft.name && nft.mint) details.push(formatAddress(nft.mint));
        const suffix = details.length > 0 ? chalk.gray(` (${details.join(", ")})`) : "";
        console.log(`    ${name}${suffix}`);
      }
    }
  } catch (error) {
    handleCommandError(error, options, spinner);
  }
}

export async function walletBalanceAtCommand(address: string, options: WalletOptions & { mint?: string; time?: string; datetime?: string; slot?: string } = {}): Promise<void> {
  const spinner = createSpinner(options);
  try {
    const addrErr = validateAddress(address);
    if (addrErr) exitWithError("INVALID_ADDRESS", addrErr, undefined, !!options.json);
    if (!options.mint) {
      exitWithError("INVALID_INPUT", "Missing --mint. Pass a token mint address, or So11111111111111111111111111111111111111111 for native SOL.", undefined, !!options.json);
    }
    const mintErr = validateAddress(options.mint!);
    if (mintErr) exitWithError("INVALID_ADDRESS", mintErr.replace("address", "mint address"), undefined, !!options.json);
    const selectors = [options.time, options.datetime, options.slot].filter((v) => v !== undefined);
    if (selectors.length !== 1) {
      exitWithError("INVALID_INPUT", "Provide exactly one of --time, --datetime, or --slot.", undefined, !!options.json);
    }
    if (options.slot !== undefined) {
      const slotErr = validateSlot(options.slot);
      if (slotErr) exitWithError("INVALID_INPUT", slotErr, undefined, !!options.json);
    }
    if (options.time !== undefined && !/^\d+$/.test(options.time)) {
      exitWithError("INVALID_INPUT", `Invalid --time: ${options.time}. Must be a Unix timestamp in seconds (integer).`, undefined, !!options.json);
    }
    spinner?.start("Resolving API key...");
    const apiKey = await resolveApiKey(options);
    const params = new URLSearchParams({ mint: options.mint! });
    if (options.time !== undefined) params.set("time", options.time);
    if (options.datetime !== undefined) params.set("datetime", options.datetime);
    if (options.slot !== undefined) params.set("slot", options.slot);
    spinner?.start("Fetching historical balance...");
    const result = await withRetry(() => restRequest(`/v1/wallet/${address}/balance-at?${params.toString()}`, apiKey), options, spinner);
    spinner?.stop();
    if (options.json) { outputJson(result); return; }
    const symbol = result?.isNative ? "SOL" : formatAddress(result?.mint || options.mint!);
    console.log(chalk.bold(`\nHistorical Balance for ${chalk.cyan(address)}:\n`));
    console.log(`  ${chalk.gray("Token:")}    ${result?.isNative ? chalk.green("SOL") : chalk.cyan(result?.mint || options.mint)}`);
    console.log(`  ${chalk.gray("Balance:")}  ${chalk.green(`${result?.balance ?? "0"} ${symbol}`)}`);
    console.log(`  ${chalk.gray("Raw:")}      ${result?.balanceRaw ?? "0"} (decimals: ${result?.decimals ?? "?"})`);
    if (options.datetime !== undefined && result?.requested?.time != null) {
      console.log(`  ${chalk.gray("Resolved:")} ${result.requested.time} (${formatTimestamp(result.requested.time)})`);
    }
    if (result?.asOf) {
      console.log(`  ${chalk.gray("As of:")}    slot ${result.asOf.slot}${result.asOf.blockTime ? ` (${formatTimestamp(result.asOf.blockTime)})` : ""}`);
      console.log(`  ${chalk.gray("Signature:")} ${result.asOf.signature}`);
    } else {
      console.log(chalk.yellow("\n  No activity at or before the requested point — balance is genuinely 0."));
    }
  } catch (error) {
    handleCommandError(error, options, spinner);
  }
}

export async function walletHistoryCommand(address: string, options: WalletOptions & { limit?: string; type?: string; before?: string } = {}): Promise<void> {
  const spinner = createSpinner(options);
  try {
    const addrErr = validateAddress(address);
    if (addrErr) exitWithError("INVALID_ADDRESS", addrErr, undefined, !!options.json);
    spinner?.start("Resolving API key...");
    const apiKey = await resolveApiKey(options);
    const params = new URLSearchParams();
    if (options.limit) params.set("limit", options.limit);
    if (options.type) params.set("type", options.type);
    if (options.before) params.set("before", options.before);
    const qs = params.toString();
    spinner?.start("Fetching wallet history...");
    const result = await withRetry(() => restRequest(`/v1/wallet/${address}/history${qs ? "?" + qs : ""}`, apiKey), options, spinner);
    spinner?.stop();
    if (options.json) { outputJson(result); return; }
    const txs = result?.data || result?.transactions || result || [];
    const items = Array.isArray(txs) ? txs : [];
    console.log(chalk.bold(`\nWallet History for ${chalk.cyan(address)}:\n`));
    if (items.length === 0) {
      console.log(chalk.yellow("  No transactions found."));
      return;
    }
    for (const tx of items) {
      const sig = tx.signature || "N/A";
      const shortSig = formatAddress(sig);
      const time = tx.timestamp ? formatTimestamp(tx.timestamp) : "N/A";
      const status = tx.error ? chalk.red("Failed") : chalk.green("Success");
      const fee = tx.fee != null ? chalk.gray(`Fee: ${tx.fee} SOL`) : "";
      console.log(`  ${chalk.cyan(shortSig)}  ${chalk.gray(time)}  ${status}${fee ? `  ${fee}` : ""}`);
      if (Array.isArray(tx.balanceChanges) && tx.balanceChanges.length > 0) {
        const changes = tx.balanceChanges.map((bc: any) => {
          const amount = Number(bc.amount);
          const sign = amount >= 0 ? "+" : "";
          const formatted = Number.isFinite(amount)
            ? amount.toLocaleString(undefined, { maximumFractionDigits: 9 })
            : String(bc.amount ?? "?");
          const symbol = bc.mint === "SOL" ? "SOL" : formatAddress(bc.mint || "");
          return `${sign}${formatted} ${symbol}`;
        });
        console.log(`    ${changes.join(", ")}`);
      }
      if (tx.error) {
        console.log(`    ${chalk.red(`Error: ${tx.error}`)}`);
      }
    }
    console.log(chalk.gray(`\n  ${items.length} transaction(s) shown`));
    if (result?.pagination?.nextCursor) {
      console.log(chalk.gray(`  Next cursor: ${result.pagination.nextCursor}`));
    }
  } catch (error) {
    handleCommandError(error, options, spinner);
  }
}

export async function walletTransfersCommand(address: string, options: WalletOptions & { limit?: string; cursor?: string } = {}): Promise<void> {
  const spinner = createSpinner(options);
  try {
    const addrErr = validateAddress(address);
    if (addrErr) exitWithError("INVALID_ADDRESS", addrErr, undefined, !!options.json);
    spinner?.start("Resolving API key...");
    const apiKey = await resolveApiKey(options);
    const params = new URLSearchParams();
    if (options.limit) params.set("limit", options.limit);
    if (options.cursor) params.set("cursor", options.cursor);
    const qs = params.toString();
    spinner?.start("Fetching wallet transfers...");
    const result = await withRetry(() => restRequest(`/v1/wallet/${address}/transfers${qs ? "?" + qs : ""}`, apiKey), options, spinner);
    spinner?.stop();
    if (options.json) { outputJson(result); return; }
    const transfers = result?.data || result?.transfers || result || [];
    const items = Array.isArray(transfers) ? transfers : [];
    console.log(chalk.bold(`\nTransfers for ${chalk.cyan(address)}:\n`));
    if (items.length === 0) {
      console.log(chalk.yellow("  No transfers found."));
      return;
    }
    for (const t of items) {
      const dir = t.direction === "in" ? chalk.green("IN ") : chalk.red("OUT");
      const symbol = t.symbol || (t.mint ? formatAddress(t.mint) : "");
      console.log(`  ${dir}  ${t.counterparty || "?"} - ${t.amount ?? "?"} ${symbol}`);
    }
    console.log(chalk.gray(`\n  ${items.length} transfer(s) shown`));
    if (result?.pagination?.nextCursor) {
      console.log(chalk.gray(`  Next cursor: ${result.pagination.nextCursor}`));
    }
  } catch (error) {
    handleCommandError(error, options, spinner);
  }
}

export async function walletFundedByCommand(address: string, options: WalletOptions = {}): Promise<void> {
  const spinner = createSpinner(options);
  try {
    const addrErr = validateAddress(address);
    if (addrErr) exitWithError("INVALID_ADDRESS", addrErr, undefined, !!options.json);
    spinner?.start("Resolving API key...");
    const apiKey = await resolveApiKey(options);
    spinner?.start("Finding funding source...");
    const result = await withRetry(() => restRequest(`/v1/wallet/${address}/funded-by`, apiKey), options, spinner);
    spinner?.stop();
    if (options.json) { outputJson(result); return; }
    console.log(chalk.bold(`\nFunding Source for ${chalk.cyan(address)}:\n`));
    if (!result || (!result.funderAddress && !result.funder)) {
      console.log(chalk.yellow("  No funding source found."));
      return;
    }
    const funder = result.funderAddress || result.funder || "Unknown";
    console.log(`  ${chalk.gray("Funder:")}      ${chalk.cyan(funder)}`);
    if (result.funderName) console.log(`  ${chalk.gray("Name:")}        ${chalk.green(result.funderName)}`);
    if (result.funderType) console.log(`  ${chalk.gray("Type:")}        ${formatEnumLabel(result.funderType)}`);
    if (result.signature) console.log(`  ${chalk.gray("Signature:")}   ${result.signature}`);
    if (result.amount != null) console.log(`  ${chalk.gray("Amount:")}      ${result.amount} SOL`);
  } catch (error) {
    handleCommandError(error, options, spinner);
  }
}
