import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { envApiToken, resetDeprecationWarnings, warnDeprecated } from "./deprecations.js";

let stderr: ReturnType<typeof vi.spyOn>;
let stdout: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  resetDeprecationWarnings();
  delete process.env.HELIUS_API_TOKEN;
  delete process.env.HELIUS_API_KEY;
  stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  stdout = vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  delete process.env.HELIUS_API_TOKEN;
  delete process.env.HELIUS_API_KEY;
  vi.restoreAllMocks();
});

describe("envApiToken", () => {
  it("reads HELIUS_API_TOKEN without a warning", () => {
    process.env.HELIUS_API_TOKEN = "hts_token";
    expect(envApiToken()).toBe("hts_token");
    expect(stderr).not.toHaveBeenCalled();
  });

  it("prefers HELIUS_API_TOKEN over HELIUS_API_KEY", () => {
    process.env.HELIUS_API_TOKEN = "hts_token";
    process.env.HELIUS_API_KEY = "old-key";
    expect(envApiToken()).toBe("hts_token");
    expect(stderr).not.toHaveBeenCalled();
  });

  it("still reads HELIUS_API_KEY, warning on stderr", () => {
    process.env.HELIUS_API_KEY = "old-key";
    expect(envApiToken()).toBe("old-key");
    expect(stderr).toHaveBeenCalledWith(expect.stringMatching(/HELIUS_API_KEY is deprecated.*HELIUS_API_TOKEN/));
    expect(stdout).not.toHaveBeenCalled();
  });

  it("is undefined when neither is set", () => {
    expect(envApiToken()).toBeUndefined();
  });
});

describe("warnDeprecated", () => {
  it("warns once per name", () => {
    warnDeprecated("--api-key", "--api-token");
    warnDeprecated("--api-key", "--api-token");
    expect(stderr).toHaveBeenCalledTimes(1);
  });
});
