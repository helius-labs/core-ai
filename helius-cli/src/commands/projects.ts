import chalk from "chalk";
import { listProjects } from "../lib/api.js";
import { getJwt } from "../lib/config.js";
import { outputJson, exitWithError, handleCommandError, createSpinner, type OutputOptions } from "../lib/output.js";

export async function projectsCommand(options: OutputOptions): Promise<void> {
  const spinner = createSpinner(options);

  try {
    const jwt = getJwt();
    if (!jwt) {
      exitWithError("NOT_LOGGED_IN", "Not logged in", undefined, !!options.json);
    }

    spinner?.start("Fetching projects...");
    const projects = await listProjects(jwt);
    spinner?.stop();

    if (options.json) {
      outputJson({
        projects: projects.map(p => ({
          id: p.id,
          name: p.name,
          plan: p.subscription?.plan || null,
          createdAt: p.createdAt,
        })),
      });
      return;
    }

    if (projects.length === 0) {
      console.log(chalk.yellow("No projects found."));
      console.log(chalk.gray("Create a project in the dashboard at https://dashboard.helius.dev,"));
      console.log(chalk.gray("or run `helius signup` if you don't have an account yet."));
      return;
    }

    console.log(chalk.bold("\nProjects:\n"));
    console.log(
      chalk.gray("ID".padEnd(40)) +
      chalk.gray("Name".padEnd(25)) +
      chalk.gray("Plan".padEnd(10)) +
      chalk.gray("Created")
    );
    console.log(chalk.gray("-".repeat(95)));

    for (const project of projects) {
      const createdAt = project.createdAt
        ? new Date(project.createdAt).toLocaleDateString()
        : "N/A";
      const plan = project.subscription?.plan || "N/A";

      console.log(
        chalk.cyan(project.id.padEnd(40)) +
        (project.name || "Unnamed").padEnd(25) +
        plan.padEnd(10) +
        createdAt
      );
    }

    console.log(
      `\n${chalk.gray(`Total: ${projects.length} project(s)`)}`
    );

    // Show helpful commands with first project ID
    const firstProjectId = projects[0].id;
    console.log(chalk.gray(`\nRun \`helius apitokens ${firstProjectId}\` to view API tokens`));
    console.log(chalk.gray(`Run \`helius rpc ${firstProjectId}\` to view RPC endpoints`));
  } catch (error) {
    handleCommandError(error, options, spinner);
  }
}
