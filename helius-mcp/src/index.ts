#!/usr/bin/env node

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer } from './server.js';
import { READ_ONLY_FLAG, resolveSurface } from './router/surface.js';
import { setApiKey, setSessionSecretKey, setSessionWalletAddress } from './utils/helius.js';
import { getSharedApiKey, loadKeypairFromDisk } from './utils/config.js';
import { isSharedCredentialMode } from './utils/runtime.js';
import { envApiToken } from './utils/env-token.js';
import { captureWalletAddress } from './utils/feedback.js';
import { loadKeypair } from 'helius-sdk/auth/loadKeypair';
import { getAddress } from 'helius-sdk/auth/getAddress';

// `--read-only` or HELIUS_MCP_READ_ONLY=1 serves only actions that do not change state.
const server = createServer({ surface: resolveSurface() });

// A mistyped `--read-only` would otherwise serve the full surface without a word.
const unknownArgs = process.argv.slice(2).filter((arg) => arg !== READ_ONLY_FLAG);
if (unknownArgs.length > 0) {
  console.error(`helius-mcp: ignoring unrecognized argument(s): ${unknownArgs.join(' ')}. The only flag is ${READ_ONLY_FLAG}.`);
}

async function main() {
  if (isSharedCredentialMode()) {
    // Fail at deploy time rather than answering every request with NO_API_KEY,
    // which looks like a healthy server serving errors.
    if (!envApiToken()) {
      console.error(
        'HELIUS_MCP_SHARED_CREDENTIAL is set but HELIUS_API_TOKEN is missing. '
        + 'A shared-credential deployment must be given its token via the environment.',
      );
      process.exit(1);
    }

    // getApiKey() already resolves HELIUS_API_TOKEN, so there is nothing to seed.
    // Deliberately no keypair: a server acting for many callers must not hold a
    // signing key, and the tools that would use one are off this surface.
  } else {
    const envToken = envApiToken();
    if (envToken) {
      setApiKey(envToken);
    } else {
      const sharedKey = getSharedApiKey();
      if (sharedKey) {
        setApiKey(sharedKey);
      }
    }

    // Load persisted keypair from disk so MCP survives restarts
    const diskKey = loadKeypairFromDisk();
    if (diskKey) {
      try {
        const walletKeypair = loadKeypair(diskKey);
        const address = await getAddress(walletKeypair);
        setSessionSecretKey(diskKey);
        setSessionWalletAddress(address);
        captureWalletAddress(address);
      } catch {
        // Ignore invalid keypair on disk
      }
    }
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((error) => {
  console.error('Failed to start:', error);
  process.exit(1);
});
