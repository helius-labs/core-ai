import os from "os";
import { CLI_USER_AGENT } from "../constants.js";
import { HeliusHttpError } from "./helius.js";

/**
 * API tokens (`hts_…`) on the Helius dashboard API. A token works anywhere an
 * API key does, including the `api-key` query parameter. helius-sdk has no
 * helpers for them yet, so these call the API directly with the session JWT.
 */

const DEFAULT_API_URL = "https://dev-api.helius.xyz/v0";

/** Same resolution as helius-sdk's auth helpers, so `HELIUS_API_URL` points both at one API. */
function apiBase(): string {
  const url = (process.env.HELIUS_API_URL || DEFAULT_API_URL).replace(/\/$/, "");
  return url.endsWith("/v0") ? url : `${url}/v0`;
}

export interface ApiToken {
  apiTokenID: string;
  status: "pending" | "failed" | "active" | "disabled";
  projectId: string;
  apiTokenVersion: 1 | 2;
  apiTokenDescription: string | null;
  apiTokenSecretFirstFour: string | null;
  apiTokenSecretLastFour: string | null;
  createdAt: string;
}

/** A new token. The API returns its secret once, here, and never again. */
export interface CreatedApiToken extends ApiToken {
  apiTokenSecret: string;
}

async function tokenRequest<T>(jwt: string, projectId: string, init: RequestInit = {}): Promise<T> {
  const url = `${apiBase()}/projects/${encodeURIComponent(projectId)}/api-tokens`;
  const response = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${jwt}`,
      "Content-Type": "application/json",
      "User-Agent": CLI_USER_AGENT,
    },
  });
  if (!response.ok) {
    const text = await response.text();
    let message = text;
    try {
      const body = JSON.parse(text) as { message?: unknown };
      if (typeof body.message === "string") message = body.message;
    } catch {
      // Not JSON: keep the raw text.
    }
    throw new HeliusHttpError(response.status, `HTTP ${response.status}: ${message}`);
  }
  return (await response.json()) as T;
}

/** Active tokens on the project. Secrets are not included, only their first and last four characters. */
export async function listApiTokens(jwt: string, projectId: string): Promise<ApiToken[]> {
  return tokenRequest<ApiToken[]>(jwt, projectId);
}

export async function createApiToken(
  jwt: string,
  projectId: string,
  description: string,
): Promise<CreatedApiToken> {
  const token = await tokenRequest<CreatedApiToken>(jwt, projectId, {
    method: "POST",
    body: JSON.stringify({ apiTokenDescription: description }),
  });
  if (token.status !== "active" || typeof token.apiTokenSecret !== "string" || !token.apiTokenSecret) {
    throw new Error("Unexpected response creating the API token");
  }
  return token;
}

/** Keys and tokens share one limit per project; the API answers 409 at the limit. */
export function isKeyLimitError(error: unknown): boolean {
  return error instanceof HeliusHttpError && error.status === 409;
}

/** Names a token after this machine, so the user can tell it apart in the dashboard. */
export function defaultTokenDescription(): string {
  const host = os.hostname().trim().slice(0, 100);
  return host ? `Helius CLI (${host})` : "Helius CLI";
}

/**
 * Whether `secret` is one of these tokens, judged by the first and last four
 * characters the API shows. Every v2 secret starts with `hts_`, so for those
 * this compares the last four: a different secret matches about once in 15
 * million (62^4), which is good enough to decide whether to keep a saved key.
 */
export function matchesToken(secret: string, tokens: ApiToken[]): boolean {
  return tokens.some((t) =>
    t.status === "active"
    && t.apiTokenSecretFirstFour !== null
    && t.apiTokenSecretLastFour !== null
    && secret.startsWith(t.apiTokenSecretFirstFour)
    && secret.endsWith(t.apiTokenSecretLastFour));
}
