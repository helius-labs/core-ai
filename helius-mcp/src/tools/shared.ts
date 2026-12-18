import type { ErrorMeta } from '../utils/errors.js';
import { isReadOnlySurface, READ_ONLY_GUIDANCE } from '../utils/runtime.js';

const NO_API_KEY_META: ErrorMeta = {
  type: 'AUTH',
  code: 'NO_API_KEY',
  retryable: false,
  recovery: 'Set HELIUS_API_KEY locally or check getAccountStatus before creating a credential',
};

const NO_API_KEY_MESSAGE = `**Helius API Key Required**

I need a Helius API key to query the Solana blockchain.

**Option 1 — Sign up here (recommended):**
1. Call \`generateKeypair\` to create a signup wallet
2. Call \`signup\` with the user's email, first name, and last name. It returns a payment link to pay with any wallet (or use \`mode: "autopay"\` after funding the keypair with ~0.001 SOL + the plan amount in USDC, $10 for the Agent plan)
3. After paying via the link, call \`signup\` with \`mode: "resume"\` to finish signup
4. New projects start with no API key. If signup returns a project without one, or an account session already exists, ask the user, then call \`createApiKey\`, which creates and configures a v2 API token locally

**Option 2 — Use an existing credential**
Set HELIUS_API_KEY locally to a legacy key or saved token secret and restart the server. Do not paste a secret into chat.`;

const READ_ONLY_NO_API_KEY_META: ErrorMeta = {
  ...NO_API_KEY_META,
  recovery: 'Set HELIUS_API_KEY in this MCP server\'s environment and restart it',
};

const READ_ONLY_NO_API_KEY_MESSAGE = `**Helius API Key Required**

I need a Helius API key to query the Solana blockchain. This server is read-only, so it cannot sign up or set a key itself.

- ${READ_ONLY_GUIDANCE.apiKey}
- No account yet? ${READ_ONLY_GUIDANCE.account}`;

export function noApiKeyResponse() {
  const [meta, message] = isReadOnlySurface()
    ? [READ_ONLY_NO_API_KEY_META, READ_ONLY_NO_API_KEY_MESSAGE]
    : [NO_API_KEY_META, NO_API_KEY_MESSAGE];
  const body = '```json\n' + JSON.stringify(meta) + '\n```\n\n' + message;
  return {
    content: [{ type: 'text' as const, text: body }],
    isError: true,
  };
}
