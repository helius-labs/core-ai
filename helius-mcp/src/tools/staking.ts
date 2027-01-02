import { z } from 'zod';
import type { ActionRegistry } from '../router/action-registry.js';
import { address } from '@solana/kit';
import { getHeliusClient, hasApiKey, getSessionWalletAddress, sendWrite } from '../utils/helius.js';
import { mcpText, mcpError, handleToolError, isValidAddressFormat, missingParamError } from '../utils/errors.js';
import { noApiKeyResponse } from './shared.js';
import { resolveOwsOrKeypairSigner } from '../utils/ows.js';
import { contextFromExtra } from '../utils/request-context.js';

// ── Tool Registration ──

export function registerStakingTools(registry: ActionRegistry) {

  // ── Stake SOL ──

  registry.registerAction(
    'stakeSOL',
    'BEST FOR: staking native SOL to the Helius validator to earn yield. ' +
    'PREFER getStakeAccounts to view existing stake accounts, getWithdrawableAmount to check withdrawal eligibility. ' +
    'Creates a new stake account, delegates to the Helius validator, and sends the transaction on-chain. ' +
    'Requires a configured keypair (call generateKeypair if needed). ' +
    'This is an irreversible on-chain transaction. ' +
    'The Solana runtime requires a rent-exempt reserve (~0.00228 SOL) on top of the staked amount. ' +
    'Credit cost: ~3 credits (CU simulation + priority fee estimate + send).',
    {
      amount: z.number().positive().describe(
        'Amount of SOL to stake (e.g., 1.0 for one SOL). This is the delegation amount; a small rent-exempt reserve (~0.00228 SOL) is added automatically.'
      ),
      owsWallet: z.string().optional().describe('OWS wallet name for policy-gated signing (requires `ows` CLI installed).'),
    },
    async ({ amount, owsWallet }, extra) => {
      const ctx = contextFromExtra(extra);
      if (!hasApiKey(ctx)) return noApiKeyResponse(ctx);

      try {
        const resolved = await resolveOwsOrKeypairSigner(owsWallet, ctx);
        if (!resolved.ok) return resolved.error;
        const { signer, walletAddress } = resolved;

        const helius = getHeliusClient(ctx);

        // Pre-flight balance check — need amount + ~0.01 SOL for rent + fees
        const balanceResult = await helius.getBalance(address(walletAddress));
        const balanceLamports = BigInt(balanceResult.value);
        const stakeLamports = BigInt(Math.round(amount * 1_000_000_000));
        const reserveLamports = 10_000_000n; // ~0.01 SOL for rent-exempt reserve + fees
        if (balanceLamports < stakeLamports + reserveLamports) {
          const available = Number(balanceLamports) / 1_000_000_000;
          return mcpError(
            `Insufficient SOL balance. You have ${available} SOL but need ${amount} SOL plus ~0.01 SOL for rent-exempt reserve and transaction fees.\n\n` +
            `Wallet: \`${walletAddress}\``,
            { type: 'INSUFFICIENT_FUNDS', code: 'LOW_SOL', retryable: false, recovery: 'Fund the wallet with more SOL.' }
          );
        }

        // Get stake instructions (async — fetches rent-exempt minimum from RPC)
        const { instructions, stakeAccount } = await helius.stake.getStakeInstructions(signer as any, amount);

        // Send transaction — stakeAccount is a generated keypair that must co-sign
        const signature = await sendWrite(helius, ctx, {
          signers: [signer as any, stakeAccount],
          instructions: [...instructions],
        });

        const signerLabel = owsWallet ? `\`${walletAddress}\` (OWS: ${owsWallet})` : `\`${walletAddress}\``;
        return mcpText(
          `**SOL Staked to Helius Validator**\n\n` +
          `- **From:** ${signerLabel}\n` +
          `- **Stake Account:** \`${stakeAccount.address}\`\n` +
          `- **Amount:** ${amount} SOL\n` +
          `- **Signature:** \`${signature}\`\n` +
          `- **Explorer:** https://orbmarkets.io/tx/${signature}\n\n` +
          `The stake account is now delegated to the Helius validator. ` +
          `Staking rewards begin accruing after the activation epoch completes (~1 epoch / 2-3 days).`
        );
      } catch (err) {
        return handleToolError(err, 'Error staking SOL');
      }
    }
  );

  // ── Unstake SOL ──

  registry.registerAction(
    'unstakeSOL',
    'BEST FOR: deactivating (unstaking) a stake account to begin the cooldown period before withdrawal. ' +
    'PREFER getStakeAccounts to find stake account addresses first. ' +
    'Sends a deactivation transaction for the given stake account. ' +
    'After deactivation, wait ~1 full epoch (2-3 days) before funds become withdrawable. ' +
    'Use withdrawStake after cooldown completes. ' +
    'Requires a configured keypair (the stake authority). ' +
    'This is an irreversible on-chain transaction. ' +
    'Credit cost: ~3 credits.',
    {
      stakeAccount: z.string().describe(
        'Address of the stake account to deactivate (base58 encoded). Use getStakeAccounts to find your Helius stake accounts.'
      ),
      owsWallet: z.string().optional().describe('OWS wallet name for policy-gated signing (requires `ows` CLI installed).'),
    },
    async ({ stakeAccount: stakeAccountAddress, owsWallet }, extra) => {
      const ctx = contextFromExtra(extra);
      if (!hasApiKey(ctx)) return noApiKeyResponse(ctx);

      try {
        const resolved = await resolveOwsOrKeypairSigner(owsWallet, ctx);
        if (!resolved.ok) return resolved.error;
        const { signer, walletAddress } = resolved;

        // Validate address
        if (!isValidAddressFormat(stakeAccountAddress)) {
          return mcpError(
            `Invalid stake account address "${stakeAccountAddress}". Expected a valid Solana address (32-44 base58 characters).`,
            { type: 'VALIDATION', code: 'INVALID_ADDRESS', retryable: false, recovery: 'Provide a valid base58-encoded Solana address.' }
          );
        }

        const helius = getHeliusClient(ctx);

        // Get deactivation instruction (synchronous)
        const ix = helius.stake.getUnstakeInstruction(signer as any, address(stakeAccountAddress));

        // Send transaction
        const signature = await sendWrite(helius, ctx, {
          signers: [signer as any],
          instructions: [ix],
        });

        const signerLabel = owsWallet ? `\`${walletAddress}\` (OWS: ${owsWallet})` : `\`${walletAddress}\``;
        return mcpText(
          `**Stake Account Deactivated**\n\n` +
          `- **Stake Account:** \`${stakeAccountAddress}\`\n` +
          `- **Authority:** ${signerLabel}\n` +
          `- **Signature:** \`${signature}\`\n` +
          `- **Explorer:** https://orbmarkets.io/tx/${signature}\n\n` +
          `The stake account is now deactivating. Funds will become withdrawable after the cooldown period (~1 full epoch / 2-3 days). ` +
          `Use \`getWithdrawableAmount\` to check when funds are ready, then \`withdrawStake\` to withdraw.`
        );
      } catch (err) {
        return handleToolError(err, 'Error deactivating stake account');
      }
    }
  );

  // ── Withdraw Stake ──

  registry.registerAction(
    'withdrawStake',
    'BEST FOR: withdrawing SOL from a deactivated stake account back to your wallet. ' +
    'PREFER getWithdrawableAmount to check if funds are available before withdrawing. ' +
    'By default withdraws the full balance (including rent-exempt reserve) and closes the stake account. ' +
    'The stake account must be fully deactivated (cooldown complete, ~1 epoch after unstakeSOL) before withdrawal. ' +
    'Requires a configured keypair (the withdraw authority). ' +
    'This is an irreversible on-chain transaction. ' +
    'Credit cost: ~3 credits.',
    {
      stakeAccount: z.string().describe(
        'Address of the deactivated stake account to withdraw from (base58 encoded).'
      ),
      destination: z.string().optional().describe(
        'Destination wallet address to receive the withdrawn SOL (base58 encoded). Defaults to the MCP wallet address if omitted.'
      ),
      amount: z.number().positive().optional().describe(
        'Amount of SOL to withdraw. If omitted, withdraws the entire withdrawable balance (including rent-exempt reserve, which closes the account).'
      ),
      owsWallet: z.string().optional().describe('OWS wallet name for policy-gated signing (requires `ows` CLI installed).'),
    },
    async ({ stakeAccount: stakeAccountAddress, destination, amount, owsWallet }, extra) => {
      const ctx = contextFromExtra(extra);
      if (!hasApiKey(ctx)) return noApiKeyResponse(ctx);

      try {
        const resolved = await resolveOwsOrKeypairSigner(owsWallet, ctx);
        if (!resolved.ok) return resolved.error;
        const { signer, walletAddress } = resolved;

        // Validate addresses
        if (!isValidAddressFormat(stakeAccountAddress)) {
          return mcpError(
            `Invalid stake account address "${stakeAccountAddress}". Expected a valid Solana address (32-44 base58 characters).`,
            { type: 'VALIDATION', code: 'INVALID_ADDRESS', retryable: false, recovery: 'Provide a valid base58-encoded Solana address.' }
          );
        }
        if (destination && !isValidAddressFormat(destination)) {
          return mcpError(
            `Invalid destination address "${destination}". Expected a valid Solana address (32-44 base58 characters).`,
            { type: 'VALIDATION', code: 'INVALID_ADDRESS', retryable: false, recovery: 'Provide a valid base58-encoded Solana address.' }
          );
        }

        const helius = getHeliusClient(ctx);
        const dest = destination || walletAddress;

        // Determine lamports to withdraw
        let lamports: number;
        if (amount === undefined) {
          // Withdraw full balance including rent-exempt reserve (closes account)
          lamports = await helius.stake.getWithdrawableAmount(stakeAccountAddress, true);
        } else {
          lamports = Math.round(amount * 1_000_000_000);
        }

        if (lamports === 0) {
          return mcpError(
            `No funds available to withdraw from stake account \`${stakeAccountAddress}\`. ` +
            `The stake may still be active or in cooldown (not yet fully deactivated). ` +
            `Use \`getStakeAccounts\` to check the status.`,
            { type: 'INSUFFICIENT_FUNDS', code: 'ZERO_BALANCE', retryable: false, recovery: 'Stake may still be active or in cooldown. Use getStakeAccounts to check status.' }
          );
        }

        // Get withdraw instruction (synchronous)
        const ix = helius.stake.getWithdrawInstruction(signer as any, address(stakeAccountAddress), address(dest), lamports);

        // Send transaction
        const signature = await sendWrite(helius, ctx, {
          signers: [signer as any],
          instructions: [ix],
        });

        const solAmount = lamports / 1_000_000_000;

        return mcpText(
          `**Stake Withdrawn**\n\n` +
          `- **Stake Account:** \`${stakeAccountAddress}\`\n` +
          `- **Destination:** \`${dest}\`\n` +
          `- **Amount:** ${solAmount} SOL\n` +
          `- **Signature:** \`${signature}\`\n` +
          `- **Explorer:** https://orbmarkets.io/tx/${signature}` +
          (amount === undefined ? `\n\nThe full balance was withdrawn and the stake account has been closed.` : '')
        );
      } catch (err) {
        return handleToolError(err, 'Error withdrawing stake');
      }
    }
  );

  // ── Get Stake Accounts ──

  registry.registerAction(
    'getStakeAccounts',
    'BEST FOR: listing all stake accounts delegated to the Helius validator for a wallet. ' +
    'PREFER getWithdrawableAmount to check withdrawal eligibility for a specific stake account. ' +
    'Returns stake account addresses, delegated amounts, and activation status (active, deactivating, or inactive). ' +
    'Does not require a keypair — any wallet address can be queried. ' +
    'Credit cost: ~11 credits (getProgramAccounts + getEpochInfo).',
    {
      wallet: z.string().optional().describe(
        'Wallet address to query Helius stake accounts for (base58 encoded). Defaults to the MCP wallet if omitted and a keypair is configured.'
      ),
    },
    async ({ wallet }, extra) => {
      const ctx = contextFromExtra(extra);
      if (!hasApiKey(ctx)) return noApiKeyResponse(ctx);

      try {
        // Resolve wallet address
        let walletAddress = wallet;
        if (!walletAddress) {
          // The session wallet belongs to the host's keypair, not the caller.
          // Defaulting to it for a request that carried its own identity would
          // answer with the operator's stake accounts.
          if (ctx) {
            return missingParamError('getStakeAccounts', 'Pass a wallet address.');
          }
          walletAddress = getSessionWalletAddress() ?? undefined;
          if (!walletAddress) {
            return missingParamError('getStakeAccounts', 'Pass a wallet address or call generateKeypair first.');
          }
        }

        if (!isValidAddressFormat(walletAddress)) {
          return mcpError(
            `Invalid wallet address "${walletAddress}". Expected a valid Solana address (32-44 base58 characters).`,
            { type: 'VALIDATION', code: 'INVALID_ADDRESS', retryable: false, recovery: 'Provide a valid base58-encoded Solana address.' }
          );
        }

        const helius = getHeliusClient(ctx);
        const accounts = await helius.stake.getHeliusStakeAccounts(walletAddress);

        if (!accounts || accounts.length === 0) {
          return mcpText(
            `**No Helius Stake Accounts Found**\n\n` +
            `Wallet \`${walletAddress}\` has no stake accounts delegated to the Helius validator.\n\n` +
            `Use \`stakeSOL\` to stake SOL to the Helius validator.`
          );
        }

        const U64_MAX = '18446744073709551615';
        const { epoch: currentEpoch } = await (helius as any).getEpochInfo();
        const lines: string[] = [`**Helius Stake Accounts for \`${walletAddress}\`**\n`];

        for (const account of accounts) {
          const pubkey = account.pubkey;
          const lamports = account.account.lamports;
          const solAmount = Number(lamports) / 1_000_000_000;
          const delegation = account.account.data?.parsed?.info?.stake?.delegation;

          let status = 'Unknown';
          let details = '';
          if (delegation) {
            const deactivationEpoch = delegation.deactivationEpoch;
            if (deactivationEpoch === U64_MAX) {
              status = 'Active';
              details = `Activation epoch: ${delegation.activationEpoch}`;
            } else {
              // Stake is still cooling down during its deactivation epoch
              status = BigInt(deactivationEpoch) < BigInt(currentEpoch) ? 'Inactive' : 'Deactivating';
              details = `Deactivation epoch: ${deactivationEpoch}`;
            }
          } else {
            status = 'Inactive';
          }

          lines.push(
            `### \`${pubkey}\`\n` +
            `- **Balance:** ${solAmount} SOL\n` +
            `- **Status:** ${status}\n` +
            (details ? `- **${details}**\n` : '') +
            (delegation ? `- **Delegated stake:** ${Number(delegation.stake) / 1_000_000_000} SOL\n` : '')
          );
        }

        lines.push(`---\n_${accounts.length} stake account(s) found._`);

        return mcpText(lines.join('\n'));
      } catch (err) {
        return handleToolError(err, 'Error fetching stake accounts');
      }
    }
  );

  // ── Get Withdrawable Amount ──

  registry.registerAction(
    'getWithdrawableAmount',
    'BEST FOR: checking how much SOL can be withdrawn from a stake account. ' +
    'PREFER getStakeAccounts to find stake account addresses, withdrawStake to actually withdraw. ' +
    'Returns 0 if the stake account is still active or in cooldown (not yet withdrawable). ' +
    'Does not require a keypair. ' +
    'Credit cost: ~3 credits (getAccountInfo + getEpochInfo + getMinimumBalanceForRentExemption).',
    {
      stakeAccount: z.string().describe(
        'Stake account address to check (base58 encoded). Use getStakeAccounts to find stake account addresses.'
      ),
      includeRentExempt: z.boolean().optional().default(false).describe(
        'If true, includes the rent-exempt reserve (~0.00228 SOL) in the withdrawable amount. Withdrawing the full amount (with rent) closes the stake account.'
      ),
    },
    async ({ stakeAccount: stakeAccountAddress, includeRentExempt }, extra) => {
      const ctx = contextFromExtra(extra);
      if (!hasApiKey(ctx)) return noApiKeyResponse(ctx);

      try {
        if (!isValidAddressFormat(stakeAccountAddress)) {
          return mcpError(
            `Invalid stake account address "${stakeAccountAddress}". Expected a valid Solana address (32-44 base58 characters).`,
            { type: 'VALIDATION', code: 'INVALID_ADDRESS', retryable: false, recovery: 'Provide a valid base58-encoded Solana address.' }
          );
        }

        const helius = getHeliusClient(ctx);
        const lamports = await helius.stake.getWithdrawableAmount(stakeAccountAddress, includeRentExempt);
        const solAmount = lamports / 1_000_000_000;

        if (lamports === 0) {
          return mcpText(
            `**Withdrawable Amount: 0 SOL**\n\n` +
            `Stake account \`${stakeAccountAddress}\` has no withdrawable funds.\n\n` +
            `This usually means the stake is still active or in the cooldown period after deactivation. ` +
            `Use \`getStakeAccounts\` to check the current status.`
          );
        }

        return mcpText(
          `**Withdrawable Amount**\n\n` +
          `- **Stake Account:** \`${stakeAccountAddress}\`\n` +
          `- **Withdrawable:** ${solAmount} SOL (${lamports.toLocaleString()} lamports)\n` +
          `- **Includes rent-exempt reserve:** ${includeRentExempt ? 'Yes (withdrawing closes the account)' : 'No'}\n\n` +
          `Use \`withdrawStake\` to withdraw these funds.`
        );
      } catch (err) {
        return handleToolError(err, 'Error checking withdrawable amount');
      }
    }
  );
}
