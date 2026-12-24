import { z } from 'zod';
import type { ActionRegistry } from '../router/action-registry.js';
import { getLaserstreamUrl, getNetwork, hasApiKey } from '../utils/helius.js';
import { mcpText, mcpError, validateEnum, handleToolError, warnInvalidAddresses, warnAddressConflicts } from '../utils/errors.js';
import { noApiKeyResponse } from './shared.js';
import { fetchDoc, extractSections, truncateDoc } from '../utils/docs.js';
import { contextFromExtra } from '../utils/request-context.js';

/** The subscribe request as a TypeScript literal: JSON, except `commitment` references the SDK's enum. */
function requestLiteral(sub: Record<string, unknown>): string {
  const { commitment, ...rest } = sub;
  const json = JSON.stringify(rest);
  if (!commitment) return json;
  const fields = json === '{}' ? '' : `${json.slice(1, -1)},`;
  return `{${fields}"commitment":CommitmentLevel.${commitment}}`;
}

export function registerLaserstreamTools(registry: ActionRegistry) {

  registry.registerAction(
    'laserstreamSubscribe',
    'BEST FOR: lowest-latency production streaming via gRPC (slots, accounts, transactions, blocks). PREFER transactionSubscribe for simpler WebSocket-based streaming. PREFER createWebhook for fire-and-forget notifications. Get Laserstream gRPC config for high-performance Solana streaming. Subscribe to slots, accounts, transactions, blocks, or entries. 48-hour historical replay. Business+ plan for mainnet. Returns connection config and code example.',
    {
      region: z.string().optional().default('ewr').describe('Closest gRPC region: "ewr" (Newark, default), "pitt", "slc", "lax", "lon", "ams", "fra", "tyo", or "sgp"'),
      commitment: z.string().optional().describe('Commitment level filter. Values: "processed", "confirmed", "finalized". Used with filterByCommitment to limit slot/block updates to a specific level.'),
      subscribeSlots: z.boolean().optional().describe('Subscribe to slot updates (notifications on each new slot the validator processes)'),
      filterByCommitment: z.boolean().optional().describe('When true, only emit slot updates matching the specified commitment level. Requires commitment to be set.'),
      subscribeAccounts: z.array(z.string()).optional().describe('Account public keys to watch (base58 encoded)'),
      accountOwners: z.array(z.string()).optional().describe('Filter by owner addresses (base58 encoded)'),
      subscribeTransactions: z.boolean().optional().describe('Subscribe to transactions. Very high volume unless filtered with transactionAccountInclude or transactionAccountRequired.'),
      transactionAccountInclude: z.array(z.string()).optional().describe('Accounts (base58), any of which a transaction must involve'),
      transactionAccountExclude: z.array(z.string()).optional().describe('Drop transactions that involve any of these accounts (base58), even if they match transactionAccountInclude'),
      transactionAccountRequired: z.array(z.string()).optional().describe('Accounts (base58) a transaction must involve, all of them'),
      subscribeBlocks: z.boolean().optional().describe('Subscribe to full block data (includes all transactions in each block)'),
      subscribeBlocksMeta: z.boolean().optional().describe('Subscribe to block metadata only (slot, blockhash, rewards — without full transaction data)'),
      subscribeEntries: z.boolean().optional().describe('Subscribe to ledger entries (shred-level data — the lowest-level stream available)'),
      fromSlot: z.string().optional().describe('Starting slot for historical replay, up to about 48 hours back'),
      keepalive: z.boolean().optional().default(true).describe('Send gRPC keepalive pings to maintain the connection (default: true). Set to false only if your client handles its own keepalive.')
    },
    async (params, extra) => {
      const ctx = contextFromExtra(extra);
      if (!hasApiKey(ctx)) return noApiKeyResponse(ctx);

      let err;
      err = validateEnum(params.region, ['ewr', 'pitt', 'slc', 'lax', 'lon', 'ams', 'fra', 'tyo', 'sgp'], 'Laserstream Error', 'region');
      if (err) return err;
      if (params.commitment) {
        err = validateEnum(params.commitment, ['processed', 'confirmed', 'finalized'], 'Laserstream Error', 'commitment');
        if (err) return err;
      }

      // Validate fromSlot is a non-negative integer string
      if (params.fromSlot !== undefined) {
        const slotNum = Number(params.fromSlot);
        if (!Number.isInteger(slotNum) || slotNum < 0) {
          return mcpError(
            `**Laserstream Error**\n\nInvalid fromSlot "${params.fromSlot}". Must be a non-negative integer slot number.`,
            { type: 'VALIDATION', code: 'INVALID_PARAM', retryable: false, recovery: 'Provide a non-negative integer slot number for fromSlot.' }
          );
        }
      }

      // Check that at least one subscription type is selected
      const hasSubscription = params.subscribeSlots || params.subscribeAccounts || params.accountOwners
        || params.subscribeTransactions || params.transactionAccountInclude || params.transactionAccountExclude || params.transactionAccountRequired
        || params.subscribeBlocks || params.subscribeBlocksMeta || params.subscribeEntries;

      // Collect warnings for config issues that would fail at runtime
      const warnings: string[] = [];

      if (!hasSubscription) {
        warnings.push('No subscription type selected. You must subscribe to at least one of: slots, accounts, transactions, blocks, blocksMeta, or entries.');
      }

      if (params.filterByCommitment && !params.commitment) {
        warnings.push('filterByCommitment is set but no commitment level was provided. Add commitment ("processed", "confirmed", or "finalized") for filtering to take effect.');
      }

      if (params.keepalive === false) {
        warnings.push('keepalive=false: The gRPC connection will not send keepalive pings. This may cause disconnects on idle streams. The default (true) is recommended.');
      }

      // Validate address arrays for empty/blank and invalid format
      const addressArrays: [string, string[] | undefined][] = [
        ['subscribeAccounts', params.subscribeAccounts],
        ['accountOwners', params.accountOwners],
        ['transactionAccountInclude', params.transactionAccountInclude],
        ['transactionAccountExclude', params.transactionAccountExclude],
        ['transactionAccountRequired', params.transactionAccountRequired],
      ];
      for (const [name, arr] of addressArrays) {
        if (arr) {
          if (arr.length === 0) {
            warnings.push(`${name} is an empty array. This filter will have no effect.`);
          } else {
            warnings.push(...warnInvalidAddresses(name, arr));
          }
        }
      }

      const conflict = warnAddressConflicts('transactionAccountInclude', params.transactionAccountInclude, 'transactionAccountExclude', params.transactionAccountExclude);
      if (conflict) warnings.push(conflict);

      if (params.subscribeTransactions && !params.transactionAccountInclude && !params.transactionAccountExclude && !params.transactionAccountRequired) {
        warnings.push('subscribeTransactions is enabled with no account filters. This will stream ALL transactions on the network, which produces extremely high volume. Consider adding transactionAccountInclude or transactionAccountRequired filters.');
      }

      if (params.fromSlot !== undefined && Number(params.fromSlot) === 0) {
        warnings.push('fromSlot is 0 (genesis). Laserstream replays only about the last 48 hours, and less on some endpoints. Use a recent slot number for replay.');
      } else if (params.fromSlot !== undefined) {
        warnings.push('fromSlot is only replayable while it is at or above the endpoint\'s oldest available slot. Call subscribeReplayInfo() on this same endpoint first; if fromSlot is below firstAvailable, report the missing slots instead of silently starting later.');
      }

      try {
        const network = getNetwork(ctx);
        const endpoint = getLaserstreamUrl(ctx, params.region as 'ewr' | 'pitt' | 'slc' | 'lax' | 'lon' | 'ams' | 'fra' | 'tyo' | 'sgp');
        const sub: any = {};
        // Each filter type is a map from a client-chosen filter name to its filter.
        const FILTER = 'helius-mcp';

        if (params.subscribeSlots) sub.slots = { [FILTER]: { filterByCommitment: params.filterByCommitment } };
        if (params.subscribeAccounts || params.accountOwners) {
          const accounts: any = {};
          if (params.subscribeAccounts) accounts.account = params.subscribeAccounts;
          if (params.accountOwners) accounts.owner = params.accountOwners;
          sub.accounts = { [FILTER]: accounts };
        }
        if (params.subscribeTransactions || params.transactionAccountInclude || params.transactionAccountExclude || params.transactionAccountRequired) {
          const transactions: any = {};
          if (params.transactionAccountInclude) transactions.accountInclude = params.transactionAccountInclude;
          if (params.transactionAccountExclude) transactions.accountExclude = params.transactionAccountExclude;
          if (params.transactionAccountRequired) transactions.accountRequired = params.transactionAccountRequired;
          sub.transactions = { [FILTER]: transactions };
        }
        if (params.subscribeBlocks) sub.blocks = { [FILTER]: {} };
        if (params.subscribeBlocksMeta) sub.blocksMeta = { [FILTER]: {} };
        if (params.subscribeEntries) sub.entry = { [FILTER]: {} };
        const commitment = params.commitment?.toUpperCase();
        if (commitment) sub.commitment = commitment;
        if (params.fromSlot !== undefined) sub.fromSlot = Number(params.fromSlot);
        if (params.keepalive === false) sub.keepalive = false;

        const lines = [
          '**Laserstream gRPC Subscription**',
          '',
          `**Network:** ${network}`,
          `**Endpoint:** \`${endpoint}\``,
          '',
        ];

        if (warnings.length > 0) {
          lines.push('**Warnings:**');
          warnings.forEach(w => lines.push(`- ${w}`));
          lines.push('');
        }

        lines.push(
          '**Config:**',
          '```json',
          JSON.stringify(sub, null, 2),
          '```',
          '',
          '**Example Code:**',
          '```typescript',
          `import { subscribe${commitment ? ', CommitmentLevel' : ''} } from "helius-laserstream";`,
          '',
          'await subscribe(',
          `  { apiKey: process.env.HELIUS_API_KEY!, endpoint: "${endpoint}" },`,
          '  ' + requestLiteral(sub) + ',',
          '  (data) => console.log("Update:", data),',
          '  (error) => console.error("Error:", error)',
          ');',
          '```',
          '',
          '**SDK:** npm install helius-laserstream',
          '**Docs:** https://www.helius.dev/docs/laserstream/grpc',
        );

        return mcpText(lines.join('\n'));
      } catch (err) {
        return handleToolError(err, 'Error');
      }
    }
  );

  registry.registerAction(
    'getLaserstreamInfo',
    'Get Helius Laserstream gRPC capabilities, regions, pricing, and plan requirements. Lowest latency Solana streaming with 48h replay. Fetches live from official documentation.',
    {},
    async (_args, extra) => {
      const ctx = contextFromExtra(extra);
      const endpoint = getLaserstreamUrl(ctx);

      let content: string;
      try {
        content = await fetchDoc('laserstream');
      } catch {
        return mcpError(
          'Could not fetch live Laserstream documentation. Try:\n' +
          '- `lookupHeliusDocs({ topic: \'laserstream\' })` for full documentation\n' +
          '- Visit https://www.helius.dev/docs/laserstream/grpc directly',
          { type: 'API', code: 'FETCH_FAILED', retryable: true, recovery: 'Try lookupHeliusDocs({ topic: "laserstream" }) or visit https://www.helius.dev/docs/laserstream/grpc directly' }
        );
      }

      const capabilities = extractSections(content, ['capabilities', 'features'], { includeLooseMatches: false });
      const regions = extractSections(content, ['regions', 'endpoints'], { includeLooseMatches: false });
      const plans = extractSections(content, ['plan requirements', 'pricing'], { includeLooseMatches: false });
      const sections = [capabilities, regions, plans].filter(Boolean).join('\n\n');
      const body = sections || truncateDoc(content);

      const result = [
        '# Helius Laserstream (Official)',
        '',
        `**Endpoint:** \`${endpoint}\``,
        '',
        body,
        '',
        '---',
        'Source: https://www.helius.dev/docs/laserstream/grpc (fetched live)',
      ].join('\n');
      return mcpText(result);
    }
  );
}
