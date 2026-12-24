import fs from "fs";
import path from "path";
import os from "os";

const CONFIG_DIR = path.join(os.homedir(), ".helius");
const CONFIG_FILE = path.join(CONFIG_DIR, "config.json");

// Alias for backwards compatibility (used by signup.ts)
export const SHARED_CONFIG_PATH = CONFIG_FILE;

// Warn at most once per process if we can't lock down config permissions.
let warnedConfigPerms = false;

/**
 * Shared shape for any in-flight checkout pending local resume. Each
 * caller (signup / upgrade / credits) extends with flow-specific identity
 * fields (wallet address, project id, qty, etc.).
 *
 * Carries the full PaymentLink so `--pay` can pay it, plus the JWT used to
 * create it (kept here, not at the top level, so a later `helius login`
 * rotating top-level JWT can't corrupt --resume).
 *
 * Cleanup rules — DO NOT auto-clear on local `expiresAt`:
 *   - Backend reports `expired` / `failed` → cleared
 *   - Provisioning succeeds (SUCCESS) → cleared
 *   - User passes `--restart` → cleared
 */
export interface PendingPaymentBase {
  paymentIntentId: string;
  paymentUrl: string;
  planName: string;
  amountCents: number;
  destinationWallet: string;
  solanaPayUrl: string;
  /** Always equal to `paymentIntentId`. */
  memo: string;
  expiresAt: string;
  jwt: string;
  /** Set by `--pay` after USDC has been sent but before activation polling lands. */
  txSignature?: string;
  /** ISO timestamp of when the pending intent was first stored. */
  createdAt: string;
}

export interface PendingSignup extends PendingPaymentBase {
  walletAddress: string;
  refId: string;
}

export interface PendingUpgrade extends PendingPaymentBase {
  projectId: string;
  targetPlan: string;
  period?: "monthly" | "yearly";
  /** Wallet that authenticated and created the intent. Optional for backwards
   * compatibility with intents stored before this field was introduced —
   * when undefined, the wallet-mismatch check is skipped.
   * TODO(payerWallet-migration): once enough release cycles have passed that
   * any in-flight intent has either been resumed or expired, flip this to
   * required and have the runPayWithStored guard treat absence as an error
   * pointing at --restart. Same for `PendingCredits.payerWallet`. */
  payerWallet?: string;
}

export interface PendingCredits extends PendingPaymentBase {
  projectId: string;
  qty: number;
  /** Wallet that authenticated and created the intent. See `PendingUpgrade.payerWallet`
   * (including the migration TODO). */
  payerWallet?: string;
}

interface Config {
  jwt?: string;
  apiKey?: string;
  /** The key `apiKey` last held, kept when it is replaced or cleared: a token's secret cannot be fetched again. */
  previousApiKey?: string;
  network?: "mainnet" | "devnet";
  projectId?: string;
  owsWallet?: string;
  pendingSignup?: PendingSignup;
  pendingUpgrade?: PendingUpgrade;
  pendingCredits?: PendingCredits;
}

function ensureDir(): void {
  if (!fs.existsSync(CONFIG_DIR)) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  }
  // Owner-only — the dir holds a JWT and API key. chmod unconditionally: another
  // path (feedback.ts at module load) may have created it modeless before we got
  // here, and this also tightens existing installs. Best-effort like the file below.
  try {
    fs.chmodSync(CONFIG_DIR, 0o700);
  } catch {
    // Non-POSIX filesystem — the save() permission warning already covers this.
  }
}

/** Try to extract known config fields from corrupted JSON via regex. */
function recoverConfig(raw: string): Config {
  const recovered: Config = {};

  const patterns: { key: keyof Config; regex: RegExp }[] = [
    { key: "jwt", regex: /"jwt"\s*:\s*"([^"]+)"/ },
    { key: "apiKey", regex: /"apiKey"\s*:\s*"([^"]+)"/ },
    { key: "previousApiKey", regex: /"previousApiKey"\s*:\s*"([^"]+)"/ },
    { key: "network", regex: /"network"\s*:\s*"(mainnet|devnet)"/ },
    { key: "projectId", regex: /"projectId"\s*:\s*"([^"]+)"/ },
    { key: "owsWallet", regex: /"owsWallet"\s*:\s*"([^"]+)"/ },
  ];

  for (const { key, regex } of patterns) {
    const match = raw.match(regex);
    if (match) {
      (recovered as any)[key] = match[1];
    }
  }

  return recovered;
}

/** chmod the config to owner-only, warning at most once per process if it fails. */
function restrictConfigPerms(): void {
  try {
    fs.chmodSync(CONFIG_FILE, 0o600);
  } catch {
    // Non-fatal (e.g. non-POSIX filesystem), but the file may stay readable by
    // other users — warn once so credentials aren't silently left exposed.
    if (!warnedConfigPerms) {
      warnedConfigPerms = true;
      console.error(
        `Warning: could not restrict permissions on ${CONFIG_FILE}; it may be ` +
          `readable by other users. If possible, run: chmod 600 ${CONFIG_FILE}`,
      );
    }
  }
}

export function load(): Config {
  if (!fs.existsSync(CONFIG_FILE)) {
    return {};
  }

  // Self-heal installs written before save() locked permissions down. Every
  // save() caller is an explicit user action (login, signup, config set), so a
  // user who set up once and only runs read commands would otherwise keep a
  // world-readable JWT indefinitely. One stat per load; chmod only when loose.
  try {
    if ((fs.statSync(CONFIG_FILE).mode & 0o077) !== 0) {
      restrictConfigPerms();
    }
  } catch {
    // Can't stat — the read below will surface any real problem.
  }

  let raw: string;
  try {
    raw = fs.readFileSync(CONFIG_FILE, "utf-8");
  } catch {
    console.error(`Warning: ${CONFIG_FILE} exists but could not be read.`);
    return {};
  }

  try {
    return JSON.parse(raw);
  } catch {
    const recovered = recoverConfig(raw);
    const recoveredKeys = Object.keys(recovered);

    if (recoveredKeys.length > 0) {
      console.error(`Warning: ${CONFIG_FILE} is corrupted. Recovered: ${recoveredKeys.join(", ")}.`);
      save(recovered);
      console.error(`Repaired config saved. Other fields may have been lost.`);
      return recovered;
    }

    console.error(`Warning: ${CONFIG_FILE} is corrupted and could not be read.`);
    console.error(`Run "helius config clear" to reset, or fix the file manually.`);
    return {};
  }
}

export function save(data: Config): void {
  ensureDir();
  // Owner-only. `mode` only applies on create, so chmod existing files too.
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(data, null, 2), { mode: 0o600 });
  restrictConfigPerms();
}

export function getJwt(): string | undefined {
  return load().jwt;
}

export function setJwt(jwt: string): void {
  const config = load();
  config.jwt = jwt;
  save(config);
}

export function clearJwt(): void {
  const config = load();
  delete config.jwt;
  save(config);
}

export function getApiKey(): string | undefined {
  return load().apiKey;
}

export function setApiKey(apiKey: string): void {
  const config = load();
  keepPreviousApiKey(config, apiKey);
  config.apiKey = apiKey;
  save(config);
}

export function clearApiKey(): void {
  const config = load();
  keepPreviousApiKey(config);
  delete config.apiKey;
  save(config);
}

/**
 * Keep the key about to be replaced. An API token's secret is shown only when
 * it is created, so a token overwritten here would otherwise be gone for good.
 */
function keepPreviousApiKey(config: Config, next?: string): void {
  if (config.apiKey && config.apiKey !== next) config.previousApiKey = config.apiKey;
}

export function getNetwork(): "mainnet" | "devnet" {
  return load().network || "mainnet";
}

export function setNetwork(network: "mainnet" | "devnet"): void {
  const config = load();
  config.network = network;
  save(config);
}

export function getProjectId(): string | undefined {
  return load().projectId;
}

/**
 * The project a command acts on when none is given: the one `helius login` or
 * signup saved, when it is in this list, else the first. Callers that refuse
 * to guess among several projects use `savedProjectIn` instead.
 */
export function selectProject<T extends { id: string }>(projects: T[]): T {
  return pickProject(projects, getProjectId());
}

/** The saved project, when it is in this list. */
export function savedProjectIn<T extends { id: string }>(projects: T[]): T | undefined {
  const saved = getProjectId();
  return saved ? projects.find((p) => p.id === saved) : undefined;
}

/** `selectProject`'s rule, apart from the config file. */
export function pickProject<T extends { id: string }>(projects: T[], savedId: string | undefined): T {
  return (savedId ? projects.find((p) => p.id === savedId) : undefined) ?? projects[0];
}

export function setProjectId(projectId: string): void {
  const config = load();
  config.projectId = projectId;
  save(config);
}

export function getOwsWallet(): string | undefined {
  return load().owsWallet;
}

export function setOwsWallet(name: string): void {
  const config = load();
  config.owsWallet = name;
  save(config);
}

export function clearOwsWallet(): void {
  const config = load();
  delete config.owsWallet;
  save(config);
}

export function clearConfig(): void {
  save({});
}

export function getPendingSignup(): PendingSignup | undefined {
  return load().pendingSignup;
}

export function setPendingSignup(pending: PendingSignup): void {
  const config = load();
  config.pendingSignup = pending;
  save(config);
}

export function updatePendingSignup(patch: Partial<PendingSignup>): void {
  const config = load();
  if (!config.pendingSignup) return;
  config.pendingSignup = { ...config.pendingSignup, ...patch };
  save(config);
}

export function clearPendingSignup(): void {
  const config = load();
  delete config.pendingSignup;
  save(config);
}

export function getPendingUpgrade(): PendingUpgrade | undefined {
  return load().pendingUpgrade;
}

export function setPendingUpgrade(pending: PendingUpgrade): void {
  const config = load();
  config.pendingUpgrade = pending;
  save(config);
}

export function updatePendingUpgrade(patch: Partial<PendingUpgrade>): void {
  const config = load();
  if (!config.pendingUpgrade) return;
  config.pendingUpgrade = { ...config.pendingUpgrade, ...patch };
  save(config);
}

export function clearPendingUpgrade(): void {
  const config = load();
  delete config.pendingUpgrade;
  save(config);
}

export function getPendingCredits(): PendingCredits | undefined {
  return load().pendingCredits;
}

export function setPendingCredits(pending: PendingCredits): void {
  const config = load();
  config.pendingCredits = pending;
  save(config);
}

export function updatePendingCredits(patch: Partial<PendingCredits>): void {
  const config = load();
  if (!config.pendingCredits) return;
  config.pendingCredits = { ...config.pendingCredits, ...patch };
  save(config);
}

export function clearPendingCredits(): void {
  const config = load();
  delete config.pendingCredits;
  save(config);
}

// Delegates to main config (shared and main are now the same)
export function getSharedApiKey(): string | undefined {
  return getApiKey();
}

export function setSharedApiKey(apiKey: string): void {
  setApiKey(apiKey);
}
