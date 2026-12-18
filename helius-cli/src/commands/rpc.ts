import chalk from "chalk";
import { listProjects, getProject } from "../lib/api.js";
import { getJwt, getApiKey } from "../lib/config.js";
import { formatEnumLabel } from "../lib/formatters.js";
import { outputJson, exitWithError, ExitCode, handleCommandError, createSpinner, type OutputOptions } from "../lib/output.js";

export function endpointKey(legacy?: string, override?: string): string | null {
  const configured = override || process.env.HELIUS_API_KEY || getApiKey();
  return configured?.startsWith("hts_") || !legacy || /^ht(s|id)_/.test(legacy) ? null : legacy;
}

export async function rpcCommand(projectId?: string, options: OutputOptions & { apiKey?: string } = {}): Promise<void> {
  const spinner = createSpinner(options);

  try {
    const jwt = getJwt();
    if (!jwt) {
      exitWithError("NOT_LOGGED_IN", "Not logged in", undefined, !!options.json);
    }

    spinner?.start("Fetching projects...");
    const projects = await listProjects(jwt);
    spinner?.stop();

    if (projects.length === 0) {
      exitWithError("NO_PROJECTS", "No projects found", undefined, !!options.json);
    }

    // If no project ID provided, try to get the only project
    let project;
    if (!projectId) {
      if (projects.length > 1) {
        if (!options.json) {
          console.log(chalk.yellow("Multiple projects found. Please specify a project ID."));
          console.log("\nAvailable projects:");
          for (const p of projects) {
            console.log(`  ${chalk.cyan(p.id)} - ${p.name || "Unnamed"}`);
          }
        }
        exitWithError("MULTIPLE_PROJECTS", "Multiple projects found, specify project ID", {
          projects: projects.map(p => ({ id: p.id, name: p.name })),
        }, !!options.json);
      }
      project = projects[0];
    } else {
      project = projects.find(p => p.id === projectId);
      if (!project) {
        exitWithError("PROJECT_NOT_FOUND", `Project ${projectId} not found`, undefined, !!options.json);
      }
    }

    // Filter RPC records and group by network
    const rpcRecords = project.dnsRecords?.filter(r => r.usageType === "rpc") || [];

    // If no DNS records, show standard RPC URLs with API key
    if (rpcRecords.length === 0) {
      spinner?.start("Fetching API keys...");
      const fullProject = await getProject(jwt, project.id);
      spinner?.stop();

      const apiKey = endpointKey(fullProject.apiKeys?.[0]?.keyId, options.apiKey);
      const endpoints = {
        mainnet: `https://mainnet.helius-rpc.com/?api-key=${apiKey ?? "YOUR_HELIUS_API_KEY"}`,
        devnet: `https://devnet.helius-rpc.com/?api-key=${apiKey ?? "YOUR_HELIUS_API_KEY"}`,
      };

      if (options.json) {
        outputJson({
          projectId: project.id,
          apiKey,
          endpoints,
        });
        return;
      }

      console.log(chalk.bold(`\nRPC Endpoints for project ${chalk.cyan(project.id)}:\n`));
      console.log(chalk.bold("Mainnet:"));
      console.log(`  ${chalk.blue(endpoints.mainnet)}`);
      console.log();
      console.log(chalk.bold("Devnet:"));
      console.log(`  ${chalk.blue(endpoints.devnet)}`);

      if (!apiKey) {
        console.log("Replace YOUR_HELIUS_API_KEY with a saved token secret or API key. To create one, run helius apikeys create.");
      } else if (fullProject.apiKeys.length > 1) {
        console.log(chalk.gray(`\n(Using first API key. You have ${fullProject.apiKeys.length} keys available.)`));
      }
      return;
    }

    const mainnetRecords = rpcRecords.filter(r => r.network === "mainnet");
    const devnetRecords = rpcRecords.filter(r => r.network === "devnet");

    if (options.json) {
      const endpoints: Record<string, string[]> = {};
      if (mainnetRecords.length > 0) {
        endpoints.mainnet = mainnetRecords.map(r => "https://" + r.dns);
      }
      if (devnetRecords.length > 0) {
        endpoints.devnet = devnetRecords.map(r => "https://" + r.dns);
      }
      const otherRecords = rpcRecords.filter(r => r.network !== "mainnet" && r.network !== "devnet");
      for (const record of otherRecords) {
        if (!endpoints[record.network]) endpoints[record.network] = [];
        endpoints[record.network].push("https://" + record.dns);
      }
      outputJson({ projectId: project.id, endpoints });
      return;
    }

    console.log(chalk.bold(`\nRPC Endpoints for project ${chalk.cyan(project.id)}:\n`));

    if (mainnetRecords.length > 0) {
      console.log(chalk.bold("Mainnet:"));
      for (const record of mainnetRecords) {
        console.log(`  ${chalk.blue("https://" + record.dns)}`);
      }
    }

    if (devnetRecords.length > 0) {
      if (mainnetRecords.length > 0) console.log();
      console.log(chalk.bold("Devnet:"));
      for (const record of devnetRecords) {
        console.log(`  ${chalk.blue("https://" + record.dns)}`);
      }
    }

    // Show any other networks
    const otherRecords = rpcRecords.filter(r => r.network !== "mainnet" && r.network !== "devnet");
    for (const record of otherRecords) {
      console.log(chalk.bold(`\n${formatEnumLabel(record.network)}:`));
      console.log(`  ${chalk.blue("https://" + record.dns)}`);
    }
  } catch (error) {
    handleCommandError(error, options, spinner);
  }
}
