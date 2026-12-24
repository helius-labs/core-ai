import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

describe("saved API key backup", () => {
  let config: typeof import("../src/lib/config.js");
  let fakeHome: string;
  let originalHome: string | undefined;

  beforeAll(async () => {
    // config.ts resolves ~/.helius at import time, so HOME must point at a
    // scratch dir before the dynamic import below.
    fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "helius-cli-prevkey-"));
    originalHome = process.env.HOME;
    process.env.HOME = fakeHome;
    config = await import("../src/lib/config.js");
    if (!config.SHARED_CONFIG_PATH.startsWith(fakeHome)) {
      throw new Error(`HOME override did not take effect; refusing to touch ${config.SHARED_CONFIG_PATH}.`);
    }
  });

  afterAll(() => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (fakeHome) fs.rmSync(fakeHome, { recursive: true, force: true });
  });

  beforeEach(() => config.save({}));

  it("keeps the key a new one replaces", () => {
    config.setApiKey("hts_first");
    config.setApiKey("hts_second");
    expect(config.load()).toMatchObject({ apiKey: "hts_second", previousApiKey: "hts_first" });
  });

  it("keeps the key it clears", () => {
    config.setApiKey("hts_first");
    config.clearApiKey();
    const saved = config.load();
    expect(saved.apiKey).toBeUndefined();
    expect(saved.previousApiKey).toBe("hts_first");
  });

  it("leaves the backup alone when the same key is set again", () => {
    config.setApiKey("hts_first");
    config.setApiKey("hts_second");
    config.setApiKey("hts_second");
    expect(config.load().previousApiKey).toBe("hts_first");
  });

  it("has no backup when nothing was saved before", () => {
    config.setApiKey("hts_first");
    expect(config.load().previousApiKey).toBeUndefined();
  });
});
