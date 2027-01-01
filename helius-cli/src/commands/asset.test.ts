import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  getNftEditions: vi.fn(),
}));

vi.mock("../lib/helius.js", () => ({
  setupClient: vi.fn(async () => ({
    getNftEditions: h.getNftEditions,
  })),
}));

vi.mock("ora", () => {
  const make = () => {
    const s: any = { start: () => s, stop: () => s, succeed: () => s, fail: () => s };
    return s;
  };
  return { default: make };
});

import { assetEditionsCommand } from "./asset.js";

const MASTER_MINT = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const EDITION_MINT_A = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const EDITION_MINT_B = "86xCnPeV69n6t3DnyGvkKobf9FdN2H9oiVDdaMpo2MMY";

function capture(fn: () => Promise<void>) {
  const chunks: string[] = [];
  let exitCode: number | null = null;
  const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    chunks.push(args.map(String).join(" ") + "\n");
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
      let json: any = null;
      for (const c of chunks) {
        try {
          const parsed = JSON.parse(c.trim());
          if (parsed && typeof parsed === "object") {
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

describe("assetEditionsCommand", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("prints the edition number from the SDK edition field", async () => {
    h.getNftEditions.mockResolvedValue({
      total: 2,
      editions: [
        { mint: EDITION_MINT_A, edition_address: EDITION_MINT_B, edition: 7 },
        { mint: EDITION_MINT_B, edition_address: EDITION_MINT_A, edition: 0 },
      ],
    });

    const res = await capture(() => assetEditionsCommand(MASTER_MINT));

    expect(res.exitCode).toBeNull();
    expect(h.getNftEditions).toHaveBeenCalledWith({
      mint: MASTER_MINT,
      page: 1,
      limit: 20,
    });
    expect(res.raw).toContain(`${EDITION_MINT_A} (7)`);
    expect(res.raw).toContain(`${EDITION_MINT_B} (0)`);
  });

  it("falls back to '?' when edition is missing and 'N/A' when mint is missing", async () => {
    h.getNftEditions.mockResolvedValue({
      total: 2,
      editions: [
        { mint: EDITION_MINT_A },
        { edition: undefined },
      ],
    });

    const res = await capture(() => assetEditionsCommand(MASTER_MINT));

    expect(res.exitCode).toBeNull();
    expect(res.raw).toContain(`${EDITION_MINT_A} (?)`);
    expect(res.raw).toContain("N/A (?)");
  });

  it("handles empty editions and json output cleanly", async () => {
    const payload = { total: 0, editions: [] };
    h.getNftEditions.mockResolvedValue(payload);

    const textRes = await capture(() => assetEditionsCommand(MASTER_MINT));
    expect(textRes.exitCode).toBeNull();
    expect(textRes.raw).toContain("No editions found.");

    const jsonRes = await capture(() => assetEditionsCommand(MASTER_MINT, { json: true }));
    expect(jsonRes.exitCode).toBeNull();
    expect(jsonRes.json?.data).toEqual(payload);
  });
});
