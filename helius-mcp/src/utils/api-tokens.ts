import { authRequest } from 'helius-sdk/auth/utils';
import { MCP_USER_AGENT } from '../http.js';

interface Token {
  projectId: string;
  apiTokenID: string;
  apiTokenVersion: 1 | 2;
  apiTokenSecretLastFour: string | null;
  status: string;
  expiresAt?: string | null;
}

export function projectTokens(jwt: string, projectId: string) {
  const path = `/projects/${encodeURIComponent(projectId)}/api-tokens`;
  const headers = { Authorization: `Bearer ${jwt}` };

  return {
    async list(hasLegacyKeys: boolean) {
      try {
        const rows = await authRequest<Token[]>(path, { headers }, MCP_USER_AGENT);
        return rows
          .filter(t => t.projectId === projectId && (!hasLegacyKeys || t.apiTokenVersion === 2) &&
            t.status === 'active' && /^htid_[\w-]+$/.test(t.apiTokenID))
          .map(t => ({
            id: t.apiTokenID,
            version: t.apiTokenVersion,
            masked: `****${t.apiTokenSecretLastFour?.slice(-4) ?? ''}`,
            expiresAt: t.expiresAt && Number.isFinite(Date.parse(t.expiresAt)) ? t.expiresAt : null,
            expired: !!t.expiresAt && Date.parse(t.expiresAt) <= Date.now(),
          }));
      } catch {
        return null;
      }
    },

    async creationVersion() {
      const result = await authRequest<{ apiTokenVersion: number }>(
        `${path}/creation-version`, { headers }, MCP_USER_AGENT,
      ).catch(() => null);
      const version = result?.apiTokenVersion;
      if (version !== 1 && version !== 2) {
        throw new Error('Could not determine the portal creation version. No credential created.');
      }
      return version;
    },

    async create() {
      const token = await authRequest<Token & { apiTokenSecret: string }>(path, {
        method: 'POST',
        headers,
        body: JSON.stringify({ apiTokenDescription: 'Helius MCP' }),
      }, MCP_USER_AGENT).catch(() => null);
      if (token?.projectId !== projectId || token.apiTokenVersion !== 2 || token.status !== 'active' ||
          !/^htid_[\w-]+$/.test(token.apiTokenID) || !/^hts_[a-zA-Z0-9]{28}$/.test(token.apiTokenSecret)) {
        throw new Error('Could not confirm API token creation. Check the dashboard before retrying.');
      }
      return { id: token.apiTokenID, secret: token.apiTokenSecret };
    },
  };
}
