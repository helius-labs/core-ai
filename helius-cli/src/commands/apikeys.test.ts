import { beforeEach, describe, expect, it, vi } from "vitest";
import { HeliusHttpError } from "../lib/helius.js";

const mockListProjects = vi.fn();
const mockGetProject = vi.fn();
vi.mock("../lib/api.js", () => ({
  getProject: (...args: unknown[]) => mockGetProject(...args),
  listProjects: (...args: unknown[]) => mockListProjects(...args),
}));

const mockCreateApiToken = vi.fn();
const mockListApiTokens = vi.fn();
vi.mock("../lib/api-tokens.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/api-tokens.js")>()),
  createApiToken: (...args: unknown[]) => mockCreateApiToken(...args),
  listApiTokens: (...args: unknown[]) => mockListApiTokens(...args),
  defaultTokenDescription: () => "Helius CLI (test-host)",
}));

const mockGetApiKey = vi.fn();
const mockGetProjectId = vi.fn();
const mockSetApiKey = vi.fn();
vi.mock("../lib/config.js", () => ({
  getJwt: () => "jwt-1",
  getApiKey: () => mockGetApiKey(),
  getProjectId: () => mockGetProjectId(),
  setApiKey: (...args: unknown[]) => mockSetApiKey(...args),
  SHARED_CONFIG_PATH: "/tmp/test-config.json",
}));

import { apikeysCommand, createApiKeyCommand } from "./apikeys.js";

const NEW_TOKEN = {
  apiTokenID: "tok-1",
  status: "active",
  projectId: "proj-1",
  apiTokenVersion: 2,
  apiTokenDescription: "Helius CLI (test-host)",
  apiTokenSecretFirstFour: "hts_",
  apiTokenSecretLastFour: "WXYZ",
  createdAt: "2026-12-21T00:00:00Z",
  apiTokenSecret: "hts_abcdefghijklmnopqrstuvWXYZ",
};

async function capture(fn: () => Promise<void>): Promise<{ json: any; exitCode?: number }> {
  const out: string[] = [];
  let exitCode: number | undefined;
  // The mocked exit throws, and a real one would end the process: ignore anything printed after it.
  const record = (...a: unknown[]) => { if (exitCode === undefined) out.push(a.join(" ")); };
  const log = vi.spyOn(console, "log").mockImplementation(record);
  const err = vi.spyOn(console, "error").mockImplementation(record);
  const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    exitCode ??= code;
    throw new Error("__EXIT__");
  }) as never);
  try {
    await fn();
  } catch (e) {
    if (!(e instanceof Error) || e.message !== "__EXIT__") throw e;
  } finally {
    log.mockRestore();
    err.mockRestore();
    exit.mockRestore();
  }
  return { json: JSON.parse(out.join("\n")), exitCode };
}

const create = (options: { name?: string } = {}) =>
  capture(() => createApiKeyCommand(undefined, { json: true, ...options }));

beforeEach(() => {
  vi.clearAllMocks();
  mockGetProjectId.mockReturnValue(undefined);
  mockListProjects.mockResolvedValue([{ id: "proj-1" }]);
  mockCreateApiToken.mockResolvedValue(NEW_TOKEN);
});

describe("helius apitokens create", () => {
  it("creates an API token and saves it when no key is saved", async () => {
    mockGetApiKey.mockReturnValue(undefined);
    const { json } = await create();

    expect(mockCreateApiToken).toHaveBeenCalledWith("jwt-1", "proj-1", "Helius CLI (test-host)");
    expect(mockSetApiKey).toHaveBeenCalledWith(NEW_TOKEN.apiTokenSecret);
    expect(json.data).toMatchObject({
      projectId: "proj-1",
      tokenId: "tok-1",
      keyId: NEW_TOKEN.apiTokenSecret,
      configured: true,
    });
  });

  it("names the token with --name", async () => {
    mockGetApiKey.mockReturnValue(undefined);
    await create({ name: "  CI  " });

    expect(mockCreateApiToken).toHaveBeenCalledWith("jwt-1", "proj-1", "CI");
  });

  it("leaves an already-configured key in place", async () => {
    mockGetApiKey.mockReturnValue("existing-key");
    const { json } = await create();

    expect(mockSetApiKey).not.toHaveBeenCalled();
    expect(json.data).toMatchObject({ configured: false });
  });

  it("still hands over the token when it cannot be saved", async () => {
    mockGetApiKey.mockReturnValue(undefined);
    mockSetApiKey.mockImplementationOnce(() => { throw new Error("EACCES: permission denied"); });
    const { json, exitCode } = await create();

    expect(exitCode).toBeUndefined();
    expect(json.data).toMatchObject({
      keyId: NEW_TOKEN.apiTokenSecret,
      configured: false,
      saveError: "EACCES: permission denied",
    });
  });

  it("defaults to the project login or signup saved, not the first one", async () => {
    mockGetApiKey.mockReturnValue(undefined);
    mockGetProjectId.mockReturnValue("proj-2");
    mockListProjects.mockResolvedValue([{ id: "proj-1" }, { id: "proj-2" }]);
    const { json } = await create();

    expect(mockCreateApiToken).toHaveBeenCalledWith("jwt-1", "proj-2", expect.any(String));
    expect(json.data.projectId).toBe("proj-2");
  });

  it("falls back to the first project when the saved one is gone", async () => {
    mockGetApiKey.mockReturnValue(undefined);
    mockGetProjectId.mockReturnValue("proj-deleted");
    await create();

    expect(mockCreateApiToken).toHaveBeenCalledWith("jwt-1", "proj-1", expect.any(String));
  });

  it("explains the project's key limit", async () => {
    mockGetApiKey.mockReturnValue(undefined);
    mockCreateApiToken.mockRejectedValue(
      new HeliusHttpError(409, "HTTP 409: You have reached the max amount of keys for your plan"),
    );
    const { json, exitCode } = await create();

    expect(exitCode).toBe(40);
    expect(json.error).toMatch(/limit of API keys and tokens/);
    expect(mockSetApiKey).not.toHaveBeenCalled();
  });
});

describe("helius apitokens create: refusals", () => {
  it.each([
    [401, 10, /session has expired/],
    [403, 40, /not allowed to create API tokens/],
  ])("explains a %i from the token API", async (status, exitCode, message) => {
    mockGetApiKey.mockReturnValue(undefined);
    mockCreateApiToken.mockRejectedValue(new HeliusHttpError(status, `HTTP ${status}: nope`));
    const result = await create();

    expect(result.exitCode).toBe(exitCode);
    expect(result.json.error).toMatch(message);
  });
});

describe("helius apitokens", () => {
  it("lists new tokens next to classic keys, without their secrets", async () => {
    mockGetProject.mockResolvedValue({ apiKeys: [{ keyId: "legacy-key", keyName: "default", createdAt: 1 }] });
    const { apiTokenSecret: _secret, ...listed } = NEW_TOKEN;
    // A classic key migrated to a v1 token is already in apiKeys, so it is not listed twice.
    mockListApiTokens.mockResolvedValue([listed, { ...listed, apiTokenID: "tok-v1", apiTokenVersion: 1 }]);
    const { json } = await capture(() => apikeysCommand(undefined, { json: true }));

    expect(json.data.apiKeys).toEqual([{ keyId: "legacy-key", keyName: "default", createdAt: 1 }]);
    expect(json.data.apiTokens).toEqual([
      { tokenId: "tok-1", name: "Helius CLI (test-host)", hint: "hts_…WXYZ", createdAt: NEW_TOKEN.createdAt },
    ]);
    expect(JSON.stringify(json)).not.toContain(NEW_TOKEN.apiTokenSecret);
  });

  it("lists the project login saved when the account has several", async () => {
    mockListProjects.mockResolvedValue([{ id: "proj-1" }, { id: "proj-2" }]);
    mockGetProjectId.mockReturnValue("proj-2");
    mockGetProject.mockResolvedValue({ apiKeys: [] });
    mockListApiTokens.mockResolvedValue([]);
    const { json, exitCode } = await capture(() => apikeysCommand(undefined, { json: true }));

    expect(exitCode).toBeUndefined();
    expect(json.data.projectId).toBe("proj-2");
    expect(mockGetProject).toHaveBeenCalledWith("jwt-1", "proj-2");
  });

  it("still lists keys when tokens cannot be listed", async () => {
    mockGetProject.mockResolvedValue({ apiKeys: [{ keyId: "legacy-key", keyName: "default", createdAt: 1 }] });
    mockListApiTokens.mockRejectedValue(new Error("boom"));
    const { json } = await capture(() => apikeysCommand(undefined, { json: true }));

    expect(json.data.apiKeys).toHaveLength(1);
    expect(json.data.apiTokens).toBeNull();
  });
});
