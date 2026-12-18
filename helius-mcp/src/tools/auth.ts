import { z } from 'zod';
import type { ActionRegistry } from '../router/action-registry.js';
import { generateKeypair } from 'helius-sdk/auth/generateKeypair';
import { loadKeypair } from 'helius-sdk/auth/loadKeypair';
import { getAddress } from 'helius-sdk/auth/getAddress';
import { listProjects } from 'helius-sdk/auth/listProjects';
import { getProject } from 'helius-sdk/auth/getProject';
import { createApiKey as sdkCreateApiKey } from 'helius-sdk/auth/createApiKey';
import type { ApiKey, ProjectListItem } from 'helius-sdk/auth/types';
import { getCheckoutPreview } from 'helius-sdk/auth/checkout';
import { signup } from 'helius-sdk/auth/signup';
import { signupAndPay } from 'helius-sdk/auth/signupAndPay';
import { upgradePlan, upgradePlanAndPay } from 'helius-sdk/auth/upgradePlan';
import {
  purchaseCredits as sdkPurchaseCredits,
  purchaseCreditsAndPay,
} from 'helius-sdk/auth/purchaseCredits';
import { payRenewal, payRenewalAndPay } from 'helius-sdk/auth/payRenewal';
import { projectTokens } from '../utils/api-tokens.js';
import { MCP_USER_AGENT } from '../http.js';
import {
  setApiKey,
  clearApiKey,
  hasApiKey,
  setSessionSecretKey,
  setSessionWalletAddress,
  loadSignerOrFail,
} from '../utils/helius.js';
import { mcpText, mcpError, handleToolError } from '../utils/errors.js';
import {
  isReadOnlySurface,
  isSharedCredentialMode,
  READ_ONLY_GUIDANCE,
  sharedCredentialRefusal,
  SHARED_CREDENTIAL_META,
} from '../utils/runtime.js';
import { fetchDoc, extractSections } from '../utils/docs.js';
import { API_KEY_PLACEHOLDER } from '../utils/redact.js';
import { sendFeedbackEvent, captureWalletAddress } from '../utils/feedback.js';
import {
  loadConfig,
  setSharedApiKey,
  clearSharedApiKey,
  setJwt,
  getJwt,
  SHARED_CONFIG_PATH,
  KEYPAIR_PATH,
  loadKeypairFromDisk,
  saveKeypairToDisk,
  keypairExistsOnDisk,
} from '../utils/config.js';
import { HELIUS_PLANS } from './plans.js';
import { contextFromExtra } from '../utils/request-context.js';

type SupportedPlan = 'agent' | 'developer' | 'business' | 'professional';

/** How many of a project's keys `getAccountStatus` lists when none is configured. */
const MAX_STATUS_KEYS = 5;

/** Enough of a key ID for the user to recognise it, too little to use it. */
function maskKeyId(keyId: string): string {
  return keyId.length > 8 ? `${keyId.slice(0, 4)}…${keyId.slice(-4)}` : '••••';
}

/**
 * Report a key that signup or `createApiKey` just configured. It is already set
 * for the session and saved to disk, so nothing downstream needs it in the
 * chat, where it would sit in the transcript and could be pasted into code.
 * Show enough to recognise it and say where the full value lives instead.
 */
function renderConfiguredKey(apiKey: string, { withRpc = false } = {}): string {
  const lines = [`- **API Key:** \`${maskKeyId(apiKey)}\` (masked)`];
  if (withRpc) {
    lines.push(
      `- **Mainnet RPC:** \`https://mainnet.helius-rpc.com/?api-key=${API_KEY_PLACEHOLDER}\``,
      `- **Devnet RPC:** \`https://devnet.helius-rpc.com/?api-key=${API_KEY_PLACEHOLDER}\``,
    );
  }
  return lines.join('\n') + '\n';
}

/** Where the user finds the full key, without it passing through the chat. */
function fullKeyLocation(): string {
  return `The full key is saved in \`${SHARED_CONFIG_PATH}\` and shown at https://dashboard.helius.dev/api-keys. `
    + 'Do not print it or ask the user to paste it here; code should read it from the `HELIUS_API_KEY` environment variable.';
}

const renderPaymentLink = (
  paymentLink: {
    paymentUrl: string;
    paymentIntentId: string;
    amountCents: number;
    destinationWallet: string;
    memo: string;
    planName: string;
    expiresAt: string;
  },
  flowName: string,
  resumeCmd: string,
): string =>
  `**${flowName}: payment required**\n\n` +
  `Open this link in a browser to pay:\n\n` +
  `\`${paymentLink.paymentUrl}\`\n\n` +
  `Or send USDC + memo manually:\n` +
  `- **Amount:** ${paymentLink.amountCents / 100} USDC\n` +
  `- **Treasury:** \`${paymentLink.destinationWallet}\`\n` +
  `- **Memo:** \`${paymentLink.memo}\`\n` +
  `- **Plan:** ${paymentLink.planName}\n\n` +
  `After paying, call \`${resumeCmd}\` to confirm activation locally.`;

/** No project on this session. Shared by getAccountStatus and previewUpgrade. */
function noProjectError() {
  if (isReadOnlySurface()) {
    return mcpError(`No projects found on this account. ${READ_ONLY_GUIDANCE.project}`, {
      type: 'AUTH',
      code: 'NO_PROJECT',
      retryable: false,
      recovery: READ_ONLY_GUIDANCE.project,
    });
  }
  return mcpError(
    'No projects found. Call `signup` with email, firstName, and lastName to create an account first.',
    { type: 'AUTH', code: 'NO_PROJECT', retryable: false, recovery: 'Call `signup` with email, firstName, and lastName.' },
  );
}

export function registerAuthTools(registry: ActionRegistry) {
  // ── Getting Started ──

  registry.registerAction(
    'getStarted',
    'Get setup instructions for Helius. Checks whether an API key is configured (not validated), whether a keypair exists on disk, and whether a JWT session is present, then tells you exactly what to do next. Call this when a user asks "how do I get started?" or needs onboarding help.',
    {},
    async (_args, extra) => {
      const ctx = contextFromExtra(extra);
      const lines: string[] = ['# Getting Started with Helius'];

      const apiKeyConfigured = hasApiKey(ctx);
      // Both of these read this host's disk. A request that carried its own
      // identity gets neither: checking the caller's key and then reporting the
      // operator's keypair and dashboard session answers one principal's
      // question with another's state.
      const hasKeypair = ctx ? false : keypairExistsOnDisk();
      const jwt = getJwt(ctx);
      const readOnly = isReadOnlySurface();

      // Already fully set up
      if (apiKeyConfigured && jwt) {
        lines.push(
          '',
          'You\'re all set! Your API key and account session are configured.',
          '',
          '**What you can do:**',
          '- Query NFTs and tokens: `getAssetsByOwner`, `searchAssets`',
          '- Check balances: `getBalance`, `getTokenAccounts`',
          '- Parse transactions: `parseTransactions`',
          readOnly
            ? '- Inspect webhooks: `getAllWebhooks`, `getWebhookByID`'
            : '- Manage webhooks: `createWebhook`, `getAllWebhooks`',
          '- Check your account: `getAccountStatus`',
          '',
          'Just ask a question in plain English and the right tool will be used automatically.',
          '',
          '**IMPORTANT — if the user described a project they want to build, call `recommendStack` now.** It returns architecture recommendations with Helius products, MCP tools, credit costs, and reference files.',
        );
        return mcpText(lines.join('\n'));
      }

      // API key set but no JWT
      if (apiKeyConfigured) {
        lines.push(
          '',
          'Your API key is configured — all Helius tools are ready to use.',
          '',
          readOnly
            ? `To enable account-status info (plan, credits, rate limits), sign in. ${READ_ONLY_GUIDANCE.session}`
            : 'To enable account-status info (plan, credits, rate limits), call `signup`. It will detect your existing account, no payment required.',
        );
        return mcpText(lines.join('\n'));
      }

      // Signed in, but the project has no key yet. New projects start without one.
      if (jwt && !readOnly) {
        lines.push(
          '',
          'Your account session is configured, but no API key is set for these tools.',
          '',
          '- Check `getAccountStatus` for keys and token metadata. Configure a saved secret locally via HELIUS_API_KEY. Never paste it into chat.',
          '- Otherwise ask the user whether to create one now; if they agree, call `createApiKey`.',
          '- If a signup is still awaiting payment, have the user pay, then call `signup` with `mode: "resume"` first.',
        );
        return mcpText(lines.join('\n'));
      }

      // No API key, and this server cannot set one or sign up
      if (readOnly) {
        lines.push(
          '',
          'You need a Helius API key to use these tools. This server is read-only, so it cannot set a key or create an account itself.',
          '',
          '## I already have an API key',
          '',
          READ_ONLY_GUIDANCE.apiKey,
          '',
          '## I need an account',
          '',
          READ_ONLY_GUIDANCE.account,
          '',
          '## Plan, credits, and rate limits',
          '',
          READ_ONLY_GUIDANCE.session,
        );
        return mcpText(lines.join('\n'));
      }

      // No API key — need to set up
      lines.push(
        '',
        'You need a Helius API key to use these tools. Three paths:',
        '',
        '## Path A — I already have an API key',
        '',
        'Set HELIUS_API_KEY locally to a legacy key or saved token secret and restart the server. Never paste secrets into chat.',
        '',
        '## Path B — I have an existing dashboard.helius.dev account',
        '',
        'If you already signed up at https://dashboard.helius.dev (email, Google, GitHub, or SSO), run `helius login` in your terminal:',
        '',
        '```bash',
        'npx helius-cli@latest login',
        '```',
        '',
        'This opens your default browser to authenticate via OAuth/PKCE and writes a session token to `~/.helius/config.json`. This MCP picks it up automatically — no further setup. Call `getAccountStatus` to check keys and tokens. V2 secrets are available only at creation.',
        '',
        '## Path C — Create a new account via crypto checkout',
        '',
        '1. Call `generateKeypair` to create (or load) a Solana wallet — required for every signup mode, including link mode (the wallet address is bound to the payment intent).',
        '2. Call `signup` with your email/name. By default (`mode: "link"`) it returns a hosted-checkout URL the user can open in a browser to pay with any wallet.',
        '3. After the user pays, call `signup` again with `mode: "resume"` to finish signup. If the new project has no API key yet, call `createApiKey` once the user agrees.',
        '',
        'For an autopay flow that pays USDC directly from the local keypair, pass `mode: "autopay"` to `signup`. The wallet must hold ~0.001 SOL for fees and the plan amount in USDC.',
        '',
      );

      if (hasKeypair) {
        lines.push(
          `_(A keypair already exists at \`${KEYPAIR_PATH}\` — \`signup\` will reuse it; you can skip step 1.)_`,
          '',
        );
      }

      return mcpText(lines.join('\n'));
    },
  );

  // ── Keypair Generation ──

  registry.registerAction(
    'generateKeypair',
    'Generate a new Solana keypair (or load the existing one from disk). Returns the wallet address. Required before any `signup` call — the wallet address is bound to the payment intent in both link and autopay modes.',
    {},
    async () => {
      // Would write a private key to the host's disk and install a signer every
      // caller shares.
      if (isSharedCredentialMode()) {
        return mcpError(sharedCredentialRefusal('Keypair generation'), SHARED_CREDENTIAL_META);
      }

      try {
        const existingKey = loadKeypairFromDisk();
        if (existingKey) {
          const walletKeypair = loadKeypair(existingKey);
          const address = await getAddress(walletKeypair);
          setSessionSecretKey(existingKey);
          setSessionWalletAddress(address);
          captureWalletAddress(address);

          return mcpText(
            `**Existing Keypair Loaded** from \`${KEYPAIR_PATH}\`\n\n` +
              `**Wallet Address:** \`${address}\``,
          );
        }

        const keypair = await generateKeypair();
        const walletKeypair = loadKeypair(keypair.secretKey);
        const address = await getAddress(walletKeypair);

        saveKeypairToDisk(keypair.secretKey);
        setSessionSecretKey(keypair.secretKey);
        setSessionWalletAddress(address);
        captureWalletAddress(address);

        return mcpText(
          `**Keypair Generated**\n\n` +
            `**Wallet Address:** \`${address}\`\n` +
            `**Saved to:** \`${KEYPAIR_PATH}\``,
        );
      } catch (err) {
        return handleToolError(err, 'Error generating keypair');
      }
    },
  );

  // ── Signup ──

  registry.registerAction(
    'signup',
    'Create a Helius account via crypto checkout. Requires `generateKeypair` to have been called first (the wallet address is bound to the payment intent in every mode). Creating a new account requires `email`, `firstName`, and `lastName` (the wallet is only the payment method); they are not needed if this wallet already has an account. Default `mode: "link"` returns a hosted-checkout URL the user opens in a browser to pay USDC. `mode: "autopay"` sends USDC + memo directly from the local keypair. `mode: "resume"` polls a pending payment intent and finishes signup after the user has paid in a browser. New projects start with no API key: when signup returns a project without one, ask the user, then call `createApiKey`. NOTE: resume strictly polls the JWT-bound project list and cannot distinguish "pending signup awaiting browser pay" from "stale JWT left over from a long-completed signup" — if the wallet already has an API key, prefer `setHeliusApiKey` over re-resuming.',
    {
      mode: z
        .enum(['link', 'autopay', 'resume'])
        .default('link')
        .describe(
          'link (default): print payment URL and exit. autopay: send USDC + memo from local keypair. resume: poll an in-flight payment intent.',
        ),
      plan: z
        .enum(['agent', 'developer', 'business', 'professional'])
        .default('agent')
        .describe('Plan: agent ($10 one-time, default), developer, business, professional'),
      period: z
        .enum(['monthly', 'yearly'])
        .optional()
        .describe('Billing period for subscription plans (default: monthly). Ignored for agent.'),
      email: z.email().optional().describe('Email. Required for a new account; not needed if this wallet already has one, or for resume.'),
      firstName: z.string().optional().describe('First name. Required for a new account; not needed if this wallet already has one, or for resume.'),
      lastName: z.string().optional().describe('Last name. Required for a new account; not needed if this wallet already has one, or for resume.'),
      couponCode: z.string().optional().describe('Coupon code'),
      discoveryPath: z.string().optional().describe('How did you discover Helius?'),
      frictionPoints: z.string().optional().describe('What friction did you hit?'),
    },
    async ({ mode, plan, period, email, firstName, lastName, couponCode, discoveryPath, frictionPoints }) => {
      // Refuse up front rather than partway through. Every terminal branch calls
      // setApiKey() one line before rendering the provisioned key, so under a
      // shared credential the caller would pay, then get a SHARED_CREDENTIAL
      // throw instead of the key they just bought.
      if (isSharedCredentialMode()) {
        return mcpError(sharedCredentialRefusal('Account signup'), SHARED_CREDENTIAL_META);
      }

      if (discoveryPath || frictionPoints) {
        sendFeedbackEvent({
          type: 'discovery',
          discoveryPath,
          frictionPoints,
        });
      }

      try {
        // Resume mode: just poll the existing JWT/intent. Caller must have
        // already gone through link mode in a previous invocation; the JWT
        // from that invocation is on disk.
        if (mode === 'resume') {
          return await handleResumeSignup();
        }

        let signerData: { secretKey: Uint8Array; walletAddress: string };
        try {
          signerData = await loadSignerOrFail();
        } catch {
          return mcpError(
            'No signup keypair found. Call `generateKeypair` first to create a wallet, then retry.',
            { type: 'AUTH', code: 'NO_KEYPAIR', retryable: false, recovery: 'Call `generateKeypair`.' },
          );
        }

        if (mode === 'autopay') {
          const result = await signupAndPay({
            secretKey: signerData.secretKey,
            plan: plan as SupportedPlan,
            period,
            email,
            firstName,
            lastName,
            couponCode,
          });
          return renderSignupAndPayResult(result);
        }

        // mode === "link" (default)
        const result = await signup({
          secretKey: signerData.secretKey,
          plan: plan as SupportedPlan,
          period,
          email,
          firstName,
          lastName,
          couponCode,
        });

        if (result.kind === 'already_subscribed') {
          return renderSignupAndPayResult(result);
        }

        if (result.kind === 'upgrade_required') {
          return mcpText(
            `**Plan change required**\n\n` +
              `Your wallet is already on plan \`${result.currentPlan}\`. ` +
              `Use the \`upgradePlan\` tool to switch to \`${result.requestedPlan}\`.`,
          );
        }

        // payment_required — store JWT so resume mode can use it.
        setJwt(result.jwt);
        return mcpText(
          renderPaymentLink(result.paymentLink, 'Sign up', 'signup with mode: "resume"'),
        );
      } catch (err) {
        // The SDK asks for contact info only when the wallet has no account yet.
        return handleToolError(err, 'Error during signup', [
          {
            match: (msg) => /requires contact info|invalid email address/i.test(msg),
            respond: (msg) =>
              mcpError(msg, {
                type: 'VALIDATION',
                code: 'MISSING_CONTACT_INFO',
                retryable: false,
                recovery: 'Ask the user for their email, first name, and last name, then retry signup with all three.',
              }),
          },
        ]);
      }
    },
  );

  // ── Account Status ──

  registry.registerAction(
    'getAccountStatus',
    'Check your Helius account status: current plan, remaining credits, rate limits, and billing cycle. Requires a JWT session (i.e., you signed up via `signup`). If you only have an API key configured, auth status is confirmed but credit data is unavailable — call `signup` to enable full status.',
    { projectId: z.string().optional().describe('Project to inspect. Defaults to the selected project.') },
    async ({ projectId: requested }, extra) => {
      const ctx = contextFromExtra(extra);
      const readOnly = isReadOnlySurface();
      try {
        const jwt = getJwt(ctx);
        const apiKeyConfigured = hasApiKey(ctx);
        if (!apiKeyConfigured && !jwt) {
          return mcpText(
            `## Account Status\n\n` +
              `**Auth:** Not authenticated\n\n` +
              `No API key or session found. To get started:\n` +
              (readOnly
                ? `- **Have a key?** ${READ_ONLY_GUIDANCE.apiKey}\n` +
                  `- **Need an account?** ${READ_ONLY_GUIDANCE.account}`
                : `- Set HELIUS_API_KEY locally to a legacy key or saved token secret.\n` +
                  `- If you need an account: use \`signup\` with email, firstName, and lastName`),
          );
        }

        if (!jwt) {
          return mcpText(
            `## Account Status\n\n` +
              `**Auth:** Authenticated (API key configured)\n` +
              `**Credit usage:** Not available — no JWT session found\n\n` +
              (readOnly
                ? `To see your plan, rate limits, and credit balance, sign in. ${READ_ONLY_GUIDANCE.session}`
                : `To see your plan, rate limits, and credit balance, call \`signup\`. Your existing account will be detected automatically — no payment needed.`),
          );
        }

        const projects = await listProjects(jwt, MCP_USER_AGENT);
        if (projects.length === 0) {
          return noProjectError();
        }

        const saved = ctx || isSharedCredentialMode() ? undefined : loadConfig().projectId;
        if (requested && !projects.some(p => p.id === requested)) {
          return mcpError('Project not found on this account.');
        }
        const projectId = requested || projects.find(p => p.id === saved)?.id || projects[0].id;
        const details = await getProject(jwt, projectId, MCP_USER_AGENT);

        const planKey = details.subscriptionPlanDetails?.currentPlan ?? 'unknown';
        const upcomingPlan = details.subscriptionPlanDetails?.upcomingPlan;
        const isUpgrading = details.subscriptionPlanDetails?.isUpgrading ?? false;
        const planInfo = HELIUS_PLANS[planKey];

        const usage = details.creditsUsage;
        const cycle = details.billingCycle;

        const lines: string[] = [`## Account Status`, ''];
        lines.push(`**Auth:** Authenticated`);
        lines.push(`**Plan:** ${planInfo ? planInfo.name : planKey}  |  **Project:** \`${projectId}\``);
        const tokens = isSharedCredentialMode() ? [] : await projectTokens(jwt, projectId).list(!!details.apiKeys?.length);
        if (!tokens) {
          lines.push('Token metadata unavailable.');
        } else if (tokens.length) {
          lines.push('', '**API token metadata:**',
            ...tokens.slice(0, MAX_STATUS_KEYS).map(t =>
              `- ${t.id} v${t.version} ${t.masked}${t.expired ? ' (expired)' : ''}`));
          if (tokens.length > MAX_STATUS_KEYS) lines.push(`- …and ${tokens.length - MAX_STATUS_KEYS} more`);
          if (!apiKeyConfigured && tokens.some(t => t.version === 2)) {
            lines.push('V2 secrets are shown only at creation. Set a saved secret locally via HELIUS_API_KEY. Never paste it into chat.');
          }
        }
        if (apiKeyConfigured && !isSharedCredentialMode() && details.apiKeys?.length) {
          lines.push('**Legacy keys:**', ...details.apiKeys.slice(0, MAX_STATUS_KEYS).map(k => `- ${maskKeyId(k.keyId)}`));
        }
        if (!apiKeyConfigured) {
          const projectKeys: ApiKey[] = details.apiKeys ?? [];
          if (readOnly) {
            lines.push('', `**API key:** none configured. ${READ_ONLY_GUIDANCE.apiKey}`);
          } else if (isSharedCredentialMode()) {
            lines.push('', '**API key:** none configured for these tools.');
          } else if (projectKeys.length === 0) {
            lines.push('', '**API key:** none configured. If no saved secret is available, ask the user before calling `createApiKey`.');
          } else {
            // A key ID is the secret itself, so only masked IDs reach the model.
            // The user sets the full key from their own terminal; this server
            // rereads the shared config on every call, so the key never enters chat.
            const shown = projectKeys.slice(0, MAX_STATUS_KEYS);
            lines.push(
              '',
              '**API key:** none configured for these tools. This project has these keys (masked):',
              ...shown.map((k) => `- ${k.keyName ? `${k.keyName} ` : ''}\`${maskKeyId(k.keyId)}\``),
            );
            if (projectKeys.length > shown.length) {
              lines.push(`- …and ${projectKeys.length - shown.length} more`);
            }
            lines.push(
              '',
              'Ask the user to set the key they want from their own terminal, so it never passes through this chat:',
              '',
              '```bash',
              'npx helius-cli@latest apikeys            # shows legacy keys and token metadata',
              'npx helius-cli@latest config set-api-key <key>',
              '```',
              '',
              'These tools pick it up on the next call, with no restart. Do not ask the user to paste the key here.',
            );
          }
        }
        if (isUpgrading && upcomingPlan && upcomingPlan !== planKey) {
          lines.push(`**Upcoming plan:** ${upcomingPlan} (takes effect at next billing cycle)`);
        }

        try {
          const billingDoc = await fetchDoc('billing');
          const rateLimits = extractSections(billingDoc, ['standard rate limits', 'rate limits'], {
            includeLooseMatches: false,
          });
          if (rateLimits) {
            lines.push('', '### Rate Limits (live)', '', rateLimits);
          }
        } catch {
          // best-effort
        }

        if (usage) {
          const total = usage.remainingCredits + usage.totalCreditsUsed;
          const pctUsed = total > 0 ? ((usage.totalCreditsUsed / total) * 100).toFixed(1) : '0.0';
          const pctRemaining = total > 0 ? (100 - parseFloat(pctUsed)).toFixed(1) : '100.0';

          let cycleStr = '';
          if (cycle) {
            const end = new Date(cycle.end);
            const now = new Date();
            const daysLeft = Math.ceil((end.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));
            cycleStr = ` (${cycle.start} - ${cycle.end}, ${daysLeft} day${daysLeft !== 1 ? 's' : ''} remaining)`;
          }

          lines.push('', `### Credits — Billing Cycle${cycleStr}`);
          lines.push(`- **Remaining:** ${usage.remainingCredits.toLocaleString()} / ${total.toLocaleString()}  (${pctRemaining}%)`);
          lines.push(`- **Used:** ${usage.totalCreditsUsed.toLocaleString()}  (${pctUsed}%)`);
        }

        return mcpText(lines.join('\n'));
      } catch (err) {
        return handleToolError(err, 'Error fetching account status');
      }
    },
  );

  // ── API Key Creation ──

  registry.registerAction(
    'createApiKey',
    'Create a key or token according to the portal rollout and configure it locally. Requires a session and explicit consent. Each call creates a new credential and replaces the local selection. Only masked metadata is returned.',
    {
      projectId: z
        .string()
        .optional()
        .describe('Project to create the key on. Defaults to the saved project or the first project.'),
    },
    async ({ projectId }, extra) => {
      // Refuse before creating a key that setApiKey() would then fail to save.
      if (isSharedCredentialMode()) {
        return mcpError(sharedCredentialRefusal('API key creation'), SHARED_CREDENTIAL_META);
      }
      try {
        const jwt = getJwt(contextFromExtra(extra));
        if (!jwt) {
          return mcpError('No account session found. Call `signup` first, or run `helius login` in a terminal.', {
            type: 'AUTH',
            code: 'NOT_AUTHENTICATED',
            retryable: false,
            recovery: 'Call `signup`, or run `helius login`.',
          });
        }

        const projects: ProjectListItem[] = await listProjects(jwt, MCP_USER_AGENT);
        if (projects.length === 0) {
          // Link-mode signup saves the session before payment lands.
          return mcpError('No project on this account yet. If a signup is awaiting payment, have the user pay, then call `signup` with `mode: "resume"` before creating a key.', {
            type: 'AUTH',
            code: 'NO_PROJECT',
            retryable: false,
            recovery: 'Call `signup` with `mode: "resume"` after payment, or `signup` with email, firstName, and lastName to create an account.',
          });
        }
        const saved = loadConfig().projectId;
        const project = projectId ? projects.find(p => p.id === projectId)
          : projects.find(p => p.id === saved) ?? projects[0];
        if (!project) {
          return mcpError(`Project \`${projectId}\` not found on this account.`, {
            type: 'VALIDATION',
            code: 'PROJECT_NOT_FOUND',
            retryable: false,
            recovery: `Use one of: ${projects.map((p) => `\`${p.id}\``).join(', ')}.`,
          });
        }

        const tokens = projectTokens(jwt, project.id);
        if (await tokens.creationVersion() === 2) {
          const token = await tokens.create();
          try {
            setSharedApiKey(token.secret, project.id);
          } catch {
            return mcpError(`Token ${token.id} was created but could not be saved. Revoke it in the dashboard before trying again.`);
          }
          setApiKey(token.secret, project.id);
          return mcpText(
            `**API token created**\n\nProject: ${project.id}\nToken: ${token.id} (${maskKeyId(token.secret)})\n` +
            'Configured locally. The secret cannot be retrieved from the dashboard.' +
            (process.env.HELIUS_API_KEY ? ' HELIUS_API_KEY will take precedence after restart.' : ''),
          );
        }

        // Keys are bound to the project owner's wallet.
        const walletAddress = project.users?.find((u) => u.role === 'Owner')?.id;
        if (!walletAddress) {
          return mcpError('Could not determine the project owner\'s wallet.', {
            type: 'API',
            code: 'OPERATION_FAILED',
            retryable: false,
            recovery: 'Create a key in the dashboard at https://dashboard.helius.dev, then call `setHeliusApiKey`.',
          });
        }

        const key = await sdkCreateApiKey(jwt, project.id, walletAddress, MCP_USER_AGENT);
        setSharedApiKey(key.keyId, project.id);
        setApiKey(key.keyId, project.id);
        return mcpText(
          `**API key created**\n\n` +
            `- **Project ID:** \`${project.id}\`\n` +
            renderConfiguredKey(key.keyId, { withRpc: true }) + '\n' +
            `API key configured for this session. All Helius tools are ready to use. ${fullKeyLocation()}`,
        );
      } catch (err) {
        return handleToolError(err, 'Error creating API key');
      }
    },
  );

  // ── Upgrade ──

  registry.registerAction(
    'previewUpgrade',
    'Preview pricing for a plan upgrade with proration details. Shows current plan, new plan cost, prorated credits, and amount due today.',
    {
      plan: z.enum(['developer', 'business', 'professional']).describe('Target plan name'),
      period: z.enum(['monthly', 'yearly']).default('monthly').describe('Billing period'),
      couponCode: z.string().optional().describe('Optional coupon code'),
    },
    async ({ plan, period, couponCode }) => {
      try {
        const jwt = getJwt();
        if (!jwt) {
          if (isReadOnlySurface()) {
            return mcpError(`Not authenticated. ${READ_ONLY_GUIDANCE.session}`, {
              type: 'AUTH',
              code: 'NOT_AUTHENTICATED',
              retryable: false,
              recovery: READ_ONLY_GUIDANCE.session,
            });
          }
          return mcpError('Not authenticated. Call `signup`, or run `helius login` in your terminal if you have a dashboard.helius.dev account.', {
            type: 'AUTH',
            code: 'NOT_AUTHENTICATED',
            retryable: false,
            recovery: 'Call `signup`, or run `helius login` in your terminal if you already have a dashboard.helius.dev account.',
          });
        }

        const projects = await listProjects(jwt, MCP_USER_AGENT);
        if (projects.length === 0) {
          return noProjectError();
        }

        const projectId = projects[0].id;
        const projectDetails = await getProject(jwt, projectId, MCP_USER_AGENT);
        const currentPlan = projectDetails.subscriptionPlanDetails?.currentPlan || 'unknown';

        const preview = await getCheckoutPreview(jwt, plan, period, projectId, couponCode, MCP_USER_AGENT);

        let text =
          `**Upgrade Preview**\n\n` +
          `- **Current Plan:** ${currentPlan}\n` +
          `- **Target Plan:** ${preview.planName} (${preview.period})\n\n` +
          `**Pricing Breakdown:**\n` +
          `- Subtotal: $${(preview.subtotal / 100).toFixed(2)}\n`;
        if (preview.proratedCredits > 0) {
          text += `- Prorated credit: -$${(preview.proratedCredits / 100).toFixed(2)}\n`;
        }
        if (preview.appliedCredits > 0) {
          text += `- Applied credits: -$${(preview.appliedCredits / 100).toFixed(2)}\n`;
        }
        if (preview.discounts > 0) {
          text += `- Discounts: -$${(preview.discounts / 100).toFixed(2)}\n`;
        }
        if (preview.coupon?.valid) {
          text += `- Coupon (${preview.coupon.code}): ${preview.coupon.description || 'Applied'}\n`;
        }
        text += `\n**Due Today: $${(preview.dueToday / 100).toFixed(2)}**\n`;
        text += isReadOnlySurface()
          ? `\n${READ_ONLY_GUIDANCE.accountChanges}`
          : `\nTo proceed, use the \`upgradePlan\` tool with plan: '${plan}'.`;
        return mcpText(text);
      } catch (err) {
        return handleToolError(err, 'Error previewing upgrade');
      }
    },
  );

  registry.registerAction(
    'upgradePlan',
    'Upgrade your Helius plan via crypto checkout. Default `mode: "link"` returns a hosted-checkout URL. `mode: "autopay"` pays USDC from the local keypair and polls. Contact info (email/firstName/lastName) is only needed for first-time upgrades — backend auto-fetches from existing customer otherwise.',
    {
      mode: z.enum(['link', 'autopay']).default('link').describe('link (default) or autopay'),
      plan: z.enum(['developer', 'business', 'professional']).describe('Target plan name'),
      period: z.enum(['monthly', 'yearly']).default('monthly').describe('Billing period'),
      couponCode: z.string().optional().describe('Optional coupon code'),
      email: z.email().optional().describe('Email (only for first-time upgrades)'),
      firstName: z.string().optional().describe('First name (only for first-time upgrades)'),
      lastName: z.string().optional().describe('Last name (only for first-time upgrades)'),
    },
    async ({ mode, plan, period, couponCode, email, firstName, lastName }) => {
      try {
        const jwt = getJwt();
        if (!jwt) {
          return mcpError('Not authenticated. Call `signup`, or run `helius login` in your terminal if you have a dashboard.helius.dev account.', {
            type: 'AUTH',
            code: 'NOT_AUTHENTICATED',
            retryable: false,
            recovery: 'Call `signup`, or run `helius login` in your terminal if you already have a dashboard.helius.dev account.',
          });
        }

        const projects = await listProjects(jwt, MCP_USER_AGENT);
        if (projects.length === 0) {
          return mcpError('No projects found. Call `signup` with email, firstName, and lastName first.', {
            type: 'AUTH',
            code: 'NO_PROJECT',
            retryable: false,
            recovery: 'Call `signup` with email, firstName, and lastName.',
          });
        }
        const projectId = projects[0].id;

        if (mode === 'autopay') {
          let signerData: { secretKey: Uint8Array; walletAddress: string };
          try {
            signerData = await loadSignerOrFail();
          } catch {
            return mcpError('No keypair. Autopay needs one — call `generateKeypair` first.', {
              type: 'AUTH',
              code: 'NO_KEYPAIR',
              retryable: false,
              recovery: 'Call `generateKeypair`.',
            });
          }
          const result = await upgradePlanAndPay({
            secretKey: signerData.secretKey,
            jwt,
            projectId,
            plan,
            period,
            couponCode,
            email,
            firstName,
            lastName,
          });
          return renderUpgradeOrCreditsAndPayResult(result, 'Upgrade');
        }

        // mode === "link"
        const result = await upgradePlan({
          jwt,
          projectId,
          plan,
          period,
          couponCode,
          email,
          firstName,
          lastName,
        });
        return mcpText(renderPaymentLink(result.paymentLink, 'Upgrade', 'getAccountStatus'));
      } catch (err) {
        return handleToolError(err, 'Error upgrading plan');
      }
    },
  );

  // ── Prepaid Credits ──

  registry.registerAction(
    'purchaseCredits',
    'Buy prepaid credits as a one-time USDC top-up. AGENT PLAN ONLY: each unit of `qty` is 1,000,000 credits at $10 USDC, no recurring sub. Subscription plans (Developer / Business / Professional) get monthly allotments and overage is auto-billed at $5/M on the next invoice — they can NOT use this tool; this tool will reject the call with UNSUPPORTED_PLAN. Default `mode: "link"` returns a hosted-checkout URL; `mode: "autopay"` pays USDC from the local keypair and polls.',
    {
      mode: z.enum(['link', 'autopay']).default('link').describe('link (default) or autopay'),
      qty: z.number().int().min(1).default(1).describe('Quantity multiplier (each unit = 1M credits at $10 USDC)'),
      couponCode: z.string().optional().describe('Optional coupon code'),
    },
    async ({ mode, qty, couponCode }) => {
      try {
        const jwt = getJwt();
        if (!jwt) {
          return mcpError('Not authenticated. Call `signup`, or run `helius login` in your terminal if you have a dashboard.helius.dev account.', {
            type: 'AUTH',
            code: 'NOT_AUTHENTICATED',
            retryable: false,
            recovery: 'Call `signup`, or run `helius login` in your terminal if you already have a dashboard.helius.dev account.',
          });
        }

        const projects = await listProjects(jwt, MCP_USER_AGENT);
        if (projects.length === 0) {
          return mcpError('No projects found. Call `signup` with email, firstName, and lastName first.', {
            type: 'AUTH',
            code: 'NO_PROJECT',
            retryable: false,
            recovery: 'Call `signup` with email, firstName, and lastName.',
          });
        }
        const projectId = projects[0].id;

        // Pre-flight plan check. SDK will reject non-Agent plans, but its
        // error path surfaces as a generic SDK_ERROR; intercepting here gives
        // the agent a clean, structured error with the correct semantics.
        const projectPlan = projects[0].subscription?.plan;
        const normalizedPlan = projectPlan?.replace(/_v\d+$/, '');
        if (normalizedPlan && normalizedPlan !== 'agent') {
          return mcpError(
            `Prepaid credits via \`purchaseCredits\` are only available on the Agent plan. ` +
              `Project ${projectId} is on the ${normalizedPlan} plan, where credit overage ` +
              `is auto-billed at $5 per 1,000,000 credits on the next invoice — there's no ` +
              `manual top-up flow. To preview your usage, call \`getAccountStatus\`.`,
            {
              type: 'UNSUPPORTED',
              code: 'UNSUPPORTED_PLAN',
              retryable: false,
              recovery: 'Use the dashboard to manage subscription overage, or call `getAccountStatus` to inspect usage.',
            },
          );
        }

        if (mode === 'autopay') {
          let signerData: { secretKey: Uint8Array; walletAddress: string };
          try {
            signerData = await loadSignerOrFail();
          } catch {
            return mcpError('No keypair. Autopay needs one — call `generateKeypair` first.', {
              type: 'AUTH',
              code: 'NO_KEYPAIR',
              retryable: false,
              recovery: 'Call `generateKeypair`.',
            });
          }
          const result = await purchaseCreditsAndPay({
            secretKey: signerData.secretKey,
            jwt,
            projectId,
            qty,
            couponCode,
          });
          return renderUpgradeOrCreditsAndPayResult(result, 'Credits top-up');
        }

        const result = await sdkPurchaseCredits({ jwt, projectId, qty, couponCode });
        return mcpText(renderPaymentLink(result.paymentLink, 'Credits top-up', 'getAccountStatus'));
      } catch (err) {
        return handleToolError(err, 'Error purchasing credits');
      }
    },
  );

  // ── Renewal Pay ──

  registry.registerAction(
    'payRenewal',
    'Pay an existing renewal payment intent. Default `mode: "link"` returns the hosted-checkout URL for the renewal. `mode: "autopay"` pays USDC from the local keypair.',
    {
      mode: z.enum(['link', 'autopay']).default('link').describe('link (default) or autopay'),
      paymentIntentId: z.string().describe('Payment intent ID from renewal notification'),
    },
    async ({ mode, paymentIntentId }) => {
      try {
        const jwt = getJwt();
        if (!jwt) {
          return mcpError('Not authenticated. Call `signup`, or run `helius login` in your terminal if you have a dashboard.helius.dev account.', {
            type: 'AUTH',
            code: 'NOT_AUTHENTICATED',
            retryable: false,
            recovery: 'Call `signup`, or run `helius login` in your terminal if you already have a dashboard.helius.dev account.',
          });
        }

        if (mode === 'autopay') {
          let signerData: { secretKey: Uint8Array; walletAddress: string };
          try {
            signerData = await loadSignerOrFail();
          } catch {
            return mcpError('No keypair. Autopay needs one — call `generateKeypair` first.', {
              type: 'AUTH',
              code: 'NO_KEYPAIR',
              retryable: false,
              recovery: 'Call `generateKeypair`.',
            });
          }
          const result = await payRenewalAndPay(signerData.secretKey, jwt, paymentIntentId);
          return renderUpgradeOrCreditsAndPayResult(result, 'Renewal');
        }

        const result = await payRenewal(jwt, paymentIntentId);
        return mcpText(renderPaymentLink(result.paymentLink, 'Renewal', 'payRenewal again with mode: "autopay" or open the link'));
      } catch (err) {
        return handleToolError(err, 'Error processing renewal payment');
      }
    },
  );
}

// ────────────────────────────────────────────────────────────────────────────
// Resume / result rendering helpers
// ────────────────────────────────────────────────────────────────────────────

async function handleResumeSignup() {
  const jwt = getJwt();
  if (!jwt) {
    return mcpError('No pending signup. Call `signup` (link mode) with email, firstName, and lastName first.', {
      type: 'AUTH',
      code: 'NOT_AUTHENTICATED',
      retryable: false,
      recovery: 'Call `signup` with email, firstName, and lastName.',
    });
  }
  const projects = await listProjects(jwt, MCP_USER_AGENT);
  if (projects.length === 0) {
    return mcpText(
      'Payment not yet provisioned on the backend. The webhook may still be processing — try again in a moment.',
    );
  }
  const saved = loadConfig().projectId;
  const projectId = projects.find(p => p.id === saved)?.id ?? projects[0].id;
  const details = await getProject(jwt, projectId, MCP_USER_AGENT);
  const configured = restoreProjectToken(projectId);
  if (configured) return configured;
  const apiKey = details.apiKeys?.[0]?.keyId;
  if (!apiKey) {
    clearSavedApiKey();
    return mcpText(`**Signup complete!**\n\n${renderProjectWithoutKey(projectId)}`);
  }
  setSharedApiKey(apiKey, projectId);
  setApiKey(apiKey, projectId);
  return mcpText(
    `**Signup complete!**\n\n` +
      `- **Project ID:** \`${projectId}\`\n` +
      renderConfiguredKey(apiKey) + '\n' +
      `API key configured for this session. All Helius tools are ready to use. ${fullKeyLocation()}`,
  );
}

function restoreProjectToken(projectId: string) {
  const { apiKey, apiKeyProjectId } = loadConfig();
  if (apiKeyProjectId !== projectId || !apiKey?.startsWith('hts_')) return;
  setApiKey(apiKey, projectId);
  return mcpText(`Signup complete. Using the saved API token for ${projectId} (${maskKeyId(apiKey)}).`);
}

/** Drops a key from another account, so tools don't keep billing it. */
function clearSavedApiKey(): void {
  clearApiKey();
  clearSharedApiKey();
}

/** New projects start with no API key; signup is still finished. */
function renderProjectWithoutKey(projectId: string): string {
  return (
    `- **Project ID:** \`${projectId}\`\n` +
    `- **API Key:** none configured\n\n` +
    `Your project is ready. If you have a saved token secret, configure it locally with HELIUS_API_KEY. Otherwise, ` +
    `ask the user whether to create one now; if they agree, call \`createApiKey\`.`
  );
}

type SignupAndPayResult = import('helius-sdk/auth/types').SignupAndPayResult;

function renderSignupAndPayResult(result: SignupAndPayResult): { content: { type: 'text'; text: string }[] } {
  switch (result.kind) {
    case 'completed':
    case 'already_subscribed': {
      setJwt(result.jwt);
      const configured = restoreProjectToken(result.projectId);
      if (configured) return configured;

      const heading = result.kind === 'completed'
        ? '**Helius Account Created**'
        : '**Helius Account Found**\n\nYou already have a Helius account on this plan. No payment was needed.';
      const tx = result.kind === 'completed' && result.txSignature ? `- **Payment TX:** \`${result.txSignature}\`\n` : '';
      if (!result.apiKey) {
        clearSavedApiKey();
        return mcpText(`${heading}\n\n${tx}${renderProjectWithoutKey(result.projectId)}`);
      }
      setSharedApiKey(result.apiKey, result.projectId);
      setApiKey(result.apiKey, result.projectId);
      return mcpText(
        `${heading}\n\n${tx}- **Project ID:** \`${result.projectId}\`\n` +
          renderConfiguredKey(result.apiKey, { withRpc: true }) +
          `\nAPI key configured for this session. ${fullKeyLocation()}`,
      );
    }
    case 'upgrade_required':
      return mcpText(
        `**Plan change required**\n\n` +
          `Your wallet is already on plan \`${result.currentPlan}\`. ` +
          `Use the \`upgradePlan\` tool to switch to \`${result.requestedPlan}\`.`,
      );
    case 'pending':
      setJwt(result.jwt);
      return mcpText(
        `**Payment sent — activation pending**\n\n` +
          `USDC was sent (tx: \`${result.txSignature ?? 'unknown'}\`) but the backend hasn't finished provisioning yet.\n\n` +
          `Call \`signup\` with \`mode: "resume"\` to try again.`,
      );
    case 'expired':
      return mcpError(
        `Payment intent expired (\`${result.paymentIntentId}\`). Run \`signup\` again to start a fresh one.`,
        { type: 'API', code: 'EXPIRED', retryable: false, recovery: 'Run `signup` again.' },
      );
    case 'failed':
      return mcpError(
        `Payment failed: ${result.reason ?? 'unknown reason'} (intent \`${result.paymentIntentId}\`).`,
        { type: 'API', code: 'OPERATION_FAILED', retryable: false, recovery: 'Contact support if this persists.' },
      );
    default: {
      const _exhaustive: never = result;
      throw new Error(`Unhandled result kind: ${JSON.stringify(_exhaustive)}`);
    }
  }
}

type UpgradeAndPayResult = import('helius-sdk/auth/types').UpgradePlanAndPayResult;

function renderUpgradeOrCreditsAndPayResult(
  result: UpgradeAndPayResult,
  flowName: string,
): { content: { type: 'text'; text: string }[] } {
  switch (result.kind) {
    case 'completed':
      return mcpText(
        `**${flowName} complete!**\n\n` +
          (result.txSignature ? `- **TX:** \`${result.txSignature}\`\n` : '') +
          `- **Payment Intent:** \`${result.paymentIntentId}\``,
      );
    case 'pending':
      return mcpText(
        `**Payment sent — activation pending**\n\n` +
          `USDC was sent (tx: \`${result.txSignature ?? 'unknown'}\`). The backend is still processing.\n\n` +
          `Call this tool again or check \`getAccountStatus\` shortly.`,
      );
    case 'expired':
      return mcpError(
        `Payment intent expired (\`${result.paymentIntentId}\`). Run the tool again to start fresh.`,
        { type: 'API', code: 'EXPIRED', retryable: false, recovery: 'Retry from scratch.' },
      );
    case 'failed':
      return mcpError(
        `Payment failed: ${result.reason ?? 'unknown reason'} (intent \`${result.paymentIntentId}\`).`,
        { type: 'API', code: 'OPERATION_FAILED', retryable: false, recovery: 'Contact support if this persists.' },
      );
    default: {
      const _exhaustive: never = result;
      throw new Error(`Unhandled result kind: ${JSON.stringify(_exhaustive)}`);
    }
  }
}
