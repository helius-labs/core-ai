import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SECRET = "Bearer fixture-secret";
const ADDRESS = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const saved = {
  webhookURL: "https://example.com/hook",
  webhookType: "raw",
  accountAddresses: [ADDRESS],
  transactionTypes: ["ANY"],
};

function webhook(...args: string[]) {
  return webhookWithEnv({}, ...args);
}

function webhookWithEnv(env: Record<string, string>, ...args: string[]) {
  const home = mkdtempSync(join(tmpdir(), "helius-webhook-"));
  try {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      ["--import", "tsx", "--import", "./tests/fixtures/webhook.mjs", "bin/helius.ts", "webhook", ...args],
      {
        cwd: join(__dirname, ".."),
        encoding: "utf8",
        timeout: 10_000,
        env: { HOME: home, USERPROFILE: home, HELIUS_API_TOKEN: "hts_offline_fixture", HOOK_AUTH: SECRET, EMPTY_AUTH: " ", ...env },
      },
    );
    const requests = [...stderr.matchAll(/^fixture: (.*)$/gm)].map((match) => JSON.parse(match[1]));
    const printed = stdout + stderr.replace(/^fixture: .*$/gm, "");
    return { status, stdout, stderr, requests, printed };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

describe("webhook update", () => {
  it("sends the whole webhook when one field changes", () => {
    const { status, stdout, stderr, requests } = webhook("update", "wh-1", "--url", "https://example.com/new", "--json");
    expect(status, stderr).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ ok: true, data: { webhookURL: "https://example.com/new" } });
    expect(requests).toEqual([
      { method: "GET" },
      { method: "PUT", body: { ...saved, webhookURL: "https://example.com/new" } },
    ]);
  });

  it("exits before any request when there is nothing to update", () => {
    const { status, stdout, requests } = webhook("update", "wh-1", "--json");
    expect(status).toBe(53);
    expect(JSON.parse(stdout)).toMatchObject({ ok: false, error_code: "INVALID_INPUT" });
    expect(requests).toEqual([]);
  });
});

describe("--auth-header-env", () => {
  const create = ["create", "--url", saved.webhookURL, "--accounts", ADDRESS, "--types", "ANY", "--webhook-type", "raw"];
  const commands: [string, string[]][] = [["create", create], ["update", ["update", "wh-1"]]];

  const modes = commands.flatMap(([name, args]) => [[name, "text", args], [name, "--json", [...args, "--json"]]] as const);

  it.each(modes)("%s sends the variable's value without printing it (%s)", (_name, _mode, args) => {
    const { status, stderr, requests, printed } = webhook(...args, "--auth-header-env", "HOOK_AUTH");
    expect(status, stderr).toBe(0);
    expect(requests.at(-1).body).toEqual({ ...saved, authHeader: SECRET });
    expect(printed).not.toContain(SECRET);
  });

  it.each(modes)(
    "%s redacts it in a %s dry run",
    (_name, _mode, args) => {
      const { status, stderr, requests, printed } = webhook(...args, "--auth-header-env", "HOOK_AUTH", "--dry-run");
      expect(status, stderr).toBe(0);
      expect(requests).toEqual([]);
      expect(printed).toContain("[redacted]");
      expect(printed).not.toContain(SECRET);
    },
  );

  // The quotes are escaped in the API's JSON error body, so the header does not appear there verbatim.
  it.each(modes.flatMap(([name, mode, args]) => [
    [name, mode, "plain", args, SECRET],
    [name, mode, "quoted", args, 'Bearer "fixture-secret"'],
    [name, mode, "schemeless", args, "fixture-secret"],
  ] as const))("%s redacts it from an API error (%s, %s header)", (_name, _mode, _kind, args, header) => {
    const { status, printed } = webhookWithEnv(
      { HOOK_AUTH: header, FIXTURE_ERROR_STATUS: "400" }, "--debug", ...args, "--auth-header-env", "HOOK_AUTH",
    );
    expect(status).toBe(53);
    expect(printed).toContain("bad authHeader: [redacted], credential: [redacted]");
    expect(printed).not.toContain("fixture-secret");
  });

  it.each(commands)("%s redacts it from the retry message", (_name, args) => {
    const { status, printed } = webhookWithEnv(
      { FIXTURE_ERROR_STATUS: "500" }, "--retry", "1", ...args, "--auth-header-env", "HOOK_AUTH",
    );
    expect(status).toBe(57);
    expect(printed).toMatch(/bad authHeader: \[redacted\].*retrying/);
    expect(printed).not.toContain("fixture-secret");
  });

  it.each(commands.flatMap(([name, args]) => [
    [name, "a missing variable", args, "MISSING_AUTH", "MISSING_AUTH"],
    [name, "a whitespace-only variable", args, "EMPTY_AUTH", "EMPTY_AUTH"],
    [name, "an empty name", args, "", "--auth-header-env"],
    [name, "a whitespace-only name", args, " ", "--auth-header-env"],
  ] as const))("%s exits before any request when given %s", (_name, _case, args, variable, message) => {
    // The --url makes the update valid without the header, so only the header check can stop it.
    const { status, stdout, requests } = webhook(...args, "--url", saved.webhookURL, "--auth-header-env", variable, "--json");
    expect(status).toBe(53);
    expect(JSON.parse(stdout)).toMatchObject({ error_code: "INVALID_INPUT", error: expect.stringContaining(message) });
    expect(requests).toEqual([]);
  });
});

it("webhook list does not show an address count", () => {
  const { status, stdout, stderr } = webhook("list");
  expect(status, stderr).toBe(0);
  expect(stdout).toContain(saved.webhookURL);
  expect(stdout).not.toContain("address(es)");
});
