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

Each payment gets a **reference**: a fresh random address that the server appends to the transfer instruction as an extra read-only account. The transfer programs ignore it, but it makes the transaction attributable. The confirm route accepts only a transaction whose transfer carries that payment's reference, so another transfer from the same wallet can't be credited to this order.

```ts
// app/api/payments/create/route.ts
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createSolanaRpc,
  createTransactionMessage,
  generateKeyPairSigner,
  getBase64EncodedWireTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import { getTransferSolInstruction } from "@solana-program/system";
import {
  getSetComputeUnitLimitInstruction,
  getSetComputeUnitPriceInstruction,
} from "@solana-program/compute-budget";

const rpc = createSolanaRpc(`https://mainnet.helius-rpc.com/?api-key=${process.env.HELIUS_API_KEY}`);
const MERCHANT_WALLET = address(process.env.MERCHANT_WALLET!);
const JITO_TIP_ACCOUNT = address("4ACfpUFoaSD9bfPdeu6DBt89gB6ENTeHBXCAi87NhDEE"); // any of TIP_ACCOUNTS above

export async function POST(req: Request) {
  const { orderId, payer } = await req.json();
  const payerAddress = address(payer); // throws on an invalid address
  const payerSigner = createNoopSigner(payerAddress); // Phantom adds the real signature

  // Compute the amount on the server. Never trust an amount sent by the client.
  const order = await db.orders.findUnique({ where: { id: orderId } });
  const lamports = BigInt(Math.round((order.total / await getSolPrice()) * 1e9));

  // Only this payment's transaction will contain this address. It never signs,
  // so nobody needs its private key.
  const reference = (await generateKeyPairSigner()).address;

  // Record exactly what the confirm route must find on-chain.
  // Put unique indexes on payments.reference and payments.txHash: one transaction
  // can carry several references, so only the txHash index stops it paying two orders.
  const payment = await db.payments.create({
    data: {
      orderId,
      payer: payerAddress,
      recipient: MERCHANT_WALLET,
      reference,
      lamports: lamports.toString(),
      status: "pending",
      fulfilledAt: null,
    },
  });

  // The transfer, with the reference appended as an extra read-only account
  const transfer = getTransferSolInstruction({
    source: payerSigner,
    destination: MERCHANT_WALLET,
    amount: lamports,
  });
  const transferWithReference = {
    ...transfer,
    accounts: [...transfer.accounts, { address: reference, role: AccountRole.READONLY }],
  };

  const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  const priorityFee = await getPriorityFee(payerAddress); // getPriorityFeeEstimate, see references/helius-priority-fees.md

  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(payerAddress, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions([
      getSetComputeUnitLimitInstruction({ units: 50_000 }),
      getSetComputeUnitPriceInstruction({ microLamports: priorityFee }),
      transferWithReference,
      // Jito tip, required by Sender
      getTransferSolInstruction({ source: payerSigner, destination: JITO_TIP_ACCOUNT, amount: 200_000n }),
    ], m),
  );

  return Response.json({
    paymentId: payment.id,
    transaction: getBase64EncodedWireTransaction(compileTransaction(message)),
  });
}
```

The confirm route records the payment as paid before it fulfills the order, and only while the payment is still pending:

```ts
// app/api/payments/confirm/route.ts
import { fulfillPayment } from "@/lib/payments/fulfill";

const HELIUS_API_KEY = process.env.HELIUS_API_KEY!;
const SYSTEM_PROGRAM = "11111111111111111111111111111111";

export async function POST(req: Request) {
  const { paymentId, txHash } = await req.json();

  const payment = await db.payments.findUnique({ where: { id: paymentId } });
  if (!payment) return Response.json({ status: "rejected" }, { status: 404 });

  if (payment.status === "pending") {
    // One transaction pays one order: refuse a transaction already recorded for another payment
    const usedElsewhere = await db.payments.findFirst({ where: { txHash, NOT: { id: paymentId } } });
    if (usedElsewhere) return Response.json({ status: "rejected" });

    const verdict = await verifyOnChain(payment, txHash);
    if (verdict !== "paid") return Response.json({ status: verdict });

    let count: number;
    try {
      ({ count } = await db.payments.updateMany({
        where: { id: paymentId, status: "pending" },
        data: { status: "paid", txHash },
      }));
    } catch (err) {
      // The unique index on payments.txHash: a concurrent request recorded this
      // transaction for another payment between the check above and this update.
      if (isUniqueViolation(err)) return Response.json({ status: "rejected" });
      throw err;
    }
    if (count === 0) {
      // Another request recorded the payment first. Go on only if it recorded this transaction.
      const current = await db.payments.findUnique({ where: { id: paymentId } });
      if (current?.status !== "paid" || current.txHash !== txHash) {
        return Response.json({ status: "rejected" });
      }
    }
  } else if (payment.txHash !== txHash) {
    return Response.json({ status: "rejected" });
  }

  // Paid on-chain: fulfill, or retry a fulfillment that failed before
  const fulfilled = await fulfillPayment(paymentId);
  return Response.json({ status: fulfilled ? "paid" : "pending" });
}

// Prisma reports a unique-index conflict as P2002; Postgres drivers as 23505
function isUniqueViolation(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === "P2002" || code === "23505";
}

async function verifyOnChain(payment: Payment, txHash: string): Promise<"paid" | "pending" | "rejected"> {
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
  if (!res.ok) return "pending"; // Helius error: let the client retry
  const [result] = await res.json();

  // "transaction_not_found": not landed, or not at this commitment yet
  if (result?.parserStatus !== "OK") return "pending";
  const tx = result.parsed;
  if (tx.transactionStatus !== "OK") return "rejected";

  // Look for the transfer this server built: System Program transfer, payer to
  // merchant, at least the amount, carrying this payment's reference.
  // rawAccounts lists every account of the instruction in order, extras included.
  const paid = tx.instructions.some((ix: any) =>
    ix.programId === SYSTEM_PROGRAM &&
    ix.instructionName === "transfer" &&
    ix.rawAccounts[0] === payment.payer &&
    ix.rawAccounts[1] === payment.recipient &&
    ix.rawAccounts.slice(2).includes(payment.reference) &&
    BigInt(ix.decoded?.args.lamports ?? 0) >= BigInt(payment.lamports));
  return paid ? "paid" : "rejected";
}
```

Fulfillment is retried until it succeeds. A payment that is `paid` with no `fulfilledAt` is one whose fulfillment hasn't finished, so the next confirm request retries it, and so does a scheduled job when the client has stopped polling:

```ts
// lib/payments/fulfill.ts
// fulfillOrder must be idempotent, keyed on the payment id: two requests can
// both reach it, and it runs again if saving fulfilledAt fails.
export async function fulfillPayment(paymentId: string): Promise<boolean> {
  const payment = await db.payments.findUnique({ where: { id: paymentId } });
  if (!payment || payment.status !== "paid") return false;
  if (payment.fulfilledAt) return true;

  try {
    await fulfillOrder(payment.orderId, { idempotencyKey: payment.id });
  } catch (err) {
    console.error(`Fulfillment failed for payment ${paymentId}; it will be retried`, err);
    return false;
  }
  await db.payments.updateMany({
    where: { id: paymentId, fulfilledAt: null },
    data: { fulfilledAt: new Date() },
  });
  return true;
}

// Run on a schedule, e.g. every minute
export async function retryUnfulfilledPayments() {
  const unfulfilled = await db.payments.findMany({ where: { status: "paid", fulfilledAt: null } });
  for (const { id } of unfulfilled) await fulfillPayment(id);
}
```

The server can call `helius.parsedEvents.parseTransactions({ transactions: [txHash] })` from `helius-sdk` instead of `fetch`. The response is the same.

The reference also lets the server find a payment's transaction without the client: `getSignaturesForAddress(reference)` returns it even if the tab closed before the client reported `txHash`. A scheduled job can run that for pending payments and then verify the signature as above.

For a USDC payment, build the transfer with `getTransferCheckedInstruction` from `@solana-program/token` and append the reference in the same way. Store the expected amount in base units (USDC has 6 decimals) and the merchant's USDC token account. The accounts of a `transfer_checked` instruction are the source token account, the mint, the destination token account, and the owner, followed by the reference:

```ts
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const paid = tx.instructions.some((ix: any) =>
  ix.programId === TOKEN_PROGRAM &&
  ix.instructionName === "transfer_checked" &&
  ix.rawAccounts[1] === USDC_MINT &&
  ix.rawAccounts[2] === payment.recipientTokenAccount &&
  ix.rawAccounts[3] === payment.payer &&
  ix.rawAccounts.slice(4).includes(payment.reference) &&
  BigInt(ix.decoded?.args.amount ?? 0) >= BigInt(payment.usdcBaseUnits));
```

Parsed Events is mainnet only. On devnet, parse with the older `POST https://api-devnet.helius.xyz/v0/transactions`, whose response has a different, flat shape (`transactionError`, top-level `nativeTransfers`), and adapt the checks. The reference is also among the transaction's account keys in a standard RPC `getTransaction` response.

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
2. **Bind each payment to its transaction** — give every payment a unique reference account, append it to the transfer instruction, and accept only a transaction whose transfer carries it. Store the transaction signature under a unique index so one transaction pays one order, and mark the payment paid with a conditional update before fulfilling.
3. **Make fulfillment retryable** — keep "paid" and "fulfilled" as separate states, make fulfillment idempotent, and retry paid-but-unfulfilled payments from a scheduled job.
4. **Handle price volatility** — lock prices or use stablecoins (USDC) for predictable amounts.
5. **Set expiration** — payment requests should expire (blockhash expiry is ~60 seconds; create fresh transactions for each attempt).
6. **Wait for confirmations** — use `confirmed` commitment level before fulfilling orders.
7. **Link to explorer** — show users `https://orbmarkets.io/tx/{signature}` for transparency.

## Common Mistakes

- **Using `signAndSendTransaction` when `signTransaction` + Sender is available** — for extension wallets, use `signTransaction` + Helius Sender for better landing rates. Note: embedded wallets (`"google"`, `"apple"`) only support `signAndSendTransaction`. See `references/transactions.md`.
- **Not verifying on the server** — the client can lie about transaction success. Always verify on-chain using the Helius Parsed Events API.
- **Checking only that the transaction succeeded** — any successful signature passes that check, including a 0.000001 SOL transfer or a payment already used for another order. Check the payer, recipient, amount, and the payment's reference.
- **Matching a payment on payer, recipient, and amount alone** — the payer is whatever the client sent, so any matching transfer, such as an earlier one from the same wallet, can be credited to the wrong order. The unique reference ties a transaction to its payment.
- **Relying on the reference alone** — one transfer can carry several references, so a single transaction could satisfy several orders. Keep a unique index on the stored transaction signature, and treat a conflict on it as a rejection.
- **Fulfilling in the same step that marks the payment paid, with no retry** — if fulfillment throws after the payment is marked paid, every retry sees "paid" and the order is never fulfilled. Keep fulfillment as its own state, retry it, and check the result of the conditional update instead of assuming it applied.
- **Treating "not found" as failed** — right after Sender returns, Parsed Events can answer `parserStatus: "ERROR"` with `transaction_not_found` until the transaction lands. Answer "pending" and retry; don't fail the order.
- **Using the old `/v0/transactions` endpoint on mainnet** — Enhanced Transactions costs 100 credits per call against 10 and returns a different, flat shape. Use it only on devnet.
- **Exposing Helius API key in payment flow** — build payment transactions on the server, verify on the server. Only signing happens client-side.
- **Not handling blockhash expiry** — if the user takes too long to sign, the transaction will fail. Build a fresh transaction on each attempt.
- **Trusting client-reported amounts** — always compute the expected payment amount on the server and verify it matches the on-chain transaction.
