import { projectTokens, type TokenSummary } from "../lib/api-tokens.js";
import chalk from "chalk";
import { getProject, listProjects, createApiKey } from "../lib/api.js";
import { getJwt, load, getProjectId, setApiKey, SHARED_CONFIG_PATH } from "../lib/config.js";
import { outputJson, exitWithError, ExitCode, handleCommandError, createSpinner, type OutputOptions } from "../lib/output.js";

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
    const apiTokens = await projectTokens(jwt, id).list(!!project.apiKeys?.length);
    spinner?.stop();

    if (options.json) {
      outputJson({
        projectId: id,
        apiTokens,
        apiKeys: (project.apiKeys || []).map(k => ({
          keyId: k.keyId,
          keyName: k.keyName,
          createdAt: k.createdAt,
        })),
      });
      return;
    }

    printTokens(apiTokens);
    if (!project.apiKeys?.length) {
      if (apiTokens?.length === 0) console.log("No API keys or tokens. Run helius apikeys create to create one.");
      return;
    }

    console.log(chalk.bold(`\nAPI Keys for project ${chalk.cyan(id)}:\n`));
    console.log(
      chalk.gray("Key ID".padEnd(40)) +
      chalk.gray("Name".padEnd(20)) +
      chalk.gray("Created")
    );
    console.log(chalk.gray("-".repeat(70)));

    for (const key of project.apiKeys) {
      const createdAt = key.createdAt
        ? new Date(key.createdAt).toLocaleDateString()
        : "N/A";
      console.log(
        chalk.cyan(key.keyId.padEnd(40)) +
        (key.keyName || "Unnamed").padEnd(20) +
        createdAt
      );
    }

    console.log(
      `\n${chalk.gray(`Total: ${project.apiKeys.length} API key(s)`)}`
    );
  } catch (error) {
    handleCommandError(error, options, spinner);
  }
}

export function printTokens(tokens: TokenSummary[] | null): void {
  if (!tokens) {
    console.log(chalk.yellow("Token metadata unavailable."));
  } else if (tokens.length) {
    console.log(chalk.bold("API token metadata:"));
    for (const t of tokens) {
      console.log(`  ${t.id}  v${t.version}  ${t.masked}${t.expired ? " (expired)" : ""}`);
    }
    if (tokens.some(t => t.version === 2)) console.log("V2 secrets are shown only at creation. Use your saved secret.");
  }
}

interface CreateApiKeyOptions extends OutputOptions {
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

    // Default to the project signup saved.
    const savedProjectId = getProjectId();
    const id = projectId
      || (savedProjectId && projects.some(p => p.id === savedProjectId) ? savedProjectId : projects[0].id);
    const project = projects.find(p => p.id === id);

    if (!project) {
      exitWithError("PROJECT_NOT_FOUND", `Project ${id} not found`, undefined, !!options.json);
    }

    const shouldSave = !load().apiKey && !process.env.HELIUS_API_KEY;
    const tokens = projectTokens(jwt, id);
    if (await tokens.creationVersion() === 2) {
      const token = await tokens.create();
      spinner?.stop();
      let configured = false;
      let warning: string | undefined;
      if (shouldSave) {
        try {
          setApiKey(token.secret, id);
          configured = true;
        } catch {
          warning = "Token created but local save failed. Store the secret now.";
        }
      } else {
        warning = "Existing credential kept. Store this new secret now.";
      }
      if (options.json) {
        outputJson({ projectId: id, apiTokenID: token.id, apiTokenVersion: 2,
          apiTokenSecret: token.secret, configured, warning });
      } else {
        console.log(`Token ID: ${token.id}\nSecret (shown once): ${token.secret}`);
        console.log(warning ?? `Saved to ${SHARED_CONFIG_PATH}`);
      }
      return;
    }

    // Get wallet address from the project users (the owner)
    const owner = project.users?.find(u => u.role === "Owner");
    const walletAddress = owner?.id;

    if (!walletAddress) {
      exitWithError("API_ERROR", "Could not determine wallet address from project", undefined, !!options.json);
    }

    if (spinner) spinner.text = "Creating API key...";
    const apiKey = await createApiKey(jwt, id, walletAddress);
    spinner?.succeed("API key created");

    // Signup no longer creates a key, so save the first one.
    const configured = shouldSave;
    if (configured) setApiKey(apiKey.keyId, id);

    if (options.json) {
      outputJson({
        projectId: id,
        keyId: apiKey.keyId,
        keyName: apiKey.keyName,
        configured,
      });
      return;
    }

    console.log(`\nKey ID: ${chalk.cyan(apiKey.keyId)}`);
    if (apiKey.keyName) {
      console.log(`Name:   ${apiKey.keyName}`);
    }
    if (configured) {
      console.log(chalk.green(`Saved to ${SHARED_CONFIG_PATH}`));
    } else {
      console.log(chalk.gray("Existing key in config kept. Run `helius config set-api-key <key>` to switch."));
    }
  } catch (error) {
    handleCommandError(error, options, spinner);
  }
}
