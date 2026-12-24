import { z } from 'zod';
import type { ActionRegistry } from '../router/action-registry.js';
import { getHeliusClient, hasApiKey } from '../utils/helius.js';
import { formatSolCompact } from '../utils/formatters.js';
import { noApiKeyResponse } from './shared.js';
import { mcpText, handleToolError, getErrorMessage, extractHttpGuidance } from '../utils/errors.js';
import { contextFromExtra } from '../utils/request-context.js';

export function registerNetworkTools(registry: ActionRegistry) {
  registry.registerAction(
    'getNetworkStatus',
    'BEST FOR: quick Solana network health check — epoch, slot, TPS, supply, version. Get current Solana network status including epoch info (current epoch, slot, progress), current TPS (transactions per second), total SOL supply, cluster version, and current block height. Optionally pass "samples" to control the TPS averaging window (each sample ≈ 60s; default 4 ≈ 4 min, max 720 ≈ 12 hours). Credit cost: 4 credits (4 standard RPC calls).',
    {
      samples: z.number().optional().default(4).describe('Number of recent performance samples for TPS calculation (each sample ≈ 60s). Default 4 (~4 min). Max 720 (~12 hours).'),
    },
    async ({ samples }, extra) => {
      const ctx = contextFromExtra(extra);
      if (!hasApiKey(ctx)) return noApiKeyResponse(ctx);

      try {
        const helius = getHeliusClient(ctx);

        // Fire all requests in parallel — Kit returns bigint for numeric fields
        // wrapAutoSend in the SDK already calls .send() on pending RPC requests
        // allSettled, so one failed call (e.g. getSupply timing out) doesn't hide the others
        const settled = await Promise.allSettled([
          (helius as any).getEpochInfo(),
          (helius as any).getSupply(),
          (helius as any).getVersion(),
          (helius as any).getRecentPerformanceSamples(Math.max(1, Math.min(samples, 720))),
        ]);
        const failed = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
        if (failed.length === settled.length) throw failed[0].reason;
        const [epochInfo, supplyResult, version, perfSamples] = settled.map((r) =>
          r.status === 'fulfilled' ? r.value : undefined,
        );

        const lines = ['**Solana Network Status**', ''];

        // Epoch info — all fields are bigint from Kit
        if (epochInfo) {
          const epoch = Number(epochInfo.epoch);
          const slotIndex = Number(epochInfo.slotIndex);
          const slotsInEpoch = Number(epochInfo.slotsInEpoch);
          const absoluteSlot = Number(epochInfo.absoluteSlot);
          const blockHeight = Number(epochInfo.blockHeight);
          const transactionCount = epochInfo.transactionCount != null ? Number(epochInfo.transactionCount) : null;

          const epochProgress = ((slotIndex / slotsInEpoch) * 100).toFixed(1);
          lines.push('**Epoch:**');
          lines.push(`- Current Epoch: ${epoch}`);
          lines.push(`- Progress: ${epochProgress}% (slot ${slotIndex.toLocaleString()} / ${slotsInEpoch.toLocaleString()})`);
          lines.push(`- Absolute Slot: ${absoluteSlot.toLocaleString()}`);
          lines.push(`- Block Height: ${blockHeight.toLocaleString()}`);
          if (transactionCount !== null) {
            lines.push(`- Transaction Count: ${transactionCount.toLocaleString()}`);
          }
          lines.push('');
        }

        // TPS — averaged from recent performance samples (~60s each)
        // numTransactions includes vote + non-vote; numNonVoteTransactions is real user TPS
        if (Array.isArray(perfSamples) && perfSamples.length > 0) {
          let totalTx = 0;
          let totalNonVoteTx = 0;
          let totalSeconds = 0;
          let hasNonVoteData = false;
          for (const sample of perfSamples) {
            const samplePeriod = Number(sample.samplePeriodSecs);
            if (samplePeriod > 0) {
              totalTx += Number(sample.numTransactions);
              totalSeconds += samplePeriod;
              if (sample.numNonVoteTransactions != null) {
                totalNonVoteTx += Number(sample.numNonVoteTransactions);
                hasNonVoteData = true;
              }
            }
          }
          if (totalSeconds > 0) {
            const totalTps = Math.round(totalTx / totalSeconds);
            const window = totalSeconds >= 3600
              ? `~${(totalSeconds / 3600).toFixed(1)} hr`
              : `~${Math.round(totalSeconds / 60)} min`;
            lines.push(`**TPS (avg. last ${window}):**`);
            if (hasNonVoteData) {
              const nonVoteTps = Math.round(totalNonVoteTx / totalSeconds);
              lines.push(`- Real (non-vote): ~${nonVoteTps.toLocaleString()} tx/sec`);
              lines.push(`- Total (incl. vote): ~${totalTps.toLocaleString()} tx/sec`);
            } else {
              lines.push(`- Total: ~${totalTps.toLocaleString()} tx/sec (includes vote transactions)`);
            }
            lines.push('');
          }
        }

        // Supply — value fields are bigint from Kit
        if (supplyResult?.value) {
          const supply = supplyResult.value;
          lines.push('**SOL Supply:**');
          lines.push(`- Total: ${formatSolCompact(Number(supply.total))}`);
          lines.push(`- Circulating: ${formatSolCompact(Number(supply.circulating))}`);
          lines.push(`- Non-Circulating: ${formatSolCompact(Number(supply.nonCirculating))}`);
          lines.push('');
        }

        // Version — no bigint issues
        if (version) {
          lines.push(`**Cluster Version:** ${version['solana-core']}`);
        }

        // Name each failed section with its error, plus the HTTP guidance handleToolError
        // would have given, so a 429 or plan gate still reads differently from a timeout
        const sections = ['Epoch info', 'SOL supply', 'Cluster version', 'TPS'];
        const unavailable: string[] = [];
        const guidance = new Set<string>();
        settled.forEach((r, i) => {
          if (r.status !== 'rejected') return;
          const msg = getErrorMessage(r.reason);
          unavailable.push(`- ${sections[i]}: ${msg}`);
          const hint = extractHttpGuidance(msg);
          if (hint) guidance.add(hint);
        });
        if (unavailable.length > 0) {
          lines.push('', '**Unavailable:**', ...unavailable);
          if (guidance.size > 0) lines.push('', ...guidance);
        }

        return mcpText(lines.join('\n'));
      } catch (err) {
        return handleToolError(err, 'Error fetching network status');
      }
    }
  );
}
