# Crypto Payments

Accept cryptocurrency payments using Phantom Connect for signing and Helius infrastructure for submission and verification.

## Architecture

```
1. User connects wallet (Phantom Connect SDK)
2. Backend creates payment transaction (Helius RPC, API key server-side)
3. Frontend receives serialized transaction
4. Phantom signs (signTransaction)
5. Submit to Helius Sender
6. Backend verifies on-chain (Helius Parsed Events API): succeeded, right payer, recipient, and amount, signature not already used
7. Fulfill order
```

## Simple SOL Payment

```tsx
import { useSolana, useAccounts } from "@phantom/react-sdk";
import {
  pipe,
  createTransactionMessage,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  appendTransactionMessageInstruction,
  compileTransaction,
  address,
  lamports,
} from "@solana/kit";
import { getTransferSolInstruction } from "@solana-program/system";
import {
  getSetComputeUnitLimitInstruction,
  getSetComputeUnitPriceInstruction,
} from "@solana-program/compute-budget";
import { useState } from "react";

const TIP_ACCOUNTS = [
  "4ACfpUFoaSD9bfPdeu6DBt89gB6ENTeHBXCAi87NhDEE",
  "D2L6yPZ2FmmmTKPgzaMKdhu6EWZcTpLy1Vhx8uvZe7NZ",
  "9bnz4RShgq1hAnLnZbP8kbgBg1kEmcJBYQq3gQbmnSta",
  "5VY91ws6B2hMmBFRsXkoAAdsPHBJwRfBht4DXox3xkwn",
  "2nyhqdwKcJZR2vcqCyrYsaPVdAnFoJjiksCXJ7hfEYgD",
  "2q5pghRs6arqVjRvT5gfgWfWcHWmw1ZuCzphgd5KfWGJ",
  "wyvPkWjVZz1M8fHQnMMCDTQDbkManefNNhweYk5WkcF",
  "3KCKozbAaF75qEU33jtzozcJ29yJuaLJTy2jFdzUY8bT",
  "4vieeGHPYPG2MmyPRcYjdiDmmhN3ww7hsFNap8pVN3Ey",
  "4TQLFNWK8AovT1gFvda5jfw2oJeRMKEmw7aH6MGBJ3or",
];

function PayButton({ recipient, amountSol }: { recipient: string; amountSol: number }) {
  const { solana } = useSolana();
  const { isConnected } = useAccounts();
  const [status, setStatus] = useState<"idle" | "paying" | "success" | "error">("idle");

  async function handlePay() {
    setStatus("paying");
    try {
      const wallet = await solana.getPublicKey();
      const payer = address(wallet);

      // Get blockhash + priority fee via backend proxy
      // See references/frontend-security.md for proxy setup
      const bhRes = await fetch("/api/rpc", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0", id: "1",
          method: "getLatestBlockhash",
          params: [{ commitment: "confirmed" }],
        }),
      });
      const { result: bhResult } = await bhRes.json();

      const feeRes = await fetch("/api/rpc", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0", id: "1",
          method: "getPriorityFeeEstimate",
          params: [{ accountKeys: [wallet], options: { priorityLevel: "High" } }],
        }),
      });
      const { result: feeResult } = await feeRes.json();
      const priorityFee = Math.ceil((feeResult?.priorityFeeEstimate || 200_000) * 1.2);

      const tipAccount = TIP_ACCOUNTS[Math.floor(Math.random() * TIP_ACCOUNTS.length)];

      const txMessage = pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayer(payer, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(bhResult.value, m),
        (m) => appendTransactionMessageInstruction(getSetComputeUnitLimitInstruction({ units: 50_000 }), m),
        (m) => appendTransactionMessageInstruction(getSetComputeUnitPriceInstruction({ microLamports: priorityFee }), m),
        (m) => appendTransactionMessageInstruction(getTransferSolInstruction({
          source: payer,
          destination: address(recipient),
          amount: lamports(BigInt(Math.floor(amountSol * 1_000_000_000))),
        }), m),
        (m) => appendTransactionMessageInstruction(getTransferSolInstruction({
          source: payer,
          destination: address(tipAccount),
          amount: lamports(200_000n), // Jito tip
        }), m),
      );

      const tx = compileTransaction(txMessage);

      // Sign with Phantom, submit to Helius Sender
      const signedTx = await solana.signTransaction(tx);
      const base64Tx = btoa(String.fromCharCode(...new Uint8Array(signedTx)));

      const senderRes = await fetch("https://sender.helius-rpc.com/fast", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "sendTransaction",
          params: [base64Tx, { encoding: "base64", skipPreflight: true, maxRetries: 0 }],
        }),
      });
      const senderResult = await senderRes.json();
      if (senderResult.error) throw new Error(senderResult.error.message);

      setStatus("success");
    } catch {
      setStatus("error");
    }
  }

  return (
    <button onClick={handlePay} disabled={!isConnected || status === "paying"}>
      {status === "paying" ? "Processing..." : `Pay ${amountSol} SOL`}
    </button>
  );
}
```

## SPL Token Payment (USDC)

```tsx
import {
  pipe,
  createTransactionMessage,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  appendTransactionMessageInstruction,
  compileTransaction,
  address,
} from "@solana/kit";
import { getTransferInstruction } from "@solana-program/token";
import {
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstruction,
} from "@solana-program/associated-token";

const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

async function payWithUSDC(solana: any, recipient: string, amount: number) {
  const wallet = await solana.getPublicKey();
  const payer = address(wallet);
  const mintAddress = address(USDC_MINT);
  const recipientAddress = address(recipient);

  const [fromAta] = await findAssociatedTokenPda({ mint: mintAddress, owner: payer });
  const [toAta] = await findAssociatedTokenPda({ mint: mintAddress, owner: recipientAddress });

  // Get blockhash via proxy
  const bhRes = await fetch("/api/rpc", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0", id: "1",
      method: "getLatestBlockhash",
      params: [{ commitment: "confirmed" }],
    }),
  });
  const { result: bhResult } = await bhRes.json();

  const txMessage = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(payer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(bhResult.value, m),
    // Ensure recipient ATA exists — creates if missing, skips if it exists
    (m) => appendTransactionMessageInstruction(getCreateAssociatedTokenIdempotentInstruction({
      payer,
      owner: recipientAddress,
      mint: mintAddress,
      ata: toAta,
    }), m),
    // Transfer (USDC has 6 decimals)
    (m) => appendTransactionMessageInstruction(getTransferInstruction({
      source: fromAta,
      destination: toAta,
      authority: payer,
      amount: BigInt(Math.floor(amount * 1e6)),
    }), m),
  );

  // Sign with Phantom, submit to Sender
  const tx = compileTransaction(txMessage);
  const signedTx = await solana.signTransaction(tx);
  const base64Tx = btoa(String.fromCharCode(...new Uint8Array(signedTx)));

  const response = await fetch("https://sender.helius-rpc.com/fast", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "1",
      method: "sendTransaction",
      params: [base64Tx, { encoding: "base64", skipPreflight: true, maxRetries: 0 }],
    }),
  });

  const result = await response.json();
  if (result.error) throw new Error(result.error.message);
  return result.result;
}
```

## Checkout with Backend Verification

### Client

```tsx
type PaymentStatus = "paid" | "pending" | "rejected";

async function checkout(orderId: string, solana: any): Promise<PaymentStatus> {
  // 1. Create payment on backend (it computes the amount and builds the transaction)
  const payer = await solana.getPublicKey();
  const { paymentId, transaction } = await fetch("/api/payments/create", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orderId, payer }),
  }).then(r => r.json());

  // 2. Decode, sign with Phantom, submit to Sender
  const txBytes = Uint8Array.from(atob(transaction), (c) => c.charCodeAt(0));
  const signedTx = await solana.signTransaction(txBytes);

  const base64Tx = btoa(String.fromCharCode(...new Uint8Array(signedTx)));
  const senderRes = await fetch("https://sender.helius-rpc.com/fast", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "1",
      method: "sendTransaction",
      params: [base64Tx, { encoding: "base64", skipPreflight: true, maxRetries: 0 }],
    }),
  });
  const senderResult = await senderRes.json();
  if (senderResult.error) throw new Error(senderResult.error.message);
  const txHash = senderResult.result;

  // 3. Confirm with backend, which verifies on-chain via Helius Parsed Events.
  //    It answers "pending" until the transaction has landed, so poll briefly.
  for (let attempt = 0; attempt < 10; attempt++) {
    const { status } = await fetch("/api/payments/confirm", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ paymentId, txHash }),
    }).then(r => r.json());
    if (status !== "pending") return status;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  return "pending"; // still landing: show "confirming" and check again later, don't report failure
}
```

### Server

```ts
// app/api/payments/create/route.ts
const MERCHANT_WALLET = process.env.MERCHANT_WALLET!;

export async function POST(req: Request) {
  const { orderId, payer } = await req.json();

  // Compute the amount on the server. Never trust an amount sent by the client.
  const order = await db.orders.findUnique({ where: { id: orderId } });
  const lamports = BigInt(Math.round((order.total / await getSolPrice()) * 1e9));

  // Record exactly what the confirm route must find on-chain
  const payment = await db.payments.create({
    data: {
      orderId,
      payer,
      recipient: MERCHANT_WALLET,
      lamports: lamports.toString(),
      status: "pending",
    },
  });

  // Build a transaction that transfers `lamports` from `payer` to MERCHANT_WALLET,
  // using Helius RPC (API key server-side)
  // ... build and serialize transaction ...

  return Response.json({ paymentId: payment.id, transaction: "..." });
}
```

```ts
// app/api/payments/confirm/route.ts
const HELIUS_API_KEY = process.env.HELIUS_API_KEY!;

export async function POST(req: Request) {
  const { paymentId, txHash } = await req.json();

  const payment = await db.payments.findUnique({ where: { id: paymentId } });
  if (!payment) return Response.json({ status: "rejected" }, { status: 404 });
  if (payment.status === "paid") {
    return Response.json({ status: payment.txHash === txHash ? "paid" : "rejected" });
  }

  // One transaction pays for one order. Also put a unique index on payments.txHash.
  const reused = await db.payments.findFirst({ where: { txHash } });
  if (reused) return Response.json({ status: "rejected" });

  // Parse the transaction with Helius Parsed Events (mainnet).
  // See references/helius-enhanced-transactions.md
  const res = await fetch(
    `https://mainnet.helius-rpc.com/v1/parsed-events/transactions?api-key=${HELIUS_API_KEY}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // "confirmed" is the default; use "finalized" for high-value orders
      body: JSON.stringify({ transactions: [txHash], commitment: "confirmed" }),
    },
  );
  if (!res.ok) return Response.json({ status: "pending" }); // Helius error: let the client retry
  const [result] = await res.json();

  // "transaction_not_found": not landed, or not at this commitment yet
  if (result?.parserStatus !== "OK") return Response.json({ status: "pending" });

  const tx = result.parsed;
  if (tx.transactionStatus !== "OK") return Response.json({ status: "rejected" });

  // The transaction must be newer than the payment request (60s of clock slack)
  const createdAt = Math.floor(payment.createdAt.getTime() / 1000);
  if (tx.blockTime === null || tx.blockTime < createdAt - 60) {
    return Response.json({ status: "rejected" });
  }

  // Sum the lamports this payer sent to the merchant in this transaction
  const received = tx.nativeTransfers
    .filter((t) => t.fromUserAccount === payment.payer && t.toUserAccount === payment.recipient)
    .reduce((sum, t) => sum + BigInt(t.amount), 0n);
  if (received < BigInt(payment.lamports)) return Response.json({ status: "rejected" });

  // Mark paid only if still pending, so two concurrent confirms can't both fulfill
  const { count } = await db.payments.updateMany({
    where: { id: paymentId, status: "pending" },
    data: { status: "paid", txHash },
  });
  if (count === 1) await fulfillOrder(payment.orderId);

  return Response.json({ status: "paid" });
}
```

The server can call `helius.parsedEvents.parseTransactions({ transactions: [txHash] })` from `helius-sdk` instead of `fetch`. The response is the same.

For a USDC payment, store the expected amount in base units (USDC has 6 decimals) and check `tokenTransfers`, where `fromUserAccount` and `toUserAccount` are the wallet owners, not the token accounts:

```ts
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const received = tx.tokenTransfers
  .filter((t) =>
    t.mint === USDC_MINT &&
    t.fromUserAccount === payment.payer &&
    t.toUserAccount === payment.recipient)
  .reduce((sum, t) => sum + BigInt(t.rawTokenAmount), 0n);
if (received < BigInt(payment.usdcBaseUnits)) return Response.json({ status: "rejected" });
```

Parsed Events is mainnet only. On devnet, parse with the older `POST https://api-devnet.helius.xyz/v0/transactions`, whose response is a flat array (`transactionError`, top-level `nativeTransfers`, and a decimal `tokenAmount`).

## Price Display with Live Rates

```tsx
import { useState, useEffect } from "react";

function PriceDisplay({ usdAmount }: { usdAmount: number }) {
  const [solPrice, setSolPrice] = useState(0);

  useEffect(() => {
    async function fetchPrice() {
      const res = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd");
      const data = await res.json();
      setSolPrice(data.solana.usd);
    }
    fetchPrice();
    const interval = setInterval(fetchPrice, 60000);
    return () => clearInterval(interval);
  }, []);

  const solAmount = solPrice ? (usdAmount / solPrice).toFixed(4) : "...";

  return (
    <div>
      <p>${usdAmount} USD</p>
      <p>{solAmount} SOL</p>
    </div>
  );
}
```

## Best Practices

1. **Always verify on-chain** — don't trust client-side confirmation alone. Parse the signature with the Helius Parsed Events API on the server and check the transaction status, payer, recipient, and amount.
2. **Use unique payment IDs and redeem each signature once** — track each payment, store the signature that paid it under a unique index, and mark it paid with a conditional update to prevent double-fulfillment.
3. **Handle price volatility** — lock prices or use stablecoins (USDC) for predictable amounts.
4. **Set expiration** — payment requests should expire (blockhash expiry is ~60 seconds; create fresh transactions for each attempt).
5. **Wait for confirmations** — use `confirmed` commitment level before fulfilling orders.
6. **Link to explorer** — show users `https://orbmarkets.io/tx/{signature}` for transparency.

## Common Mistakes

- **Using `signAndSendTransaction` when `signTransaction` + Sender is available** — for extension wallets, use `signTransaction` + Helius Sender for better landing rates. Note: embedded wallets (`"google"`, `"apple"`) only support `signAndSendTransaction`. See `references/transactions.md`.
- **Not verifying on the server** — the client can lie about transaction success. Always verify on-chain using the Helius Parsed Events API.
- **Checking only that the transaction succeeded** — any successful signature passes that check, including a 0.000001 SOL transfer or a payment already used for another order. Match the payer, recipient, and amount, and refuse a signature that is already recorded.
- **Treating "not found" as failed** — right after Sender returns, Parsed Events can answer `parserStatus: "ERROR"` with `transaction_not_found` until the transaction lands. Answer "pending" and retry; don't fail the order.
- **Using the old `/v0/transactions` endpoint on mainnet** — Enhanced Transactions costs 100 credits per call against 10 and returns a different, flat shape. Use it only on devnet.
- **Exposing Helius API key in payment flow** — build payment transactions on the server, verify on the server. Only signing happens client-side.
- **Not handling blockhash expiry** — if the user takes too long to sign, the transaction will fail. Build a fresh transaction on each attempt.
- **Trusting client-reported amounts** — always compute the expected payment amount on the server and verify it matches the on-chain transaction.
