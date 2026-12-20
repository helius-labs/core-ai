import { describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  VALID_TX_B64: Buffer.alloc(128, 1).toString("base64"),
  mockBroadcast: vi.fn(),
  mockSendTx: vi.fn(),
  mockPoll: vi.fn(),
  mockGetCu: vi.fn(),
  mockSendViaSender: vi.fn(),
  network: "mainnet" as "mainnet" | "devnet",
}));

vi.mock("../lib/helius.js", () => ({
  setupClient: vi.fn().mockResolvedValue({
    tx: {
      broadcastTransaction: (...args: unknown[]) => h.mockBroadcast(...args),
      sendTransaction: (...args: unknown[]) => h.mockSendTx(...args),
      pollTransactionConfirmation: (...args: unknown[]) => h.mockPoll(...args),
      getComputeUnits: (...args: unknown[]) => h.mockGetCu(...args),
    },
  }),
  resolveApiKey: vi.fn().mockResolvedValue("test-api-key"),
  resolveNetwork: () => h.network,
}));

vi.mock("helius-sdk/transactions/sendViaSender", () => ({
  sendViaSender: (...args: unknown[]) => h.mockSendViaSender(...args),
}));

vi.mock("ora", () => {
  const make = () => {
    const s: any = { start: () => s, stop: () => s, succeed: () => s, fail: () => s };
    return s;
  };
  return { default: make };
});

import {
  sendBroadcastCommand,
  sendRawCommand,
  sendSenderCommand,
  sendPollCommand,
  sendComputeUnitsCommand,
} from "./send.js";
import { classifyError } from "../lib/output.js";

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
          if (parsed && typeof parsed === "object" && "ok" in parsed) {
            json = parsed;
            break;
          }
        } catch {
          /* not JSON */
        }
      }
      return { json, raw: chunks.join(""), exitCode };
    });
}

describe("send commands input pre-validation and execution", () => {
  it("rejects malformed base64 in sendBroadcastCommand before dry-run or RPC call", async () => {
    h.mockBroadcast.mockReset();
    const { json, exitCode } = await captureStdout(() =>
      sendBroadcastCommand("not-valid-base64!!!", { dryRun: true, json: true }),
    );

    expect(exitCode).toBe(53);
    expect(json?.ok).toBe(false);
    expect(json?.error_code).toBe("INVALID_INPUT");
    expect(h.mockBroadcast).not.toHaveBeenCalled();
  });

  it("rejects decoded payloads shorter than 64 bytes in sendRawCommand", async () => {
    h.mockSendTx.mockReset();
    const shortB64 = Buffer.alloc(16, 1).toString("base64");
    const { json, exitCode } = await captureStdout(() =>
      sendRawCommand(shortB64, { yes: true, json: true }),
    );

    expect(exitCode).toBe(53);
    expect(json?.error_code).toBe("INVALID_INPUT");
    expect(h.mockSendTx).not.toHaveBeenCalled();
  });

  it("supports dry-run and trims padded base64 in sendSenderCommand without submitting", async () => {
    h.mockSendTx.mockReset();
    h.mockSendViaSender.mockReset();
    const { json, exitCode } = await captureStdout(() =>
      sendSenderCommand(`  ${h.VALID_TX_B64}  `, { dryRun: true, json: true }),
    );

    expect(exitCode).toBeNull();
    expect(json?.ok).toBe(true);
    expect(json?.data).toEqual({
      dryRun: true,
      transaction: h.VALID_TX_B64,
      swqosOnly: false,
    });
    expect(h.mockSendTx).not.toHaveBeenCalled();
    expect(h.mockSendViaSender).not.toHaveBeenCalled();
  });

  it("sends sendSenderCommand through Sender with the API key, not through plain RPC", async () => {
    h.mockSendTx.mockReset();
    h.mockSendViaSender.mockReset().mockResolvedValue("sig-sender");
    const { json, exitCode } = await captureStdout(() =>
      sendSenderCommand(h.VALID_TX_B64, { yes: true, json: true, region: "US_EAST", swqosOnly: true }),
    );

    expect(exitCode).toBeNull();
    expect(json?.data).toEqual({ signature: "sig-sender" });
    expect(h.mockSendTx).not.toHaveBeenCalled();
    expect(h.mockSendViaSender).toHaveBeenCalledWith(h.VALID_TX_B64, {
      apiKey: "test-api-key",
      swqosOnly: true,
      mevProtect: false,
      skipPreflight: true,
    });
  });

  it("refuses sendSenderCommand on devnet, where Sender is unavailable", async () => {
    h.network = "devnet";
    h.mockSendViaSender.mockReset();
    try {
      const { json, exitCode } = await captureStdout(() =>
        sendSenderCommand(h.VALID_TX_B64, { yes: true, json: true }),
      );

      expect(exitCode).toBe(53);
      expect(json?.error_code).toBe("INVALID_INPUT");
      expect(h.mockSendViaSender).not.toHaveBeenCalled();
    } finally {
      h.network = "mainnet";
    }
  });

  it("rejects invalid signatures in sendPollCommand", async () => {
    h.mockPoll.mockReset();
    const { json, exitCode } = await captureStdout(() =>
      sendPollCommand("bad-sig", { json: true }),
    );

    expect(exitCode).toBe(53);
    expect(json?.error_code).toBe("INVALID_INPUT");
    expect(h.mockPoll).not.toHaveBeenCalled();
  });

  it("rejects invalid base64 in sendComputeUnitsCommand", async () => {
    h.mockGetCu.mockReset();
    const invalidRes = await captureStdout(() =>
      sendComputeUnitsCommand("invalid_b64", { json: true }),
    );
    expect(invalidRes.exitCode).toBe(53);
    expect(invalidRes.json?.error_code).toBe("INVALID_INPUT");
    expect(h.mockGetCu).not.toHaveBeenCalled();
  });
});

describe("classifyError on Sender responses", () => {
  it.each([
    ["Sender HTTP 429: Too Many Requests", "RATE_LIMITED", true],
    ["Sender HTTP 502: Bad Gateway", "SERVER_ERROR", true],
    ["Sender HTTP 400: tip too low", "INVALID_INPUT", false],
    ["Sender HTTP 401: Unauthorized", "INVALID_API_KEY", false],
  ])("classifies %s as %s", (msg, errorCode, retryable) => {
    const result = classifyError(new Error(msg));
    expect(result.errorCode).toBe(errorCode);
    expect(result.retryable).toBe(retryable);
  });
});
