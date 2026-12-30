import { z } from 'zod';
import { address as toAddress } from '@solana/kit';
import type { ActionRegistry } from '../router/action-registry.js';
import { getHeliusClient, hasApiKey } from '../utils/helius.js';
import { formatSol, formatAddress } from '../utils/formatters.js';
import { noApiKeyResponse } from './shared.js';
import { mcpText, getErrorMessage, handleToolError, addressError } from '../utils/errors.js';
import { contextFromExtra } from '../utils/request-context.js';

export function registerBalanceTools(registry: ActionRegistry) {
  // Get SOL Balance
  registry.registerAction(
    'getBalance',
    'BEST FOR: SOL-only balance checks. PREFER getTokenBalances for SPL tokens, getWalletBalances for full portfolio with USD. Get native SOL balance for a wallet. Returns balance in SOL and lamports. Credit cost: 1 credit.',
    {
      address: z.string().describe('Solana wallet address (base58 encoded)')
    },
    async ({ address }, extra) => {
      const ctx = contextFromExtra(extra);
      if (!hasApiKey(ctx)) return noApiKeyResponse(ctx);
      try {
        const helius = getHeliusClient(ctx);
        const balance = await helius.getBalance(toAddress(address));
        const lamports = Number(balance.value);

        return mcpText(`**SOL Balance for ${formatAddress(address)}**\n\n${formatSol(lamports)} (${lamports.toLocaleString()} lamports)`);
      } catch (err) {
        return handleToolError(err, 'Error fetching balance', [
          addressError(`SOL Balance for ${formatAddress(address)}`, 'Invalid Solana address. Please provide a valid base58-encoded wallet address.'),
        ]);
      }
    }
  );

  // Get Token Balances
  registry.registerAction(
    'getTokenBalances',
    'BEST FOR: listing SPL token holdings with prices. PREFER getBalance for SOL-only, getWalletBalances for full portfolio with USD and SOL. Get all SPL token balances for a wallet with names, symbols, amounts, and USD prices. Auto-paginates. Credit cost: 10 credits/page (DAS API).',
    {
      address: z.string().describe('Solana wallet address (base58 encoded)')
    },
    async ({ address }, extra) => {
      const ctx = contextFromExtra(extra);
      if (!hasApiKey(ctx)) return noApiKeyResponse(ctx);
      const helius = getHeliusClient(ctx);

      type Asset = {
        id: string;
        interface: string;
        content?: { metadata?: { name?: string; symbol?: string } };
        token_info?: {
          symbol?: string;
          decimals?: number;
          balance?: number;
          price_info?: {
            price_per_token?: number;
            total_price?: number;
            currency?: string;
          };
        };
      };

      type PageResponse = {
        items?: Asset[];
        total?: number;
      };

      const PAGE_SIZE = 10;
      const MAX_ASSETS = 100;
      const MAX_PAGES = 10;

      async function fetchPage(page: number) {
        const items: Asset[] = [];
        let skipped = 0;
        let offset = (page - 1) * PAGE_SIZE;
        const end = offset + PAGE_SIZE;
        let maxLimit = PAGE_SIZE;

        while (offset < end) {
          // DAS pages start at multiples of limit. After a 5 → 2 retry at an
          // odd offset, read one token to align without repeating earlier tokens.
          const limit = offset % maxLimit === 0 ? maxLimit : 1;
          try {
            const response: PageResponse = await helius.searchAssets({
              ownerAddress: address,
              tokenType: 'fungible',
              page: offset / limit + 1,
              limit,
            });
            const batch = response.items ?? [];
            items.push(...batch);
            if (batch.length < limit) return { items, skipped, hasMore: false };
          } catch (err) {
            if (!getErrorMessage(err).includes('too big')) throw err;
            if (limit > 1) {
              maxLimit = Math.floor(limit / 2);
              continue;
            }
            skipped++;
          }
          offset += limit;
        }
        return { items, skipped, hasMore: true };
      }

      // Step 1: Fetch first page to probe
      let firstResult;
      try {
        firstResult = await fetchPage(1);
      } catch (err) {
        return handleToolError(err, 'Error fetching token balances', [
          addressError(`Token Balances for ${formatAddress(address)}`, 'Invalid Solana address. Please provide a valid base58-encoded wallet address.'),
        ]);
      }
      const allAssets: Asset[] = [...firstResult.items];

      let skipped = firstResult.skipped;
      let failedPages = 0;
      if (firstResult.hasMore) {
        const pages = Array.from({ length: MAX_PAGES - 1 }, (_, i) => fetchPage(i + 2));
        for (const result of await Promise.allSettled(pages)) {
          if (result.status === 'rejected') {
            failedPages++;
          } else {
            allAssets.push(...result.value.items);
            skipped += result.value.skipped;
            if (!result.value.hasMore) break;
          }
        }
      }

      const incomplete = skipped > 0 || failedPages > 0;
      if (!incomplete && allAssets.length === 0) {
        return mcpText(`**Token Balances for ${formatAddress(address)}**\n\nNo tokens found.`);
      }

      const fungibleTokens = allAssets.filter((asset) =>
        asset.interface === 'FungibleToken' || asset.interface === 'FungibleAsset'
      );

      if (!incomplete && fungibleTokens.length === 0) {
        return mcpText(`**Token Balances for ${formatAddress(address)}**\n\nNo fungible tokens found.`);
      }

      // Enrich tokens missing name/symbol by fetching full asset data
      const unknownTokens = fungibleTokens.filter((asset) =>
        !asset.token_info?.symbol && !asset.content?.metadata?.symbol && !asset.content?.metadata?.name
      );

      if (unknownTokens.length > 0 && unknownTokens.length <= 10) {
        const enrichedData = await Promise.allSettled(
          unknownTokens.map((asset) => helius.getAsset({ id: asset.id }))
        );

        enrichedData.forEach((result, idx) => {
          if (result.status === 'fulfilled' && result.value) {
            const enriched = result.value as Asset;
            const original = unknownTokens[idx];
            if (enriched.content?.metadata) {
              original.content = original.content || {};
              original.content.metadata = enriched.content.metadata;
            }
            if (enriched.token_info?.symbol) {
              original.token_info = original.token_info || {};
              original.token_info.symbol = enriched.token_info.symbol;
            }
          }
        });
      }

      const lines: string[] = [];
      let totalUsdValue = 0;
      let tokensWithPrice = 0;

      fungibleTokens.forEach((asset) => {
        const symbol = asset.token_info?.symbol || asset.content?.metadata?.symbol;
        const name = asset.content?.metadata?.name;
        const decimals = asset.token_info?.decimals ?? 0;
        const balance = asset.token_info?.balance ?? 0;
        const totalPrice = asset.token_info?.price_info?.total_price;

        const formattedAmount = decimals > 0
          ? (balance / Math.pow(10, decimals)).toLocaleString(undefined, { maximumFractionDigits: Math.min(decimals, 6) })
          : balance.toLocaleString();

        const displayName = symbol || name || formatAddress(asset.id);
        let line = `- **${displayName}**: ${formattedAmount}`;

        if (totalPrice !== undefined && totalPrice > 0) {
          totalUsdValue += totalPrice;
          tokensWithPrice++;
          line += ` ($${totalPrice.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })})`;
        }

        if (!symbol && !name) {
          line += ` — ${formatAddress(asset.id)}`;
        }

        lines.push(line);
      });

      let header = `**Token Balances for ${formatAddress(address)}** (${fungibleTokens.length} tokens)`;
      if (allAssets.length + skipped >= MAX_ASSETS) {
        header += ` — showing first ${MAX_ASSETS} tokens`;
      }
      if (incomplete) {
        header += `\nToken list and total value are incomplete (${skipped} oversized tokens skipped, ${failedPages} pages failed).`;
      }
      if (totalUsdValue > 0) {
        header += `\n**Total Value:** $${totalUsdValue.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
        if (tokensWithPrice < fungibleTokens.length) {
          header += ` (${tokensWithPrice}/${fungibleTokens.length} tokens have price data)`;
        }
      }

      return mcpText(`${header}\n\n${lines.join('\n')}`);
    }
  );
}
