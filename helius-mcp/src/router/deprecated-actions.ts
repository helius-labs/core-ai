import type { ActionName } from './actions.js';

/**
 * Action names renamed for API tokens. Dispatch still runs the old name, as
 * the new action, until the next major release, and adds a notice to the
 * result naming the replacement. Old names are not listed in any tool's
 * `action` enum or description.
 *
 * Unlike `ACTION_ALIASES`, which only point at the call to make, these run:
 * each names exactly the action it was renamed to.
 */
export const DEPRECATED_ACTIONS: Readonly<Record<string, ActionName>> = {
  setHeliusApiKey: 'setHeliusApiToken',
  createApiKey: 'createApiToken',
};

export function deprecationNotice(oldName: string, action: ActionName): string {
  return `Note: \`${oldName}\` is deprecated and will be removed in the next major release. Call \`${action}\` instead; it takes the same parameters.`;
}

const warned = new Set<string>();

/** Log a deprecated call once per process. stderr: on stdio, stdout carries the MCP protocol. */
export function logDeprecatedAction(oldName: string, action: ActionName): void {
  if (warned.has(oldName)) return;
  warned.add(oldName);
  console.error(`helius-mcp: action ${oldName} is deprecated; use ${action}.`);
}
