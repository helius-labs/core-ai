import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  getAssetsByOwner: vi.fn(),
  searchAssets: vi.fn(),
  getTokenLargestAccounts: vi.fn(),
  getMultipleAccounts: vi.fn(),
}));

vi.mock("../lib/helius.js", () => ({
  resolveNetwork: () => "mainnet",
  setupClient: vi.fn(async () => ({
    getAssetsByOwner: h.getAssetsByOwner,
    searchAssets: h.searchAssets,
    raw: {
      getTokenLargestAccounts: h.getTokenLargestAccounts,
      getMultipleAccounts: h.getMultipleAccounts,
    },
  })),
}));

vi.mock("ora", () => {
  const make = () => {
    const s: any = { start: () => s, stop: () => s, succeed: () => s, fail: () => s };
    return s;
  };
  return { default: make };
});

import { tokensCommand, tokenHoldersCommand } from "./balance.js";

const WALLET = "86xCnPeV69n6t3DnyGvkKobf9FdN2H9oiVDdaMpo2MMY";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const fungibleAsset = {
  id: USDC_MINT,
  interface: "FungibleToken",
  content: { metadata: { name: "USD Coin", symbol: "USDC" } },
  token_info: { balance: 1_500_000, decimals: 6, symbol: "USDC" },
};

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

describe("tokensCommand", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("queries searchAssets with tokenType 'fungible' instead of getAssetsByOwner", async () => {
    h.getAssetsByOwner.mockResolvedValue({
      items: [{ id: "nft-1", interface: "V1_NFT" }],
    });
    h.searchAssets.mockResolvedValue({
      items: [fungibleAsset],
    });

    const res = await capture(() => tokensCommand(WALLET, { json: true }));

    expect(res.exitCode).toBeNull();
    expect(h.searchAssets).toHaveBeenCalledWith({
      ownerAddress: WALLET,
      tokenType: "fungible",
      page: 1,
      limit: 100,
    });
    expect(h.getAssetsByOwner).not.toHaveBeenCalled();
    expect(res.json?.data).toEqual({
      address: WALLET,
      tokens: [fungibleAsset],
      total: 1,
    });
  });

  it("passes custom limit to searchAssets and formats table output", async () => {
    h.searchAssets.mockResolvedValue({
      items: [fungibleAsset],
    });

    const res = await capture(() => tokensCommand(WALLET, { limit: "25" }));

    expect(res.exitCode).toBeNull();
    expect(h.searchAssets).toHaveBeenCalledWith({
      ownerAddress: WALLET,
      tokenType: "fungible",
      page: 1,
      limit: 25,
    });
    expect(res.raw).toContain("USD Coin");
    expect(res.raw).toContain("USDC");
    expect(res.raw).toContain("1 token(s) found");
  });

  it("handles empty or missing items cleanly", async () => {
    h.searchAssets.mockResolvedValue({});

    const textRes = await capture(() => tokensCommand(WALLET));
    expect(textRes.exitCode).toBeNull();
    expect(textRes.raw).toContain("No fungible tokens found.");

    const jsonRes = await capture(() => tokensCommand(WALLET, { json: true }));
    expect(jsonRes.exitCode).toBeNull();
    expect(jsonRes.json?.data).toEqual({
      address: WALLET,
      tokens: [],
      total: 0,
    });
  });
});

describe("tokenHoldersCommand", () => {
  const holder = (owner: string, extra = {}) => ({ data: { parsed: { info: { owner, state: "initialized", ...extra } } } });

  beforeEach(() => {
    vi.clearAllMocks();
    h.getTokenLargestAccounts.mockResolvedValue({
      value: [
        { address: "AccountA", amount: "900" },
        { address: "AccountB", amount: "50" },
        { address: "AccountC", amount: "0" },
      ],
    });
    h.getMultipleAccounts.mockImplementation(async (addresses: string[]) => ({
      value: addresses.map((a) => a === "AccountA" ? holder("OwnerA", { state: "frozen" }) : holder("OwnerB", { delegatedAmount: { amount: "7" } })),
    }));
  });

  it("lists the owners of the largest token accounts", async () => {
    const res = await capture(() => tokenHoldersCommand(USDC_MINT, { json: true }));
    expect(h.getTokenLargestAccounts).toHaveBeenCalledWith(USDC_MINT);
    expect(h.getMultipleAccounts).toHaveBeenCalledWith(["AccountA", "AccountB"], { encoding: "jsonParsed" });
    expect(res.json.data).toEqual({
      mint: USDC_MINT,
      holders: [
        { address: "AccountA", mint: USDC_MINT, owner: "OwnerA", amount: 900, delegated_amount: 0, frozen: true },
        { address: "AccountB", mint: USDC_MINT, owner: "OwnerB", amount: 50, delegated_amount: 7, frozen: false },
      ],
      total: 2,
    });
  });

  it("applies --limit, and ignores one that is not a number", async () => {
    const one = await capture(() => tokenHoldersCommand(USDC_MINT, { json: true, limit: "1" }));
    expect(one.json.data.holders.map((a: { owner: string }) => a.owner)).toEqual(["OwnerA"]);
    const all = await capture(() => tokenHoldersCommand(USDC_MINT, { json: true, limit: "abc" }));
    expect(all.json.data.total).toBe(2);
  });

  it("reports a token nobody holds", async () => {
    h.getTokenLargestAccounts.mockResolvedValue({ value: [] });
    const res = await capture(() => tokenHoldersCommand(USDC_MINT));
    expect(res.raw).toContain("No token holders found.");
    expect(h.getMultipleAccounts).not.toHaveBeenCalled();
  });
});
