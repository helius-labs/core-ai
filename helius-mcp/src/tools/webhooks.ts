import { z } from 'zod';
import type { ActionRegistry } from '../router/action-registry.js';
import { getHeliusClient, hasApiKey } from '../utils/helius.js';
import { formatAddress } from '../utils/formatters.js';
import { noApiKeyResponse } from './shared.js';
import { TRANSACTION_TYPES } from '../types/transaction-types.js';
import { mcpText, mcpError, validateEnum, handleToolError, http404Error, http400Error } from '../utils/errors.js';
import { contextFromExtra } from '../utils/request-context.js';
import { isAvailableOnCurrentSurface } from '../router/surface.js';

/**
 * A webhook's delivery state. `active` defaults to true; Helius sets it false
 * when it auto-disables a webhook whose endpoint keeps failing.
 */
function webhookStatus(active: boolean | undefined): string {
  if (active !== false) return 'enabled';
  // The read-only surface has no toggleWebhook, so point at the dashboard there.
  const fix = isAvailableOnCurrentSurface('toggleWebhook')
    ? 're-enable with `toggleWebhook` once the endpoint is fixed'
    : 're-enable at https://dashboard.helius.dev/webhooks once the endpoint is fixed';
  return `**disabled**, no deliveries (${fix})`;
}

/** Blank is an error rather than "omitted", which would create or keep a webhook without the secret the caller meant to set. */
const authHeaderField = () => z.string().trim().min(1, 'must not be blank').optional();

/**
 * Redact the submitted auth header from an API error, which may echo it, and
 * also its credential alone, without the scheme ("Bearer"). The error body is
 * usually JSON, so the JSON-escaped form of each goes too.
 */
function withoutAuthHeader(err: unknown, authHeader: string | undefined): unknown {
  if (!authHeader || !(err instanceof Error)) return err;
  const credential = authHeader.replace(/^\S+\s+/, '');
  err.message = [authHeader, credential]
    .flatMap((secret) => [secret, JSON.stringify(secret).slice(1, -1)])
    .reduce((out, secret) => out.replaceAll(secret, '[redacted]'), err.message);
  return err;
}

export function registerWebhookTools(registry: ActionRegistry) {
  registry.registerAction(
    'getAllWebhooks',
    'List all webhooks for your Helius account, enabled or disabled. Shows webhook IDs, URLs, and whether each is receiving deliveries. Use getWebhookByID for the monitored addresses. Credit cost: 100 credits/call (management operation).',
    {},
    async (_args, extra) => {
      const ctx = contextFromExtra(extra);
      if (!hasApiKey(ctx)) return noApiKeyResponse(ctx);
      try {
        const helius = getHeliusClient(ctx);
        const webhooks = await helius.webhooks.getAll();

        if (!webhooks || webhooks.length === 0) {
          return mcpText('**Webhooks**\n\nNo webhooks configured.');
        }

        const lines = [`**Webhooks** (${webhooks.length} total)`, ''];
        webhooks.forEach((webhook: any, i: number) => {
          lines.push(`${i + 1}. **${webhook.webhookType || 'Webhook'}**`);
          lines.push(`   ID: ${webhook.webhookID}`);
          lines.push(`   URL: ${webhook.webhookURL}`);
          lines.push(`   Status: ${webhookStatus(webhook.active)}`);
          if (webhook.accountAddresses && webhook.accountAddresses.length > 0) {
            lines.push(`   Monitoring: ${webhook.accountAddresses.length} address(es)`);
          }
          lines.push('');
        });

        return mcpText(lines.join('\n'));
      } catch (err) {
        return handleToolError(err, 'Error');
      }
    }
  );

  registry.registerAction(
    'getWebhookByID',
    'Get detailed information about a specific webhook by its ID. Credit cost: 100 credits/call (management operation).',
    {
      webhookID: z.string().describe('Webhook ID')
    },
    async ({ webhookID }, extra) => {
      const ctx = contextFromExtra(extra);
      if (!hasApiKey(ctx)) return noApiKeyResponse(ctx);
      try {
        const helius = getHeliusClient(ctx);
        const webhook = await helius.webhooks.get(webhookID);

        const lines = [
          `**Webhook Details**`,
          '',
          `**ID:** ${webhook.webhookID}`,
          `**Type:** ${webhook.webhookType}`,
          `**URL:** ${webhook.webhookURL}`,
          `**Status:** ${webhookStatus(webhook.active)}`,
        ];

        if (webhook.accountAddresses && webhook.accountAddresses.length > 0) {
          lines.push('', '**Monitored Addresses:**');
          webhook.accountAddresses.slice(0, 20).forEach((addr: string) => {
            lines.push(`- ${formatAddress(addr)}`);
          });
          if (webhook.accountAddresses.length > 20) {
            lines.push(`... and ${webhook.accountAddresses.length - 20} more`);
          }
        }

        return mcpText(lines.join('\n'));
      } catch (err) {
        return handleToolError(err, 'Error fetching webhook', [
          http404Error('Webhook Details', `Webhook not found. The ID "${webhookID}" does not exist. Use getAllWebhooks to list your webhooks.`),
          http400Error('Webhook Details'),
        ]);
      }
    }
  );

  registry.registerAction(
    'createWebhook',
    'BEST FOR: fire-and-forget event notifications (server-to-server push). PREFER transactionSubscribe for live client-side streaming. PREFER laserstreamSubscribe for lowest-latency production streaming. Create a webhook to monitor Solana events in real-time with powerful filtering. Use this to track NFT sales, token swaps, staking, and 150+ transaction types. Webhooks send HTTP POST with parsed transaction data to your URL. Enhanced webhooks include human-readable descriptions. Credit cost: 100 credits to create (management operation). Each event delivered subsequently costs 1 credit.',
    {
      webhookURL: z.string().describe('Your webhook URL endpoint'),
      webhookType: z.string().describe('Webhook type - use "enhanced" for parsed transaction data with descriptions'),
      accountAddresses: z.array(z.string()).describe('Array of Solana addresses to monitor (base58 encoded, up to 100,000 per webhook)'),
      transactionTypes: z.array(z.string()).optional().describe('Transaction types to monitor - e.g. ["SWAP", "NFT_SALE"]. Use ["ANY"] to receive all types. Common types: NFT_SALE, NFT_MINT, SWAP, TRANSFER, STAKE_TOKEN, UNSTAKE_TOKEN, BUY, SELL, TOKEN_MINT'),
      authHeader: authHeaderField().describe('Secret sent as the Authorization header of each delivery, so the endpoint can verify the sender')
    },
    async ({ webhookURL, webhookType, accountAddresses, transactionTypes, authHeader }, extra) => {
      const ctx = contextFromExtra(extra);
      if (!hasApiKey(ctx)) return noApiKeyResponse(ctx);
      const err = validateEnum(webhookType, ['enhanced', 'raw', 'discord'], 'Create Webhook Error', 'webhook type');
      if (err) return err;
      if (transactionTypes) {
        const invalid = transactionTypes.filter(t => !(TRANSACTION_TYPES as readonly string[]).includes(t));
        if (invalid.length > 0) {
          return mcpError(
            `**Create Webhook Error**\n\nInvalid transaction type(s): ${invalid.join(', ')}. See valid types: https://www.helius.dev/docs/webhooks/transaction-types`,
            { type: 'VALIDATION', code: 'INVALID_ENUM', retryable: false, recovery: `Remove invalid transaction types: ${invalid.join(', ')}. See https://www.helius.dev/docs/webhooks/transaction-types for valid types.` }
          );
        }
      }
      try {
        const helius = getHeliusClient(ctx);
        const webhook = await helius.webhooks.create({
          webhookURL,
          webhookType,
          accountAddresses,
          // The SDK requires transactionTypes; omitting it means all types.
          transactionTypes: transactionTypes ?? ['ANY'],
          ...(authHeader ? { authHeader } : {}),
        });

        return mcpText(`✅ **Webhook Created**\n\n**ID:** ${webhook.webhookID}\n**URL:** ${webhook.webhookURL}\n**Monitoring:** ${accountAddresses.length} address(es)`);
      } catch (err) {
        return handleToolError(withoutAuthHeader(err, authHeader), 'Error creating webhook', [
          http400Error('Create Webhook Error'),
        ]);
      }
    }
  );

  registry.registerAction(
    'updateWebhook',
    'Update webhook configuration including URL, monitored addresses, or transaction type filters. Use this to add/remove addresses or change which transaction types trigger notifications. Credit cost: 100 credits/call (management operation).',
    {
      webhookID: z.string().describe('Webhook ID to update'),
      webhookURL: z.string().optional().describe('New webhook URL'),
      webhookType: z.string().optional().describe('Webhook type (required by the Helius API for updates)'),
      accountAddresses: z.array(z.string()).optional().describe('New list of addresses to monitor (base58 encoded, replaces existing list, up to 100,000 per webhook)'),
      transactionTypes: z.array(z.string()).optional().describe('New transaction type filters - e.g. ["SWAP", "NFT_SALE"]. Replaces existing filters.'),
      authHeader: authHeaderField().describe('New secret sent as the Authorization header of each delivery. Omit to keep the saved one')
    },
    async ({ webhookID, webhookURL, webhookType, accountAddresses, transactionTypes, authHeader }, extra) => {
      const ctx = contextFromExtra(extra);
      if (!hasApiKey(ctx)) return noApiKeyResponse(ctx);
      if (webhookType) {
        const err = validateEnum(webhookType, ['enhanced', 'raw', 'discord'], 'Update Webhook Error', 'webhook type');
        if (err) return err;
      }
      if (transactionTypes) {
        const invalid = transactionTypes.filter(t => !(TRANSACTION_TYPES as readonly string[]).includes(t));
        if (invalid.length > 0) {
          return mcpError(
            `**Update Webhook Error**\n\nInvalid transaction type(s): ${invalid.join(', ')}. See valid types: https://www.helius.dev/docs/webhooks/transaction-types`,
            { type: 'VALIDATION', code: 'INVALID_ENUM', retryable: false, recovery: `Remove invalid transaction types: ${invalid.join(', ')}. See https://www.helius.dev/docs/webhooks/transaction-types for valid types.` }
          );
        }
      }
      try {
        const helius = getHeliusClient(ctx);
        // Helius PUT /v0/webhooks requires the full webhook object.
        // Fetch the existing webhook first so callers only need to supply changed fields.
        const existing = await helius.webhooks.get(webhookID);
        const mergedParams: any = {
          webhookURL: webhookURL ?? existing.webhookURL,
          webhookType: webhookType ?? existing.webhookType,
          accountAddresses: accountAddresses ?? existing.accountAddresses,
        };
        if (transactionTypes) {
          mergedParams.transactionTypes = transactionTypes;
        } else if (existing.transactionTypes) {
          mergedParams.transactionTypes = existing.transactionTypes;
        }
        // Leaving it out keeps the saved header.
        if (authHeader) mergedParams.authHeader = authHeader;

        const webhook = await helius.webhooks.update(webhookID, mergedParams);

        return mcpText(`✅ **Webhook Updated**\n\n**ID:** ${webhook.webhookID}\n**URL:** ${webhook.webhookURL}`);
      } catch (err) {
        return handleToolError(withoutAuthHeader(err, authHeader), 'Error updating webhook', [
          http404Error('Webhook Update', `Webhook not found. The ID "${webhookID}" does not exist. Use getAllWebhooks to list your webhooks.`),
          http400Error('Update Webhook Error'),
        ]);
      }
    }
  );

  registry.registerAction(
    'deleteWebhook',
    'Delete a webhook by its ID. This permanently removes the webhook and stops all notifications. Credit cost: 100 credits/call (management operation).',
    {
      webhookID: z.string().describe('Webhook ID to delete')
    },
    async ({ webhookID }, extra) => {
      const ctx = contextFromExtra(extra);
      if (!hasApiKey(ctx)) return noApiKeyResponse(ctx);
      try {
        const helius = getHeliusClient(ctx);
        await helius.webhooks.delete(webhookID);

        return mcpText(`✅ Webhook ${webhookID} deleted successfully.`);
      } catch (err) {
        return handleToolError(err, 'Error deleting webhook', [
          http404Error('Webhook Delete', `Webhook not found. The ID "${webhookID}" does not exist. Use getAllWebhooks to list your webhooks.`),
          http400Error('Webhook Delete'),
        ]);
      }
    }
  );

  registry.registerAction(
    'toggleWebhook',
    'Enable or disable a webhook without deleting it. Use it to pause deliveries, or to re-enable a webhook Helius auto-disabled for a high endpoint failure rate (getAllWebhooks shows which are disabled). A re-enabled webhook gets a 24-hour grace period before it can be auto-disabled again. Credit cost: 100 credits/call (management operation).',
    {
      webhookID: z.string().describe('Webhook ID to enable or disable'),
      active: z.boolean().describe('true to enable deliveries, false to pause them'),
    },
    async ({ webhookID, active }, extra) => {
      const ctx = contextFromExtra(extra);
      if (!hasApiKey(ctx)) return noApiKeyResponse(ctx);
      try {
        const helius = getHeliusClient(ctx);
        const webhook = await helius.webhooks.toggle(webhookID, active);
        const enabled = webhook.active ?? active;
        return mcpText(
          `✅ **Webhook ${enabled ? 'Enabled' : 'Disabled'}**\n\n**ID:** ${webhook.webhookID}\n**URL:** ${webhook.webhookURL}\n\n`
          + (enabled
            ? 'Deliveries resume now. It cannot be auto-disabled again for 24 hours, so check that the endpoint is healthy within that window.'
            : 'Deliveries are paused until the webhook is enabled again. Its configuration is kept.'),
        );
      } catch (err) {
        return handleToolError(err, 'Error toggling webhook', [
          http404Error('Webhook Toggle', `Webhook not found. The ID "${webhookID}" does not exist. Use getAllWebhooks to list your webhooks.`),
          http400Error('Webhook Toggle'),
        ]);
      }
    }
  );
}
