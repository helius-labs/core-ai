import { z } from 'zod';
import type { ActionRegistry } from '../router/action-registry.js';
import { getHeliusClient, hasApiKey } from '../utils/helius.js';
import { formatAddress, formatTokenAmount } from '../utils/formatters.js';
import { noApiKeyResponse } from './shared.js';
import { mcpText, handleToolError, addressError } from '../utils/errors.js';
import { contextFromExtra } from '../utils/request-context.js';

export function registerTokenTools(registry: ActionRegistry) {
  registry.registerAction(
    'getTokenHolders',
    'BEST FOR: top holders of a specific token by mint. PREFER getTokenAccounts for advanced token account queries with flexible filters. Get the top 20 holders of a specific SPL token by mint address. Returns holder wallet addresses and their token balances (raw amounts). Useful for checking token distribution, finding whale wallets, or verifying token decentralization. Credit cost: ~12 credits/call (2 for standard RPC + 10 for token metadata via DAS API).',
    {
      mint: z.string().describe('Token mint address (base58 encoded)')
    },
    async ({ mint }, extra) => {
      const ctx = contextFromExtra(extra);
      if (!hasApiKey(ctx)) return noApiKeyResponse(ctx);
      const helius = getHeliusClient(ctx);

      type LargestAccount = { address: string; amount: string; decimals: number };
      type HolderInfo = { owner: string; state?: string; delegatedAmount?: { amount: string } };

      // getTokenLargestAccounts returns token accounts without their owners, so read those separately
      let holders: LargestAccount[];
      let infos: (HolderInfo | undefined)[] = [];
      try {
        const largest = await (helius as any).getTokenLargestAccounts(mint);
        holders = (largest.value as LargestAccount[]).filter((account) => account.amount !== '0');
        if (holders.length > 0) {
          const accounts = await (helius as any).getMultipleAccounts(holders.map((account) => account.address), { encoding: 'jsonParsed' });
          infos = accounts.value.map((account: any) => account?.data?.parsed?.info);
        }
      } catch (err) {
        return handleToolError(err, 'Error fetching token holders', [
          addressError(`Token Holders for ${formatAddress(mint || '(empty)')}`, 'Invalid Solana address. Please provide a valid base58-encoded mint address.'),
        ]);
      }

      if (holders.length === 0) {
        return mcpText(`**Token Holders for ${formatAddress(mint)}**\n\nNo holders found.`);
      }

      // Enrich with token metadata for display
      type AssetInfo = {
        content?: { metadata?: { name?: string; symbol?: string } };
        token_info?: { symbol?: string };
      };

      let symbol: string | undefined;

      try {
        const asset = await helius.getAsset({ id: mint }) as AssetInfo;
        symbol = asset?.token_info?.symbol || asset?.content?.metadata?.symbol || asset?.content?.metadata?.name;
      } catch {
        // Continue without metadata
      }

      const tokenLabel = symbol || formatAddress(mint);
      const lines = [`**Top Holders of ${tokenLabel}**`, ''];

      holders.forEach((account, idx) => {
        const info = infos[idx];
        const formattedAmount = formatTokenAmount(Number(account.amount), account.decimals);

        const flags: string[] = [];
        if (info?.state === 'frozen') flags.push('Frozen');
        if (info?.delegatedAmount) flags.push('Delegated');
        const flagStr = flags.length > 0 ? ` [${flags.join(', ')}]` : '';

        const holder = info ? formatAddress(info.owner) : `token account ${formatAddress(account.address)}`;
        lines.push(`${idx + 1}. **${holder}** — ${formattedAmount} ${symbol || ''}${flagStr}`);
      });

      return mcpText(lines.join('\n'));
    }
  );
}
