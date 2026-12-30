import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

const SECRET = "Bearer fixture-secret";
const saved = {
  webhookURL: "https://example.com/hook",
  webhookType: "raw",
  accountAddresses: ["JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4"],
  transactionTypes: ["ANY"],
};

function update(...args: string[]) {
  const home = mkdtempSync(join(tmpdir(), "helius-webhook-update-"));
  try {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      ["--import", "tsx", "--import", "./tests/fixtures/webhook-update.mjs", "bin/helius.ts", "webhook", "update", "wh-1", ...args],
      {
        cwd: join(__dirname, ".."),
        encoding: "utf8",
        timeout: 10_000,
        env: { HOME: home, USERPROFILE: home, HELIUS_API_TOKEN: "hts_offline_fixture" },
      },
    );
    const requests = [...stderr.matchAll(/^fixture: (.*)$/gm)].map((match) => JSON.parse(match[1]));
    return { status, stdout, stderr, requests };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

it("sends the whole webhook when one field changes", () => {
  const { status, stdout, stderr, requests } = update("--url", "https://example.com/new", "--json");
  expect(status, stderr).toBe(0);
  expect(JSON.parse(stdout)).toMatchObject({ ok: true, data: { webhookURL: "https://example.com/new" } });
  expect(requests).toEqual([
    { method: "GET" },
    { method: "PUT", body: { ...saved, webhookURL: "https://example.com/new" } },
  ]);
});

it("sends --auth-header without printing it", () => {
  const { status, stdout, stderr, requests } = update("--auth-header", SECRET);
  expect(status, stderr).toBe(0);
  expect(requests[1].body).toEqual({ ...saved, authHeader: SECRET });
  expect(stdout).not.toContain(SECRET);
});

it.each([[[]], [["--json"]]])("redacts the auth header in a dry run %j", (flags) => {
  const { status, stdout, stderr, requests } = update("--auth-header", SECRET, "--dry-run", ...flags);
  expect(status, stderr).toBe(0);
  expect(requests).toEqual([]);
  expect(stdout).toContain("[redacted]");
  expect(stdout + stderr).not.toContain(SECRET);
});

it("exits before any request when there is nothing to update", () => {
  const { status, stdout, requests } = update("--json");
  expect(status).toBe(53);
  expect(JSON.parse(stdout)).toMatchObject({ ok: false, error_code: "INVALID_INPUT" });
  expect(requests).toEqual([]);
});
