import readline from "readline";
import chalk from "chalk";
import { listProjects, getProject, type ProjectListItem } from "./api.js";
import {
  createApiToken,
  defaultTokenDescription,
  isKeyLimitError,
  listApiTokens,
  matchesToken,
} from "./api-tokens.js";
import { getApiKey, getProjectId, setApiKey, setProjectId, SHARED_CONFIG_PATH } from "./config.js";
import { debug, isAgent, maskKey } from "./output.js";
import { envApiToken } from "./deprecations.js";

/**
 * What `helius login` does after the browser sign-in: choose the project, then
 * make sure the CLI (and the Helius MCP, which reads the same config file) has
 * a credential for it, so a signed-in user never handles a key by hand.
 */

export interface LoginSetupOptions {
  json?: boolean;
  /** `--project <id>` */
  project?: string;
  /** Commander sets this to false for `--no-api-token`. */
  apiToken?: boolean;
}

export type CredentialSetup =
  /** `--no-api-token` */
  | { status: "SKIPPED" }
  /** `HELIUS_API_TOKEN` (or the deprecated `HELIUS_API_KEY`) is set and takes precedence over the config file. */
  | { status: "ENV" }
  /** The saved key is on this project, or could not be checked. */
  | { status: "KEPT"; key: string }
  /** The project already had a key, now saved. `replaced` is the saved key it overwrote, from another project. */
  | { status: "SAVED_EXISTING"; key: string; replaced: string | null }
  | { status: "CREATED"; key: string; tokenId: string; description: string; replaced: string | null }
  /** A token was created but the config could not be written. Its secret is shown in full, once. */
  | { status: "CREATED_NOT_SAVED"; key: string; tokenId: string; description: string; error: string }
  /** The project is at its key and token limit. */
  | { status: "KEY_LIMIT" }
  | { status: "FAILED"; error: string };

export type LoginSetup =
  | { status: "NO_PROJECTS" }
  /** Several projects and no way to ask: the user passes `--project`. */
  | { status: "CHOOSE_PROJECT"; projects: { id: string; name: string | null }[] }
  | { status: "READY"; project: { id: string; name: string | null }; credential: CredentialSetup };

export class ProjectNotFoundError extends Error {
  constructor(public readonly projectId: string, public readonly projects: ProjectListItem[]) {
    super(`Project ${projectId} not found on this account`);
    this.name = "ProjectNotFoundError";
  }
}

export async function setUpLogin(jwt: string, options: LoginSetupOptions): Promise<LoginSetup> {
  const projects = await listProjects(jwt);
  if (projects.length === 0) return { status: "NO_PROJECTS" };

  const project = await chooseProject(projects, options);
  if (!project) {
    return {
      status: "CHOOSE_PROJECT",
      projects: projects.map((p) => ({ id: p.id, name: p.name || null })),
    };
  }
  setProjectId(project.id);

  const credential = await setUpCredential(jwt, project.id, options);
  return { status: "READY", project: { id: project.id, name: project.name || null }, credential };
}

async function chooseProject(
  projects: ProjectListItem[],
  options: LoginSetupOptions,
): Promise<ProjectListItem | null> {
  if (options.project) {
    const chosen = projects.find((p) => p.id === options.project);
    if (!chosen) throw new ProjectNotFoundError(options.project, projects);
    return chosen;
  }
  if (projects.length === 1) return projects[0];

  const saved = getProjectId();
  const savedProject = saved ? projects.find((p) => p.id === saved) : undefined;
  if (savedProject) return savedProject;

  if (options.json || isAgent || !process.stdin.isTTY) return null;
  return promptForProject(projects);
}

async function promptForProject(projects: ProjectListItem[]): Promise<ProjectListItem | null> {
  console.log("\nThis account has several projects:\n");
  projects.forEach((p, i) => {
    console.log(`  ${chalk.bold(String(i + 1))}. ${p.name || "Unnamed"} ${chalk.gray(`(${p.id})`)}`);
  });
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  // Without a listener, readline pauses on Ctrl-C and never answers; Ctrl-D
  // closes it without answering. Either way, stop asking.
  let closed = false;
  rl.on("SIGINT", () => rl.close());
  rl.on("close", () => { closed = true; });
  const ask = (question: string) => new Promise<string | null>((resolve) => {
    if (closed) return resolve(null);
    rl.once("close", () => resolve(null));
    rl.question(question, resolve);
  });
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const answer = await ask(`\nUse which project? [1-${projects.length}] `);
      if (answer === null) {
        console.log();
        return null;
      }
      const index = Number(answer.trim()) - 1;
      if (Number.isInteger(index) && index >= 0 && index < projects.length) return projects[index];
      console.log(chalk.yellow(`Enter a number from 1 to ${projects.length}.`));
    }
    return null;
  } finally {
    rl.close();
  }
}

async function setUpCredential(jwt: string, projectId: string, options: LoginSetupOptions): Promise<CredentialSetup> {
  if (options.apiToken === false) return { status: "SKIPPED" };
  if (envApiToken()) return { status: "ENV" };

  try {
    const saved = getApiKey();
    const details = await getProject(jwt, projectId);
    const projectKeys = details.apiKeys ?? [];

    if (saved) {
      const onProject = projectKeys.some((k) => k.keyId === saved)
        || (await savedKeyIsProjectToken(jwt, projectId, saved));
      // A saved key we cannot place stays: replacing it could break a setup that works.
      if (onProject !== false) return { status: "KEPT", key: saved };
    }

    // Reuse a key the project already has, so login does not use up a slot.
    if (projectKeys.length > 0) {
      const key = projectKeys[0].keyId;
      setApiKey(key);
      return { status: "SAVED_EXISTING", key, replaced: saved ?? null };
    }

    const description = defaultTokenDescription();
    const token = await createApiToken(jwt, projectId, description);
    try {
      setApiKey(token.apiTokenSecret);
    } catch (error) {
      // The token exists now and its secret cannot be fetched again, so hand it over.
      return {
        status: "CREATED_NOT_SAVED",
        key: token.apiTokenSecret,
        tokenId: token.apiTokenID,
        description,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    return {
      status: "CREATED",
      key: token.apiTokenSecret,
      tokenId: token.apiTokenID,
      description,
      replaced: saved ?? null,
    };
  } catch (error) {
    if (isKeyLimitError(error)) return { status: "KEY_LIMIT" };
    return { status: "FAILED", error: error instanceof Error ? error.message : String(error) };
  }
}

/** True or false when the token list answers; undefined when it cannot be read. */
async function savedKeyIsProjectToken(jwt: string, projectId: string, saved: string): Promise<boolean | undefined> {
  try {
    return matchesToken(saved, await listApiTokens(jwt, projectId));
  } catch (error) {
    debug(`login: could not list API tokens: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

/**
 * The JSON form: keys appear masked, never in full, except a token that could
 * not be saved. Its secret exists nowhere else.
 */
export function loginSetupJson(setup: LoginSetup): Record<string, unknown> {
  if (setup.status !== "READY") return setup;
  const { credential } = setup;
  const json: Record<string, unknown> = { status: credential.status };
  if ("key" in credential) json.key = maskKey(credential.key);
  if (credential.status === "CREATED" || credential.status === "CREATED_NOT_SAVED") {
    json.tokenId = credential.tokenId;
    json.description = credential.description;
  }
  if (credential.status === "CREATED_NOT_SAVED") {
    json.secret = credential.key;
    json.error = credential.error;
  }
  if ("replaced" in credential) {
    json.replaced = credential.replaced !== null;
    json.replacedKey = credential.replaced === null ? null : maskKey(credential.replaced);
  }
  if (credential.status === "FAILED") json.error = credential.error;
  return { status: "READY", project: setup.project, credential: json };
}

export function printLoginSetup(setup: LoginSetup): void {
  if (setup.status === "NO_PROJECTS") {
    console.log(chalk.yellow("\nThis account has no project yet. Create one with `helius signup`, or at https://dashboard.helius.dev."));
    return;
  }
  if (setup.status === "CHOOSE_PROJECT") {
    console.log(chalk.yellow("\nThis account has several projects. Choose one with `helius login --project <id>`:"));
    for (const p of setup.projects) console.log(`  ${chalk.cyan(p.id)} - ${p.name || "Unnamed"}`);
    return;
  }

  console.log(`Project: ${chalk.cyan(setup.project.name || "Unnamed")} ${chalk.gray(`(${setup.project.id})`)}`);
  const { credential } = setup;
  const saved = `saved to ${SHARED_CONFIG_PATH}. The Helius MCP uses it too.`;
  switch (credential.status) {
    case "SKIPPED":
      console.log(chalk.gray("No API token created (--no-api-token). Create one with `helius apitokens create`."));
      break;
    case "ENV":
      console.log(chalk.gray("Using the API token set in the environment; no API token created."));
      break;
    case "KEPT":
      console.log(chalk.green(`✓ Using your saved API key ${maskKey(credential.key)}`));
      break;
    case "SAVED_EXISTING":
      console.log(chalk.green(`✓ Using this project's API key ${maskKey(credential.key)}, ${saved}`));
      printReplaced(credential.replaced);
      break;
    case "CREATED":
      console.log(chalk.green(`✓ Created API token "${credential.description}" (${maskKey(credential.key)}), ${saved}`));
      printReplaced(credential.replaced);
      break;
    case "CREATED_NOT_SAVED":
      console.log(chalk.green(`✓ Created API token "${credential.description}"`));
      console.log(`\nToken:  ${chalk.cyan(credential.key)}`);
      console.log(chalk.yellow(
        `It could not be saved to ${SHARED_CONFIG_PATH} (${credential.error}), and this is the only time it is shown.\n`
        + "Copy it now, then run `helius config set-api-token <token>`.",
      ));
      break;
    case "KEY_LIMIT":
      console.log(chalk.yellow(
        "This project has reached its limit of API keys and tokens, so no token was created.\n"
        + "Disable one at https://dashboard.helius.dev/api-keys, or set an existing one with `helius config set-api-token <token>`.",
      ));
      break;
    case "FAILED":
      console.log(chalk.yellow(`Signed in, but could not set up an API token: ${credential.error}\nCreate one with \`helius apitokens create\`.`));
      break;
  }
}

function printReplaced(replaced: string | null): void {
  if (replaced === null) return;
  console.log(chalk.yellow(
    `  It replaces your saved key ${maskKey(replaced)}, which is not on this project. `
    + `That key is kept as previousApiKey in ${SHARED_CONFIG_PATH}; \`helius config show --reveal\` prints it.`,
  ));
}
