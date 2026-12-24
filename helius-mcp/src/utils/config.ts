import fs from "fs";
import path from "path";
import os from "os";
import type { RequestContext } from './request-context.js';

const CONFIG_DIR = path.join(os.homedir(), ".helius");
export const SHARED_CONFIG_PATH = path.join(CONFIG_DIR, "config.json");
export const KEYPAIR_PATH = path.join(CONFIG_DIR, "keypair.json");

interface HeliusConfig {
  apiKey?: string;
  /** The key `apiKey` last held, kept when it is replaced or cleared: a token's secret cannot be fetched again. */
  previousApiKey?: string;
  jwt?: string;
  network?: string;
  projectId?: string;
  preferences?: {
    budget?: 'agent' | 'developer' | 'business' | 'professional';
    complexity?: 'low' | 'medium' | 'high';
  };
}

// Warn at most once per process if we can't lock down config permissions.
let warnedConfigPerms = false;

function ensureDir(): void {
  if (!fs.existsSync(CONFIG_DIR)) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  }
  // Owner-only — the dir holds a JWT, API key, and keypair. chmod unconditionally:
  // another path (feedback.ts at module load) may have created it modeless before we
  // got here, and this also tightens existing installs. Best-effort like the file below.
  try {
    fs.chmodSync(CONFIG_DIR, 0o700);
  } catch {
    // Non-POSIX filesystem — the saveConfig permission warning already covers this.
  }
}

/** Best-effort recovery when config.json is corrupted (matches helius-cli behavior). */
function recoverPartialConfig(raw: string): HeliusConfig {
  const recovered: HeliusConfig = {};
  const patterns: { key: keyof HeliusConfig; regex: RegExp }[] = [
    { key: "jwt", regex: /"jwt"\s*:\s*"([^"]+)"/ },
    { key: "apiKey", regex: /"apiKey"\s*:\s*"([^"]+)"/ },
    { key: "previousApiKey", regex: /"previousApiKey"\s*:\s*"([^"]+)"/ },
    {
      key: "network",
      regex: /"network"\s*:\s*"(mainnet|mainnet-beta|devnet)"/,
    },
    { key: "projectId", regex: /"projectId"\s*:\s*"([^"]+)"/ },
  ];

  for (const { key, regex } of patterns) {
    const match = raw.match(regex);
    if (match) {
      (recovered as Record<string, string>)[key] = match[1];
    }
  }

  const budgetMatch = raw.match(/"budget"\s*:\s*"(free|developer|business|professional)"/);
  const complexityMatch = raw.match(/"complexity"\s*:\s*"(low|medium|high)"/);
  if (budgetMatch || complexityMatch) {
    recovered.preferences = {};
    if (budgetMatch) {
      recovered.preferences.budget = budgetMatch[1] as NonNullable<
        HeliusConfig["preferences"]
      >["budget"];
    }
    if (complexityMatch) {
      recovered.preferences.complexity = complexityMatch[1] as NonNullable<
        HeliusConfig["preferences"]
      >["complexity"];
    }
  }

  return recovered;
}

function recoveredFieldSummary(cfg: HeliusConfig): string {
  const keys: string[] = [];
  for (const k of Object.keys(cfg) as (keyof HeliusConfig)[]) {
    if (k === "preferences" && cfg.preferences) {
      for (const pk of Object.keys(cfg.preferences)) {
        keys.push(`preferences.${pk}`);
      }
    } else if (k !== "preferences") {
      keys.push(k);
    }
  }
  return keys.join(", ");
}

/** chmod the config to owner-only, warning at most once per process if it fails. */
function restrictConfigPerms(): void {
  try {
    fs.chmodSync(SHARED_CONFIG_PATH, 0o600);
  } catch {
    // Non-fatal (e.g. non-POSIX filesystem), but the file may stay readable by
    // other users — warn once so credentials aren't silently left exposed.
    if (!warnedConfigPerms) {
      warnedConfigPerms = true;
      console.error(
        `Warning: could not restrict permissions on ${SHARED_CONFIG_PATH}; it may be ` +
          `readable by other users. If possible, run: chmod 600 ${SHARED_CONFIG_PATH}`,
      );
    }
  }
}

export function loadConfig(): HeliusConfig {
  if (!fs.existsSync(SHARED_CONFIG_PATH)) {
    return {};
  }

  // Self-heal installs written before saveConfig locked permissions down. Every
  // saveConfig caller is an explicit user action (login, signup, set-api-token), so
  // a user who set up once and only makes read calls would otherwise keep a
  // world-readable JWT indefinitely. One stat per load; chmod only when loose.
  try {
    if ((fs.statSync(SHARED_CONFIG_PATH).mode & 0o077) !== 0) {
      restrictConfigPerms();
    }
  } catch {
    // Can't stat — the read below will surface any real problem.
  }

  let raw: string;
  try {
    raw = fs.readFileSync(SHARED_CONFIG_PATH, "utf-8");
  } catch {
    console.error(`Warning: ${SHARED_CONFIG_PATH} exists but could not be read.`);
    return {};
  }

  try {
    return JSON.parse(raw) as HeliusConfig;
  } catch {
    const recovered = recoverPartialConfig(raw);
    const summary = recoveredFieldSummary(recovered);

    if (summary.length > 0) {
      console.error(
        `Warning: ${SHARED_CONFIG_PATH} is corrupted (invalid JSON). Recovered fields: ${summary}.`,
      );
      saveConfig(recovered);
      console.error("Repaired config saved. Fields that did not match known keys may have been lost.");
      return recovered;
    }

    console.error(
      `Warning: ${SHARED_CONFIG_PATH} is corrupted (invalid JSON) and could not be recovered.`,
    );
    console.error(
      'Run Helius MCP config helpers or edit the file manually; see CLI `helius config clear` if you use helius-cli.',
    );
    return {};
  }
}

export function saveConfig(config: HeliusConfig): void {
  ensureDir();
  // Owner-only. `mode` only applies on create, so chmod existing files too.
  fs.writeFileSync(SHARED_CONFIG_PATH, JSON.stringify(config, null, 2), { mode: 0o600 });
  restrictConfigPerms();
}

export function getSharedApiKey(): string | undefined {
  return loadConfig().apiKey;
}

export function setSharedApiKey(apiKey: string): void {
  const config = loadConfig();
  keepPreviousApiKey(config, apiKey);
  config.apiKey = apiKey;
  saveConfig(config);
}

export function clearSharedApiKey(): void {
  const config = loadConfig();
  keepPreviousApiKey(config);
  delete config.apiKey;
  saveConfig(config);
}

/**
 * Keep the key about to be replaced, as helius-cli does. An API token's secret
 * is shown only when it is created, so a token overwritten here would
 * otherwise be gone for good.
 */
function keepPreviousApiKey(config: HeliusConfig, next?: string): void {
  if (config.apiKey && config.apiKey !== next) config.previousApiKey = config.apiKey;
}

/**
 * The dashboard session stored on this host.
 *
 * A request that carried its own identity never gets it. The session belongs to
 * whoever ran `signup` on this machine, so handing it to an authenticated
 * caller would answer an identity check made against one principal with data
 * belonging to another — their key, the operator's plan, credits and projects.
 *
 * Returning `undefined` rather than throwing keeps every existing caller on the
 * "no session" branch it already handles.
 */
export function getJwt(ctx?: RequestContext | null): string | undefined {
  if (ctx) {
    return undefined;
  }
  return loadConfig().jwt;
}

/**
 * Whether a JWT's `exp` has passed. Read without verifying the signature: it
 * only decides which guidance to give, never what the caller may do. A token
 * that cannot be read counts as live, so the API gets to answer for it.
 */
export function isJwtExpired(jwt: string, now = Date.now()): boolean {
  try {
    const payload = JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString('utf8'));
    return typeof payload?.exp === 'number' && payload.exp * 1000 <= now;
  } catch {
    return false;
  }
}

/** The project `helius login` (or CLI signup) chose, if any. */
export function getSavedProjectId(): string | undefined {
  return loadConfig().projectId;
}

/**
 * The project these tools act on: the one `helius login` saved, when it is on
 * this account, else the first. Login saved its key or token there too, so
 * status, plan, upgrades, credits and new keys all land on the project the
 * user picked.
 */
export function selectProject<T extends { id: string }>(projects: T[]): T {
  const saved = getSavedProjectId();
  return (saved ? projects.find((p) => p.id === saved) : undefined) ?? projects[0];
}

export function setJwt(jwt: string): void {
  const config = loadConfig();
  config.jwt = jwt;
  saveConfig(config);
}

// Preferences

export function getPreferences() {
  return loadConfig().preferences ?? {};
}

export function savePreferences(prefs: HeliusConfig['preferences']) {
  const config = loadConfig();
  config.preferences = { ...config.preferences, ...prefs };
  saveConfig(config);
}

// Keypair disk I/O

export function keypairExistsOnDisk(): boolean {
  return fs.existsSync(KEYPAIR_PATH);
}

export function loadKeypairFromDisk(): Uint8Array | null {
  try {
    if (fs.existsSync(KEYPAIR_PATH)) {
      const data = fs.readFileSync(KEYPAIR_PATH, "utf-8");
      const arr = JSON.parse(data);
      if (Array.isArray(arr) && arr.length === 64) {
        return new Uint8Array(arr);
      }
    }
  } catch {
    // Return null on error
  }
  return null;
}

export function saveKeypairToDisk(secretKey: Uint8Array): void {
  ensureDir();
  // `mode` closes the window where a newly created keypair is briefly world-readable;
  // the chmod still covers files that already existed.
  fs.writeFileSync(KEYPAIR_PATH, JSON.stringify(Array.from(secretKey)), { mode: 0o600 });
  fs.chmodSync(KEYPAIR_PATH, 0o600);
}
