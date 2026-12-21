import { z } from 'zod';
import type { ActionRegistry } from '../router/action-registry.js';
import { getEnhancedWebSocketHost, getEnhancedWebSocketUrl, hasApiKey } from '../utils/helius.js';
import { noApiKeyResponse } from './shared.js';
import { mcpText, mcpError, validateEnum, handleToolError, warnInvalidAddresses, warnInvalidAddress, warnAddressConflicts } from '../utils/errors.js';
import { fetchDoc, extractSections, truncateDoc } from '../utils/docs.js';
import { contextFromExtra } from '../utils/request-context.js';

export function registerEnhancedWebSocketTools(registry: ActionRegistry) {

  registry.registerAction(
    'transactionSubscribe',
    'BEST FOR: real-time transaction streaming for live UI updates (WebSocket). PREFER createWebhook for fire-and-forget server-to-server notifications. PREFER laserstreamSubscribe for lowest-latency production streaming. Get Enhanced WebSocket config for real-time Solana transaction streaming. Filter by accounts, vote/failed txns, or signatures. Up to 50,000 addresses per filter. Developer+ plans only. Returns connection config and code example. Data streaming cost: 2 credits per 0.1 MB received.',
    {
      vote: z.boolean().optional().describe('Include vote transactions'),
      failed: z.boolean().optional().describe('Include failed transactions'),
      signature: z.string().optional().describe('Transaction signature (base58 encoded, 86-88 characters) to filter to'),
      accountInclude: z.array(z.string()).optional().describe('Accounts to include in filter (base58 encoded, up to 50,000). OR logic: tx matches if it involves ANY of these accounts. Use accountRequired for AND logic.'),
      accountExclude: z.array(z.string()).optional().describe('Accounts to exclude from results (base58 encoded). Transactions involving ANY of these accounts are filtered out, even if they match accountInclude.'),
      accountRequired: z.array(z.string()).optional().describe('Accounts required in every matched transaction (base58 encoded). AND logic: tx must involve ALL of these accounts. Use accountInclude for OR logic.'),
      commitment: z.string().optional().default('confirmed').describe('Commitment level for transaction confirmation. Values: "processed", "confirmed" (default), "finalized"'),
      encoding: z.string().optional().default('jsonParsed').describe('Response encoding format. Values: "base58", "base64", "jsonParsed" (default — recommended, returns decoded instruction data)'),
      transactionDetails: z.string().optional().default('full').describe('Level of transaction detail in response. Values: "full" (default — complete data), "signatures" (just sigs), "accounts" (account keys only), "none"'),
      showRewards: z.boolean().optional().default(false).describe('Include block rewards in transaction results (default: false)'),
      maxSupportedTransactionVersion: z.number().optional().default(1).describe('Max transaction version to return. Defaults to 1, which includes legacy and versioned transactions (v0 and v1).')
    },
    async (params, extra) => {
      const ctx = contextFromExtra(extra);
      if (!hasApiKey(ctx)) return noApiKeyResponse(ctx);
      let err;
      err = validateEnum(params.commitment, ['processed', 'confirmed', 'finalized'], 'Transaction Subscribe Error', 'commitment');
      if (err) return err;
      err = validateEnum(params.encoding, ['base58', 'base64', 'jsonParsed'], 'Transaction Subscribe Error', 'encoding');
      if (err) return err;
      err = validateEnum(params.transactionDetails, ['full', 'signatures', 'accounts', 'none'], 'Transaction Subscribe Error', 'transactionDetails');
      if (err) return err;

      // Collect warnings for config issues that would fail at runtime
      const warnings: string[] = [];

      const addressArrays: [string, string[] | undefined][] = [
        ['accountInclude', params.accountInclude],
        ['accountExclude', params.accountExclude],
        ['accountRequired', params.accountRequired],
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

      const conflict = warnAddressConflicts('accountInclude', params.accountInclude, 'accountExclude', params.accountExclude);
      if (conflict) warnings.push(conflict);

      if (!params.accountInclude && !params.accountExclude && !params.accountRequired && !params.signature) {
        warnings.push('No account filters or signature specified. This will stream ALL transactions on the network, which produces very high volume. Consider adding filters to reduce traffic.');
      }

      try {
        const wsUrl = getEnhancedWebSocketUrl(ctx);

        const filter: any = {};
        if (params.vote !== undefined) filter.vote = params.vote;
        if (params.failed !== undefined) filter.failed = params.failed;
        if (params.signature) filter.signature = params.signature;
        if (params.accountInclude) filter.accountInclude = params.accountInclude;
        if (params.accountExclude) filter.accountExclude = params.accountExclude;
        if (params.accountRequired) filter.accountRequired = params.accountRequired;

        const options: any = {
          commitment: params.commitment,
          encoding: params.encoding,
          transactionDetails: params.transactionDetails,
          showRewards: params.showRewards,
          maxSupportedTransactionVersion: params.maxSupportedTransactionVersion
        };

        const subscriptionRequest = {
          jsonrpc: '2.0', id: 1,
          method: 'transactionSubscribe',
          params: [filter, options]
        };

        const lines = [
          '**Enhanced WebSocket - Transaction Subscribe**',
          '',
          `**URL:** \`${wsUrl}\``,
          '',
        ];

        if (warnings.length > 0) {
          lines.push('**Warnings:**');
          warnings.forEach(w => lines.push(`- ${w}`));
          lines.push('');
        }

        lines.push(
          '**Subscription Request:**',
          '```json',
          JSON.stringify(subscriptionRequest, null, 2),
          '```',
          '',
          '**Example Code:**',
          '```typescript',
          `const ws = new WebSocket(\`${getEnhancedWebSocketHost(ctx)}/?api-key=\${process.env.HELIUS_API_KEY}\`);`,
          'ws.on("open", () => {',
          '  ws.send(JSON.stringify(' + JSON.stringify(subscriptionRequest) + '));',
          '  setInterval(() => ws.ping(), 30000);',
          '});',
          'ws.on("message", (data) => {',
          '  const msg = JSON.parse(data.toString());',
          '  if (msg.method === "transactionNotification") {',
          '    console.log("Transaction:", msg.params);',
          '  }',
          '});',
          '```',
        );

        return mcpText(lines.join('\n'));
      } catch (err) {
        return handleToolError(err, 'Error');
      }
    }
  );

  registry.registerAction(
    'accountSubscribe',
    'BEST FOR: real-time account change monitoring for live UI updates (WebSocket). PREFER createWebhook for fire-and-forget notifications on account changes. PREFER laserstreamSubscribe for lowest-latency production streaming. Get Enhanced WebSocket config for real-time Solana account monitoring. Track balance changes and data updates. Developer+ plans only. Returns connection config and code example. Data streaming cost: 2 credits per 0.1 MB received.',
    {
      account: z.string().describe('Account address (base58 encoded)'),
      encoding: z.string().optional().default('base58').describe('Account data encoding format. Values: "base58" (default), "base64", "base64+zstd" (compressed), "jsonParsed" (decoded if known program)'),
      commitment: z.string().optional().default('finalized').describe('Commitment level for change notifications. Values: "processed", "confirmed", "finalized" (default — most reliable)')
    },
    async ({ account, encoding, commitment }, extra) => {
      const ctx = contextFromExtra(extra);
      if (!hasApiKey(ctx)) return noApiKeyResponse(ctx);
      let err;
      err = validateEnum(encoding, ['base58', 'base64', 'base64+zstd', 'jsonParsed'], 'Account Subscribe Error', 'encoding');
      if (err) return err;
      err = validateEnum(commitment, ['finalized', 'confirmed', 'processed'], 'Account Subscribe Error', 'commitment');
      if (err) return err;

      // Collect warnings for config issues that would fail at runtime
      const warnings: string[] = [];

      const addrWarning = warnInvalidAddress('account', account);
      if (addrWarning) warnings.push(addrWarning);

      try {
        const wsUrl = getEnhancedWebSocketUrl(ctx);

        const subscriptionRequest = {
          jsonrpc: '2.0', id: 1,
          method: 'accountSubscribe',
          params: [account, { encoding, commitment }]
        };

        const lines = [
          '**Enhanced WebSocket - Account Subscribe**',
          '',
          `**Account:** \`${account}\``,
          `**URL:** \`${wsUrl}\``,
          '',
        ];

        if (warnings.length > 0) {
          lines.push('**Warnings:**');
          warnings.forEach(w => lines.push(`- ${w}`));
          lines.push('');
        }

        lines.push(
          '**Subscription Request:**',
          '```json',
          JSON.stringify(subscriptionRequest, null, 2),
          '```',
          '',
          '**Example Code:**',
          '```typescript',
          `const ws = new WebSocket(\`${getEnhancedWebSocketHost(ctx)}/?api-key=\${process.env.HELIUS_API_KEY}\`);`,
          'ws.on("open", () => {',
          '  ws.send(JSON.stringify(' + JSON.stringify(subscriptionRequest) + '));',
          '  setInterval(() => ws.ping(), 30000);',
          '});',
          'ws.on("message", (data) => {',
          '  const msg = JSON.parse(data.toString());',
          '  if (msg.method === "accountNotification") {',
          '    console.log("Account updated:", msg.params.result.value);',
          '  }',
          '});',
          '```',
        );

        return mcpText(lines.join('\n'));
      } catch (err) {
        return handleToolError(err, 'Error');
      }
    }
  );

  registry.registerAction(
    'getEnhancedWebSocketInfo',
    'Get Helius Enhanced WebSocket capabilities, endpoints, and plan requirements. 1.5-2x faster than standard WebSockets. Fetches live from official documentation.',
    {},
    async (_args, extra) => {
      const wsUrl = getEnhancedWebSocketUrl(contextFromExtra(extra));

      let content: string;
      try {
        content = await fetchDoc('enhanced-websockets');
      } catch {
        return mcpError(
          'Could not fetch live Enhanced WebSocket documentation. Try:\n' +
          '- `lookupHeliusDocs({ topic: \'enhanced-websockets\' })` for full documentation\n' +
          '- Visit https://www.helius.dev/docs/enhanced-websockets directly',
          { type: 'API', code: 'FETCH_FAILED', retryable: true, recovery: 'Try lookupHeliusDocs({ topic: "enhanced-websockets" }) or visit https://www.helius.dev/docs/enhanced-websockets directly' }
        );
      }

      const capabilities = extractSections(content, ['capabilities', 'features'], { includeLooseMatches: false });
      const subscriptions = extractSections(content, ['subscriptions', 'endpoints'], { includeLooseMatches: false });
      const plans = extractSections(content, ['plan requirements', 'plans'], { includeLooseMatches: false });
      const sections = [capabilities, subscriptions, plans].filter(Boolean).join('\n\n');
      const body = sections || truncateDoc(content);

      const result = [
        '# Helius Enhanced WebSockets (Official)',
        '',
        `**Endpoint:** \`${wsUrl}\``,
        '',
        body,
        '',
        '---',
        'Source: https://www.helius.dev/docs/enhanced-websockets (fetched live)',
      ].join('\n');
      return mcpText(result);
    }
  );
}
