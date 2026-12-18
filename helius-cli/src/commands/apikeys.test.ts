import { beforeEach, describe, expect, it, vi } from "vitest";

const mockListProjects = vi.fn();
const mockCreateApiKey = vi.fn();
vi.mock("../lib/api.js", () => ({
  getProject: () => mockGetProject(),
  listProjects: (...args: unknown[]) => mockListProjects(...args),
  createApiKey: (...args: unknown[]) => mockCreateApiKey(...args),
}));

const mockGetApiKey = vi.fn();
const mockGetProjectId = vi.fn();
const mockSetApiKey = vi.fn();
const mockSetSharedApiKey = vi.fn();
vi.mock("../lib/config.js", () => ({
  getJwt: () => "jwt-1",
  load: () => ({ apiKey: mockGetApiKey() }),
  getApiKey: () => mockGetApiKey(),
  getProjectId: () => mockGetProjectId(),
  setApiKey: (...args: unknown[]) => mockSetApiKey(...args),
  setSharedApiKey: (...args: unknown[]) => mockSetSharedApiKey(...args),
  SHARED_CONFIG_PATH: "/tmp/test-config.json",
}));

const mockGetProject = vi.fn();
const request = vi.hoisted(() => vi.fn());
vi.mock("helius-sdk/auth/utils", () => ({ authRequest: request }));

import { resolveApiKey } from "../lib/helius.js";
import { configShowCommand } from "./config-cmd.js";
import { rpcCommand } from "./rpc.js";
import { apikeysCommand, createApiKeyCommand } from "./apikeys.js";

async function run(list = false): Promise<any> {
  const out: string[] = [];
  const spy = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { out.push(a.join(" ")); });
  try {
    await (list ? apikeysCommand : createApiKeyCommand)(undefined, { json: true });
  } finally {
    spy.mockRestore();
  }
  return JSON.parse(out.join("\n"));
}

beforeEach(() => {
  vi.clearAllMocks();
  request.mockReset().mockResolvedValue({ apiTokenVersion: 1 });
  vi.stubEnv("HELIUS_API_KEY", "");
  mockGetProjectId.mockReturnValue(undefined);
  mockListProjects.mockResolvedValue([{ id: "proj-1", users: [{ id: "OwnerWallet", role: "Owner" }] }]);
  mockCreateApiKey.mockResolvedValue({ keyId: "new-key", keyName: "default" });
});

describe("helius apikeys create", () => {
  it("saves the first key so other commands can use it after a keyless signup", async () => {
    mockGetApiKey.mockReturnValue(undefined);
    const json = await run();

    expect(mockCreateApiKey).toHaveBeenCalledWith("jwt-1", "proj-1", "OwnerWallet");
    expect(mockSetApiKey).toHaveBeenCalledWith("new-key", "proj-1");
    expect(json.data).toMatchObject({ keyId: "new-key", configured: true });
  });

  it("leaves an already-configured key in place", async () => {
    mockGetApiKey.mockReturnValue("existing-key");
    const json = await run();

    expect(mockSetApiKey).not.toHaveBeenCalled();
    expect(mockSetSharedApiKey).not.toHaveBeenCalled();
    expect(json.data).toMatchObject({ keyId: "new-key", configured: false });
  });

  it("defaults to the project signup saved, not the first one", async () => {
    mockGetApiKey.mockReturnValue(undefined);
    mockGetProjectId.mockReturnValue("proj-2");
    mockListProjects.mockResolvedValue([
      { id: "proj-1", users: [{ id: "OwnerWallet", role: "Owner" }] },
      { id: "proj-2", users: [{ id: "OwnerWallet2", role: "Owner" }] },
    ]);
    const json = await run();

    expect(mockCreateApiKey).toHaveBeenCalledWith("jwt-1", "proj-2", "OwnerWallet2");
    expect(json.data.projectId).toBe("proj-2");
  });

  it("falls back to the first project when the saved one is gone", async () => {
    mockGetApiKey.mockReturnValue(undefined);
    mockGetProjectId.mockReturnValue("proj-deleted");
    await run();

    expect(mockCreateApiKey).toHaveBeenCalledWith("jwt-1", "proj-1", "OwnerWallet");
  });
});

const secret = "hts_" + "x".repeat(28);
const token = {
  apiTokenID: "htid_blue-reef", apiTokenVersion: 2, apiTokenSecret: secret,
  projectId: "proj-1", status: "active", apiTokenSecretLastFour: "xxxx",
};

it("uses the portal decision without an owner wallet and prints a v2 secret once", async () => {
  mockGetApiKey.mockReturnValue(undefined);
  mockListProjects.mockResolvedValue([{ id: "proj-1" }]);
  request.mockResolvedValueOnce({ apiTokenVersion: 2 }).mockResolvedValueOnce(token);
  const json = await run();
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    "/projects/proj-1/api-tokens/creation-version", "/projects/proj-1/api-tokens",
  ]);
  expect(mockCreateApiKey).not.toHaveBeenCalled();
  expect(mockSetApiKey).toHaveBeenCalledWith(secret, "proj-1");
  expect(json.data).toMatchObject({ apiTokenSecret: secret, configured: true });
  expect(JSON.stringify(json).split(secret)).toHaveLength(2);
});

it.each([[0, 0], [1, 0], [0, 1], [1, 1]])("lists %i keys and %i tokens without secrets", async (keys, tokens) => {
  mockGetProject.mockResolvedValue({ apiKeys: keys ? [{ keyId: "legacy" }] : [] });
  request.mockResolvedValueOnce(tokens ? [token] : []);
  const json = await run(true);
  expect(json.data.apiKeys).toHaveLength(keys);
  expect(json.data.apiTokens).toHaveLength(tokens);
  expect(JSON.stringify(json)).not.toContain(secret);
});

it("keeps a selected token on mixed projects and never reveals it again", async () => {
  mockGetApiKey.mockReturnValue(secret);
  mockGetProject.mockResolvedValue({ apiKeys: [{ keyId: "legacy" }] });
  expect(await resolveApiKey()).toBe(secret);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    configShowCommand({ reveal: true, json: true });
    await rpcCommand("proj-1", { json: true });
    const output = JSON.stringify(log.mock.calls);
    expect(output).not.toContain(secret);
    expect(output).not.toContain("legacy");
    expect(output).toContain("YOUR_HELIUS_API_KEY");
  } finally {
    log.mockRestore();
  }
});

it("does not switch projects or authenticate with an ID when no secret is available", async () => {
  mockGetApiKey.mockReturnValue(undefined);
  mockGetProjectId.mockReturnValue("selected");
  mockGetProject.mockResolvedValue({ apiKeys: [], apiTokens: [{ id: token.apiTokenID, version: 2 }] });
  await expect(resolveApiKey()).rejects.toThrow("saved secret");
  await expect(resolveApiKey({ apiKey: token.apiTokenID })).rejects.toThrow("public token ID");
  expect(mockListProjects).not.toHaveBeenCalled();
  expect(mockCreateApiKey).not.toHaveBeenCalled();
});

it("preserves legacy JWT fallback and de-duplicates v1 metadata", async () => {
  mockGetApiKey.mockReturnValue(undefined);
  mockGetProject.mockResolvedValue({ apiKeys: [{ keyId: "legacy" }] });
  request.mockResolvedValueOnce([{ ...token, apiTokenVersion: 1 }, token]);
  expect(await resolveApiKey()).toBe("legacy");
  expect((await run(true)).data.apiTokens).toHaveLength(1);
});

it("distinguishes unavailable token metadata from an empty project", async () => {
  mockGetProject.mockResolvedValue({});
  request.mockRejectedValueOnce(new Error(secret));
  expect((await run(true)).data.apiTokens).toBeNull();
});

it("shows the secret once even when the config cannot be written", async () => {
  mockGetApiKey.mockReturnValue(undefined);
  mockSetApiKey.mockImplementationOnce(() => { throw new Error("disk full"); });
  request.mockResolvedValueOnce({ apiTokenVersion: 2 }).mockResolvedValueOnce(token);
  const json = await run();
  expect(json.data).toMatchObject({ configured: false, apiTokenSecret: secret });
  expect(json.data.warning).toContain("save failed");
  expect(request).toHaveBeenCalledTimes(2);
});
