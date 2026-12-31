import { describe, expect, it, vi } from "vitest";

// Hoisted so the vi.mock factory (which runs before module init) can reference
// the mock fns. WALLET/MINT are valid base58 pubkeys so the real
// validateAddress() passes.
const h = vi.hoisted(() => ({
  WALLET: "86xCnPeV69n6t3DnyGvkKobf9FdN2H9oiVDdaMpo2MMY",
  USDC: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  SOL: "So11111111111111111111111111111111111111111",
  mockRestRequest: vi.fn(),
}));
const { WALLET, USDC, SOL } = h;

vi.mock("../lib/helius.js", () => ({
  resolveApiKey: vi.fn().mockResolvedValue("test-key"),
  restRequest: (...args: unknown[]) => h.mockRestRequest(...args),
}));

vi.mock("ora", () => {
  const make = () => {
    const s: any = { start: () => s, stop: () => s, succeed: () => s, fail: () => s };
    return s;
  };
  return { default: make };
});

import {
  walletBalanceAtCommand,
  walletBalancesCommand,
  walletHistoryCommand,
  walletTransfersCommand,
} from "./wallet.js";

interface CapturedJson {
  ok: boolean;
  error_code?: string;
  data?: any;
}

function captureStdout(fn: () => Promise<void>) {
  const chunks: string[] = [];
  let exitCode: number | null = null;
  const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    chunks.push(args.map((a) => (typeof a === "string" ? a : String(a))).join(" ") + "\n");
  });
  const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code: any) => {
    if (exitCode === null) exitCode = typeof code === "number" ? code : 0;
    throw new Error("__test_exit__");
  }) as never);

  return fn()
    .catch((e) => {
      if (e instanceof Error && e.message === "__test_exit__") return;
      throw e;
    })
    .finally(() => {
      logSpy.mockRestore();
      errSpy.mockRestore();
      exitSpy.mockRestore();
    })
    .then(() => {
      let json: CapturedJson | null = null;
      for (const c of chunks) {
        try {
          const parsed = JSON.parse(c.trim());
          if (parsed && typeof parsed === "object" && "ok" in parsed) { json = parsed; break; }
        } catch { /* not JSON */ }
      }
      return { json, raw: chunks.join(""), exitCode };
    });
}

describe("wallet balance-at command", () => {
  it("queries balance-at with the slot selector and returns the balance as JSON", async () => {
    h.mockRestRequest.mockReset().mockResolvedValue({
      wallet: WALLET, mint: USDC, isNative: false,
      balance: "284961463.392936", balanceRaw: "284961463392936", decimals: 6,
      requested: { time: null, slot: 313000000, datetime: null },
      asOf: { slot: 313000000, blockTime: 1736536794, signature: "5Cyy7Mh" },
    });

    const { json, exitCode } = await captureStdout(() =>
      walletBalanceAtCommand(WALLET, { mint: USDC, slot: "313000000", json: true }));

    expect(exitCode).toBeNull();
    expect(json?.ok).toBe(true);
    expect(json?.data.balance).toBe("284961463.392936");
    expect(h.mockRestRequest).toHaveBeenCalledWith(
      `/v1/wallet/${WALLET}/balance-at?mint=${USDC}&slot=313000000`,
      "test-key",
    );
  });

  it("rejects when no time/datetime/slot selector is provided", async () => {
    h.mockRestRequest.mockReset();
    const { json, exitCode } = await captureStdout(() =>
      walletBalanceAtCommand(WALLET, { mint: SOL, json: true }));

    expect(exitCode).toBe(53); // INVALID_INPUT
    expect(json?.ok).toBe(false);
    expect(json?.error_code).toBe("INVALID_INPUT");
    expect(h.mockRestRequest).not.toHaveBeenCalled();
  });

  it("rejects when more than one selector is provided", async () => {
    h.mockRestRequest.mockReset();
    const { exitCode } = await captureStdout(() =>
      walletBalanceAtCommand(WALLET, { mint: SOL, time: "1", slot: "2", json: true }));

    expect(exitCode).toBe(53);
    expect(h.mockRestRequest).not.toHaveBeenCalled();
  });

  it("rejects a non-numeric --slot before calling the API", async () => {
    h.mockRestRequest.mockReset();
    const { json, exitCode } = await captureStdout(() =>
      walletBalanceAtCommand(WALLET, { mint: USDC, slot: "not-a-slot", json: true }));

    expect(exitCode).toBe(53);
    expect(json?.error_code).toBe("INVALID_INPUT");
    expect(h.mockRestRequest).not.toHaveBeenCalled();
  });

  it("echoes the resolved epoch for a datetime query (terminal output)", async () => {
    h.mockRestRequest.mockReset().mockResolvedValue({
      wallet: WALLET, mint: SOL, isNative: true,
      balance: "1.5", balanceRaw: "1500000000", decimals: 9,
      requested: { time: 1736536800, slot: null, datetime: "2025-01-10 19:20:00" },
      asOf: { slot: 313000000, blockTime: 1736536794, signature: "5Cyy7Mh" },
    });

    const { raw, exitCode } = await captureStdout(() =>
      walletBalanceAtCommand(WALLET, { mint: SOL, datetime: "2025-01-10 19:20:00" }));

    expect(exitCode).toBeNull();
    expect(raw).toContain("Resolved:");
    expect(raw).toContain("1736536800");
    expect(h.mockRestRequest).toHaveBeenCalledWith(
      `/v1/wallet/${WALLET}/balance-at?mint=${SOL}&datetime=2025-01-10+19%3A20%3A00`,
      "test-key",
    );
  });

  it("requires --mint", async () => {
    h.mockRestRequest.mockReset();
    const { json, exitCode } = await captureStdout(() =>
      walletBalanceAtCommand(WALLET, { slot: "1", json: true }));

    expect(exitCode).toBe(53);
    expect(json?.error_code).toBe("INVALID_INPUT");
    expect(h.mockRestRequest).not.toHaveBeenCalled();
  });
});

describe("wallet history command", () => {
  it("renders timestamp, status, fee, and balanceChanges from HistoryTransaction", async () => {
    h.mockRestRequest.mockReset().mockResolvedValue({
      data: [
        {
          signature: "5UfDuX7hXbDjdMRbQMCbNvPZQEr4mEAMq3fNM7oKnUFqpEygPoAEsm2MFVwfCaG1CjprB2og8LmNVBLMrACG7L4",
          timestamp: 1736536794,
          slot: 313000000,
          fee: 0.000005,
          feePayer: WALLET,
          error: null,
          balanceChanges: [
            { mint: "SOL", amount: -0.5, decimals: 9 },
            { mint: USDC, amount: 100.25, decimals: 6 },
          ],
        },
      ],
      pagination: { hasMore: true, nextCursor: "cursor-1" },
    });

    const { raw, exitCode } = await captureStdout(() =>
      walletHistoryCommand(WALLET, { limit: "10" }));

    expect(exitCode).toBeNull();
    expect(raw).not.toContain("Unknown");
    expect(raw).toContain("5UfD...G7L4");
    expect(raw).toContain("2025-01-10 19:19:54 UTC");
    expect(raw).toContain("Success");
    expect(raw).toContain("Fee: 0.000005 SOL");
    expect(raw).toContain("-0.5 SOL");
    expect(raw).toContain("+100.25 EPjF...Dt1v");
    expect(raw).toContain("Next cursor: cursor-1");
  });

  it("renders failed transactions and missing timestamps without crashing", async () => {
    h.mockRestRequest.mockReset().mockResolvedValue({
      data: [
        {
          signature: "4xAbCdEfGhIjKlMnOpQrStUvWxYz1234567890abcdefghij",
          timestamp: null,
          slot: 313000001,
          fee: 0.00001,
          feePayer: WALLET,
          error: "InstructionError",
          balanceChanges: [],
        },
      ],
      pagination: { hasMore: false, nextCursor: null },
    });

    const { raw, exitCode } = await captureStdout(() =>
      walletHistoryCommand(WALLET, {}));

    expect(exitCode).toBeNull();
    expect(raw).toContain("N/A");
    expect(raw).toContain("Failed");
    expect(raw).toContain("Error: InstructionError");
  });

  it("handles empty history responses", async () => {
    h.mockRestRequest.mockReset().mockResolvedValue({
      data: [],
      pagination: { hasMore: false, nextCursor: null },
    });

    const { raw, exitCode } = await captureStdout(() =>
      walletHistoryCommand(WALLET, {}));

    expect(exitCode).toBeNull();
    expect(raw).toContain("No transactions found.");
  });
});

describe("wallet balances command", () => {
  const WSOL = "So11111111111111111111111111111111111111112";

  it("displays native SOL (So111...1112, symbol SOL) in the SOL header without hiding WSOL", async () => {
    h.mockRestRequest.mockReset().mockResolvedValue({
      balances: [
        { mint: WSOL, symbol: "SOL", name: "Solana", balance: 12.5, decimals: 9, usdValue: 2250 },
        { mint: WSOL, symbol: "WSOL", name: "Wrapped SOL", balance: 1.25, decimals: 9, usdValue: 225 },
        { mint: USDC, symbol: "USDC", name: "USD Coin", balance: 500, decimals: 6, usdValue: 500 },
      ],
      totalUsdValue: 2975,
      pagination: { page: 1, limit: 100, hasMore: false },
    });

    const { raw, exitCode } = await captureStdout(() =>
      walletBalancesCommand(WALLET, {}));

    expect(exitCode).toBeNull();
    expect(raw).toContain("SOL:");
    expect(raw).toContain("12.5 SOL");
    expect(raw).toContain("$2250.00 USD");
    expect(raw).toContain("WSOL");
    expect(raw).toContain("1.25");
    expect(raw).toContain("USDC");
    // Native SOL should not appear again in the Tokens table
    const tokensSection = raw.split("Tokens:")[1] ?? "";
    expect(tokensSection).not.toMatch(/\bSOL\b/);
    expect(tokensSection).toContain("WSOL");
  });

  it("displays NFTs when --show-nfts is set and result.nfts is returned", async () => {
    h.mockRestRequest.mockReset().mockResolvedValue({
      balances: [],
      nfts: [
        {
          mint: "NFTMint111111111111111111111111111111111111",
          name: "Mad Lads #1234",
          imageUri: null,
          collectionName: "Mad Lads",
          collectionAddress: "J1S9H3QjnRtBbbuD4HjPV6RpRhwuk4zKbxsnCHuTgh9w",
          compressed: false,
        },
        {
          mint: "NFTMint222222222222222222222222222222222222",
          name: null,
          imageUri: null,
          collectionName: null,
          collectionAddress: null,
          compressed: true,
        },
      ],
      totalUsdValue: 0,
      pagination: { page: 1, limit: 100, hasMore: false },
    });

    const { raw, exitCode } = await captureStdout(() =>
      walletBalancesCommand(WALLET, { showNfts: true }));

    expect(exitCode).toBeNull();
    expect(h.mockRestRequest).toHaveBeenCalledWith(
      `/v1/wallet/${WALLET}/balances?showNfts=true`,
      "test-key",
    );
    expect(raw).toContain("NFTs (2):");
    expect(raw).toContain("Mad Lads #1234");
    expect(raw).toContain("Mad Lads");
    expect(raw).toContain("NFTM...2222");
  });

  it("keeps working with the native pseudo-mint and empty balances", async () => {
    h.mockRestRequest.mockReset().mockResolvedValue({
      balances: [
        { mint: SOL, symbol: "SOL", balance: 2, decimals: 9, usdValue: null },
      ],
      totalUsdValue: 0,
      pagination: { page: 1, limit: 100, hasMore: false },
    });

    const { raw, exitCode } = await captureStdout(() =>
      walletBalancesCommand(WALLET, {}));

    expect(exitCode).toBeNull();
    expect(raw).toContain("2 SOL");
    expect(raw).not.toContain("Tokens:");
  });
});

describe("wallet transfers command", () => {
  it("falls back to truncated mint when symbol is null and preserves zero amount", async () => {
    h.mockRestRequest.mockReset().mockResolvedValue({
      data: [
        {
          signature: "5UfDuX7hXbDjdMRbQMCbNvPZQEr4mEAMq3fNM7oKnUFqpEygPoAEsm2MFVwfCaG1CjprB2og8LmNVBLMrACG7L4",
          timestamp: 1736536794,
          direction: "in",
          counterparty: "3zNWpeRBZY7c5eS5fYboheQP5juPqD525qixxbjiVhEQ",
          mint: USDC,
          symbol: null,
          amount: 0,
          amountRaw: "0",
          decimals: 6,
        },
      ],
      pagination: { hasMore: false, nextCursor: null },
    });

    const { raw, exitCode } = await captureStdout(() =>
      walletTransfersCommand(WALLET, {}));

    expect(exitCode).toBeNull();
    expect(raw).toContain("0 EPjF...Dt1v");
  });
});
