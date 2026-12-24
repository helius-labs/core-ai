import { beforeEach, describe, expect, it, vi } from "vitest";

const mockListProjects = vi.fn();
const mockGetProject = vi.fn();
vi.mock("./api.js", () => ({
  listProjects: (...args: unknown[]) => mockListProjects(...args),
  getProject: (...args: unknown[]) => mockGetProject(...args),
}));

const config: { projectId?: string } = {};
vi.mock("./config.js", () => ({
  getApiKey: () => undefined,
  getNetwork: () => "mainnet",
  getJwt: () => "jwt",
  getProjectId: () => config.projectId,
}));

import { resolveApiKey } from "./helius.js";

beforeEach(() => {
  vi.clearAllMocks();
  delete config.projectId;
  delete process.env.HELIUS_API_TOKEN;
  delete process.env.HELIUS_API_KEY;
  mockListProjects.mockResolvedValue([{ id: "p1" }, { id: "p2" }]);
  mockGetProject.mockImplementation(async (_jwt: string, id: string) =>
    ({ apiKeys: id === "p1" ? [{ keyId: "p1-key" }] : [] }));
});

describe("resolveApiKey from the session", () => {
  it("uses the saved project's key", async () => {
    config.projectId = "p1";
    expect(await resolveApiKey()).toBe("p1-key");
  });

  it("never falls back to another project's key when the saved one has none", async () => {
    config.projectId = "p2";
    await expect(resolveApiKey()).rejects.toThrow("No API token found");
    expect(mockGetProject).not.toHaveBeenCalledWith("jwt", "p1");
  });

  it("uses the first project when none is saved", async () => {
    expect(await resolveApiKey()).toBe("p1-key");
  });
});
