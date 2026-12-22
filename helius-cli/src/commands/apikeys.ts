import chalk from "chalk";
import { getProject, listProjects } from "../lib/api.js";
import {
  createApiToken,
  defaultTokenDescription,
  isKeyLimitError,
  listApiTokens,
  type ApiToken,
} from "../lib/api-tokens.js";
import { getJwt, getApiKey, getProjectId, setApiKey, SHARED_CONFIG_PATH } from "../lib/config.js";
import { HeliusHttpError } from "../lib/helius.js";
import { outputJson, exitWithError, ExitCode, handleCommandError, createSpinner, debug, type OutputOptions } from "../lib/output.js";

async function resolveProjectId(jwt: string, projectId?: string, json?: boolean): Promise<string> {
  if (projectId) {
    return projectId;
  }

  const projects = await listProjects(jwt);

  if (projects.length === 0) {
    if (json) {
      exitWithError("NO_PROJECTS", "No projects found", undefined, json);
    }
    throw new Error("No projects found. Create one in the dashboard at https://dashboard.helius.dev, or run `helius signup` to create a new account.");
  }

  // The project `helius login` or signup saved.
  const saved = getProjectId();
  if (saved && projects.some(p => p.id === saved)) {
    return saved;
  }

  if (projects.length > 1) {
    if (json) {
      exitWithError("MULTIPLE_PROJECTS", "Multiple projects found, specify project ID", {
        projects: projects.map(p => ({ id: p.id, name: p.name })),
      }, json);
    }
    console.log(
      chalk.yellow("Multiple projects found. Please specify a project ID.")
    );
    console.log("\nAvailable projects:");
    for (const p of projects) {
      console.log(`  ${chalk.cyan(p.id)} - ${p.name || "Unnamed"}`);
    }
    process.exit(ExitCode.MULTIPLE_PROJECTS);
  }

  return projects[0].id;
}

interface ApikeysOptions extends OutputOptions {
}

export async function apikeysCommand(projectId?: string, options: ApikeysOptions = {}): Promise<void> {
  const spinner = createSpinner(options);

  try {
    const jwt = getJwt();
    if (!jwt) {
      exitWithError("NOT_LOGGED_IN", "Not logged in", undefined, !!options.json);
    }

    spinner?.start("Fetching API keys...");
    const id = await resolveProjectId(jwt, projectId, !!options.json);
    const project = await getProject(jwt, id);
    const apiKeys = project.apiKeys || [];
    // Tokens made since API tokens launched are not in the project's key list.
    // Listing them is best-effort, so the keys still show if it fails.
    let tokens: ApiToken[] | null = null;
    try {
      tokens = (await listApiTokens(jwt, id)).filter(t => t.apiTokenVersion === 2);
    } catch (error) {
      debug(`apikeys: could not list API tokens: ${error instanceof Error ? error.message : String(error)}`);
    }
    spinner?.stop();

    if (options.json) {
      outputJson({
        projectId: id,
        apiKeys: apiKeys.map(k => ({
          keyId: k.keyId,
          keyName: k.keyName,
          createdAt: k.createdAt,
        })),
        // Secrets are shown once, at creation; only their ends are listed. null: could not list.
        apiTokens: tokens?.map(t => ({
          tokenId: t.apiTokenID,
          name: t.apiTokenDescription,
          hint: tokenHint(t),
          createdAt: t.createdAt,
        })) ?? null,
      });
      return;
    }

    if (apiKeys.length === 0 && tokens?.length === 0) {
      console.log(chalk.yellow("No API keys or tokens found for this project. Create one with `helius apitokens create`."));
      return;
    }
    if (apiKeys.length === 0 && !tokens) {
      console.log(chalk.yellow("This project has no classic API keys, and its API tokens could not be listed. Try again, or see https://dashboard.helius.dev/api-keys."));
      return;
    }

    if (apiKeys.length > 0) {
      console.log(chalk.bold(`\nAPI Keys for project ${chalk.cyan(id)}:\n`));
      console.log(
        chalk.gray("Key ID".padEnd(40)) +
        chalk.gray("Name".padEnd(20)) +
        chalk.gray("Created")
      );
      console.log(chalk.gray("-".repeat(70)));

      for (const key of apiKeys) {
        console.log(
          chalk.cyan(key.keyId.padEnd(40)) +
          (key.keyName || "Unnamed").padEnd(20) +
          formatDate(key.createdAt)
        );
      }
    }

    if (tokens && tokens.length > 0) {
      console.log(chalk.bold(`\nAPI Tokens for project ${chalk.cyan(id)}:\n`));
      console.log(
        chalk.gray("Token".padEnd(20)) +
        chalk.gray("Name".padEnd(40)) +
        chalk.gray("Created")
      );
      console.log(chalk.gray("-".repeat(70)));
      for (const token of tokens) {
        console.log(
          chalk.cyan(tokenHint(token).padEnd(20)) +
          (token.apiTokenDescription || "Unnamed").padEnd(40) +
          formatDate(token.createdAt)
        );
      }
      console.log(chalk.gray("\nA token's secret is shown once, when it is created."));
    } else if (!tokens) {
      console.log(chalk.gray("\n(Could not list API tokens.)"));
    }

    console.log(
      `\n${chalk.gray(`Total: ${apiKeys.length} API key(s), ${tokens?.length ?? "?"} API token(s)`)}`
    );
  } catch (error) {
    handleCommandError(error, options, spinner);
  }
}

interface CreateApiKeyOptions extends OutputOptions {
  /** `--name`: the token's description. */
  name?: string;
}

export async function createApiKeyCommand(projectId?: string, options: CreateApiKeyOptions = {}): Promise<void> {
  const spinner = createSpinner(options);

  try {
    const jwt = getJwt();
    if (!jwt) {
      exitWithError("NOT_LOGGED_IN", "Not logged in", undefined, !!options.json);
    }

    spinner?.start("Resolving project...");
    const projects = await listProjects(jwt);

    if (projects.length === 0) {
      exitWithError("NO_PROJECTS", "No projects found", undefined, !!options.json);
    }

    // Default to the project login or signup saved.
    const savedProjectId = getProjectId();
    const id = projectId
      || (savedProjectId && projects.some(p => p.id === savedProjectId) ? savedProjectId : projects[0].id);

    if (!projects.some(p => p.id === id)) {
      exitWithError("PROJECT_NOT_FOUND", `Project ${id} not found`, undefined, !!options.json);
    }

    const description = options.name?.trim() || defaultTokenDescription();
    if (spinner) spinner.text = "Creating API token...";
    let token;
    try {
      token = await createApiToken(jwt, id, description);
    } catch (error) {
      // Answer the token API's refusals here: classified by status alone, its
      // 401 and 403 would read as a bad API key, not the session or a permission.
      const status = error instanceof HeliusHttpError ? error.status : undefined;
      if (isKeyLimitError(error)) {
        spinner?.stop();
        exitWithError(
          "API_ERROR",
          "This project has reached its limit of API keys and tokens. Disable one at https://dashboard.helius.dev/api-keys, then try again.",
          undefined,
          !!options.json,
        );
      }
      if (status === 401) {
        spinner?.stop();
        exitWithError("NOT_LOGGED_IN", "Your session has expired. Run `helius login`, then try again.", undefined, !!options.json);
      }
      if (status === 403) {
        spinner?.stop();
        exitWithError(
          "API_ERROR",
          "Your account is not allowed to create API tokens on this project. A project owner or admin can create one at https://dashboard.helius.dev/api-keys.",
          undefined,
          !!options.json,
        );
      }
      throw error;
    }
    spinner?.succeed("API token created");

    // Signup never creates a key, so save the first one. The secret is shown
    // below whatever happens here: it cannot be fetched again.
    let configured = false;
    let saveError: string | null = null;
    if (!getApiKey()) {
      try {
        setApiKey(token.apiTokenSecret);
        configured = true;
      } catch (error) {
        saveError = error instanceof Error ? error.message : String(error);
      }
    }

    if (options.json) {
      outputJson({
        projectId: id,
        tokenId: token.apiTokenID,
        // `keyId` and `keyName` keep the shape a classic key had, for scripts that read them.
        // `keyId` is the secret, as it is for a classic key.
        keyId: token.apiTokenSecret,
        keyName: token.apiTokenDescription,
        configured,
        ...(saveError ? { saveError } : {}),
      });
      return;
    }

    console.log(`\nToken:  ${chalk.cyan(token.apiTokenSecret)}`);
    console.log(`Name:   ${token.apiTokenDescription ?? description}`);
    console.log(chalk.yellow("This is the only time the token is shown. Use it anywhere an API key goes."));
    if (configured) {
      console.log(chalk.green(`Saved to ${SHARED_CONFIG_PATH}`));
    } else if (saveError) {
      console.log(chalk.yellow(`Could not save it to ${SHARED_CONFIG_PATH} (${saveError}). Copy it now, then run \`helius config set-api-token <token>\`.`));
    } else {
      console.log(chalk.gray("Existing key in config kept. Run `helius config set-api-token <token>` to switch."));
    }
  } catch (error) {
    handleCommandError(error, options, spinner);
  }
}

/** The first and last four characters the API returns for a token, e.g. `hts_…a1B2`. */
function tokenHint(token: ApiToken): string {
  return `${token.apiTokenSecretFirstFour ?? ""}…${token.apiTokenSecretLastFour ?? ""}`;
}

function formatDate(value: string | number | undefined | null): string {
  return value ? new Date(value).toLocaleDateString() : "N/A";
}
