# Migrate a Solana app to Helius

Use the [migration guide and prompts](https://www.helius.dev/docs/agents/migrate-to-helius.md) for endpoint pairs and staging checks. Start read-only, even if the user has configured credentials.

## Audit and plan

1. Find RPC and WebSocket clients, gRPC subscriptions, webhook handlers, stream transforms, asset queries, fee estimates, and send, retry and confirmation paths. Include deployment settings and tests.
2. Report file paths and variable names. Use existing local provider credentials only to inspect webhook or stream configuration read-only. Mark missing settings unknown. Never print, log or commit secrets, signing material or credentialed URLs.
3. List each direct swap, code change, plan requirement, parity check and rollback step. Flag filters and response fields with no equivalent. **Wait for approval before editing files, provisioning resources or changing traffic.**

## Map the provider

For standard mainnet RPC and WSS, replace the entire old URL with `https://mainnet.helius-rpc.com/?api-key=<HELIUS_API_KEY>` or `wss://mainnet.helius-rpc.com/?api-key=<HELIUS_API_KEY>`. Inject the key server-side. Keep commitment and subscription filters explicit.

| Provider | Find | Map to Helius |
|---|---|---|
| QuickNode | `*.quiknode.pro`, Marketplace, Webhooks and Streams | DAS `getAsset`, `getAssetsByOwner`, `searchAssets`. Replace `qn_estimatePriorityFees` with `getPriorityFeeEstimate`. Rebuild HTTP filters in Webhooks or stream via LaserStream and port transforms. |
| Alchemy | `solana-mainnet.g.alchemy.com/v2/`, Notify, Account Archive | Inspect Notify addresses and filters with local `ALCHEMY_AUTH_TOKEN` if available. For [Account Archive](https://www.helius.dev/docs/rpc/historical-accounts#coming-from-getaccountinfo-historical-parameters), map `getAccountInfo` with `slot` to `getHistoricalAccountInfo(address, { slot }, config)`. For `lastUpdateBeforeSlot: S`, query `{ slot: S - 1 }` and read `value.lastUpdatedAt`. For `firstUpdateAfterSlot: S`, call `getTransactionsForAddress` with `sortOrder: "asc"`, `filters.slot.gt` set to `S`, and `limit: 1`. Read at each candidate's `slot` and `transactionIndex`. Verify the write with `lastUpdatedAt` and paginate past read-only references. This skips non-transaction writes. For `getBalance` with `slot`, read `value.lamports` (0 for a null account). Flag slots before 444,959,999 as unsupported. Add `transactionIndex` for intra-slot state. Use Wallet API for a balance at a timestamp and DAS `getAssetsByOwner` with `showFungible: true` for tokens and NFTs. |
| Triton | `*.rpcpool.com`, Yellowstone, archive reads | Keep Yellowstone filters on LaserStream. Use `getTransactionsForAddress` for paginated history and Historical Accounts for account state. Check coverage before backfilling. |
| FluxRPC | `cdn.fluxrpc.com?key=`, `ws.eu.fluxrpc.com`, Yellowstone | Switch gRPC to LaserStream. Route asset queries, callbacks, fees and transaction submission to DAS, Webhooks, Priority Fee API and Sender. Keep secret keys out of browsers. |

For Yellowstone, use a regional TLS endpoint such as `https://laserstream-mainnet-fra.helius-rpc.com` with the Helius key as `x-token`. Test replay from a saved slot. LaserStream mainnet and Historical Accounts require Business or higher. Historical Accounts is in beta on mainnet from slot 444,959,999.

## Apply approved changes and verify

- Keep the old configuration in the deployment secret store. Use `createHelius` from `helius-sdk` or the existing Rust client. With `helius-mcp`, use `heliusKnowledge` for API guidance and `heliusAccount` for approved setup. The CLI package is `helius-cli`.
- Compare `getSlot`, `getBalance` for a stable account, paginated DAS IDs and amounts, and WebSocket/gRPC signatures across the same slots. Test disconnect recovery.
- Create approved webhooks only against an isolated staging handler. Use `heliusStreaming` action `createWebhook` or REST for a custom `authHeader`. Reject invalid authorization and verify duplicate delivery causes just one side effect.
- Simulate with a devnet blockhash on `devnet.helius-rpc.com`. Test Sender request construction with a mock transport. Sender costs 0 credits on all plans and requires a tip and priority fee. Keep live Sender and `heliusWrite` transfers out of verification.
- Report passed, failed and untested checks with redacted evidence. **Stop for production approval.** Switch reads gradually. Pause the old webhook before enabling Helius in production, deduplicate retries and keep one active send path.
- On regressions, pause new delivery, restore old environment settings, resume the previous provider and reconcile gaps from the checkpoint. Check pending signatures before resubmitting.
