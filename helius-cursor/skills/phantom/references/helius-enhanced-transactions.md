<!-- Generated from helius-skills/shared/references/enhanced-transactions.md — edit there, not here -->

# Parsed Events — Parsed Transactions and History

## What This Covers

Parsed Events turns Solana transactions into decoded, human-readable data: a transaction summary, SOL and token transfers, and every top-level and inner (CPI) instruction decoded against the program's IDL into named arguments and accounts. It uses the same IDL catalog (3,600+ programs) as Parsed Streams, served over REST on demand. It is available on all plans, costs 10 credits per request, and runs on mainnet only.

**Use Parsed Events for any code that parses transactions or fetches parsed history on mainnet.** It replaces the Enhanced Transactions API (`POST /v0/transactions`, `GET /v0/addresses/{address}/transactions`, `helius.enhanced`), which is in maintenance mode. That API costs 100 credits per call, classifies transactions into fixed types, and gets no new parsers. Use `/v0` only on devnet, where Parsed Events is not available: see [Devnet: Enhanced Transactions](#devnet-enhanced-transactions-maintenance-mode). When you find `/v0` code that runs on mainnet, migrate it: see [Migrating from `/v0`](#migrating-from-v0).

Host: `https://mainnet.helius-rpc.com`. Authenticate with the `api-key` query parameter. The three methods below are `POST` requests with a JSON body, and the body rejects unknown fields with a 400.

| Method | Endpoint | SDK (`helius-sdk`) | Credits |
|---|---|---|---|
| Parse transactions | `POST /v1/parsed-events/transactions` | `helius.parsedEvents.parseTransactions()` (3.3.0+) | 10 per request (up to 100 signatures) |
| Parsed transaction history | `POST /v1/parsed-events/transaction-history` | `helius.parsedEvents.getTransactionHistory()` (3.3.0+) | 10 per request (up to 100 transactions) |
| Scan transaction history | `POST /v1/parsed-events/scan` | `helius.parsedEvents.scan()` (3.4.0+) | 10 + 1 per history page scanned |

Two `GET` endpoints read the IDL catalog the parser uses, at 10 credits each: `/v1/parsed-events/idl/{programId}` lists every IDL version for a program, and `/v1/parsed-events/idl/{programId}/{slot}` returns the IDL in effect at a slot.

## Tools & Endpoints

### When to Use Which

| You want to... | Use this | Interface options |
|---|---|---|
| Parse specific transaction signatures | Parse transactions | REST: `POST /v1/parsed-events/transactions`, SDK: `helius.parsedEvents.parseTransactions()`, MCP: `parseTransactions` |
| Verify a payment or transfer landed | Parse transactions on the signature, then check the transfers | REST / SDK (see [Verify a Payment](#verify-a-payment)) |
| Get a wallet's activity, human-readable | Parsed transaction history | REST: `POST /v1/parsed-events/transaction-history`, SDK: `helius.parsedEvents.getTransactionHistory()`, MCP: `getTransactionHistory` (mode: `parsed`) |
| Filter parsed history by time or slot | Parsed transaction history with `time` / `slot` bounds | REST / SDK / MCP |
| Find the transactions in a long history that call a program's instructions or touch a mint | Scan transaction history | REST: `POST /v1/parsed-events/scan`, SDK: `helius.parsedEvents.scan()`, MCP: `scanTransactionHistory` |
| Get a lightweight list of signatures | `getTransactionsForAddress` (`transactionDetails: "signatures"`) | [REST RPC](https://www.helius.dev/docs/api-reference/rpc/http/gettransactionsforaddress), SDK: `helius.getTransactionsForAddress()`, MCP: `getTransactionHistory` (mode: `signatures`) |
| Get raw, unparsed transactions with filters | `getTransactionsForAddress` (`transactionDetails: "full"`) | [REST RPC](https://www.helius.dev/docs/api-reference/rpc/http/gettransactionsforaddress), SDK: `helius.getTransactionsForAddress()`, MCP: `getTransactionHistory` (mode: `raw`) |
| List per-transfer rows (mint/amount/from/to) for an address | `getTransfersByAddress` | SDK: `helius.getTransfersByAddress([address, config])`, MCP: `getTransfersByAddress` |
| Aggregate transfers by mint or counterparty | `getTransfersByAddress` with `mint` / `with` filters | SDK / MCP |
| See balance changes per transaction | `getWalletHistory` (Wallet API, see `helius-wallet-api.md`) | REST / MCP |
| Get the original transaction or raw instruction data | Parse transactions with `rawTransaction: "json"` | REST / SDK; MCP: `parseTransactions` with `showRaw: true` |
| Any of the parsing above on **devnet** | Enhanced Transactions `/v0` | See [Devnet](#devnet-enhanced-transactions-maintenance-mode) |

## Parse Transactions

`POST /v1/parsed-events/transactions` parses up to 100 signatures and returns one result per signature, in input order, duplicates included.

```typescript
const res = await fetch(
  `https://mainnet.helius-rpc.com/v1/parsed-events/transactions?api-key=${process.env.HELIUS_API_KEY}`,
  {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ transactions: [signature] }),
  },
);
if (!res.ok) throw new Error(`Parsed Events HTTP ${res.status}: ${await res.text()}`);
const [result] = await res.json();
```

With the SDK:

```typescript
import { createHelius } from 'helius-sdk';

const helius = createHelius({ apiKey: process.env.HELIUS_API_KEY! });

const results = await helius.parsedEvents.parseTransactions({ transactions: ['sig1', 'sig2'] });
for (const r of results) {
  if (r.parserStatus !== 'OK') {
    console.warn(r.signature, r.parserError.code); // e.g. "transaction_not_found"
    continue;
  }
  console.log(r.signature, r.parsed.summary?.type, r.parsed.summary?.description);
}
```

**Request body:**
- `transactions` (required): signatures to parse, at most 100
- `commitment`: `"confirmed"` (default) or `"finalized"`. `processed` is not supported.
- `rawTransaction`: `"none"` (default), `"json"`, `"jsonParsed"`, or `"base64"`. Returns the original transaction as `rawTransaction` on each result, in `getTransaction`'s shape.

**Per-item errors:** a signature that cannot be found or parsed does not fail the request. Its result has `parserStatus: "ERROR"` and `parserError: { code, message }`, such as `transaction_not_found` for a transaction that has not landed or reached the requested commitment yet. Check `parserStatus === "OK"` before reading `parsed`. Request-level problems (bad body, auth, rate limit) return an HTTP error instead.

**Failed transactions still parse.** A transaction that landed but failed has `parsed.transactionStatus: "ERROR"`, the raw error in `parsed.error`, and the program's own error name in `parsed.decodedError` when the program's metadata has it.

**In the MCP:** `parseTransactions` uses Parsed Events on mainnet (10 credits per 100 signatures). It takes `signatures` and `showRaw`, returns the summary, protocol, decoded program and instruction names, decoded errors, and transfers, and lists signatures it cannot find as warnings. On devnet it falls back to Enhanced Transactions.

### Response Structure

Trimmed, for a 0.1 SOL transfer:

```json
[
  {
    "signature": "5rfFLBUp5YPr6rC2g...",
    "parserStatus": "OK",
    "parsed": {
      "slot": 171341028,
      "blockTime": 1674080473,
      "fee": 5000,
      "feePayer": "M2mx93ekt1fmXSVkTrUL9xVFHkmME8HTUi5Cyc5aF7K",
      "transactionStatus": "OK",
      "nativeTransfers": [
        {
          "fromUserAccount": "M2mx93ekt1fmXSVkTrUL9xVFHkmME8HTUi5Cyc5aF7K",
          "toUserAccount": "FXvStt8aeQHMGKDgqaQ2HXWfJsXnqiKSoBEpHJahkuD",
          "amount": 100000000
        }
      ],
      "tokenTransfers": [],
      "summary": {
        "type": "transfer",
        "description": "M2mx93ekt1fmXSVkTrUL9xVFHkmME8HTUi5Cyc5aF7K transferred 0.1 SOL to FXvStt8aeQHMGKDgqaQ2HXWfJsXnqiKSoBEpHJahkuD",
        "parsedData": null
      },
      "instructions": [
        {
          "instructionIndex": 0,
          "innerInstructionIndex": null,
          "stackHeight": 1,
          "programId": "11111111111111111111111111111111",
          "rawAccounts": ["M2mx93ekt1fmXSVkTrUL9xVFHkmME8HTUi5Cyc5aF7K", "FXvStt8aeQHMGKDgqaQ2HXWfJsXnqiKSoBEpHJahkuD"],
          "rawData": "3Bxs...",
          "summary": { "type": "transfer", "description": "...", "parsedData": null },
          "programName": "system",
          "instructionName": "transfer",
          "decoded": {
            "args": { "lamports": "100000000" },
            "accounts": [
              { "name": "funding_account", "pubkey": "M2mx93ekt1fmXSVkTrUL9xVFHkmME8HTUi5Cyc5aF7K", "isSigner": true, "isWritable": true },
              { "name": "recipient_account", "pubkey": "FXvStt8aeQHMGKDgqaQ2HXWfJsXnqiKSoBEpHJahkuD", "isSigner": false, "isWritable": true }
            ]
          }
        }
      ]
    }
  }
]
```

### Response Fields

- `signature`, `parserStatus`, and either `parsed` or `parserError`. `rawTransaction` too when requested.
- `parsed.slot`, `parsed.blockTime` (Unix seconds), `parsed.fee` (lamports), `parsed.feePayer`
- `parsed.transactionStatus`: `"OK"` or `"ERROR"`, with `parsed.error` and `parsed.decodedError` (`{ instructionIndex, programId, programName, code, name, msg }`) on failure
- `parsed.summary`: `{ type, description, parsedData }`, or `null` when no transaction-level action is recognized. Types are lowercase: `add_liquidity`, `create_account`, `create_token_account`, `remove_liquidity`, `swap`, `transfer`. `parsedData` carries the structured payload, such as a swap's `protocol`, `in_amount`, `actual_out_amount`, `input_mint`, `output_mint`, and `inner_swaps`. Swap amounts there are what the venue reported, not what the wallet received after Token-2022 fees.
- `parsed.nativeTransfers`: `{ fromUserAccount, toUserAccount, amount }`, amount in lamports
- `parsed.tokenTransfers`: `{ fromUserAccount, toUserAccount, fromTokenAccount, toTokenAccount, rawTokenAmount, decimals, tokenStandard, mint }`. `fromUserAccount` and `toUserAccount` are the owners; the token accounts are separate. `rawTokenAmount` is the raw integer: divide by `10 ** decimals` for the UI amount. It is a JSON number, so amounts above `Number.MAX_SAFE_INTEGER` lose precision; the matching instruction's `decoded.args` has the exact u64 as a string.
- `parsed.instructions[]`: every top-level and inner instruction in execution order, with `programId`, `programName`, `instructionName`, `decoded.args` (u64 values as strings), and `decoded.accounts[]` named from the IDL. `innerInstructionIndex` is `null` for top-level instructions. When the program has no IDL or the data does not decode, `instructionName` and `decoded` are `null` and `rawData` and `rawAccounts` are still there.

### Verify a Payment

A transfer that merely matches the recipient and amount does not prove which order it paid for: an earlier transfer from the same wallet matches too. Give each payment a unique **reference**, a fresh random address the server appends to the transfer instruction as an extra read-only account (the Solana Pay pattern). The transfer programs ignore it, and Parsed Events keeps it in the instruction's `rawAccounts`. Then parse the signature on the server and look for that transfer:

```typescript
const [result] = await helius.parsedEvents.parseTransactions({
  transactions: [signature],
  commitment: 'finalized', // or 'confirmed', the default
});

if (result.parserStatus !== 'OK') {
  // transaction_not_found: not landed or not at this commitment yet. Retry shortly.
  return { status: 'pending' };
}
if (result.parsed.transactionStatus !== 'OK') return { status: 'failed' };

// SOL: a System Program transfer, payer to recipient, carrying this payment's reference
const paidSol = result.parsed.instructions.some((ix) =>
  ix.programId === '11111111111111111111111111111111' &&
  ix.instructionName === 'transfer' &&
  ix.rawAccounts[0] === payment.payer &&
  ix.rawAccounts[1] === payment.recipient &&
  ix.rawAccounts.slice(2).includes(payment.reference) &&
  BigInt(String(ix.decoded?.args.lamports ?? 0)) >= payment.lamports);

// SPL token: transfer_checked accounts are source, mint, destination, owner, then the reference
const paidUsdc = result.parsed.instructions.some((ix) =>
  ix.programId === 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' &&
  ix.instructionName === 'transfer_checked' &&
  ix.rawAccounts[1] === USDC_MINT &&
  ix.rawAccounts[2] === payment.recipientTokenAccount &&
  ix.rawAccounts[3] === payment.payer &&
  ix.rawAccounts.slice(4).includes(payment.reference) &&
  BigInt(String(ix.decoded?.args.amount ?? 0)) >= payment.baseUnits);
```

One transfer can carry several references, so the reference alone does not stop one transaction from paying several orders. Store the signature on the payment under a unique index, treat a conflict on it as a rejection, and mark the payment paid with a conditional update (only while it is still pending). Fulfill the order as a separate, idempotent, retried step, so a fulfillment failure after the payment is recorded is never lost.

## Parsed Transaction History

`POST /v1/parsed-events/transaction-history` returns the same per-transaction results for every transaction that touched an address, wrapped in a page: `{ data: [...], paginationToken }`.

**Request body:**
- `address` (required): the wallet or account. Program-wide history is not supported: use [scan](#scan-transaction-history) for a program.
- `limit`: 1-100, default **100**
- `sortOrder`: `"desc"` (default, newest first) or `"asc"` (oldest first, which finds a wallet's first transactions without paging to the end)
- `commitment`: `"confirmed"` (default) or `"finalized"`
- `status`: `"succeeded"` (default), `"failed"`, or `"any"`. Failed transactions are left out unless you ask for them.
- `tokenAccounts`: `"none"` (default), `"balanceChanged"`, or `"all"` (see [Token Account Filtering](#token-account-filtering))
- `time`: block-time bounds in whole Unix seconds, `{ gt, gte, lt, lte }`, each optional
- `slot`: slot bounds, `{ gt, gte, lt, lte }`, each optional
- `paginationToken`: the cursor from the previous page. `beforeSignature` and `afterSignature` also work, but prefer the token.
- `rawTransaction`: same values as for parse

There is no `type` or `source` filter. To filter on the server, use scan with the programs, instructions, or mints you care about. Otherwise filter the results on `parsed.summary?.type` or on `parsed.instructions[]`.

```typescript
import type { ParsedTransactionResult } from 'helius-sdk/parsedEvents/types';

async function getParsedHistory(address: string, startTime: number, endTime: number) {
  const all: ParsedTransactionResult[] = [];
  let paginationToken: string | null | undefined;

  do {
    const page = await helius.parsedEvents.getTransactionHistory({
      address,
      limit: 100,
      sortOrder: 'desc',
      tokenAccounts: 'balanceChanged',
      time: { gte: startTime, lte: endTime },
      paginationToken,
    });
    all.push(...page.data);
    paginationToken = page.paginationToken;
  } while (paginationToken);

  return all;
}
```

The same request over REST:

```typescript
const res = await fetch(
  `https://mainnet.helius-rpc.com/v1/parsed-events/transaction-history?api-key=${process.env.HELIUS_API_KEY}`,
  {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ address, limit: 100, ...(paginationToken && { paginationToken }) }),
  },
);
const page = await res.json(); // { data: ParsedTransactionResult[], paginationToken? }
```

The page loop ends when `paginationToken` is missing.

## Scan Transaction History

`POST /v1/parsed-events/scan` searches one address's history on the server and returns only the transactions that match, parsed. Use it instead of paging through history and filtering client-side. Mainnet only.

```typescript
const page = await helius.parsedEvents.scan({
  address: walletAddress,
  match: { mints: [{ mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' }] },
  tokenAccounts: 'balanceChanged', // or transfers that touch only the wallet's token account are missed
  limit: 50,
});
// page.data, page.paginationToken, page.scan.stoppedOn, page.scan.matchedTransactions
```

REST and SDK nest the criteria under `match` and the budget under `budget.maxScannedTransactions`. The MCP's `scanTransactionHistory` flattens them to `programs`, `mints`, and `maxScannedTransactions`.

**Key parameters:**
- `address`: the wallet, program, or token mint whose history is scanned. Prefer the narrowest one: every transaction it has counts toward the budget. For one token's trades, scan its mint rather than the program.
- `programs`: up to 20 `{ programId, instructions?, discriminators?, scope? }`. Matches an instruction of any of them, top-level or CPI. Instruction names must exist in the program's IDLs (confirm them with `describeProgram`); use `discriminators` (hex prefixes) for programs without an IDL.
- `mints`: up to 20 `{ mint, scope? }`. Matches a token balance of any of them. The native SOL mint `So11111111111111111111111111111111111111111` matches lamport changes instead. With `programs` too, a transaction must match both.
- `scope`: `"address"` (default) counts only instructions and balances that involve the scanned address; `"transaction"` counts them anywhere in the transaction. Use `"transaction"` for a program's token balances, which belong to PDAs.
- `returnShape`: `"transactions"` (parsed, default, up to `limit`), `"signatures"`, or `"count"`
- `maxScannedTransactions` (1-10,000, default 10,000), `sortOrder`, `status`, `tokenAccounts`, time and slot bounds, `paginationToken`
- When scanning a wallet for a mint, set `tokenAccounts: "balanceChanged"`, or transfers that touch only the wallet's token account are missed.

A request stops at the first of: `limit` matches, the budget, the end of the history or window, or the request time limit. It can return no matches and still return a `paginationToken`, so keep calling while one is present. Cost: 10 credits plus 1 per history page scanned (a page holds up to 1,000 transactions), so at most 20 credits per request at the default budget.

## getTransactionHistory (MCP)

Three modes with different tradeoffs:

### Mode: `parsed` (default)

Human-readable decoded history. It fetches signatures with `getTransactionsForAddress`, then parses them with Parsed Events on mainnet (~20 credits per page) or Enhanced Transactions on devnet (~110).

**Key parameters:**
- `address`: wallet address
- `limit` (1-100, default: 10)
- `sortOrder`: `"desc"` (newest first, default) or `"asc"` (oldest first — good for finding funding sources)
- `status`: `"succeeded"` (default), `"failed"`, or `"any"`
- `paginationToken`: cursor from previous response for next page

### Mode: `signatures`

Lightweight signature list with slot, time, and status. Much cheaper (~10 credits).

**Key parameters:**
- Same as parsed, plus `limit` up to 1000
- `before`: cursor — start searching backwards from this signature (desc only)
- `until`: cursor — search until this signature (desc only)

### Mode: `raw`

Full transaction data with advanced Helius filters. Cheapest for bulk data (~10 credits).

**Key parameters:**
- All parsed parameters, plus:
- `transactionDetails`: `"signatures"` (basic info, up to 1000) or `"full"` (complete data, up to 100)
- `tokenAccounts`: `"none"` | `"balanceChanged"` | `"all"` (see Token Account Filtering below)
- `blockTimeGte` / `blockTimeLte`: Unix timestamp range filters
- `slotGte` / `slotLte`: slot range filters

Time and slot filters cannot be combined in the same `raw` request.

### Pagination

Parsed and raw modes return a `paginationToken`; pass it back for the next page:

```typescript
const page1 = await getTransactionHistory({ address, mode: 'parsed', limit: 25 });
const page2 = await getTransactionHistory({ address, mode: 'parsed', limit: 25, paginationToken: page1.paginationToken });
```

Signatures mode (desc only) pages with `before`, set to the last signature of the previous page.

## Token Account Filtering

`tokenAccounts` on Parsed Events history and scan, and `filters.tokenAccounts` on `getTransactionsForAddress`, control whether the history includes transactions that touched only a token account the address owns, not the address itself. Many incoming token transfers are like this.

| Value | Behavior | Use for |
|---|---|---|
| `none` (default) | Only direct wallet interactions | Simple activity view |
| `balanceChanged` | Include transactions that changed token balances | Clean token transfer history (filters spam) |
| `all` | All token account activity | Complete audit trail (includes spam) |

`balanceChanged` is recommended for most use cases — it captures meaningful token activity while filtering noise.

**Limitation**: token account ownership comes from the `owner` field in token balance metadata, which was not recorded before slot 111,491,819 (~December 2022). Older token account transactions may be missing from `balanceChanged` and `all` results.

## RPC History Methods

### `helius.getTransactionsForAddress()` — raw history with filters

Signatures or full raw transactions for an address, with nested filters. It does not parse: use Parsed Events history for human-readable data.

```typescript
const history = await helius.getTransactionsForAddress(
  'WalletAddress',
  {
    limit: 25,
    sortOrder: 'desc',
    transactionDetails: 'full',
    paginationToken: 'tokenFromPreviousResponse',
    filters: {
      status: 'succeeded',
      tokenAccounts: 'balanceChanged',
      blockTime: { gte: startTimestamp, lte: endTimestamp },
      slot: { gte: 250000000 },
    },
  }
);
```

**Pagination**: loop on `paginationToken` until it is missing.

### `helius.getTransfersByAddress()` — per-transfer rows

Returns **one row per token or native SOL transfer** (not per transaction). Each row carries `{ signature, slot, blockTime, type, fromUserAccount, toUserAccount, mint, amount, uiAmount, decimals, transactionIdx, instructionIdx, innerInstructionIdx, … }`. Use this when you want to aggregate by mint, counterparty, or direction — far easier than parsing transactions and re-extracting transfers.

Signature: `helius.getTransfersByAddress([address, config?])` — note the positional tuple.

```typescript
// Recent transfers
const recent = await helius.getTransfersByAddress([
  'WalletAddress',
  { limit: 25, sortOrder: 'desc' },
]);

// Inbound USDC only
const inboundUsdc = await helius.getTransfersByAddress([
  'WalletAddress',
  {
    mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    direction: 'in',
    limit: 50,
  },
]);

// Transfers with a specific counterparty in the last 24h
const oneDayAgo = Math.floor(Date.now() / 1000) - 86400;
const withCounterparty = await helius.getTransfersByAddress([
  'WalletAddress',
  {
    with: 'CounterpartyAddress',
    filters: { blockTime: { gte: oneDayAgo } },
    limit: 100,
  },
]);

// Pagination
const page1 = await helius.getTransfersByAddress(['WalletAddress', { limit: 50 }]);
if (page1.paginationToken) {
  const page2 = await helius.getTransfersByAddress([
    'WalletAddress',
    { limit: 50, paginationToken: page1.paginationToken },
  ]);
}
```

**Config options**: `with` (counterparty), `direction` (`in` | `out` | `any`), `mint`, `solMode` (`merged` | `separate`), `filters.amount` / `filters.blockTime` / `filters.slot` (each with `gt`/`gte`/`lt`/`lte`), `limit`, `sortOrder` (`asc` | `desc`), `paginationToken`, `commitment` (`finalized` | `confirmed`).

**MCP**: `heliusTransaction.getTransfersByAddress` with the same fields flattened (e.g., `blockTimeGte`, `amountGte`).

## Parameter Name Mapping

Each interface names the same concepts differently. A wrong name is not always caught: the RPC and Enhanced SDK methods ignore unknown keys, while Parsed Events rejects them with a 400.

| Concept | Parsed Events (REST body and SDK) | `getTransactionsForAddress` (SDK) | MCP `getTransactionHistory` | Enhanced `/v0` REST (devnet) | Enhanced SDK (devnet) |
|---|---|---|---|---|---|
| Next page | `paginationToken` | `paginationToken` | `paginationToken` or `before` | `before-signature` | `beforeSignature` |
| Forward cursor | `afterSignature` | — | — | `after-signature` | `afterSignature` |
| Time range | `time.gte` / `time.lte` | `filters.blockTime.gte` / `.lte` | `blockTimeGte` / `blockTimeLte` | `gte-time` / `lte-time` | `gteTime` / `lteTime` |
| Slot range | `slot.gte` / `slot.lte` | `filters.slot.gte` / `.lte` | `slotGte` / `slotLte` | `gte-slot` / `lte-slot` | `gteSlot` / `lteSlot` |
| Sort order | `sortOrder` | `sortOrder` | `sortOrder` | `sort-order` | `sortOrder` |
| Token account filter | `tokenAccounts` | `filters.tokenAccounts` | `tokenAccounts` | `token-accounts` | — |
| Status filter | `status` | `filters.status` | `status` | — | — |

Import the request types so TypeScript catches a wrong name: `ParseTransactionsRequest`, `GetParsedTransactionHistoryRequest`, and `ScanParsedTransactionHistoryRequest` from `helius-sdk/parsedEvents/types`, and `GetTransactionsForAddressConfigFull` from `helius-sdk/types/types`.

## Devnet: Enhanced Transactions (maintenance mode)

Parsed Events has no devnet endpoint, and `helius.parsedEvents` rejects on a devnet client with `Parsed Events is only available on mainnet.` On devnet, use the Enhanced Transactions API. It is also what you will find in older mainnet code, which should move to Parsed Events.

| Method | REST (devnet) | SDK (devnet client) | Credits |
|---|---|---|---|
| Parse transactions | `POST https://api-devnet.helius.xyz/v0/transactions?api-key=KEY` with `{ transactions: [...] }` | `helius.enhanced.getTransactions({ transactions })` | 100 |
| Address history | `GET https://api-devnet.helius.xyz/v0/addresses/{address}/transactions?api-key=KEY` | `helius.enhanced.getTransactionsByAddress({ address, ... })` | 100 |

Create the client with `createHelius({ apiKey, network: 'devnet' })`; `helius.enhanced` then calls the devnet host.

The response is a flat array, one object per transaction: `description`, `type` (uppercase, from a fixed list: `TRANSFER`, `SWAP`, `NFT_SALE`, ...), `source` (`SYSTEM_PROGRAM`, `JUPITER`, ...), `fee`, `feePayer`, `signature`, `slot`, `timestamp`, `nativeTransfers`, `tokenTransfers` (with a pre-scaled decimal `tokenAmount`), `events`, and `transactionError`. Webhooks of type `enhanced` deliver this same shape; see the [Helius docs](https://www.helius.dev/docs/webhooks) for the full type list.

```typescript
import type { GetEnhancedTransactionsByAddressRequest } from 'helius-sdk/enhanced/types';

const devnet = createHelius({ apiKey: process.env.HELIUS_API_KEY!, network: 'devnet' });

const params: GetEnhancedTransactionsByAddressRequest = {
  address: 'WalletAddress',
  limit: 100,
  sortOrder: 'desc',
  beforeSignature: lastSigFromPreviousPage, // NOT "before"
};
const batch = await devnet.enhanced.getTransactionsByAddress(params);
// Next page: beforeSignature = batch[batch.length - 1].signature. Stop when batch is empty.
```

Devnet pitfalls:
- **`before` instead of `beforeSignature`** is silently ignored, so the loop returns page 1 forever. Type the params as above.
- **`type` filtering runs at request time.** When the search window has no match, the API returns an error that names a continuation signature:

  ```json
  { "error": "Failed to find events within the search period. To continue search, query the API again with the `before-signature` parameter set to <signature>." }
  ```

  Retry from that signature (`after-signature` when ascending), with a retry limit.

## Migrating from `/v0`

| Enhanced Transactions | Parsed Events |
|---|---|
| `POST /v0/transactions` | `POST /v1/parsed-events/transactions` (same `transactions` body) |
| `GET /v0/addresses/{address}/transactions?...` | `POST /v1/parsed-events/transaction-history` with every query parameter moved into the JSON body (`before-signature` → `beforeSignature`, `gte-time` → `time.gte`, ...) |
| `helius.enhanced.getTransactions()` | `helius.parsedEvents.parseTransactions()` |
| `helius.enhanced.getTransactionsByAddress()` | `helius.parsedEvents.getTransactionHistory()` |
| `type=SWAP` filter | scan with `match.programs` / `match.mints`, or filter on `parsed.summary?.type` |
| Flat result `tx.description`, `tx.type`, `tx.timestamp` | `r.parsed.summary?.description`, `r.parsed.summary?.type`, `r.parsed.blockTime`, after checking `r.parserStatus === "OK"` |
| `tx.source` | `parsed.summary?.parsedData?.protocol` or `parsed.instructions[].programName` |
| `tx.events` | `parsed.summary?.parsedData` |
| `tx.transactionError` | `parsed.transactionStatus === "ERROR"`, `parsed.error`, `parsed.decodedError` |
| `tokenTransfers[].tokenAmount` (decimal) | `tokenTransfers[].rawTokenAmount / 10 ** decimals` |

Defaults change too: `limit` 100 (was 10), `commitment` `confirmed` (was `finalized`), and history returns `{ data, paginationToken }` instead of a bare array. The continuation-signature error no longer exists. Full guide: https://www.helius.dev/docs/parsed-events/guides/migrate-from-enhanced-transactions

## Common Patterns

- **Parse a specific tx**: `POST /v1/parsed-events/transactions` with `{ transactions: [sig] }` (REST), `helius.parsedEvents.parseTransactions()` (SDK), or `parseTransactions` (MCP)
- **Recent wallet history**: `POST /v1/parsed-events/transaction-history` with `{ address }` (REST), `helius.parsedEvents.getTransactionHistory()` (SDK), or `getTransactionHistory` mode `parsed` (MCP)
- **Paginate full history**: loop while the response has a `paginationToken`, passing it back in the body
- **Filter by program, instruction, or mint**: scan with `match.programs` / `match.mints`, or filter history on `parsed.summary?.type`
- **Oldest transactions first**: `sortOrder: "asc"` — no need to paginate to the end
- **Verify a payment**: parse the signature and check `parserStatus`, `transactionStatus`, and the transfer to the recipient (see [Verify a Payment](#verify-a-payment))

## Common Mistakes

- **Using `/v0` or `helius.enhanced` on mainnet** — Enhanced Transactions is in maintenance mode: 100 credits per call against 10, fixed event types, and no new parsers. Use Parsed Events on mainnet and keep `/v0` for devnet only.
- **Reading top-level fields from a Parsed Events result** — each item is `{ signature, parserStatus, parsed }`. There is no top-level `description`, `type`, or `timestamp`. Check `parserStatus === "OK"`, then read `parsed.summary?.description`, `parsed.summary?.type`, `parsed.blockTime`.
- **Treating `parserStatus: "OK"` as success** — it means the transaction parsed. A failed transaction parses too: check `parsed.transactionStatus === "OK"`.
- **Treating `rawTokenAmount` as a UI amount** — divide by `10 ** decimals`. Compare raw integers (as `BigInt`) when checking an exact amount.
- **Assuming finality** — Parsed Events defaults to `confirmed`. Pass `commitment: "finalized"` when you need it; `processed` is not supported.
- **Sending history parameters in the query string** — Parsed Events history is a `POST` with a JSON body, and unknown body fields fail with a 400.
- **Paging through history and filtering client-side for a rare program or mint** — use scan, which filters on the server and returns only the matches.
- **Asking history for a program's address** — program-wide history is not supported. Scan the program, or a narrower address such as a mint.
- **Using `any` for SDK params** — import `GetParsedTransactionHistoryRequest`, `ParseTransactionsRequest`, `ScanParsedTransactionHistoryRequest`, or `GetTransactionsForAddressConfigFull` so a wrong name fails at compile time.
- **Manually chaining `getSignaturesForAddress` + `getTransaction`** — slower, more credits, and unparsed. Use Parsed Events history for parsed data, or `getTransactionsForAddress` for raw data.
- **Using raw RPC `getTransaction` for human-readable data** — parse the signature with Parsed Events instead.
- **Using `tokenAccounts: "all"`** when `"balanceChanged"` would filter spam.
- **Confusing `getTransactionHistory` with `getWalletHistory`** — `getTransactionHistory` (MCP, one parsed row per transaction, ~20 credits per page on mainnet) and `getWalletHistory` (Wallet API, 100 credits, balance changes per tx) return different response formats.
- **Expecting `tokenAccounts` filtering before December 2022** — the `owner` metadata it relies on wasn't recorded before slot 111,491,819.
- **Not paginating** — high-volume wallets have thousands of transactions.
