import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

// Exercise Commander and the postAction hook as well as the create handler.
function run(...args: string[]) {
  const home = mkdtempSync(join(tmpdir(), "helius-token-create-"));
  try {
    mkdirSync(join(home, ".helius"));
    const config = join(home, ".helius", "config.json");
    writeFileSync(config, JSON.stringify({ jwt: "offline.fixture.only" }));
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      ["--import", "tsx", "--import", "./tests/fixtures/token-create.mjs", "bin/helius.ts", ...args],
      {
        cwd: join(__dirname, ".."),
        encoding: "utf8",
        timeout: 10_000,
        env: { HOME: home, USERPROFILE: home, HELIUS_API_URL: "https://fixture.invalid/v0" },
      },
    );
    expect(status, stderr).toBe(0);
    expect(stderr.match(/fixture: created token/g)).toHaveLength(1);
    expect(JSON.parse(readFileSync(config, "utf8")).apiKey).toBe("hts_offline_fixture");
    return { stdout, stderr };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

it.each([
  ["apikeys", "create", "--json"],
  ["apitokens", "create", "--json"],
  ["apitokens", "--json", "create"],
])("%s %s %s writes exactly one JSON envelope", (...args) => {
  const { stdout, stderr } = run(...args);
  expect(JSON.parse(stdout)).toMatchObject({
    ok: true,
    v: 1,
    data: { projectId: "proj-1", tokenId: "tok-1", keyId: "hts_offline_fixture", configured: true },
  });
  if (args[0] === "apikeys") expect(stderr).toContain("is deprecated");
});

it("keeps the feedback prompt for human-readable output", () => {
  expect(run("apitokens", "create").stdout).toContain("Please run: helius feedback");
});
