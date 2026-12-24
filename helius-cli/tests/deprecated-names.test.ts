import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync, spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { pathToFileURL } from "url";

// The old credential names still work, warn on stderr, and leave --json
// output on stdout parseable. Runs the real CLI against a scratch HOME.

const CLI = path.join(__dirname, "..", "bin", "helius.ts");
const TSX = path.join(__dirname, "..", "node_modules", ".bin", "tsx");

// No network in the child: the CLI sends usage events, and these runs must not.
const OFFLINE = `--import="${pathToFileURL(path.join(__dirname, "fixtures", "offline.mjs")).href}"`;

let home: string;
const childEnv = () => {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    NO_DNA: "1",
    NODE_OPTIONS: [process.env.NODE_OPTIONS, OFFLINE].filter(Boolean).join(" "),
  };
  delete env.HELIUS_API_KEY;
  delete env.HELIUS_API_TOKEN;
  return env;
};
const run = (...args: string[]) => {
  const r = spawnSync(TSX, [CLI, ...args], { env: childEnv(), encoding: "utf8", timeout: 30_000 });
  return { stdout: r.stdout, stderr: r.stderr, status: r.status };
};
const savedConfig = () => JSON.parse(fs.readFileSync(path.join(home, ".helius", "config.json"), "utf8"));

beforeAll(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "helius-cli-deprecated-"));
});

afterAll(() => {
  if (home) fs.rmSync(home, { recursive: true, force: true });
});

describe("deprecated credential names", () => {
  it("config set-api-token saves without a warning", () => {
    const { stdout, stderr, status } = run("config", "set-api-token", "hts_firsttokenAAAAAAAAAAAAAAAAAA", "--json");
    expect(status).toBe(0);
    expect(JSON.parse(stdout).ok).toBe(true);
    expect(stderr).not.toMatch(/deprecated/);
    expect(savedConfig().apiKey).toBe("hts_firsttokenAAAAAAAAAAAAAAAAAA");
  });

  it("config set-api-key still saves, and warns on stderr only", () => {
    const { stdout, stderr, status } = run("config", "set-api-key", "classic-key-0001", "--json");
    expect(status).toBe(0);
    expect(JSON.parse(stdout).ok).toBe(true);
    expect(stderr).toMatch(/`helius config set-api-key` is deprecated.*`helius config set-api-token`/);
    expect(savedConfig().apiKey).toBe("classic-key-0001");
  });

  it("--api-key still parses, and warns on stderr only", () => {
    const { stdout, stderr, status } = run("config", "show", "--json", "--api-key", "x");
    expect(status).toBe(0);
    expect(JSON.parse(stdout).ok).toBe(true);
    expect(stderr).toMatch(/--api-key is deprecated.*--api-token/);
  });

  it("apikeys runs apitokens, and warns on stderr only", () => {
    const { stdout, stderr } = run("apikeys", "--json");
    // Not logged in: the same envelope apitokens gives.
    expect(JSON.parse(stdout).error_code).toBe("NOT_LOGGED_IN");
    expect(stderr).toMatch(/`helius apikeys` is deprecated.*`helius apitokens`/);
    expect(run("apitokens", "--json").stderr).not.toMatch(/deprecated/);
  });

  it("help shows only the token names", () => {
    const help = execFileSync(TSX, [CLI, "--help"], { env: childEnv(), encoding: "utf8" });
    expect(help).toContain("--api-token");
    expect(help).toContain("apitokens");
    expect(help).not.toContain("--api-key");
    expect(help).not.toMatch(/^\s+apikeys/m);
  });
});
