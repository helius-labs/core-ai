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
| Alchemy | `solana-mainnet.g.alchemy.com/v2/`, Notify, Account Archive | Inspect Notify addresses and filters with local `ALCHEMY_AUTH_TOKEN` if available. For historical `getAccountInfo` and `getBalance`, follow the Alchemy Account Archive steps below. Use Wallet API for a balance at a timestamp and DAS `getAssetsByOwner` with `showFungible: true` for tokens and NFTs. |
| Triton | `*.rpcpool.com`, Yellowstone, archive reads | Keep Yellowstone filters on LaserStream. Use `getTransactionsForAddress` for paginated history and Historical Accounts for account state. Check coverage before backfilling. |
| FluxRPC | `cdn.fluxrpc.com?key=`, `ws.eu.fluxrpc.com`, Yellowstone | Switch gRPC to LaserStream. Route asset queries, callbacks, fees and transaction submission to DAS, Webhooks, Priority Fee API and Sender. Keep secret keys out of browsers. |

For Yellowstone, use a regional TLS endpoint such as `https://laserstream-mainnet-fra.helius-rpc.com` with the Helius key as `x-token`. Test replay from a saved slot. LaserStream mainnet requires Business or higher.

### Alchemy Account Archive

Use [Historical Accounts](https://www.helius.dev/docs/rpc/historical-accounts#coming-from-getaccountinfo-historical-parameters) for mainnet reads on Business plans and above (beta). Flag reads before slot 444,959,999 as unsupported.

- **State and balance.** In `helius-sdk`, pass one array to `helius.getHistoricalAccountInfo([address, { slot }, config])`. Use `{ slot }` for end-of-slot state or `{ slot, transactionIndex }` for state immediately after a transaction. Set `config.encoding` to `base64`, `base64+zstd`, or `jsonParsed`. Helius rejects `base58`. For historical `getBalance`, read `value.lamports` or return 0 if `value` is `null`.
- **Backward cursor.** For `lastUpdateBeforeSlot: S`, query `{ slot: S - 1 }`. Alchemy's cursor returns the update slot in `context.slot`. On Helius, `context.slot` is the latest indexed slot. Read `value.lastUpdatedAt` for the write position. A position of `{ slot: 444959999, transactionIndex: null }` means the account is unchanged since coverage began.
- **Closed or reopened accounts.** A `null` value has no `lastUpdatedAt`. The account may have closed or may not have been created yet. Use `getTransactionsForAddress` to find the latest closure at or before the queried position. If you find one, resume immediately before it.

For `firstUpdateAfterSlot: S`, search for the next transaction that wrote the account. This misses changes outside transactions, such as epoch rewards.

1. Call `helius.getTransactionsForAddress([address, { transactionDetails: "signatures", sortOrder: "asc", filters: { slot: { gt: S } }, limit: 1000 }])`. Each signatures-only page costs 10 credits. Scan `data` in order. If no write matches, pass `paginationToken` to the next call unless it is `null`.
2. Read at each candidate's `{ slot, transactionIndex }`. For a non-null account, verify that both fields of `value.lastUpdatedAt` match the candidate. If `value` is `null`, check the preceding state at `transactionIndex - 1` or, for index 0, at `{ slot: slot - 1 }`. An account present before and absent after confirms a closure. Skip read-only references.
3. For end-of-slot state, read the matched `{ slot }` again without `transactionIndex` to include later writes. If the slot contains multiple writes, compare the transaction and end-of-slot reads with Alchemy's cursor response before choosing which to return.

## Apply approved changes and verify

- Keep the old configuration in the deployment secret store. Use `createHelius` from `helius-sdk` or the existing Rust client. With `helius-mcp`, use `heliusKnowledge` for API guidance and `heliusAccount` for approved setup. The CLI package is `helius-cli`.
- Compare `getSlot`, `getBalance` for a stable account, paginated DAS IDs and amounts, and WebSocket/gRPC signatures across the same slots. Test disconnect recovery.
- Create approved webhooks only against an isolated staging handler. Use `heliusStreaming` action `createWebhook` or REST for a custom `authHeader`. Reject invalid authorization and verify duplicate delivery causes just one side effect.
- Simulate with a devnet blockhash on `devnet.helius-rpc.com`. Test Sender request construction with a mock transport. Sender costs 0 credits on all plans and requires a tip and priority fee. Keep live Sender and `heliusWrite` transfers out of verification.
- Report passed, failed and untested checks with redacted evidence. **Stop for production approval.** Switch reads gradually. Pause the old webhook before enabling Helius in production, deduplicate retries and keep one active send path.
- On regressions, pause new delivery, restore old environment settings, resume the previous provider and reconcile gaps from the checkpoint. Check pending signatures before resubmitting.
