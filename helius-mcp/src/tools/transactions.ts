import { z } from 'zod';
import type { ActionRegistry } from '../router/action-registry.js';
import { getHeliusClient, getNetwork, hasApiKey } from '../utils/helius.js';
import { formatSol, formatAddress, formatTimestamp, bigintReplacer, LAMPORTS_PER_SOL } from '../utils/formatters.js';
import { noApiKeyResponse } from './shared.js';
import { mcpText, mcpError, getErrorMessage, validateEnum, handleToolError, http400Error } from '../utils/errors.js';
import bs58 from 'bs58';
import { contextFromExtra } from '../utils/request-context.js';
import type {
  ComparisonBounds,
  ParsedTransactionResult,
  ScanMatch,
  ScanParsedTransactionHistoryRequest,
  ScanReturnShape,
  ScanSignature,
  ScanStopReason,
  ScanSummary,
} from 'helius-sdk/parsedEvents/types';
import type { GetTransfersByAddressConfig, GetTransfersByAddressResult, TokenTransfer as TransferRow } from 'helius-sdk/types/types';

// TODO: drop this and use GetTransfersByAddressConfig once helius-sdk ships `topLevelInstruction` on it.
type TransfersConfig = GetTransfersByAddressConfig & {
  /** Only transfers made by top-level instructions; CPI (inner-instruction) transfers are left out. */
  topLevelInstruction?: boolean;
};
import {
  PARSED_EVENTS_BATCH_SIZE,
  collectParsedMints,
  formatParsedHistoryEntry,
  formatParsedTransaction,
  splitParsedResults,
  type TokenLabel,
} from './parsed-events-format.js';

// ─── Shared Types ───

type AssetInfo = {
  id: string;
  content?: { metadata?: { name?: string; symbol?: string } };
  token_info?: { symbol?: string; decimals?: number };
};

type RawInstruction = {
  programId: string;
  accounts: string[];
  data: string;
  innerInstructions?: RawInstruction[];
};

type TokenTransfer = {
  fromUserAccount: string | null;
  toUserAccount: string | null;
  fromTokenAccount: string | null;
  toTokenAccount: string | null;
  tokenAmount: number;
  decimals: number;
  tokenStandard?: string;
  mint: string;
};

type NativeTransfer = {
  fromUserAccount: string | null;
  toUserAccount: string | null;
  amount: number;
};

type EnrichedTransaction = {
  signature: string;
  type?: string;
  source?: string;
  description?: string;
  fee?: number;
  feePayer?: string;
  timestamp?: number;
  slot?: number;
  nativeTransfers?: NativeTransfer[] | null;
  tokenTransfers?: TokenTransfer[] | null;
  accountData?: Array<{ account: string; nativeBalanceChange: number; tokenBalanceChanges: unknown[] }>;
  transactionError?: unknown;
  instructions?: RawInstruction[];
  events?: {
    nft?: unknown;
    swap?: {
      nativeInput?: { account: string; amount: number } | null;
      nativeOutput?: { account: string; amount: number } | null;
      tokenInputs?: Array<{ rawTokenAmount: { tokenAmount: string; decimals: number }; mint: string }>;
      tokenOutputs?: Array<{ rawTokenAmount: { tokenAmount: string; decimals: number }; mint: string }>;
      innerSwaps?: unknown[];
    } | null;
    compressed?: unknown[] | null;
  };
};

type SignatureResult = {
  signature: string;
  slot: number;
  transactionIndex: number;
  err: unknown;
  memo: string | null;
  blockTime: number | null;
  confirmationStatus?: string;
};

type FullResult = {
  slot: number;
  transactionIndex: number;
  blockTime: number | null;
  transaction: { signatures: string[]; message: unknown };
  meta: { fee: number; err: unknown; preBalances: number[]; postBalances: number[] };
};

// ─── Helpers ───

const COMPUTE_BUDGET_PROGRAM = 'ComputeBudget111111111111111111111111111111';

function decodeComputeBudget(dataBase58: string): string | null {
  try {
    const bytes = bs58.decode(dataBase58);
    if (bytes.length === 0) return null;
    const instruction = bytes[0];
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    if (instruction === 0x02 && bytes.length >= 5) {
      const units = view.getUint32(1, true);
      return `SetComputeUnitLimit: ${units.toLocaleString()} CUs`;
    }
    if (instruction === 0x03 && bytes.length >= 9) {
      const microLamports = view.getBigUint64(1, true);
      return `SetComputeUnitPrice: ${microLamports.toLocaleString()} micro-lamports`;
    }
    if (instruction === 0x00 && bytes.length >= 5) {
      const heapBytes = view.getUint32(1, true);
      return `RequestHeapFrame: ${heapBytes.toLocaleString()} bytes`;
    }
    return null;
  } catch {
    return null;
  }
}

// Shared helper: call getTransactionsForAddress via SDK (Helius custom RPC method)
async function fetchTransactionsForAddress(
  helius: ReturnType<typeof getHeliusClient>,
  address: string,
  params: {
    transactionDetails: 'signatures' | 'full';
    sortOrder: string;
    limit: number;
    paginationToken?: string;
    filters?: Record<string, unknown>;
  }
) {
  const reqParams: any = {
    transactionDetails: params.transactionDetails,
    sortOrder: params.sortOrder,
    limit: params.limit,
    maxSupportedTransactionVersion: 1
  };

  if (params.paginationToken) reqParams.paginationToken = params.paginationToken;
  if (params.filters && Object.keys(params.filters).length > 0) reqParams.filters = params.filters;

  // SDK returns { data, paginationToken } directly
  return await helius.getTransactionsForAddress([address, reqParams]);
}

const BASE58_REGEX = /^[1-9A-HJ-NP-Za-km-z]{86,88}$/;

function validateSignatures(sigs: string[]): { valid: string[]; invalid: string[] } {
  const valid: string[] = [];
  const invalid: string[] = [];
  for (const sig of sigs) {
    (BASE58_REGEX.test(sig) ? valid : invalid).push(sig);
  }
  return { valid, invalid };
}

function collectMints(transactions: EnrichedTransaction[]): Set<string> {
  const mints = new Set<string>();
  for (const tx of transactions) {
    tx.tokenTransfers?.forEach((t) => mints.add(t.mint));
    if (tx.events?.swap) {
      tx.events.swap.tokenInputs?.forEach((t) => mints.add(t.mint));
      tx.events.swap.tokenOutputs?.forEach((t) => mints.add(t.mint));
    }
  }
  return mints;
}

async function fetchTokenMetadata(
  helius: ReturnType<typeof getHeliusClient>,
  mints: Set<string>
): Promise<Map<string, AssetInfo>> {
  const metadata = new Map<string, AssetInfo>();
  if (mints.size === 0) return metadata;

  // Filter out empty/invalid mint strings before calling the API
  const validMints = [...mints].filter(m => m && m.trim().length > 0);
  if (validMints.length === 0) return metadata;

  try {
    const assets = await helius.getAssetBatch({ ids: validMints });
    for (const asset of assets as AssetInfo[]) {
      if (asset?.id) metadata.set(asset.id, asset);
    }
  } catch {
    // If batch fails (e.g. invalid pubkeys in mint list), return empty metadata
    // rather than crashing the entire tool call
    return metadata;
  }

  // Enrich tokens missing symbol/name (batch response can have incomplete metadata)
  const unknownMints = [...metadata.entries()]
    .filter(([, asset]) => !asset.token_info?.symbol && !asset.content?.metadata?.symbol && !asset.content?.metadata?.name)
    .map(([mint]) => mint);

  if (unknownMints.length > 0 && unknownMints.length <= 10) {
    const enriched = await Promise.allSettled(
      unknownMints.map((mint) => helius.getAsset({ id: mint }))
    );
    for (const result of enriched) {
      if (result.status === 'fulfilled' && result.value) {
        const asset = result.value as AssetInfo;
        if (asset.id) metadata.set(asset.id, asset);
      }
    }
  }

  return metadata;
}

function tokenLabelFrom(metadata: Map<string, AssetInfo>): TokenLabel {
  return (mint) => {
    const asset = metadata.get(mint);
    return asset?.token_info?.symbol || asset?.content?.metadata?.symbol || asset?.content?.metadata?.name || formatAddress(mint);
  };
}

// Parsed Events (mainnet) parses at most 100 signatures per request and
// returns one result per signature, in input order.
async function parseWithParsedEvents(
  helius: ReturnType<typeof getHeliusClient>,
  signatures: string[],
): Promise<ParsedTransactionResult[]> {
  const results: ParsedTransactionResult[] = [];
  for (let i = 0; i < signatures.length; i += PARSED_EVENTS_BATCH_SIZE) {
    const batch = signatures.slice(i, i + PARSED_EVENTS_BATCH_SIZE);
    results.push(...await helius.parsedEvents.parseTransactions({ transactions: batch }));
  }
  return results;
}

const MAX_RESPONSE_CHARS = 50_000;

function truncateResponse(text: string): string {
  if (text.length <= MAX_RESPONSE_CHARS) return text;
  // Find the last transaction separator before the limit
  const truncated = text.slice(0, MAX_RESPONSE_CHARS);
  const lastSep = truncated.lastIndexOf('\n---\n');
  const cutPoint = lastSep > 0 ? lastSep : MAX_RESPONSE_CHARS;
  return truncated.slice(0, cutPoint) + '\n\n---\n**Response truncated** — reduce `limit`, add time/slot filters, or use `signatures` mode first to identify specific transactions.';
}

function formatSwapSummary(
  swap: NonNullable<EnrichedTransaction['events']>['swap'],
  tokenMetadata: Map<string, AssetInfo>
): string | null {
  if (!swap) return null;
  const parts: string[] = [];

  // Input side
  if (swap.nativeInput && swap.nativeInput.amount > 0) {
    parts.push(formatSol(swap.nativeInput.amount));
  }
  if (swap.tokenInputs) {
    for (const input of swap.tokenInputs) {
      const asset = tokenMetadata.get(input.mint);
      const symbol = asset?.token_info?.symbol || asset?.content?.metadata?.symbol || asset?.content?.metadata?.name || formatAddress(input.mint);
      const amount = Number(input.rawTokenAmount.tokenAmount) / Math.pow(10, input.rawTokenAmount.decimals);
      parts.push(`${amount.toLocaleString(undefined, { maximumFractionDigits: 6 })} ${symbol} (${input.mint})`);
    }
  }

  if (parts.length === 0) return null;
  const inputSide = parts.join(' + ');
  parts.length = 0;

  // Output side
  if (swap.nativeOutput && swap.nativeOutput.amount > 0) {
    parts.push(formatSol(swap.nativeOutput.amount));
  }
  if (swap.tokenOutputs) {
    for (const output of swap.tokenOutputs) {
      const asset = tokenMetadata.get(output.mint);
      const symbol = asset?.token_info?.symbol || asset?.content?.metadata?.symbol || asset?.content?.metadata?.name || formatAddress(output.mint);
      const amount = Number(output.rawTokenAmount.tokenAmount) / Math.pow(10, output.rawTokenAmount.decimals);
      parts.push(`${amount.toLocaleString(undefined, { maximumFractionDigits: 6 })} ${symbol} (${output.mint})`);
    }
  }

  if (parts.length === 0) return null;
  const outputSide = parts.join(' + ');

  return `${inputSide} → ${outputSide}`;
}

// ─── Parsed Events scan ───

const SCAN_TITLE = 'Scan Transaction History';

const SCAN_STOP_REASONS: Record<ScanStopReason, string> = {
  windowEnd: 'reached the end of the history or window, so the scan is complete',
  limit: 'returned `limit` matches; the next page resumes right after the last one',
  budget: 'scanned `maxScannedTransactions` transactions; the next page resumes at the next history page',
  deadline: 'reached the request time limit; the next page resumes where this one stopped',
};

const scanScope = z.enum(['address', 'transaction']).optional();

function scanBounds(gte?: number, lte?: number): ComparisonBounds | undefined {
  if (gte === undefined && lte === undefined) return undefined;
  return { ...(gte !== undefined && { gte }), ...(lte !== undefined && { lte }) };
}

function describeScanMatch(match: ScanMatch): string[] {
  const where = (scope?: string) => (scope === 'transaction' ? ' (anywhere in the transaction)' : '');
  const lines: string[] = [];
  for (const p of match.programs ?? []) {
    const names = [...(p.instructions ?? []), ...(p.discriminators ?? [])];
    lines.push(`- Program \`${p.programId}\`${names.length > 0 ? `: ${names.join(', ')}` : ''}${where(p.scope)}`);
  }
  for (const m of match.mints ?? []) {
    lines.push(`- Mint \`${m.mint}\`${where(m.scope)}`);
  }
  return lines;
}

function formatScanSummary(scan: ScanSummary): string {
  const through = scan.scannedThrough
    ? ` through slot ${scan.scannedThrough.slot.toLocaleString()}${scan.scannedThrough.blockTime ? ` (${formatTimestamp(scan.scannedThrough.blockTime)})` : ''}`
    : '';
  return `Scanned ${scan.scannedTransactions.toLocaleString()} transactions${through} and matched ${scan.matchedTransactions.toLocaleString()}. `
    + `Stopped on \`${scan.stoppedOn}\`: ${SCAN_STOP_REASONS[scan.stoppedOn]}. Credits charged: ${scan.creditsCharged}.`;
}

/**
 * Filters that getTransactionHistory, scanTransactionHistory, and
 * getTransfersByAddress share. The public heliusTransaction schema describes a
 * field once when its actions word it the same way, so keep these identical.
 */
const HISTORY_FIELD_DOCS = {
  sortOrder: '"desc" = newest first (default), "asc" = oldest first',
  paginationToken: 'Cursor from the previous response, to fetch the next page. Keep the other parameters the same.',
  status: 'Execution result to include: "succeeded" (default), "failed", or "any"',
  blockTimeGte: 'Only include block times >= this Unix timestamp (seconds)',
  blockTimeLte: 'Only include block times <= this Unix timestamp (seconds)',
  slotGte: 'Only include slots >= this value',
  slotLte: 'Only include slots <= this value',
} as const;

export function registerTransactionTools(registry: ActionRegistry) {
  // Parse Transactions (Parsed Events on mainnet, Enhanced Transactions on devnet)
  registry.registerAction(
    'parseTransactions',
    'BEST FOR: decoding specific transaction(s) by signature. Parse one or more Solana transactions into human-readable format. Returns type, decoded instructions, transfers, fees, timestamp, status with decoded program errors, and description. Use showRaw=true for full instruction data. Mainnet uses the Parsed Events API (decoded program and instruction names, 10 credits per 100 signatures); devnet uses the legacy Enhanced Transactions API (100 credits/call).',
    {
      signatures: z.array(z.string()).describe('Array of transaction signatures (base58 encoded, 86-88 characters). Can be 1 or more.'),
      showRaw: z.boolean().optional().default(false).describe('Include raw instruction data: program IDs, accounts, inner instructions. Useful for debugging or tracing fund flows.')
    },
    async ({ signatures, showRaw }, extra) => {
      const ctx = contextFromExtra(extra);
      if (!hasApiKey(ctx)) return noApiKeyResponse(ctx);
      const helius = getHeliusClient(ctx);

      // Validate signature formats before hitting the API
      const { valid: validSigs, invalid: invalidSigs } = validateSignatures(signatures);

      if (validSigs.length === 0) {
        const lines = ['**Invalid Signature Format**', '', 'None of the provided signatures are valid base58-encoded transaction signatures (expected 86-88 characters).', ''];
        invalidSigs.forEach(sig => lines.push(`- \`${sig}\``));
        return mcpText(lines.join('\n'));
      }

      if (getNetwork(ctx) !== 'devnet') {
        let results: ParsedTransactionResult[];
        try {
          results = await parseWithParsedEvents(helius, validSigs);
        } catch (err) {
          return handleToolError(err, 'Error fetching transactions', [
            http400Error('Parse Transactions Error'),
          ]);
        }

        const { parsed, notFound, unparseable } = splitParsedResults(results);
        const warnings: string[] = [];
        if (invalidSigs.length > 0) {
          warnings.push('', '*Invalid signature format:*', ...invalidSigs.map((sig) => `- \`${sig}\``));
        }
        if (notFound.length > 0) {
          warnings.push('', '*Not found on Solana mainnet (may be pending, very old, or nonexistent):*', ...notFound.map((sig) => `- \`${sig}\``));
        }
        if (unparseable.length > 0) {
          warnings.push('', '*Could not be parsed:*', ...unparseable.map((u) => `- \`${u.signature}\`: ${u.code} — ${u.message}`));
        }

        if (parsed.length === 0) {
          return mcpText(['**No Transactions Found on Mainnet**', ...warnings].join('\n'));
        }

        const tokenLabel = tokenLabelFrom(await fetchTokenMetadata(helius, collectParsedMints(parsed.map((p) => p.tx))));
        const outputLines: string[] = [];
        parsed.forEach(({ signature, tx }, index) => {
          if (index > 0) outputLines.push('', '---', '');
          outputLines.push(...formatParsedTransaction(signature, tx, tokenLabel, showRaw));
        });
        if (warnings.length > 0) outputLines.push('', '---', '', '**Warnings:**', ...warnings);

        return mcpText(truncateResponse(outputLines.join('\n')));
      }

      // Devnet: Parsed Events is mainnet-only, so fall back to Enhanced Transactions.
      let transactions: EnrichedTransaction[];
      try {
        transactions = await helius.enhanced.getTransactions({
          transactions: validSigs
        }) as EnrichedTransaction[];
      } catch (err) {
        return handleToolError(err, 'Error fetching transactions', [
          http400Error('Parse Transactions Error'),
        ]);
      }

      // Identify valid signatures that weren't returned (not found on-chain)
      const returnedSigs = new Set((transactions || []).map(tx => tx.signature));
      const notFoundSigs = validSigs.filter(sig => !returnedSigs.has(sig));

      if (!transactions || transactions.length === 0) {
        const lines = ['**No Transactions Found on Devnet**', ''];
        if (invalidSigs.length > 0) {
          lines.push('**Invalid format** (not valid base58 signatures):');
          invalidSigs.forEach(sig => lines.push(`- \`${sig}\``));
          lines.push('');
        }
        if (notFoundSigs.length > 0) {
          lines.push('**Not found on Solana devnet** (may be pending, very old, or nonexistent):');
          notFoundSigs.forEach(sig => lines.push(`- \`${sig}\``));
        }
        return mcpText(lines.join('\n'));
      }

      const tokenMetadata = await fetchTokenMetadata(helius, collectMints(transactions));

      const outputLines: string[] = [];

      transactions.forEach((tx, index) => {
        if (index > 0) outputLines.push('', '---', '');

        // Fee in both formats
        const feeDisplay = tx.fee
          ? `${formatSol(tx.fee)} (${tx.fee.toLocaleString()} lamports)`
          : 'N/A';

        outputLines.push(
          `**Transaction: ${tx.signature}**`,
          '',
          `**Type:** ${tx.type || 'UNKNOWN'}`,
          `**Source:** ${tx.source || 'N/A'}`,
          `**Fee:** ${feeDisplay}`,
          `**Fee Payer:** ${tx.feePayer || 'N/A'}`,
          `**Timestamp:** ${tx.timestamp ? formatTimestamp(tx.timestamp) : 'N/A'}`,
          `**Status:** ${tx.transactionError ? '❌ Failed' : '✅ Success'}`,
        );

        // Show error details for failed transactions
        if (tx.transactionError) {
          let errDetail: string;
          const err = tx.transactionError as Record<string, unknown>;
          if (err.InstructionError && Array.isArray(err.InstructionError)) {
            const [idx, reason] = err.InstructionError;
            const reasonStr = typeof reason === 'object' ? JSON.stringify(reason) : String(reason);
            errDetail = `Instruction ${idx} failed: ${reasonStr}`;
          } else {
            errDetail = typeof tx.transactionError === 'object'
              ? JSON.stringify(tx.transactionError)
              : String(tx.transactionError);
          }
          outputLines.push(`**Error:** ${errDetail}`);
        }

        if (tx.description) {
          outputLines.push('', `**Description:** ${tx.description}`);
        }

        // Extract unique program IDs from instructions (only show when ≤5 to reduce noise)
        if (tx.instructions && tx.instructions.length > 0) {
          const programIds = new Set<string>();
          const collectProgramIds = (instructions: RawInstruction[]) => {
            instructions.forEach(ix => {
              programIds.add(ix.programId);
              if (ix.innerInstructions) collectProgramIds(ix.innerInstructions);
            });
          };
          collectProgramIds(tx.instructions);

          outputLines.push('', '**Programs Involved:**');
          const pidArray = Array.from(programIds);
          const shown = pidArray.slice(0, 5);
          shown.forEach(pid => {
            outputLines.push(`- ${pid}`);
          });
          if (programIds.size > 5) {
            outputLines.push(`_(Showing 5 of ${programIds.size} programs)_`);
          }
        }

        // Swap summary from events.swap
        if (tx.events?.swap) {
          const swapSummary = formatSwapSummary(tx.events.swap, tokenMetadata);
          if (swapSummary) {
            outputLines.push('', `**Swap:** ${swapSummary}`);
          }
        }

        if (tx.tokenTransfers && tx.tokenTransfers.length > 0) {
          outputLines.push('', '**Token Transfers:**');
          tx.tokenTransfers.forEach((t) => {
            const from = t.fromUserAccount || 'unknown';
            const to = t.toUserAccount || 'unknown';

            const asset = tokenMetadata.get(t.mint);
            const symbol = asset?.token_info?.symbol || asset?.content?.metadata?.symbol;
            const name = asset?.content?.metadata?.name;
            const decimals = asset?.token_info?.decimals ?? t.decimals ?? 0;

            const formattedAmount = t.tokenAmount.toLocaleString(undefined, { maximumFractionDigits: Math.min(decimals || 6, 6) });

            const tokenDisplay = symbol || name || formatAddress(t.mint);

            outputLines.push(`- ${from} → ${to}: ${formattedAmount} ${tokenDisplay}`);
          });
        }

        // Skip SOL transfers when there's only 1 and a description already covers it
        if (tx.nativeTransfers && tx.nativeTransfers.length > 0) {
          if (!(tx.nativeTransfers.length === 1 && tx.description)) {
            outputLines.push('', '**SOL Transfers:**');
            tx.nativeTransfers.forEach((t) => {
              const from = t.fromUserAccount || 'unknown';
              const to = t.toUserAccount || 'unknown';
              outputLines.push(`- ${from} → ${to}: ${formatSol(t.amount)} (${t.amount.toLocaleString()} lamports)`);
            });
          }
        }

        // Show raw instruction data if requested
        if (showRaw && tx.instructions) {
          outputLines.push('', '**Raw Instructions:**');
          tx.instructions.forEach((ix, i) => {
            outputLines.push(`\n[${i}] Program: ${ix.programId}`);

            // Auto-decode ComputeBudget instructions
            if (ix.programId === COMPUTE_BUDGET_PROGRAM && ix.data) {
              const decoded = decodeComputeBudget(ix.data);
              if (decoded) {
                outputLines.push(`    >> ${decoded}`);
              }
            }

            outputLines.push(`    Accounts (${ix.accounts.length}):`);
            ix.accounts.slice(0, 10).forEach((acc, j) => {
              outputLines.push(`      ${j}: ${acc}`);
            });
            if (ix.accounts.length > 10) {
              outputLines.push(`      ... +${ix.accounts.length - 10} more accounts`);
            }

            // Show instruction data (truncated)
            if (ix.data) {
              const dataDisplay = ix.data.length > 200 ? ix.data.slice(0, 200) + '...' : ix.data;
              outputLines.push(`    Data: ${dataDisplay}`);
            }

            // Expand inner instructions
            if (ix.innerInstructions && ix.innerInstructions.length > 0) {
              outputLines.push(`    Inner Instructions (${ix.innerInstructions.length}):`);
              ix.innerInstructions.slice(0, 5).forEach((inner, j) => {
                outputLines.push(`      [${i}.${j}] Program: ${inner.programId}`);
                if (inner.data) {
                  const innerData = inner.data.length > 100 ? inner.data.slice(0, 100) + '...' : inner.data;
                  outputLines.push(`             Data: ${innerData}`);
                }
                // Decode ComputeBudget in inner instructions too
                if (inner.programId === COMPUTE_BUDGET_PROGRAM && inner.data) {
                  const decoded = decodeComputeBudget(inner.data);
                  if (decoded) outputLines.push(`             >> ${decoded}`);
                }
              });
              if (ix.innerInstructions.length > 5) {
                outputLines.push(`      ... +${ix.innerInstructions.length - 5} more inner instructions`);
              }
            }
          });
        }

        // Account Balance Changes (from Enhanced API accountData)
        if (tx.accountData && tx.accountData.length > 0) {
          const significantChanges = tx.accountData
            .filter(a => a.nativeBalanceChange !== 0)
            .sort((a, b) => Math.abs(b.nativeBalanceChange) - Math.abs(a.nativeBalanceChange))
            .slice(0, 5);

          if (significantChanges.length > 0) {
            outputLines.push('', '**Account Balance Changes:**');
            significantChanges.forEach(a => {
              const change = a.nativeBalanceChange > 0
                ? `+${formatSol(a.nativeBalanceChange)}`
                : formatSol(a.nativeBalanceChange);
              outputLines.push(`- ${formatAddress(a.account)}: ${change}`);
            });
          }
        }
      });

      // Append warnings for any invalid or not-found signatures
      if (invalidSigs.length > 0 || notFoundSigs.length > 0) {
        outputLines.push('', '---', '', '**Warnings:**');
        if (invalidSigs.length > 0) {
          outputLines.push('', '*Invalid signature format:*');
          invalidSigs.forEach(sig => outputLines.push(`- \`${sig}\``));
        }
        if (notFoundSigs.length > 0) {
          outputLines.push('', '*Not found on Solana devnet (may be pending, very old, or nonexistent):*');
          notFoundSigs.forEach(sig => outputLines.push(`- \`${sig}\``));
        }
      }

      const fullText = outputLines.join('\n');
      return mcpText(truncateResponse(fullText));
    }
  );

  // Simulate Transaction (preflight dry-run — does NOT submit on-chain)
  registry.registerAction(
    'simulateTransaction',
    'BEST FOR: dry-running a transaction before sending. Simulates a base64-encoded transaction against current chain state and returns whether it would succeed/fail, the program error (if any), compute units consumed, program logs, return data, and — when `addresses` are provided — post-simulation account state. Does NOT submit anything on-chain. Defaults: replaces the recent blockhash (so unsigned or stale-blockhash transactions can still be simulated) and skips signature verification. Set sigVerify=true to verify signatures (requires a valid recent blockhash; mutually exclusive with replaceRecentBlockhash). Credit cost: 1 credit/call.',
    {
      transaction: z.string().describe('Base64-encoded serialized transaction (not base58). Signed or unsigned.'),
      sigVerify: z.boolean().optional().default(false).describe('Verify transaction signatures. Requires a valid recent blockhash. Mutually exclusive with replaceRecentBlockhash (sigVerify wins if both set).'),
      replaceRecentBlockhash: z.boolean().optional().default(true).describe('Replace the recent blockhash with the latest before simulating (default true) so unsigned/stale transactions can be simulated. Ignored when sigVerify=true.'),
      commitment: z.string().optional().describe('Commitment level: "processed" | "confirmed" | "finalized".'),
      addresses: z.array(z.string()).optional().describe('Optional account addresses (base58) to return post-simulation state for.')
    },
    async ({ transaction, sigVerify, replaceRecentBlockhash, commitment, addresses }, extra) => {
      const ctx = contextFromExtra(extra);
      if (!hasApiKey(ctx)) return noApiKeyResponse(ctx);

      if (typeof transaction !== 'string' || transaction.trim().length === 0) {
        return mcpError('A base64-encoded transaction string is required.', {
          type: 'VALIDATION',
          code: 'INVALID_TRANSACTION',
          retryable: false,
          recovery: 'Pass the base64-encoded (not base58) serialized transaction in the `transaction` field.',
        });
      }

      if (commitment) {
        const err = validateEnum(commitment, ['processed', 'confirmed', 'finalized'], 'Simulate Transaction Error', 'commitment');
        if (err) return err;
      }

      const helius = getHeliusClient(ctx);

      // sigVerify and replaceRecentBlockhash are mutually exclusive at the RPC layer.
      const verify = sigVerify === true;
      const replaceBlockhash = verify ? false : replaceRecentBlockhash !== false;

      const config: Record<string, unknown> = {
        encoding: 'base64',
        sigVerify: verify,
        replaceRecentBlockhash: replaceBlockhash,
      };
      if (commitment) config.commitment = commitment;
      if (addresses && addresses.length > 0) {
        config.accounts = { encoding: 'base64', addresses };
      }

      type SimAccount = { lamports: number | bigint; owner: string; executable: boolean } | null;
      type SimValue = {
        err: unknown;
        logs: string[] | null;
        unitsConsumed?: number | bigint | null;
        returnData?: { programId: string; data: [string, string] } | null;
        accounts?: SimAccount[] | null;
      };
      type SimResult = { context?: { slot?: number | bigint }; value?: SimValue };

      let result: SimResult;
      try {
        result = await (helius as any).simulateTransaction(transaction, config) as SimResult;
      } catch (err) {
        return handleToolError(err, 'Simulate Transaction Error', [
          http400Error('Simulate Transaction Error'),
        ]);
      }

      const value = result?.value;
      if (!value) {
        return mcpText('**Transaction Simulation**\n\nNo simulation result was returned by the RPC.');
      }

      const failed = value.err != null;
      const lines: string[] = ['**Transaction Simulation**', ''];

      if (result.context?.slot != null) {
        lines.push(`**Simulated at slot:** ${Number(result.context.slot).toLocaleString()}`);
      }
      lines.push(`**Status:** ${failed ? '❌ Would fail' : '✅ Would succeed'}`);

      if (failed) {
        const errStr = typeof value.err === 'object' ? JSON.stringify(value.err, bigintReplacer) : String(value.err);
        lines.push(`**Error:** ${errStr}`);
      }
      if (value.unitsConsumed != null) {
        lines.push(`**Compute Units Consumed:** ${Number(value.unitsConsumed).toLocaleString()}`);
      }
      lines.push(`**Signature verification:** ${verify ? 'on' : 'off'} | **Replace blockhash:** ${replaceBlockhash ? 'on' : 'off'}`);

      if (value.returnData?.data?.[0]) {
        lines.push('', `**Return Data** (program \`${value.returnData.programId}\`):`, `\`${value.returnData.data[0]}\``);
      }

      if (value.logs && value.logs.length > 0) {
        lines.push('', `**Program Logs (${value.logs.length}):**`, '```');
        value.logs.forEach((log) => lines.push(log));
        lines.push('```');
      } else {
        lines.push('', '_No program logs returned._');
      }

      if (config.accounts && Array.isArray(value.accounts)) {
        lines.push('', '**Post-Simulation Account State:**');
        (addresses as string[]).forEach((addr, i) => {
          const acc = value.accounts![i];
          if (!acc) {
            lines.push(`- ${formatAddress(addr)}: (not found or empty)`);
          } else {
            lines.push(`- ${formatAddress(addr)}: ${formatSol(Number(acc.lamports))}, owner ${acc.owner}${acc.executable ? ' (executable)' : ''}`);
          }
        });
      }

      return mcpText(truncateResponse(lines.join('\n')));
    }
  );

  // Get Transaction History (unified: parsed, signatures, or raw mode)
  registry.registerAction(
    'getTransactionHistory',
    'BEST FOR: general-purpose transaction history. PREFER getWalletTransfers for sends/receives, getWalletHistory for balance deltas. Get transaction history for a wallet. Modes: "parsed" (~20 credits on mainnet via Parsed Events, ~110 on devnet), "signatures" (~10 credits), "raw" (~10 credits). Supports sortOrder, status filters, and time/slot ranges. To find specific programs, instructions, or token mints in a long history, use scanTransactionHistory.',
    {
      address: z.string().describe('Solana address (base58 encoded)'),
      mode: z.string().optional().default('parsed').describe('"parsed" = decoded human-readable history (default), "signatures" = lightweight signature list, "raw" = full data with advanced Helius filters'),
      limit: z.number().optional().default(10).describe('Number of results (1-1000 for signatures, 1-100 for full/parsed)'),
      sortOrder: z.string().optional().default('desc').describe(HISTORY_FIELD_DOCS.sortOrder),
      before: z.string().optional().describe('[signatures mode, desc only] Cursor: transaction signature (base58 encoded, 86-88 characters) to start searching backwards from'),
      until: z.string().optional().describe('[signatures mode, desc only] Cursor: transaction signature (base58 encoded, 86-88 characters) to search until'),
      paginationToken: z.string().optional().describe(HISTORY_FIELD_DOCS.paginationToken),
      transactionDetails: z.string().optional().default('signatures').describe('[raw mode] "signatures" for basic info (up to 1000), "full" for complete transaction data (up to 100)'),
      status: z.string().optional().default('succeeded').describe(HISTORY_FIELD_DOCS.status),
      tokenAccounts: z.string().optional().describe('"none" = only direct transactions, "balanceChanged" = include token transfers, "all" = all token account activity'),
      blockTimeGte: z.number().optional().describe(HISTORY_FIELD_DOCS.blockTimeGte),
      blockTimeLte: z.number().optional().describe(HISTORY_FIELD_DOCS.blockTimeLte),
      slotGte: z.number().optional().describe(HISTORY_FIELD_DOCS.slotGte),
      slotLte: z.number().optional().describe(HISTORY_FIELD_DOCS.slotLte)
    },
    async ({ address, mode, limit, sortOrder, before, until, paginationToken, transactionDetails, status, tokenAccounts, blockTimeGte, blockTimeLte, slotGte, slotLte }, extra) => {
      const ctx = contextFromExtra(extra);
      if (!hasApiKey(ctx)) return noApiKeyResponse(ctx);
      const helius = getHeliusClient(ctx);

      let err;
      err = validateEnum(mode, ['parsed', 'signatures', 'raw'], 'Transaction History Error', 'mode');
      if (err) return err;
      err = validateEnum(sortOrder, ['asc', 'desc'], 'Transaction History Error', 'sortOrder');
      if (err) return err;
      err = validateEnum(transactionDetails, ['signatures', 'full'], 'Transaction History Error', 'transactionDetails');
      if (err) return err;
      err = validateEnum(status, ['succeeded', 'failed', 'any'], 'Transaction History Error', 'status');
      if (err) return err;
      if (tokenAccounts) {
        err = validateEnum(tokenAccounts, ['none', 'balanceChanged', 'all'], 'Transaction History Error', 'tokenAccounts');
        if (err) return err;
      }

      // Build filters object (shared across modes that use getTransactionsForAddress)
      type Filters = {
        status?: string;
        tokenAccounts?: string;
        blockTime?: { gte?: number; lte?: number };
        slot?: { gte?: number; lte?: number };
        signature?: { lt?: string; gt?: string };
      };

      const filters: Filters = {};
      if (status) filters.status = status;
      if (tokenAccounts) filters.tokenAccounts = tokenAccounts;
      if (blockTimeGte !== undefined || blockTimeLte !== undefined) {
        filters.blockTime = {};
        if (blockTimeGte !== undefined) filters.blockTime.gte = blockTimeGte;
        if (blockTimeLte !== undefined) filters.blockTime.lte = blockTimeLte;
      }
      if (slotGte !== undefined || slotLte !== undefined) {
        filters.slot = {};
        if (slotGte !== undefined) filters.slot.gte = slotGte;
        if (slotLte !== undefined) filters.slot.lte = slotLte;
      }
      if (before || until) {
        filters.signature = {};
        if (before) filters.signature.lt = before;
        if (until) filters.signature.gt = until;
      }

      const statusNote = status === 'any' ? '' : status === 'failed' ? ', failed only' : ', succeeded only — use status="any" or "failed" to include failed txs';

      // ─── SIGNATURES MODE ───
      if (mode === 'signatures') {
        const hasAdvancedFilters = Object.keys(filters).length > 0 || paginationToken;
        const useQuickPath = sortOrder === 'desc' && !hasAdvancedFilters;

        // Fast path: getSignaturesForAddress — cheap RPC call for latest sigs (desc only, no filters)
        if (useQuickPath) {
          try {
            type QuickSigParams = { limit: number; before?: string; until?: string };
            const rpcParams: QuickSigParams = { limit };
            if (before) rpcParams.before = before;
            if (until) rpcParams.until = until;

            // Kit returns bigint for slot/blockTime fields
            const sigs = await (helius as any).getSignaturesForAddress(address, rpcParams);

            if (!sigs || sigs.length === 0) {
              return mcpText(`**Signatures for ${formatAddress(address)}**\n\nNo signatures found.`);
            }

            const lines = [`**Signatures for ${formatAddress(address)}** (${sigs.length} results, newest first${statusNote})`, ''];

            sigs.forEach((sig: any) => {
              const sigStatus = sig.err ? '❌' : '✅';
              const blockTime = sig.blockTime != null ? Number(sig.blockTime) : null;
              const time = blockTime ? new Date(blockTime * 1000).toISOString() : 'N/A';
              lines.push(`${sigStatus} ${sig.signature}`);
              lines.push(`   Slot: ${Number(sig.slot).toLocaleString()} | Time: ${time}`);
              if (sig.memo) {
                lines.push(`   Memo: ${sig.memo}`);
              }
            });

            const lastSignature = sigs[sigs.length - 1]?.signature as string | undefined;
            return mcpText(lines.join('\n'), lastSignature
              ? { continuation: { kind: 'signaturesQuick', lastSignature, until: typeof until === 'string' ? until : undefined } }
              : undefined);
          } catch (err) {
            return handleToolError(err, 'Error fetching signatures');
          }
        }

        // Full path: getTransactionsForAddress — needed for asc sort, filters, or paginationToken
        try {
          const result = await fetchTransactionsForAddress(helius, address, {
            transactionDetails: 'signatures',
            sortOrder,
            limit,
            ...(paginationToken && { paginationToken }),
            ...(Object.keys(filters).length > 0 && { filters })
          });

          if (!result || !result.data || result.data.length === 0) {
            return mcpText(`**Signatures for ${formatAddress(address)}**\n\nNo signatures found.`);
          }

          const items = result.data as unknown as SignatureResult[];
          const orderLabel = sortOrder === 'asc' ? 'oldest first' : 'newest first';
          const lines = [`**Signatures for ${formatAddress(address)}** (${items.length} results, ${orderLabel}${statusNote})`, ''];

          items.forEach((item) => {
            const txStatus = item.err ? '❌' : '✅';
            const time = item.blockTime ? new Date(item.blockTime * 1000).toISOString() : 'N/A';
            lines.push(`${txStatus} ${item.signature}`);
            lines.push(`   Slot: ${item.slot.toLocaleString()} | Time: ${time}`);
            if (item.memo) {
              lines.push(`   Memo: ${item.memo}`);
            }
          });

          if (result.paginationToken) {
            lines.push('', `**Next Page Token:** \`${result.paginationToken}\``);
          }

          return mcpText(lines.join('\n'), result.paginationToken
            ? { continuation: { kind: 'paginationToken', api: 'history', token: result.paginationToken } }
            : undefined);
        } catch (err) {
          return handleToolError(err, 'Error fetching signatures');
        }
      }

      // ─── RAW MODE ───
      if (mode === 'raw') {
        try {
          const result = await fetchTransactionsForAddress(helius, address, {
            transactionDetails: transactionDetails! as 'signatures' | 'full',
            sortOrder,
            limit,
            ...(paginationToken && { paginationToken }),
            ...(Object.keys(filters).length > 0 && { filters })
          });

          if (!result || !result.data || result.data.length === 0) {
            return mcpText(`**Transactions for ${formatAddress(address)}**\n\nNo transactions found.`);
          }

          const orderLabel = sortOrder === 'asc' ? 'oldest first' : 'newest first';
          const lines = [`**Transactions for ${formatAddress(address)}** (${result.data.length} results, ${orderLabel}${statusNote})`, ''];

          if (transactionDetails === 'signatures') {
            const items = result.data as unknown as SignatureResult[];
            items.forEach((item) => {
              const txStatus = item.err ? '❌' : '✅';
              const time = item.blockTime ? new Date(item.blockTime * 1000).toISOString() : 'N/A';
              lines.push(`${txStatus} ${item.signature}`);
              lines.push(`   Slot: ${item.slot.toLocaleString()} | Index: ${item.transactionIndex} | Time: ${time}`);
              if (item.memo) {
                lines.push(`   Memo: ${item.memo}`);
              }
            });
          } else {
            const items = result.data as unknown as FullResult[];
            items.forEach((item) => {
              const sig = item.transaction.signatures[0];
              const txStatus = item.meta.err ? '❌' : '✅';
              const time = item.blockTime ? new Date(item.blockTime * 1000).toISOString() : 'N/A';
              const fee = formatSol(item.meta.fee);

              lines.push(`${txStatus} ${sig}`);
              lines.push(`   Slot: ${item.slot.toLocaleString()} | Index: ${item.transactionIndex} | Time: ${time}`);
              lines.push(`   Fee: ${fee}`);

              // Show balance changes
              const balanceChanges: string[] = [];
              item.meta.preBalances.forEach((pre, idx) => {
                const post = item.meta.postBalances[idx];
                const change = post - pre;
                if (change !== 0) {
                  const changeStr = change > 0 ? `+${formatSol(change)}` : formatSol(change);
                  balanceChanges.push(changeStr);
                }
              });
              if (balanceChanges.length > 0) {
                lines.push(`   Balance changes: ${balanceChanges.slice(0, 3).join(', ')}${balanceChanges.length > 3 ? '...' : ''}`);
              }
            });
          }

          if (result.paginationToken) {
            lines.push('', `**Next Page Token:** \`${result.paginationToken}\``);
          }

          return mcpText(lines.join('\n'), result.paginationToken
            ? { continuation: { kind: 'paginationToken', api: 'raw', token: result.paginationToken } }
            : undefined);
        } catch (err) {
          return handleToolError(err, 'Error fetching transactions');
        }
      }

      // ─── PARSED MODE (default) ───
      try {
        // Step 1: Use getTransactionsForAddress to get sorted signatures in one call
        const sigResult = await fetchTransactionsForAddress(helius, address, {
          transactionDetails: 'signatures',
          sortOrder,
          limit: Math.min(limit, 100),
          ...(paginationToken && { paginationToken }),
          ...(Object.keys(filters).length > 0 && { filters })
        });

        if (!sigResult || !sigResult.data || sigResult.data.length === 0) {
          return mcpText(`**Transaction History for ${formatAddress(address)}**\n\nNo transactions found.`);
        }

        type SigItem = { signature: string };
        const sortedSigs = (sigResult.data as unknown as SigItem[]).map(item => item.signature);
        const orderLabel = sortOrder === 'asc' ? 'oldest first' : 'newest first';
        const continuation = sigResult.paginationToken
          ? { continuation: { kind: 'paginationToken' as const, api: 'history' as const, token: sigResult.paginationToken } }
          : undefined;

        // Step 2 (mainnet): parse the sorted signatures with Parsed Events, which
        // returns results in input order, so no re-sort is needed.
        if (getNetwork(ctx) !== 'devnet') {
          const { parsed, notFound, unparseable } = splitParsedResults(await parseWithParsedEvents(helius, sortedSigs));
          if (parsed.length === 0) {
            return mcpText(`**Transaction History for ${formatAddress(address)}**\n\nNo transactions could be parsed.`);
          }

          const tokenLabel = tokenLabelFrom(await fetchTokenMetadata(helius, collectParsedMints(parsed.map((p) => p.tx))));
          const lines = [`**Transaction History for ${formatAddress(address)}** (${parsed.length} transactions, ${orderLabel}${statusNote})`, ''];
          for (const { signature, tx } of parsed) {
            lines.push(...formatParsedHistoryEntry(signature, tx, tokenLabel), '');
          }
          for (const sig of notFound) lines.push(`⚠️ \`${sig}\` was listed but not found by the parser`, '');
          for (const u of unparseable) lines.push(`⚠️ \`${u.signature}\` could not be parsed: ${u.code}`, '');

          if (sigResult.paginationToken) {
            lines.push(`**Next Page Token:** \`${sigResult.paginationToken}\``);
          }
          return mcpText(truncateResponse(lines.join('\n')), continuation);
        }

        // Step 2 (devnet): Parsed Events is mainnet-only, so enrich with Enhanced Transactions
        // Batch in chunks of 100 (Enhanced API limit)
        const allTransactions: EnrichedTransaction[] = [];
        for (let i = 0; i < sortedSigs.length; i += 100) {
          const batch = sortedSigs.slice(i, i + 100);
          const enriched = await helius.enhanced.getTransactions({
            transactions: batch
          }) as EnrichedTransaction[];
          if (enriched) allTransactions.push(...enriched);
        }

        if (allTransactions.length === 0) {
          return mcpText(`**Transaction History for ${formatAddress(address)}**\n\nNo transactions could be enriched.`);
        }

        // Re-sort to match original order (Enhanced API may return in different order)
        const sigOrder = new Map(sortedSigs.map((sig, idx) => [sig, idx]));
        allTransactions.sort((a, b) => (sigOrder.get(a.signature) ?? 999) - (sigOrder.get(b.signature) ?? 999));

        const tokenMetadata = await fetchTokenMetadata(helius, collectMints(allTransactions));

        const lines = [`**Transaction History for ${formatAddress(address)}** (${allTransactions.length} transactions, ${orderLabel}${statusNote})`, ''];

        allTransactions.forEach((tx) => {
          const time = tx.timestamp ? formatTimestamp(tx.timestamp) : 'N/A';
          const txStatus = tx.transactionError ? '❌' : '✅';
          const type = tx.type || 'UNKNOWN';
          const source = tx.source || '';

          lines.push(`${txStatus} **${type}**${source ? ` (${source})` : ''} - ${time}`);
          lines.push(`   Sig: \`${tx.signature}\``);

          if (tx.description) {
            lines.push(`   ${tx.description}`);
          }

          // Swap summary
          if (tx.events?.swap) {
            const swapSummary = formatSwapSummary(tx.events.swap, tokenMetadata);
            if (swapSummary) {
              lines.push(`   Swap: ${swapSummary}`);
            }
          }

          // Compact token transfer summary (for non-swap transactions)
          if (!tx.events?.swap && tx.tokenTransfers && tx.tokenTransfers.length > 0) {
            const transferParts = tx.tokenTransfers.slice(0, 3).map((t) => {
              const asset = tokenMetadata.get(t.mint);
              const symbol = asset?.token_info?.symbol || asset?.content?.metadata?.symbol || asset?.content?.metadata?.name || formatAddress(t.mint);
              const decimals = asset?.token_info?.decimals ?? t.decimals ?? 0;
              const amount = t.tokenAmount.toLocaleString(undefined, { maximumFractionDigits: Math.min(decimals || 4, 4) });
              return `${amount} ${symbol}`;
            });
            const moreCount = tx.tokenTransfers.length > 3 ? ` +${tx.tokenTransfers.length - 3} more` : '';
            lines.push(`   Transfers: ${transferParts.join(', ')}${moreCount}`);
          }

          if (tx.fee) {
            lines.push(`   Fee: ${formatSol(tx.fee)}`);
          }

          lines.push('');
        });

        if (sigResult.paginationToken) {
          lines.push(`**Next Page Token:** \`${sigResult.paginationToken}\``);
        }

        return mcpText(truncateResponse(lines.join('\n')), continuation);
      } catch (err) {
        return handleToolError(err, 'Error fetching transaction history');
      }
    }
  );

  // Scan Transaction History (Parsed Events scan, mainnet only)
  registry.registerAction(
    'scanTransactionHistory',
    'BEST FOR: finding the transactions in an address\'s history that call specific programs or instructions, or touch specific token mints, without paging through the whole history. PREFER getTransactionHistory for recent activity with no filter, getTransfersByAddress for transfers by amount or counterparty. The server walks the history of a wallet, program, or mint in pages of up to 1,000 transactions and returns only the matches: parsed (default), as signatures, or as a count. A request can stop early with few or no matches and still return a paginationToken; call again with it to cover more history. Mainnet only (Parsed Events API). Cost: 10 credits plus 1 per history page scanned (a page holds up to 1,000 transactions), so at most 20 per request at the default budget.',
    {
      address: z.string().describe('Address whose history is scanned: a wallet, program, or token mint. Prefer the narrowest address, since every transaction it has counts toward the budget. For one token\'s trades, scan its mint rather than the program.'),
      programs: z.array(z.object({
        programId: z.string().describe('Program address. Each program can appear once.'),
        instructions: z.array(z.string()).max(50).optional().describe('Instruction names from any IDL version, as the IDL spells them or in snake_case. A name the program\'s IDLs do not have is rejected; confirm names with heliusStreaming.describeProgram.'),
        discriminators: z.array(z.string()).max(50).optional().describe('Instruction data prefixes, 1 to 8 hex bytes each (optional 0x), for programs without an IDL.'),
        scope: scanScope.describe('"address" (default): the instruction involves the scanned address. "transaction": anywhere in the transaction, e.g. when the address only pays the fee.'),
      })).max(20).optional().describe('Match transactions with an instruction (top-level or CPI) of any of these programs. Omit instructions and discriminators to match any instruction of the program. Up to 20.'),
      mints: z.array(z.object({
        mint: z.string().describe('Token mint. The native SOL mint So11111111111111111111111111111111111111111 matches lamport changes (not the fee); wrapped SOL is ...112.'),
        scope: scanScope.describe('"address" (default): a balance of the scanned address. "transaction": any balance in the transaction. Use "transaction" when scanning a program, whose token accounts belong to PDAs.'),
      })).max(20).optional().describe('Match transactions with a token balance of any of these mints. With programs too, a transaction must match both. Up to 20.'),
      returnShape: z.enum(['transactions', 'signatures', 'count']).optional().default('transactions').describe('"transactions" = parsed matches (default), "signatures" = signatures and slots of every match in the scanned range, "count" = only the number of matches'),
      limit: z.number().int().min(1).max(100).optional().default(10).describe('Most matches to return with returnShape "transactions" (1-100). Ignored by "signatures" and "count".'),
      maxScannedTransactions: z.number().int().min(1).max(10_000).optional().describe('Most transactions to scan in this request (1-10,000, default 10,000). Lower it to cap credits on a busy address.'),
      sortOrder: z.enum(['asc', 'desc']).optional().default('desc').describe(HISTORY_FIELD_DOCS.sortOrder),
      status: z.enum(['succeeded', 'failed', 'any']).optional().describe(HISTORY_FIELD_DOCS.status),
      tokenAccounts: z.enum(['none', 'balanceChanged', 'all']).optional().describe('Transactions that touch only a token account the address owns. Defaults to "none". Set "balanceChanged" when scanning a wallet for a mint, or many incoming transfers are missed.'),
      blockTimeGte: z.number().int().optional().describe(HISTORY_FIELD_DOCS.blockTimeGte),
      blockTimeLte: z.number().int().optional().describe(HISTORY_FIELD_DOCS.blockTimeLte),
      slotGte: z.number().int().optional().describe(HISTORY_FIELD_DOCS.slotGte),
      slotLte: z.number().int().optional().describe(HISTORY_FIELD_DOCS.slotLte),
      paginationToken: z.string().optional().describe(HISTORY_FIELD_DOCS.paginationToken),
    },
    async ({ address, programs, mints, returnShape, limit, maxScannedTransactions, sortOrder, status, tokenAccounts, blockTimeGte, blockTimeLte, slotGte, slotLte, paginationToken }, extra) => {
      const ctx = contextFromExtra(extra);
      if (!hasApiKey(ctx)) return noApiKeyResponse(ctx);

      if (getNetwork(ctx) === 'devnet') {
        return mcpError(`**${SCAN_TITLE}**\n\nScan is part of the Parsed Events API, which serves mainnet only.`, {
          type: 'UNSUPPORTED',
          code: 'MAINNET_ONLY',
          retryable: false,
          recovery: 'Scan a mainnet address with the session network set to mainnet-beta. On devnet, page through getTransactionHistory and filter the results instead.',
        });
      }

      if (!programs?.length && !mints?.length) {
        return mcpError(`**${SCAN_TITLE}**\n\nSet \`programs\`, \`mints\`, or both: a scan returns only the transactions that match them.`, {
          type: 'VALIDATION',
          code: 'MISSING_MATCH',
          retryable: false,
          recovery: 'Pass `programs` (e.g. [{ "programId": "...", "instructions": ["buy"] }]) or `mints` (e.g. [{ "mint": "..." }]). To list every transaction, use getTransactionHistory.',
        });
      }

      const match = {
        ...(programs?.length && { programs }),
        ...(mints?.length && { mints }),
      } as ScanMatch;
      const request: ScanParsedTransactionHistoryRequest<ScanReturnShape> = { address, match, returnShape, sortOrder };
      if (returnShape === 'transactions') request.limit = limit;
      if (maxScannedTransactions !== undefined) request.budget = { maxScannedTransactions };
      if (status) request.status = status;
      if (tokenAccounts) request.tokenAccounts = tokenAccounts;
      const time = scanBounds(blockTimeGte, blockTimeLte);
      if (time) request.time = time;
      const slot = scanBounds(slotGte, slotLte);
      if (slot) request.slot = slot;
      if (paginationToken) request.paginationToken = paginationToken;

      const helius = getHeliusClient(ctx);
      let result;
      try {
        result = await helius.parsedEvents.scan(request);
      } catch (err) {
        return handleToolError(err, 'Error scanning transaction history', [
          http400Error(`${SCAN_TITLE} Error`),
        ]);
      }

      const statusNote = status === 'any' ? '' : status === 'failed' ? ', failed only' : ', succeeded only — use status="any" to include failed txs';
      const orderLabel = sortOrder === 'asc' ? 'oldest first' : 'newest first';
      const lines = [
        `**${SCAN_TITLE} for ${formatAddress(address)}** (${orderLabel}${statusNote})`,
        '',
        '**Match:**',
        ...describeScanMatch(match),
        '',
        `**Scan:** ${formatScanSummary(result.scan)}`,
        '',
      ];

      const token = result.paginationToken || undefined;
      const continues = token ? ' The history continues: call again with the `paginationToken` below to scan further.' : '';

      if (returnShape === 'count') {
        lines.push(`**Matches:** ${result.scan.matchedTransactions.toLocaleString()}`);
        if (token) lines.push('', 'This counts only the range this request scanned. To count the whole window, keep calling with `paginationToken` and add up the counts.');
      } else if (!result.data || result.data.length === 0) {
        lines.push(`No matches in the range this request scanned.${continues}`);
      } else if (returnShape === 'signatures') {
        for (const item of result.data as ScanSignature[]) {
          const time = item.blockTime ? formatTimestamp(item.blockTime) : 'N/A';
          lines.push(`- \`${item.signature}\` | Slot: ${item.slot.toLocaleString()} | ${time}`);
        }
      } else {
        const { parsed, notFound, unparseable } = splitParsedResults(result.data as ParsedTransactionResult[]);
        const tokenLabel = tokenLabelFrom(await fetchTokenMetadata(helius, collectParsedMints(parsed.map((p) => p.tx))));
        for (const { signature, tx } of parsed) {
          lines.push(...formatParsedHistoryEntry(signature, tx, tokenLabel), '');
        }
        for (const sig of notFound) lines.push(`⚠️ \`${sig}\` matched but was not found by the parser`, '');
        for (const u of unparseable) lines.push(`⚠️ \`${u.signature}\` matched but could not be parsed: ${u.code}`, '');
      }

      if (token) lines.push('', `**Next Page Token:** \`${token}\``);

      return mcpText(truncateResponse(lines.join('\n')), token
        ? { continuation: { kind: 'paginationToken', api: 'history', token } }
        : undefined);
    }
  );

  // Get Transfers By Address — parsed token + native SOL transfers (one row per transfer)
  registry.registerAction(
    'getTransfersByAddress',
    'BEST FOR: parsed token + native SOL transfers for an address — one row per transfer (not per transaction). Filters: mint, direction (in/out/any), counterparty (with), time/slot/amount ranges, solMode, topLevelInstruction (top-level transfers only, leaving out CPI transfers such as swap legs). Use getTransactionHistory when you need whole-transaction context. Paginated via paginationToken.',
    {
      address: z.string().describe('Solana address (base58 encoded)'),
      with: z.string().optional().describe('Filter by counterparty address — returns only transfers to/from this address'),
      direction: z.string().optional().default('any').describe('"in" | "out" | "any" — relative to the queried address'),
      mint: z.string().optional().describe('Filter by token mint. Use the WSOL mint to filter native SOL when solMode="merged".'),
      solMode: z.string().optional().describe('"merged" treats SOL and WSOL as one asset; "separate" keeps them distinct'),
      limit: z.number().int().min(1).max(100).optional().default(25).describe('Max transfers per page (1-100)'),
      sortOrder: z.string().optional().default('desc').describe(HISTORY_FIELD_DOCS.sortOrder),
      paginationToken: z.string().optional().describe(HISTORY_FIELD_DOCS.paginationToken),
      commitment: z.string().optional().describe('"finalized" | "confirmed"'),
      amountGte: z.string().optional().describe('Raw u64 amount (as string) lower bound — not UI amount'),
      amountLte: z.string().optional().describe('Raw u64 amount (as string) upper bound — not UI amount'),
      blockTimeGte: z.number().optional().describe(HISTORY_FIELD_DOCS.blockTimeGte),
      blockTimeLte: z.number().optional().describe(HISTORY_FIELD_DOCS.blockTimeLte),
      slotGte: z.number().optional().describe(HISTORY_FIELD_DOCS.slotGte),
      slotLte: z.number().optional().describe(HISTORY_FIELD_DOCS.slotLte),
      topLevelInstruction: z.boolean().optional().describe('true returns only transfers made by the transaction\'s top-level instructions. Transfers that programs make through CPIs (inner instructions), such as the SOL legs of a swap, are left out. Default false.'),
    },
    async ({
      address,
      with: counterparty,
      direction,
      mint,
      solMode,
      limit,
      sortOrder,
      paginationToken,
      commitment,
      amountGte,
      amountLte,
      blockTimeGte,
      blockTimeLte,
      slotGte,
      slotLte,
      topLevelInstruction,
    }, extra) => {
      const ctx = contextFromExtra(extra);
      if (!hasApiKey(ctx)) return noApiKeyResponse(ctx);
      const helius = getHeliusClient(ctx);

      let err;
      err = validateEnum(direction, ['in', 'out', 'any'], 'Transfers By Address Error', 'direction');
      if (err) return err;
      err = validateEnum(sortOrder, ['asc', 'desc'], 'Transfers By Address Error', 'sortOrder');
      if (err) return err;
      if (solMode) {
        err = validateEnum(solMode, ['merged', 'separate'], 'Transfers By Address Error', 'solMode');
        if (err) return err;
      }
      if (commitment) {
        err = validateEnum(commitment, ['finalized', 'confirmed'], 'Transfers By Address Error', 'commitment');
        if (err) return err;
      }

      // SDK's TransferComparisonFilter types amount as `number`, so values outside JS safe-integer
      // range (>2^53) can't be passed without precision loss. u64 raw amounts on high-decimal tokens
      // can exceed this. Surface a clear error rather than silently dropping the filter.
      const parseAmountBound = (raw: string | undefined, label: string): number | undefined | { error: string } => {
        if (raw === undefined) return undefined;
        const n = Number(raw);
        if (!Number.isFinite(n)) {
          return { error: `${label} must be a numeric raw u64 amount (got "${raw}")` };
        }
        if (!Number.isSafeInteger(n) || n < 0) {
          return {
            error: `${label}="${raw}" is outside JS safe integer range (>2^53) or negative. The SDK's amount filter is typed as number — pass a smaller raw amount or filter client-side. (u64 raw amounts can exceed this; high-decimal SPL tokens are the common case.)`,
          };
        }
        return n;
      };

      const filters: NonNullable<GetTransfersByAddressConfig['filters']> = {};
      const aGte = parseAmountBound(amountGte, 'amountGte');
      const aLte = parseAmountBound(amountLte, 'amountLte');
      const amountErrMeta = {
        type: 'VALIDATION' as const,
        code: 'INVALID_AMOUNT_BOUND',
        retryable: false,
        recovery: 'Pass a raw u64 amount within JS safe integer range (<= 2^53), or filter client-side after fetching.',
      };
      if (aGte && typeof aGte === 'object') return mcpError(aGte.error, amountErrMeta);
      if (aLte && typeof aLte === 'object') return mcpError(aLte.error, amountErrMeta);
      if (aGte !== undefined || aLte !== undefined) {
        filters.amount = {};
        if (typeof aGte === 'number') filters.amount.gte = aGte;
        if (typeof aLte === 'number') filters.amount.lte = aLte;
      }
      if (blockTimeGte !== undefined || blockTimeLte !== undefined) {
        filters.blockTime = {};
        if (blockTimeGte !== undefined) filters.blockTime.gte = blockTimeGte;
        if (blockTimeLte !== undefined) filters.blockTime.lte = blockTimeLte;
      }
      if (slotGte !== undefined || slotLte !== undefined) {
        filters.slot = {};
        if (slotGte !== undefined) filters.slot.gte = slotGte;
        if (slotLte !== undefined) filters.slot.lte = slotLte;
      }

      // The enums were validated above
      const config: TransfersConfig = {
        direction: direction as GetTransfersByAddressConfig['direction'],
        limit: Math.min(Math.max(limit, 1), 100),
        sortOrder: sortOrder as GetTransfersByAddressConfig['sortOrder'],
      };
      if (counterparty) config.with = counterparty;
      if (mint) config.mint = mint;
      if (solMode) config.solMode = solMode as GetTransfersByAddressConfig['solMode'];
      if (paginationToken) config.paginationToken = paginationToken;
      if (commitment) config.commitment = commitment as GetTransfersByAddressConfig['commitment'];
      if (topLevelInstruction !== undefined) config.topLevelInstruction = topLevelInstruction;
      if (Object.keys(filters).length > 0) config.filters = filters;

      let result: GetTransfersByAddressResult;
      try {
        // The SDK takes a single [address, config] tuple as the JSON-RPC params
        result = await helius.getTransfersByAddress([address, config]);
      } catch (e) {
        return handleToolError(e, 'Error fetching transfers');
      }

      if (!result || !result.data || result.data.length === 0) {
        return mcpText(`**Transfers for ${formatAddress(address)}**\n\nNo transfers found.`);
      }

      const WSOL = 'So11111111111111111111111111111111111111112';
      const NATIVE_SOL = 'So11111111111111111111111111111111111111111';
      // Native SOL transfers come back with the native mint (or WSOL) and no token accounts. JSON
      // deserialization can surface either `undefined` (key absent) or `null` (key present with null
      // value) — accept both.
      const isNativeSol = (t: TransferRow) =>
        (t.mint === NATIVE_SOL || t.mint === WSOL) && t.fromTokenAccount == null && t.toTokenAccount == null;

      const mints = new Set<string>();
      for (const t of result.data) {
        if (t.mint && !isNativeSol(t)) mints.add(t.mint);
      }
      const tokenMetadata = await fetchTokenMetadata(helius, mints);

      const symbolFor = (m: string) => {
        const asset = tokenMetadata.get(m);
        return asset?.token_info?.symbol || asset?.content?.metadata?.symbol || asset?.content?.metadata?.name || formatAddress(m);
      };

      const formatAmount = (t: TransferRow): string => {
        // Use uiAmount (string, precision-preserving) directly and trim trailing zeros for readability.
        // Native SOL rows carry it too, already scaled from lamports.
        const ui = t.uiAmount ?? '';
        if (!ui.includes('.')) return ui;
        return ui.replace(/0+$/, '').replace(/\.$/, '');
      };

      const orderLabel = sortOrder === 'asc' ? 'oldest first' : 'newest first';
      const lines = [`**Transfers for ${formatAddress(address)}** (${result.data.length} transfers, ${orderLabel})`, ''];

      for (const t of result.data) {
        const sym = isNativeSol(t) ? 'SOL' : symbolFor(t.mint);
        const from = t.fromUserAccount ? formatAddress(t.fromUserAccount) : (t.type === 'mint' ? 'mint' : '?');
        const to = t.toUserAccount ? formatAddress(t.toUserAccount) : (t.type === 'burn' ? 'burn' : '?');
        const time = t.blockTime ? formatTimestamp(Number(t.blockTime)) : 'N/A';
        const dirArrow = '→';
        // innerInstructionIdx is 0 for top-level transfers and 1+ for transfers made through a CPI.
        const viaCpi = (t.innerInstructionIdx ?? 0) > 0 ? ' [via CPI]' : '';
        lines.push(`${t.type.toUpperCase()} ${formatAmount(t)} ${sym} (${t.mint})${viaCpi}`);
        lines.push(`   ${from} ${dirArrow} ${to}`);
        lines.push(`   Sig: \`${t.signature}\` | Slot: ${t.slot.toLocaleString()} | ${time}`);
        if (t.feeAmount && t.feeAmount !== '0') {
          lines.push(`   Fee: ${t.feeUiAmount ?? t.feeAmount} ${sym}`);
        }
        lines.push('');
      }

      if (result.paginationToken) {
        lines.push(`**Next Page Token:** \`${result.paginationToken}\``);
      }

      return mcpText(truncateResponse(lines.join('\n')), result.paginationToken
        ? { continuation: { kind: 'paginationToken', api: 'raw', token: result.paginationToken } }
        : undefined);
    }
  );
}
