<!-- Generated from helius-skills/shared/references/laserstream.md — edit there, not here -->

# LaserStream — High-Performance gRPC Streaming

## What LaserStream Is

LaserStream is a next-generation gRPC streaming service for Solana data. It is a drop-in replacement for Yellowstone gRPC with significant advantages:

- **Ultra-low latency**: taps directly into Solana leaders to receive shreds as they're produced
- **Historical replay**: replay up to about 48 hours of data via `from_slot`. The window is not guaranteed for every endpoint, so check `SubscribeReplayInfo` before choosing a start slot (see Historical Replay below)
- **Auto-reconnect**: built-in reconnection with automatic replay of missed data via the SDKs, while that data is still in the replay window
- **Multi-node failover**: redundant node clusters with automatic load balancing
- **40x faster** than JavaScript Yellowstone clients (Rust core with zero-copy NAPI bindings)
- **9 global regions** for minimal latency
- **Mainnet requires Business+ plan** ($499+/mo); Devnet available on Developer+ plans
- 2 credits per 0.1 MB of streamed data (uncompressed)

## MCP Tools and SDK Workflow

LaserStream has two MCP tools that work together with the SDK:

1. **`getLaserstreamInfo`** — Returns current capabilities, regional endpoints, pricing, and SDK info. Use this first to check plan requirements and choose the right region.
2. **`laserstreamSubscribe`** — Validates subscription parameters and generates the correct subscription config JSON + ready-to-use SDK code example. Use this to build the subscription.

**Important**: The MCP tools are config generators, not live streams. gRPC streams cannot run over MCP's stdio protocol. The workflow is:

1. Use `getLaserstreamInfo` to get endpoint and capability details
2. Use `laserstreamSubscribe` with the user's requirements to generate the correct subscription config and SDK code
3. The generated code uses the `helius-laserstream` SDK — place it in the user's application code where the actual gRPC stream will run

If MCP tools are available, use them first to generate correct configs, then embed the SDK code they produce into the user's project. Otherwise, follow the patterns in this file to build configs directly.

## Endpoints

Choose the region closest to your infrastructure:

### Mainnet

| Region | Location | Endpoint |
|---|---|---|
| ewr | Newark, NJ | `https://laserstream-mainnet-ewr.helius-rpc.com` |
| pitt | Pittsburgh | `https://laserstream-mainnet-pitt.helius-rpc.com` |
| slc | Salt Lake City | `https://laserstream-mainnet-slc.helius-rpc.com` |
| lax | Los Angeles | `https://laserstream-mainnet-lax.helius-rpc.com` |
| lon | London | `https://laserstream-mainnet-lon.helius-rpc.com` |
| ams | Amsterdam | `https://laserstream-mainnet-ams.helius-rpc.com` |
| fra | Frankfurt | `https://laserstream-mainnet-fra.helius-rpc.com` |
| tyo | Tokyo | `https://laserstream-mainnet-tyo.helius-rpc.com` |
| sgp | Singapore | `https://laserstream-mainnet-sgp.helius-rpc.com` |

### Devnet

```
https://laserstream-devnet-ewr.helius-rpc.com
```

## Subscription Types

LaserStream supports 7 subscription types that can be combined in a single request:

| Type | What It Streams | Key Filters |
|---|---|---|
| **accounts** | Account data changes | `account` (pubkey list), `owner` (program list), `filters` (memcmp, datasize, lamports) |
| **transactions** | Full transaction data | `account_include`, `account_exclude`, `account_required`, `vote`, `failed` |
| **transactions_status** | Tx status only (lighter) | Same filters as transactions |
| **slots** | Slot progress | `filter_by_commitment`, `interslot_updates` |
| **blocks** | Full block data | `account_include`, `include_transactions`, `include_accounts`, `include_entries` |
| **blocks_meta** | Block metadata only (lighter) | None (all blocks) |
| **entry** | Block entries | None (all entries) |

### Commitment Levels

All subscriptions support:
- `PROCESSED` (0): processed by current node — fastest, least certainty
- `CONFIRMED` (1): confirmed by supermajority — good default
- `FINALIZED` (2): finalized by cluster — most certain, higher latency

### Historical Replay

Set `from_slot` to replay data from a past slot. The SDK sets it for you when it reconnects a running stream; after a process restart or a long outage, you pass your own saved checkpoint.

- **Window**: up to about 48 hours back. That is a ceiling, not a guarantee: what a given endpoint can replay varies and moves forward as old data is evicted. Ask the endpoint with `SubscribeReplayInfo` instead of computing a cutoff from the current slot and a fixed slot count.
- **Anything older than the last few minutes is finalized history**: LaserStream serves only the most recent slots from memory with real commitment semantics. Older replay comes from an archive of finalized blocks, even on a `PROCESSED` or `CONFIRMED` subscription, so it does not reproduce forks, dropped slots, or intra-slot account updates.
- **Out of range**: a `from_slot` below what the endpoint holds is rejected with gRPC status `OUT_OF_RANGE` and the message `Requested slot X is older than the oldest available slot Y. Please request a more recent slot.` (error-info reason `SLOT_TOO_OLD`, with the current floor in `earliest_available_slot` metadata). Some clients show only the status description, `Operation was attempted past the valid range`.

#### `SubscribeReplayInfo`

A unary call (despite the name, not a stream) that takes no parameters and returns `first_available`, the oldest slot this endpoint can replay from. The field is optional: absent means the endpoint reports no replay data, while a present `0` is slot zero. It reports only the lower bound, not gaps above it, and it does not change any subscription. In the TypeScript SDK it is `LaserstreamClient.subscribeReplayInfo()`, which returns `{ firstAvailable?: string }` (a decimal string; `fromSlot` in a subscribe request is a number).

#### Resuming from a checkpoint

On every reconnect:

1. Call `SubscribeReplayInfo` on the **same endpoint** you are about to subscribe to.
2. If the checkpoint is at or above `first_available`, subscribe from the checkpoint unchanged, however old it is.
3. If the checkpoint is below `first_available`, query again before believing it. When the endpoint's archive lookup fails, it can answer with only its in-memory floor, a few minutes behind the tip, while older history is still retained. If the floor still holds, report the missing range (checkpoint up to `first_available - 1`) and stop for an explicit choice: backfill the range from another source and then move the checkpoint by hand, or acknowledge that exact range as lost and resume from `first_available`. Never silently move the checkpoint forward.
4. If `first_available` is absent, or the subscribe is rejected as out of range even after the lookup (the floor can move in between), replay coverage is unknown. Surface that case; don't treat it as covered or quietly start from the live tip.

The example treats a floor that is closer to the tip than to the checkpoint as suspect: it reports the range as unconfirmed and refuses to skip it, even when acknowledged. The check is a heuristic with known limits:

- It refuses any checkpoint older than about twice the endpoint's real retention, even after an acknowledgement. That fails safe; the operator backfills the range and resets the checkpoint by hand.
- It cannot spot a small gap just below an in-memory floor (checkpoint 999, floor 1000, tip 1200 passes). That is why a gap is skipped only when an operator acknowledges that specific range, not through a blanket "accept gaps" switch.

Two SDK behaviours shape the example below:

- **Reconnects**: by default the SDK retries a failed subscribe internally and only calls `onError` once its attempts run out. If it has not tracked a slot yet, the retry drops your `fromSlot` and reconnects at the live tip, so an out-of-range checkpoint is skipped without any error. Setting `maxReconnectAttempts: 1` makes the first failure reach `onError`, and the app runs every reconnect through the checks above. (`replay: false` is not a substitute: it clears the initial `fromSlot` too.) A rejected `subscribe()` both calls `onError` and throws, so handle it in one place.
- **Callbacks**: the SDK does not await `onData`. Queue updates so each is handled, and the checkpoint saved, in arrival order; otherwise a later slot's checkpoint can be saved before an earlier update is handled, and a restart skips it.

Checkpoint from slot updates, not only from matching transactions: a quiet filter would otherwise leave the checkpoint behind until it falls below the floor and reports a gap with nothing missed. Save a checkpoint before the very first subscribe too, so a disconnect before the first slot update still resumes instead of starting live again. Resuming from the checkpoint redelivers that slot, so handlers must be idempotent.

Retry transient failures (a lookup or connection that fails during an outage) with backoff, and halt only on a gap decision: an absent floor, a suspect floor, or a gap nobody has acknowledged.

```typescript
import { LaserstreamClient, subscribe, CommitmentLevel, type StreamHandle } from 'helius-laserstream';

const config = {
  apiKey: process.env.HELIUS_API_KEY!,
  endpoint: "https://laserstream-mainnet-ewr.helius-rpc.com", // look up the floor on this same endpoint
  maxReconnectAttempts: 1, // surface the first failure; the app reconnects through chooseFromSlot()
};
const client = new LaserstreamClient(config);

// Replay coverage needs an operator's decision: halt instead of retrying.
class ReplayDecisionNeeded extends Error {}

async function replayFloor(): Promise<number | undefined> {
  const { firstAvailable } = await client.subscribeReplayInfo();
  return firstAvailable === undefined ? undefined : Number(firstAvailable);
}

async function chooseFromSlot(checkpoint: number): Promise<number> {
  let floor = await replayFloor();
  if (floor !== undefined && checkpoint < floor) floor = await replayFloor(); // re-query before believing a gap
  if (floor === undefined) {
    // No replay data reported: coverage is unknown, so don't pretend the checkpoint is replayable.
    throw new ReplayDecisionNeeded(`Replay coverage unknown on ${config.endpoint}; checkpoint ${checkpoint} not resumed`);
  }
  if (checkpoint >= floor) return checkpoint; // still in range: keep it as is

  const tip = Number((await client.getSlot()).slot);
  const range = { endpoint: config.endpoint, fromSlot: checkpoint, toSlot: floor - 1, tip };
  if (tip - floor < floor - checkpoint) {
    // Closer to the tip than to the checkpoint: possibly the in-memory floor alone, so the gap is unconfirmed.
    await reportMissingRange({ ...range, confirmed: false });
    throw new ReplayDecisionNeeded(`Suspect replay floor ${floor} (tip ${tip}); not skipping from ${checkpoint}`);
  }
  await reportMissingRange({ ...range, confirmed: true });

  // Skip only a range an operator acknowledged from the report, e.g. ACCEPTED_GAP="<fromSlot>-<toSlot>".
  const [ackFrom, ackTo] = (process.env.ACCEPTED_GAP ?? "").split("-").map(Number);
  if (ackFrom !== checkpoint || !(floor - 1 <= ackTo)) {
    throw new ReplayDecisionNeeded(`Slots ${checkpoint}-${floor - 1} are not replayable here; backfill them or acknowledge the gap`);
  }
  await recordAcceptedGap(checkpoint, floor - 1); // audited decision to resume from the floor
  return floor;
}

const OUT_OF_RANGE = /older than the oldest available slot|SLOT_TOO_OLD|OUT_OF_RANGE|past the valid range/i;

function scheduleRun(delayMs = 5_000): void {
  setTimeout(() => {
    run().catch((err) => {
      if (err instanceof ReplayDecisionNeeded) return haltForOperator(err); // a gap decision: stop and report
      console.error("Resume failed, retrying:", err); // transient: a lookup or connection failed
      scheduleRun(Math.min(Math.max(delayMs * 2, 5_000), 60_000)); // 5 s, 10 s, ... up to 60 s
    });
  }, delayMs);
}

async function run(): Promise<void> {
  let checkpoint = await loadCheckpoint(); // your durable resume slot (Redis, Postgres, a file)
  if (checkpoint === undefined) {
    // First start: save a checkpoint before subscribing, so an early disconnect resumes instead of starting live.
    checkpoint = Number((await client.getSlot(CommitmentLevel.CONFIRMED)).slot);
    await saveCheckpoint(checkpoint);
  }
  const fromSlot = await chooseFromSlot(checkpoint);

  let queue = Promise.resolve();
  let stopped = false;
  let stream: StreamHandle | undefined;
  const restart = () => {
    if (stopped) return; // runs once per stream, however many paths report the failure
    stopped = true; // stop handling and checkpointing on this stream
    stream?.cancel();
    scheduleRun(); // reconnect through the same checks
  };

  try {
    stream = await subscribe(
      config,
      {
        transactions: {
          "my-indexer": {
            accountInclude: ["YOUR_PROGRAM_ID"],
            accountExclude: [],
            accountRequired: [],
            vote: false,
            failed: false,
          },
        },
        slots: { checkpoint: { filterByCommitment: true } }, // advances the checkpoint even when the filter is quiet
        commitment: CommitmentLevel.CONFIRMED,
        fromSlot,
      },
      (data) => {
        queue = queue.then(async () => {
          if (stopped) return;
          if (data.transaction) await handleTransaction(data.transaction); // idempotent: the resume slot is redelivered
          if (data.slot) await saveCheckpoint(Number(data.slot.slot)); // only after everything before it is handled
        }).catch((err) => {
          console.error("Handler failed:", err); // resume from the last saved checkpoint
          restart();
        });
      },
      (error) => {
        if (OUT_OF_RANGE.test(String(error?.message ?? error))) {
          // The floor moved after the lookup. The next run() re-checks it and reports any gap.
          reportReplayRejected({ endpoint: config.endpoint, fromSlot, error });
        } else {
          console.error("Stream error:", error);
        }
        restart();
      }
    );
  } catch {
    restart(); // the SDK already passed this rejection to onError; restart() acts only once
  }
}

scheduleRun(0);
```

Nothing in this pattern computes a cutoff from the current slot and a fixed slot count: a checkpoint from 30 hours ago resumes unchanged whenever the endpoint's `first_available` is at or below it.

## Implementation Pattern — Using the LaserStream SDK

ALWAYS start by calling the `laserstreamSubscribe` MCP tool with the user's requirements. It will generate validated config and SDK code. The example below shows what the generated code looks like.

The `helius-laserstream` SDK is the recommended way to connect. It handles reconnection, historical replay, and optimized data handling automatically.

```typescript
import { subscribe, CommitmentLevel } from 'helius-laserstream';

const config = {
  apiKey: "your-helius-api-key",
  endpoint: "https://laserstream-mainnet-ewr.helius-rpc.com",
};

// Subscribe to transactions for specific accounts
const request = {
  transactions: {
    "my-app": {
      accountInclude: ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"],
      accountExclude: [],
      accountRequired: [],
      vote: false,
      failed: false,
    },
  },
  commitment: CommitmentLevel.CONFIRMED,
};

await subscribe(
  config,
  request,
  (data) => {
    console.log("Update:", data);
  },
  (error) => {
    console.error("Error:", error);
  }
);
```

SDK repo: `https://github.com/helius-labs/laserstream-sdk`

## Transaction Filtering

Transaction subscriptions support three address filter types:

- **`account_include`**: transactions must involve ANY of these addresses (OR logic, up to 10M pubkeys)
- **`account_exclude`**: exclude transactions involving these addresses
- **`account_required`**: transactions must involve ALL of these addresses (AND logic)

```json
{
  "transactions": {
    "my-txs": {
      "account_include": ["PROGRAM_ID_1", "PROGRAM_ID_2"],
      "account_exclude": ["VOTE_PROGRAM"],
      "account_required": ["MUST_HAVE_THIS_ACCOUNT"],
      "vote": false,
      "failed": false
    }
  },
  "commitment": 1
}
```

## Account Filtering

Account subscriptions support:

- **`account`**: specific pubkeys to monitor
- **`owner`**: monitor all accounts owned by these programs
- **`filters`**: advanced filtering on account data
  - `memcmp`: match bytes at a specific offset
  - `datasize`: exact account data size in bytes
  - `token_account_state`: filter to only token accounts
  - `lamports`: filter by SOL balance (`eq`, `ne`, `lt`, `gt`)

```json
{
  "accounts": {
    "my-label": {
      "account": ["SPECIFIC_PUBKEY"],
      "owner": ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"],
      "filters": {
        "datasize": 165,
        "token_account_state": true
      },
      "nonempty_txn_signature": true
    }
  },
  "commitment": 1
}
```

## Migrating from Yellowstone gRPC

LaserStream is a drop-in replacement. Just change the endpoint and auth token:

```typescript
// Before: Yellowstone gRPC
const connection = new GeyserConnection(
  "your-current-endpoint.com",
  { token: "your-current-token" }
);

// After: LaserStream
const connection = new GeyserConnection(
  "https://laserstream-mainnet-ewr.helius-rpc.com",
  { token: "your-helius-api-key" }
);
```

All existing Yellowstone gRPC code works unchanged.

## Utility Methods

LaserStream also provides standard gRPC utility methods:

| Method | Description |
|---|---|
| `GetBlockHeight` | Current block height |
| `GetLatestBlockhash` | Latest blockhash + last valid block height |
| `GetSlot` | Current slot number |
| `GetVersion` | API and Solana node version info |
| `IsBlockhashValid` | Check if a blockhash is still valid |
| `Ping` | Connection health check |
| `SubscribeReplayInfo` | Oldest slot this endpoint can replay from (`first_available`) |

## LaserStream vs Enhanced WebSockets

| Feature | LaserStream | Enhanced WebSockets |
|---|---|---|
| Protocol | gRPC | WebSocket |
| Latency | Lowest (shred-level) | Low (1.5-2x faster than standard WS) |
| Historical replay | Yes (up to ~48 hours; varies by endpoint) | No |
| Auto-reconnect | Built-in with replay | Manual |
| Plan required | Business+ (mainnet) | Developer+ |
| Max pubkeys | 10M | 50K |
| Best for | Indexers, bots, high-throughput pipelines | Real-time UIs, dashboards, monitoring |
| SDK | `helius-laserstream` | Raw WebSocket |
| Yellowstone compatible | Yes (drop-in) | No |

**Use LaserStream when**: you're building an indexer, high-frequency trading system, or anything that needs the lowest possible latency, historical replay, or processes high data volumes.

**Use Enhanced WebSockets when**: you're building a real-time UI, dashboard, or monitoring tool that needs simpler WebSocket-based integration and doesn't need historical replay.

Use the `getLatencyComparison` MCP tool to show the user detailed tradeoffs.

## Common Patterns

### Monitor a specific program

```json
{
  "transactions": {
    "my-txs": {
      "account_include": ["YOUR_PROGRAM_ID"],
      "vote": false,
      "failed": false
    }
  },
  "commitment": 1
}
```

### Stream all token transfers

```json
{
  "transactions": {
    "my-txs": {
      "account_include": ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"],
      "vote": false,
      "failed": false
    }
  },
  "commitment": 1
}
```

### Track account balance changes

```json
{
  "accounts": {
    "balance-watch": {
      "account": ["WALLET_ADDRESS_1", "WALLET_ADDRESS_2"],
      "nonempty_txn_signature": true
    }
  },
  "commitment": 1
}
```

### Combined subscription with historical replay

```json
{
  "accounts": {
    "my-accounts": {
      "account": ["PUBKEY"],
      "nonempty_txn_signature": true
    }
  },
  "slots": {
    "my-slots": {
      "filter_by_commitment": true
    }
  },
  "commitment": 2,
  "from_slot": "YOUR_CHECKPOINT_SLOT",
  "ping": { "id": 123 }
}
```

Replace `YOUR_CHECKPOINT_SLOT` with a numeric slot that `SubscribeReplayInfo` on the same endpoint confirms is still replayable (see "Resuming from a checkpoint" above).

## Best Practices

- If MCP is available, use the `laserstreamSubscribe` tool to generate subscription configs — it validates parameters and produces correct SDK code
- Choose the closest regional endpoint to minimize latency
- Use the LaserStream SDK (`helius-laserstream`) — it handles reconnection and replay automatically within a running stream; persist your own checkpoint for restarts
- Before subscribing with a saved `from_slot`, check it against `SubscribeReplayInfo` on the same endpoint
- Filter aggressively — only subscribe to accounts/transactions you need to minimize data transfer and credit usage
- Use `CONFIRMED` commitment for most use cases; `FINALIZED` only when absolute certainty is required
- For partial account data, use `accounts_data_slice` to reduce bandwidth (specify offset + length)
- Implement ping messages for connection health monitoring in long-running subscriptions
- Use `transactions_status` instead of `transactions` when you only need status (lighter payload)

## Common Mistakes

- Using LaserStream for simple real-time features that Enhanced WebSockets can handle (unnecessary complexity)
- Not setting `from_slot` after reconnection (misses data during the disconnect gap)
- Computing the replay cutoff as the current slot minus a fixed slot count instead of asking `SubscribeReplayInfo`
- Silently advancing a checkpoint that fell below the replay floor (hides a data gap)
- Expecting replay older than the last few minutes to include forks, dropped slots, or intra-slot account updates (it serves finalized history)
- Subscribing to all transactions without filters (massive data volume and credit burn)
- Forgetting that mainnet requires at least a Business plan
- Using `PROCESSED` commitment for financial decisions (can be rolled back)
- Not choosing the closest regional endpoint (adds unnecessary latency)
