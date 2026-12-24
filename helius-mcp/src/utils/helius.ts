import { createHelius, type HeliusClient } from 'helius-sdk';
import type { CreateSmartTxInput } from 'helius-sdk/transactions/types';
import { MCP_USER_AGENT } from '../http.js';
import { getSharedApiKey } from './config.js';
import { wrapClientWithResilience, withResilience, READ_TIMEOUT_MS } from './resilience.js';
import { registerSecret, API_KEY_PLACEHOLDER } from './redact.js';
import { isReadOnlySurface, isSharedCredentialMode } from './runtime.js';
import { NoApiKeyError } from './errors.js';
import { envApiToken } from './env-token.js';
import type { RequestContext } from './request-context.js';

let sessionApiKey: string | null = null;
let sessionNetwork: 'mainnet-beta' | 'devnet' = 'mainnet-beta';
let heliusClient: HeliusClient | null = null;
/** What `heliusClient` was built with. */
let heliusClientKey: string | null = null;
let heliusClientNetwork: 'mainnet' | 'devnet' | null = null;

// Session keypair storage for auth flow
let sessionSecretKey: Uint8Array | null = null;
let sessionWalletAddress: string | null = null;

export function setSessionSecretKey(key: Uint8Array): void {
  sessionSecretKey = key;
}

export function getSessionSecretKey(): Uint8Array | null {
  return sessionSecretKey;
}

export function setSessionWalletAddress(address: string): void {
  sessionWalletAddress = address;
}

export function getSessionWalletAddress(): string | null {
  return sessionWalletAddress;
}

/**
 * Runtime credential and network state is module-global — one process, one
 * caller. That holds for stdio, where the process belongs to a single user.
 *
 * Under a shared credential it does not: a mutation from any caller lands on
 * every concurrent caller, so the setters below refuse. This is a backstop, not
 * the real isolation — genuine per-caller state arrives with the streamable HTTP
 * entrypoint, which can key state off the request. Until then, shared-credential
 * deployments are read-only with respect to configuration: the key comes from
 * HELIUS_API_TOKEN and the network from HELIUS_NETWORK, both fixed at deploy time.
 */
function assertConfigurableAtRuntime(what: string): void {
  if (isSharedCredentialMode()) {
    throw new Error(
      `SHARED_CREDENTIAL: ${what} is fixed by deployment configuration and cannot be changed at runtime. `
      + 'Changing it would affect every concurrent caller of this server.',
    );
  }
}

export function setApiKey(apiKey: string): void {
  assertConfigurableAtRuntime('the Helius API key');
  sessionApiKey = apiKey;
  heliusClient = null; // Reset client so it picks up new key
}

export function clearApiKey(): void {
  assertConfigurableAtRuntime('the Helius API key');
  sessionApiKey = null;
  heliusClient = null;
}

export function getApiKey(ctx?: RequestContext | null): string {
  // A supplied context answers alone. Falling through to the deployment's
  // credential on an empty caller key would bill the operator for a request
  // that failed to authenticate.
  if (ctx) {
    if (!ctx.apiKey) {
      throw new Error('NO_API_KEY: the request carried a context with no Helius API key');
    }
    // Deliberately not registered as a secret: the scrubber exists to keep the
    // deployment's credential out of tool output, and this key is the caller's
    // own. Registering it would scrub it from their own responses.
    return ctx.apiKey;
  }

  const apiKey = getActiveApiKey();
  if (!apiKey) {
    throw new NoApiKeyError(isReadOnlySurface()
      ? 'NO_API_KEY: Set the HELIUS_API_TOKEN environment variable for this MCP server and restart it'
      : 'NO_API_KEY: Set the HELIUS_API_TOKEN environment variable or use the setHeliusApiToken action');
  }
  // Register wherever the key came from so the output scrubber can catch it.
  registerSecret(apiKey);
  return apiKey;
}

/**
 * The key this process set or loaded from the shared config, not counting
 * `HELIUS_API_TOKEN`, which these tools never change. Null when there is none.
 */
export function getConfiguredApiKey(): string | null {
  return sessionApiKey || getSharedApiKey() || null;
}

/**
 * The key requests use when no request context is given: this process's key,
 * then `HELIUS_API_TOKEN`, then the shared config. Anything that asks "which
 * key is in use?" reads it here, so it agrees with the requests. Null when
 * there is none.
 */
export function getActiveApiKey(): string | null {
  return sessionApiKey || envApiToken() || getSharedApiKey() || null;
}

export function hasApiKey(ctx?: RequestContext | null): boolean {
  if (ctx) {
    return !!ctx.apiKey;
  }
  return !!getActiveApiKey();
}

export function getHeliusClient(ctx?: RequestContext | null): HeliusClient {
  // A caller-supplied context gets its own client. Caching per key would be a
  // cross-tenant hazard for no gain: construction measures ~0.012ms, far below
  // the network call it wraps.
  if (ctx) {
    return wrapClientWithResilience(
      createHelius({
        apiKey: getApiKey(ctx),
        network: getNetwork(ctx) === 'devnet' ? 'devnet' : 'mainnet',
        userAgent: MCP_USER_AGENT,
      }),
    );
  }

  // The key can change under a cached client: `helius login` in a terminal
  // rewrites the shared config this process reads. Rebuild when it does.
  const apiKey = getApiKey();
  const network = getNetwork() === 'devnet' ? 'devnet' : 'mainnet';
  if (!heliusClient || heliusClientKey !== apiKey || heliusClientNetwork !== network) {
    // Wrap so idempotent reads get a timeout + retry-with-backoff; writes,
    // sends, and streaming pass through untouched. See utils/resilience.ts.
    heliusClient = wrapClientWithResilience(createHelius({
      apiKey,
      network,
      userAgent: MCP_USER_AGENT,
    }));
    heliusClientKey = apiKey;
    heliusClientNetwork = network;
  }
  return heliusClient;
}

/**
 * Sends a transaction the MCP builds and signs. Mainnet sends go through Helius
 * Sender. Sender is mainnet-only and the SDK refuses it on a devnet client, so
 * devnet sends go through `sendSmartTransaction`, which builds the same
 * transaction without the Sender tip.
 */
export function sendWrite(
  helius: HeliusClient,
  ctx: RequestContext | null | undefined,
  input: Pick<CreateSmartTxInput, 'signers' | 'instructions'>,
): Promise<string> {
  return getNetwork(ctx) === 'devnet'
    ? helius.tx.sendSmartTransaction(input)
    : helius.tx.sendTransactionWithSender(input);
}

export function setNetwork(network: 'mainnet-beta' | 'devnet'): void {
  assertConfigurableAtRuntime('the network');
  sessionNetwork = network;
}

export function getNetwork(ctx?: RequestContext | null): 'mainnet-beta' | 'devnet' {
  if (ctx?.network) {
    return ctx.network;
  }

  const envNetwork = process.env.HELIUS_NETWORK;
  if (envNetwork === 'devnet' || envNetwork === 'mainnet-beta') {
    return envNetwork;
  }
  return sessionNetwork;
}

/*
 * WebSocket URLs built here are for tool output, never for opening a
 * connection, so they always carry `API_KEY_PLACEHOLDER` instead of a key. Tool
 * output lands in the model's context and, from there, in transcripts, logs and
 * code the model writes into the user's project; a key does not belong in any
 * of them. Generated example code reads the key from `process.env` instead.
 *
 * Resolving the key here would also make these docs/config generators fail for
 * a caller with no key configured, for no benefit.
 */

export function getEnhancedWebSocketHost(ctx?: RequestContext | null): string {
  return getNetwork(ctx) === 'devnet'
    ? 'wss://devnet.helius-rpc.com'
    : 'wss://mainnet.helius-rpc.com';
}

/** Enhanced WebSocket URL for display, with the key placeholdered. */
export function getEnhancedWebSocketUrl(ctx?: RequestContext | null): string {
  return `${getEnhancedWebSocketHost(ctx)}/?api-key=${API_KEY_PLACEHOLDER}`;
}

/**
 * WebSocket URL for Parsed Streams, Preconfirmations, and Preprocessed
 * Transactions, for display, with the key placeholdered. These streams are
 * served on `beta.helius-rpc.com`, not `mainnet.helius-rpc.com` (which returns
 * `-32601` for them), and on mainnet only, so this ignores the network setting.
 */
export function getGatekeeperWebSocketUrl(): string {
  return `wss://beta.helius-rpc.com/?api-key=${API_KEY_PLACEHOLDER}`;
}

export function getLaserstreamUrl(
  ctx?: RequestContext | null,
  region?: 'ewr' | 'pitt' | 'slc' | 'lax' | 'lon' | 'ams' | 'fra' | 'tyo' | 'sgp',
): string {
  // Endpoint host is public; clients pass apiKey separately (e.g. helius-laserstream subscribe options).
  // Do not call getApiKey() here or docs tools like getLaserstreamInfo fail unnecessarily.
  const network = getNetwork(ctx);
  if (network === 'devnet') {
    return `https://laserstream-devnet-ewr.helius-rpc.com`;
  }
  const selectedRegion = region || 'ewr';
  return `https://laserstream-mainnet-${selectedRegion}.helius-rpc.com`;
}

/**
 * Load the signer keypair from session or disk.
 * Returns the raw secret key bytes and the wallet address string.
 * Throws with message 'NO_KEYPAIR' if no keypair is available.
 */
export async function loadSignerOrFail(): Promise<{ secretKey: Uint8Array; walletAddress: string }> {
  // Skipping the keypair at startup is not enough on its own: this loads lazily
  // from disk on first use, which would reinstate a process-global signer that
  // every caller then shares. Refuse before touching the filesystem.
  if (isSharedCredentialMode()) {
    throw new Error('SHARED_CREDENTIAL_NO_SIGNER: this server holds no signing key.');
  }

  // Lazy-import to avoid circular deps (config → helius → config)
  const { loadKeypairFromDisk } = await import('./config.js');
  const { loadKeypair } = await import('helius-sdk/auth/loadKeypair');
  const { getAddress } = await import('helius-sdk/auth/getAddress');

  let secretKey = getSessionSecretKey();
  if (!secretKey) {
    secretKey = loadKeypairFromDisk();
    if (secretKey) {
      const walletKeypair = loadKeypair(secretKey);
      const addr = await getAddress(walletKeypair);
      setSessionSecretKey(secretKey);
      setSessionWalletAddress(addr);
    }
  }
  if (!secretKey) {
    throw new Error('NO_KEYPAIR');
  }

  // Derive the address from the key if not already cached in session
  let walletAddress = getSessionWalletAddress();
  if (!walletAddress) {
    const walletKeypair = loadKeypair(secretKey);
    walletAddress = await getAddress(walletKeypair);
    setSessionWalletAddress(walletAddress);
  }
  return { secretKey, walletAddress };
}

/**
 * The `beta.helius-rpc.com` host. Both it and `mainnet.helius-rpc.com` run on
 * Gatekeeper, Helius's edge gateway, but only `beta.` serves the Preconfirmations,
 * Parsed Streams, and Preprocessed Transactions streams and Sender over
 * WebSocket, on mainnet only. The docs use it for `getPreConfCoverage` too.
 */
export const GATEKEEPER_RPC_URL = 'https://beta.helius-rpc.com';

/**
 * Call a JSON-RPC method helius-sdk does not wrap, such as `simulateBundle`.
 * For reads only: transient failures are retried.
 *
 * Defaults to the caller's network RPC endpoint; pass `GATEKEEPER_RPC_URL` for
 * methods documented on `beta.helius-rpc.com`. A JSON-RPC error is thrown as `RPC error <code>: <message>`,
 * and an HTTP failure as `HTTP <status>: <body>` so `handleToolError` maps it.
 */
export async function rpcRequest<T>(
  method: string,
  params: unknown[] | undefined,
  ctx?: RequestContext | null,
  baseUrl?: string,
): Promise<T> {
  const base = baseUrl ?? networkRpcUrl(ctx);
  return postJsonRpc<T>(`${base}/?api-key=${getApiKey(ctx)}`, method, params);
}

/**
 * Call a Solana Privacy Rings indexer method. The gateway routes and bills
 * these by path, so each goes to `/v1/spr/<method>` on the caller's network
 * endpoint with named params; the root endpoint does not serve them. Reads
 * only, with errors thrown as `rpcRequest` throws them.
 */
export async function sprRequest<T>(
  method: string,
  params: Record<string, unknown>,
  ctx?: RequestContext | null,
): Promise<T> {
  return postJsonRpc<T>(`${networkRpcUrl(ctx)}/v1/spr/${method}?api-key=${getApiKey(ctx)}`, method, params);
}

function networkRpcUrl(ctx?: RequestContext | null): string {
  return getNetwork(ctx) === 'devnet' ? 'https://devnet.helius-rpc.com' : 'https://mainnet.helius-rpc.com';
}

async function postJsonRpc<T>(url: string, method: string, params: unknown): Promise<T> {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) });

  return withResilience(async () => {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': MCP_USER_AGENT },
      body,
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    });

    if (!response.ok) {
      const text = await response.text();
      const error = new Error(`HTTP ${response.status}: ${text}`) as Error & { statusCode?: number };
      error.statusCode = response.status;
      throw error;
    }

    const json = await response.json() as { result?: T; error?: { code?: number; message?: string } };
    if (json.error) {
      throw new Error(`RPC error ${json.error.code ?? 'unknown'}: ${json.error.message ?? 'no message'}`);
    }
    return json.result as T;
  }, `rpcRequest ${method}`, { timeoutMs: 0 });
}

export async function restRequest(
  endpoint: string,
  ctx?: RequestContext | null,
  options: RequestInit = {},
): Promise<any> {
  const apiKey = getApiKey(ctx);
  const separator = endpoint.includes('?') ? '&' : '?';
  const url = `https://api.helius.xyz${endpoint}${separator}api-key=${apiKey}`;

  const headers: Record<string, string> = { ...options.headers as Record<string, string> };
  headers['User-Agent'] = MCP_USER_AGENT;
  if (options.body) {
    headers['Content-Type'] ??= 'application/json';
  }

  // Reads here are idempotent: retry transient failures, and abort (not just
  // race) a hung request via AbortSignal so the socket is released.
  return withResilience(async () => {
    const response = await fetch(url, {
      ...options,
      headers,
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    });

    if (!response.ok) {
      const text = await response.text();
      const error = new Error(`HTTP ${response.status}: ${text}`) as Error & { statusCode?: number };
      error.statusCode = response.status;
      throw error;
    }

    const text = await response.text();
    if (!text || text === 'null') {
      return null;
    }
    return JSON.parse(text);
  }, `restRequest ${endpoint}`, { timeoutMs: 0 });
}
