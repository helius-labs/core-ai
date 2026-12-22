import type { ErrorMeta } from '../utils/errors.js';
import { isReadOnlySurface, READ_ONLY_GUIDANCE } from '../utils/runtime.js';
import { getJwt, isJwtExpired } from '../utils/config.js';
import type { RequestContext } from '../utils/request-context.js';

const NO_API_KEY_META: ErrorMeta = {
  type: 'AUTH',
  code: 'NO_API_KEY',
  retryable: false,
  recovery: 'Have the user run `helius login` if they have an account, or call generateKeypair + signup (then createApiToken), or setHeliusApiToken',
};

const NO_API_KEY_MESSAGE = `**Helius API Key Required**

I need a Helius API key to query the Solana blockchain.

**Option 1 — The user already has a Helius account:**
Have them run \`npx helius-cli@latest login\` in their terminal. It signs in through the browser, picks a project, and saves a key or token that these tools read automatically, with no restart.

**Option 2 — Sign up here:**
1. Call \`generateKeypair\` to create a signup wallet
2. Call \`signup\` with the user's email, first name, and last name. It returns a payment link to pay with any wallet (or use \`mode: "autopay"\` after funding the keypair with ~0.001 SOL + the plan amount in USDC, $10 for the Agent plan)
3. After paying via the link, call \`signup\` with \`mode: "resume"\` to finish signup
4. New projects start with no API key. If signup returns a project without one, ask the user, then call \`createApiToken\`, which creates an API token and configures it automatically

**Option 3 — Use an existing key:**
1. Go to https://dashboard.helius.dev/api-keys
2. Copy your API key
3. Call \`setHeliusApiToken\` with your key`;

/** Next steps for a user who is signed in (from `helius login` or `signup`) but has no key set. */
export const SIGNED_IN_NO_KEY_STEPS = [
  '- Ask the user whether to create an API token now; if they agree, call `createApiToken`. It is saved, and these tools use it right away.',
  '- Or have the user run `npx helius-cli@latest login` in their terminal: it picks a project and saves a key or token these tools read automatically.',
  '- To use a key or token they already have, they set it from their terminal so it never passes through this chat: `npx helius-cli@latest config set-api-token <token>`.',
].join('\n');

const SIGNED_IN_NO_API_KEY_META: ErrorMeta = {
  ...NO_API_KEY_META,
  recovery: 'Call createApiToken once the user agrees, or have them run `helius login` or `helius config set-api-token <token>` in a terminal',
};

const SIGNED_IN_NO_API_KEY_MESSAGE = `**Helius API Key Required**

You're signed in to Helius, but no API key is set for these tools. Do not sign up again.

${SIGNED_IN_NO_KEY_STEPS}`;

const READ_ONLY_NO_API_KEY_META: ErrorMeta = {
  ...NO_API_KEY_META,
  recovery: 'Set HELIUS_API_TOKEN in this MCP server\'s environment and restart it',
};

const READ_ONLY_NO_API_KEY_MESSAGE = `**Helius API Key Required**

I need a Helius API key to query the Solana blockchain. This server is read-only, so it cannot sign up or set a key itself.

- ${READ_ONLY_GUIDANCE.apiKey}
- No account yet? ${READ_ONLY_GUIDANCE.account}`;

export function noApiKeyResponse(
  ctx?: RequestContext | null,
): { content: [{ type: 'text'; text: string }]; isError: true } {
  // An expired session gets the general message, which leads with `helius login`.
  const jwt = getJwt(ctx);
  const [meta, message] = isReadOnlySurface()
    ? [READ_ONLY_NO_API_KEY_META, READ_ONLY_NO_API_KEY_MESSAGE]
    : jwt && !isJwtExpired(jwt)
      ? [SIGNED_IN_NO_API_KEY_META, SIGNED_IN_NO_API_KEY_MESSAGE]
      : [NO_API_KEY_META, NO_API_KEY_MESSAGE];
  const body = '```json\n' + JSON.stringify(meta) + '\n```\n\n' + message;
  return {
    content: [{ type: 'text', text: body }],
    isError: true,
  };
}
