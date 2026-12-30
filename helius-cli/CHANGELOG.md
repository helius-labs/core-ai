# Changelog

## Unreleased

### Breaking
- **`helius tx parse` and `helius tx history` use the Parsed Events API on mainnet** instead of the legacy Enhanced Transactions API, which Helius has put in maintenance mode. Requests cost 10 credits instead of 100, and output includes decoded program and instruction names and decoded program errors. Devnet, where Parsed Events is unavailable, still uses Enhanced Transactions with the old output.
- **New `--json` shape on mainnet.** `tx parse` returns one `{ signature, parserStatus, parsed }` item per signature (or `parserError` for one that couldn't be found or parsed), and `tx history` returns `{ data, paginationToken }`. Inside `parsed`, `timestamp` is now `blockTime`, `type` is the lowercase `summary.type` (`swap`, `transfer`, ...), and token amounts are raw integers with `decimals`. See the [migration guide](https://www.helius.dev/docs/parsed-events/guides/migrate-from-enhanced-transactions) for the full field mapping.
- **`tx history --type` is removed.** Parsed Events has no transaction type filter. Passing `--type` exits with an error that points to `helius tx scan`, which filters server-side by program, instruction, or token mint.
- **History defaults on mainnet:** `confirmed` commitment instead of `finalized`, and successful transactions only. Pass `--commitment finalized` or `--status any` for the old behavior.
- **`zk address-proofs` requires `--tree <address>`**, the address Merkle tree to prove non-inclusion in. The V2 method takes an `{ address, tree }` pair for each address, and the command sent bare addresses.
- **`stake instructions` is removed.** The instructions it printed need a co-signature from a new stake-account key that the SDK creates in memory and can't export, so they could never be signed. Use `stake create`, which builds and signs the same transaction.
- **`stake unstake-instruction` and `stake withdraw-instruction` require `--owner <address>`**, the authority that will sign. They called the SDK with the stake account alone, where it takes the authority first and, for a withdrawal, a destination and amount.

### New
- `tx history` takes `--after`, `--sort-order`, `--status`, `--token-accounts`, `--commitment`, block time and slot bounds, and `--pagination-token`, and prints the next page's token. On devnet, `--status`, `--token-accounts`, and `--pagination-token` exit with an error, since Enhanced Transactions doesn't support them.
- `tx parse` takes any number of signatures, sending at most 100 per request.
- `stake withdraw` and `stake withdraw-instruction` take `--destination`, `--amount`, and `--raw-amount`. By default they withdraw the whole balance, rent-exempt reserve included, which closes the stake account, and send it to the signer.
- `webhook create` and `webhook update` take `--auth-header-env <name>`, the environment variable holding the `Authorization` value to send with each delivery, so the secret stays out of shell history. An update without it keeps the saved value.
- `send sender` takes `--swqos-only`, which routes through SWQoS only, with a lower minimum tip.
- **`helius login` sets up your project and credential.** After the browser sign-in it chooses your project (the only one, the saved one, `--project <id>`, or a prompt), then keeps a saved key that is on the project, saves one the project already has, or creates an API token named after the machine. It saves the key or token to `~/.helius/config.json`, where the Helius MCP reads it too, so a signed-in user can query without handling a key. An already-signed-in `helius login` runs the same setup. `--no-api-token` skips the credential. `--json` reports the setup under `setup`, with the key masked.
- **`helius apitokens create` creates an API token**, which works anywhere an API key does, and prints its secret once. `--name` labels it. `--json` adds `tokenId`; `keyId` is the token's secret, as it was a classic key's.
- `helius apitokens` lists the project's API tokens and keys, showing only the first and last four characters of each. `--json` adds `apiTokens`.
- **Commands use the project `helius login` saved.** `status`, `usage`, `rpc`, `project`, `upgrade`, `credits` and `apitokens` act on it when the account has several projects, instead of the first one or a `MULTIPLE_PROJECTS` error.
- **A replaced key is kept.** When `helius login`, `helius config set-api-token` or the Helius MCP replaces or clears the saved key, the old one moves to `previousApiKey` in `~/.helius/config.json`, since a token's secret cannot be fetched again. `helius config show` lists it masked; `--reveal` prints it.
- API tokens are masked as `hts_••••` plus their last four characters, since every token starts with `hts_`.

### Deprecated
- **Credential names move from "API key" to "API token".** `--api-token`, `HELIUS_API_TOKEN`, `helius config set-api-token` and `helius apitokens` are the names in help and examples. The old names, `--api-key`, `HELIUS_API_KEY`, `helius config set-api-key` and `helius apikeys`, still run the same code until the next major release. They print a deprecation warning on stderr, so `--json` output on stdout is unchanged. A key or token set under an old name keeps working, and a classic API key works anywhere a token does. `HELIUS_API_TOKEN` wins when both variables are set. JSON field names and error codes such as `NO_API_KEY` are unchanged.

### Fixed
- **`webhook update` works.** It sent only the changed fields, and the API rejects an update without the full webhook, so every call failed with a 400. It now fetches the webhook first and fills in the rest, which adds a 100-credit call. With no changes to make, it exits with `INVALID_INPUT` before any request.
- **`webhook list` no longer shows an address count.** The API leaves addresses out of the list, so it always read "0 address(es)". `webhook get` shows them.
- **`send sender` sends through Helius Sender.** It sent through ordinary RPC while printing "Transaction sent via Helius Sender!". It now posts the signed transaction to `https://mainnet.helius-rpc.com/fast` with your API key, and refuses devnet, where Sender is unavailable.
- **`reclaim` works again.** It sent through the regional Sender endpoints in helius-sdk 3.x, which Helius has closed and which answer every request with 403. The CLI now uses helius-sdk 5, which sends to the single mainnet Sender endpoint. A real run refuses devnet; a dry run still scans it.
- **`reclaim --retry` cannot pay for a batch twice.** Each batch is built and signed once, and a retry resends those same bytes. It used to rebuild and re-sign, so a batch that Sender delivered but answered with a 5xx could be sent again under a new signature, paying a second fee and tip, and reported as failed. When a send fails that way, `reclaim` now waits for the batch's signature to confirm or its blockhash to expire before deciding.
- **`--region` is ignored** on `send sender` and `reclaim`, with a warning, since Sender has one endpoint. It is hidden from help, and `reclaim --json` no longer reports a `region`.
- Sender HTTP errors are classified by status, so a Sender 429 or 5xx is retryable.
- **`helius apitokens create` explains a refused token.** An expired session exits with `NOT_LOGGED_IN` and a missing project permission with `API_ERROR`, instead of both reading as an invalid API key. If the new token cannot be saved to the config, it is still printed, since it cannot be shown again.
- **Switching projects never leaves the old project's key in use.** When `helius login` saves a project and cannot set up a credential for it (a key limit, a refused request, `--no-api-token`, or `HELIUS_API_TOKEN` set), it removes a saved key that belongs to another project, keeping it as `previousApiKey`, so commands stop spending that project's credits. After a switch, a saved key whose project cannot be checked counts as the old project's. Without a saved key, commands use the saved project's first key, and no longer fall back to another project's.
- The no-API-token error suggests `helius login`.
- **`stake withdraw` works.** It never loaded the `--keypair` signer and passed the stake account where the SDK expects the withdraw authority, with no destination or amount. Like `stake create` and `stake unstake`, it now prints a signed transaction ready for `helius send broadcast`.
- **`zk proofs` sends the hashes as a list.** It sent `{ hashes: [...] }` as the RPC params instead of the list of hashes.
- **`program accounts-all` sends the program ID.** It passed `[programId, config]` as the program ID, so the request was malformed and `--data-size` was ignored.
- Upgraded `helius-sdk` to 3.4.1, whose types now resolve under `NodeNext`. They had resolved to `any`, which hid these bugs from the compiler.

## 2.2.0 — Parsed Events scan

### New
- **`helius tx scan <address>`** searches an address's history server-side for transactions that call specific programs or instructions, or touch specific token mints, and returns only the matches. It uses the Parsed Events scan endpoint, mainnet only.
  - Match with `--programs`, `--instructions`, `--discriminators`, and `--mints`, each comma-separated, plus `--program-scope` and `--mint-scope`. For a different instruction list per program, pass the full match as JSON with `--match`.
  - `--return-shape` picks parsed transactions (the default), signatures, or a count. Also takes `--limit`, `--max-scanned`, `--sort-order`, `--status`, `--token-accounts`, time and slot bounds, `--pagination-token`, and `--json`.
  - The match, flags, and network are validated before any request is sent.
  - A page can return no matches and still print a pagination token: pass it back with `--pagination-token` to scan further.
  - Costs 10 credits plus 1 per history page scanned (a page holds up to 1,000 transactions), so at most 20 per request at the default budget. (#222)

### Changed
- Dependency updates: **helius-sdk 3.4.0** and `@solana-program/token` 0.18. (#212, #222)

## 2.1.1 — Signup contact info

### Changed
- **New signups need contact info.** `helius signup` asks for `--email`, `--first-name` and `--last-name` when the wallet has no account yet. A wallet that already has an account can still re-run `helius signup` without them to recover its key.
- **`helius plans` lists the Agent tier as `agent` ($10 one-time).** The `--json` output key changed from `basic` to `agent`, matching `--plan agent`; the old `basic` plan was retired.
- `helius keygen` now prints the contact flags in its "Then run" hint.

## 2.1.0 — Historical token balance & safer transactions

### New
- **`helius wallet balance-at <address>`** — query a wallet's exact balance of a token (or native SOL) at a past point in time. Requires `--mint` and exactly one of `--time` (Unix seconds), `--datetime` (UTC unless a timezone is given), or `--slot`. Validates inputs locally and supports `--json`. Wallet API, 100 credits, Developer plan or higher. (#138)
- **Confirmation prompt before submitting transactions.** Transaction-sending commands now show a summary and prompt before broadcasting. (#134)
- **Confirmation prompts for destructive commands.** Commands that move funds or close accounts now confirm before proceeding. Pass `-y`/`--yes` to skip the prompt in scripts and agent runs. (#133)

### Fixed
- **`helius reclaim` now exits non-zero when batches fail to land.** Failed batches are recorded in telemetry and marked `recoverable` in the JSON error envelope, so automation can detect partial failures instead of seeing a false success. (#126)

## 2.0.0 — Breaking change: OAuth/PKCE login

`helius login` now opens your browser to authenticate via dashboard.helius.dev, instead of signing a message with a local Solana keypair.

### Breaking
- **`helius login -k <keypair>` / `--keypair` flag removed.** The new flow uses OAuth 2.0 Authorization Code Grant + PKCE (RFC 7636 + RFC 8252) — same pattern as `aws sso login`, `gh auth login`, `vercel login`. Wallet-based account creation continues to work via `helius signup`; only the auth-token retrieval path changed.
- If you previously authenticated with `helius login -k`, your cached JWT in `~/.helius/config.json` keeps working until it expires. The next time you need to re-authenticate, run `helius login` (no flag).

### New
- `helius login` — browser-based authentication for users with existing dashboard.helius.dev accounts. Supports four auth methods: email/password, Google, GitHub, and **wallet** (Solana signature).
- `helius login --no-browser` — prints the URL for manual paste (useful in remote/headless environments).
- `helius login --json` — emits `{ status: "AWAITING_CALLBACK", verification_uri }` while waiting and `{ status: "SUCCESS", user, expires_at }` on completion.
- Already-logged-in short-circuit: a second `helius login` with a valid JWT prints `Already logged in as <email>.` (or `wallet <pubkey>` for wallet sessions) and exits 0.
- **`helius logout`** — clears the local session token. Default keeps the API key so RPC calls still work; `--all` wipes the entire config.
- **`helius whoami`** — shows the authenticated identity (email or wallet pubkey), session expiry, project, API key, and network. `--verify` pings the backend to confirm the token is still valid server-side. `--json` for scripting.
- "No projects found" guidance updated across `projects`, `status`, `apikeys` to point users at the dashboard for project creation (the CLI cannot create projects for OAuth-authenticated users — that gate is enforced backend-side and is a separate ticket).

### Not supported
- **WorkOS SSO users**: rejected at the backend with a clean error message. Enterprise SSO users typically have their CLI access provisioned via the org admin portal; this is consistent with the existing domain-lockdown check that already rejects SSO at `/oauth/token`.

### Security
- PKCE binds each auth code to the originating CLI invocation. Public OAuth client per RFC 8252 §6 — no client secret.
- Loopback redirect on `127.0.0.1` (literal IPv4, not `localhost`) per RFC 8252 §7.3, random ephemeral port via `:0`.
- 5-minute timeout on the loopback listener; CSRF defense via `state` round-trip.

## 1.3.0

Previous releases — see git history.
