import { EventEmitter } from "events";
import readline from "readline";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HeliusHttpError } from "./helius.js";

const mockListProjects = vi.fn();
const mockGetProject = vi.fn();
vi.mock("./api.js", () => ({
  listProjects: (...args: unknown[]) => mockListProjects(...args),
  getProject: (...args: unknown[]) => mockGetProject(...args),
}));

const mockCreateApiToken = vi.fn();
const mockListApiTokens = vi.fn();
vi.mock("./api-tokens.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api-tokens.js")>()),
  createApiToken: (...args: unknown[]) => mockCreateApiToken(...args),
  listApiTokens: (...args: unknown[]) => mockListApiTokens(...args),
  defaultTokenDescription: () => "Helius CLI (test-host)",
}));

const config: { apiKey?: string; projectId?: string } = {};
const mockSetApiKey = vi.fn((key: string) => { config.apiKey = key; });
vi.mock("./config.js", () => ({
  getApiKey: () => config.apiKey,
  setApiKey: (key: string) => mockSetApiKey(key),
  clearApiKey: () => { delete config.apiKey; },
  getProjectId: () => config.projectId,
  setProjectId: (id: string) => { config.projectId = id; },
  SHARED_CONFIG_PATH: "/tmp/helius-test/config.json",
}));

import { setUpLogin, loginSetupJson, printLoginSetup, ProjectNotFoundError } from "./login-setup.js";

const SECRET = "hts_abcdefghijklmnopqrstuvWXYZ";
const TOKEN = {
  apiTokenID: "tok-1",
  status: "active",
  projectId: "p1",
  apiTokenVersion: 2,
  apiTokenDescription: "Helius CLI (test-host)",
  apiTokenSecretFirstFour: "hts_",
  apiTokenSecretLastFour: "WXYZ",
  createdAt: "2026-12-21T00:00:00Z",
};

beforeEach(() => {
  vi.clearAllMocks();
  delete config.apiKey;
  delete config.projectId;
  delete process.env.HELIUS_API_KEY;
  delete process.env.HELIUS_API_TOKEN;
  mockListProjects.mockResolvedValue([{ id: "p1", name: "Main" }]);
  mockGetProject.mockResolvedValue({ apiKeys: [] });
  mockListApiTokens.mockResolvedValue([]);
  mockCreateApiToken.mockResolvedValue({ ...TOKEN, apiTokenSecret: SECRET });
});

afterEach(() => {
  delete process.env.HELIUS_API_KEY;
  delete process.env.HELIUS_API_TOKEN;
});

describe("setUpLogin: project", () => {
  it("reports an account with no project", async () => {
    mockListProjects.mockResolvedValue([]);
    expect(await setUpLogin("jwt", {})).toEqual({ status: "NO_PROJECTS" });
    expect(config.projectId).toBeUndefined();
  });

  it("uses the only project and saves it", async () => {
    const setup = await setUpLogin("jwt", {});
    expect(setup).toMatchObject({ status: "READY", project: { id: "p1", name: "Main" } });
    expect(config.projectId).toBe("p1");
  });

  it("uses the saved project when there are several", async () => {
    mockListProjects.mockResolvedValue([{ id: "p1", name: "A" }, { id: "p2", name: "B" }]);
    config.projectId = "p2";
    expect(await setUpLogin("jwt", {})).toMatchObject({ status: "READY", project: { id: "p2" } });
  });

  it("asks for --project when there are several and it cannot prompt", async () => {
    mockListProjects.mockResolvedValue([{ id: "p1", name: "A" }, { id: "p2", name: "" }]);
    const setup = await setUpLogin("jwt", { json: true });
    expect(setup).toEqual({
      status: "CHOOSE_PROJECT",
      projects: [{ id: "p1", name: "A" }, { id: "p2", name: null }],
    });
    expect(config.projectId).toBeUndefined();
    expect(mockCreateApiToken).not.toHaveBeenCalled();
  });

  it("uses --project, over a saved project", async () => {
    mockListProjects.mockResolvedValue([{ id: "p1", name: "A" }, { id: "p2", name: "B" }]);
    config.projectId = "p1";
    expect(await setUpLogin("jwt", { project: "p2" })).toMatchObject({ project: { id: "p2" } });
    expect(config.projectId).toBe("p2");
  });

  it("refuses a --project that is not on the account", async () => {
    await expect(setUpLogin("jwt", { project: "nope" })).rejects.toBeInstanceOf(ProjectNotFoundError);
    expect(config.projectId).toBeUndefined();
  });
});

describe("setUpLogin: credential", () => {
  it("creates an API token for a project with no key, and saves it", async () => {
    const setup = await setUpLogin("jwt", {});
    expect(mockCreateApiToken).toHaveBeenCalledWith("jwt", "p1", "Helius CLI (test-host)");
    expect(config.apiKey).toBe(SECRET);
    expect(setup).toMatchObject({ credential: { status: "CREATED", key: SECRET, tokenId: "tok-1", replaced: null } });
  });

  it("saves a key the project already has instead of using up a slot", async () => {
    mockGetProject.mockResolvedValue({ apiKeys: [{ keyId: "legacy-key" }] });
    const setup = await setUpLogin("jwt", {});
    expect(mockCreateApiToken).not.toHaveBeenCalled();
    expect(config.apiKey).toBe("legacy-key");
    expect(setup).toMatchObject({ credential: { status: "SAVED_EXISTING", replaced: null } });
  });

  it("keeps a saved key that is one of the project's keys", async () => {
    config.apiKey = "legacy-key";
    mockGetProject.mockResolvedValue({ apiKeys: [{ keyId: "other" }, { keyId: "legacy-key" }] });
    expect(await setUpLogin("jwt", {})).toMatchObject({ credential: { status: "KEPT" } });
    expect(config.apiKey).toBe("legacy-key");
  });

  it("keeps a saved key that is one of the project's tokens", async () => {
    config.apiKey = SECRET;
    mockListApiTokens.mockResolvedValue([TOKEN]);
    expect(await setUpLogin("jwt", {})).toMatchObject({ credential: { status: "KEPT" } });
    expect(mockCreateApiToken).not.toHaveBeenCalled();
  });

  it("replaces a saved key from another project", async () => {
    config.apiKey = "someone-elses-key";
    mockListApiTokens.mockResolvedValue([TOKEN]);
    const setup = await setUpLogin("jwt", {});
    expect(config.apiKey).toBe(SECRET);
    expect(setup).toMatchObject({ credential: { status: "CREATED", replaced: "someone-elses-key" } });
  });

  it("keeps a saved key it cannot check", async () => {
    config.apiKey = "unknown-key";
    mockListApiTokens.mockRejectedValue(new HeliusHttpError(500, "HTTP 500: boom"));
    expect(await setUpLogin("jwt", {})).toMatchObject({ credential: { status: "KEPT" } });
    expect(config.apiKey).toBe("unknown-key");
    expect(mockCreateApiToken).not.toHaveBeenCalled();
  });

  it("does nothing with --no-api-token, but still saves the project", async () => {
    expect(await setUpLogin("jwt", { apiToken: false })).toMatchObject({ credential: { status: "SKIPPED" } });
    expect(config.projectId).toBe("p1");
    expect(mockGetProject).not.toHaveBeenCalled();
  });

  it("leaves the config alone when HELIUS_API_TOKEN is set", async () => {
    process.env.HELIUS_API_TOKEN = "hts_env-token";
    expect(await setUpLogin("jwt", {})).toMatchObject({ credential: { status: "ENV" } });
    expect(mockCreateApiToken).not.toHaveBeenCalled();
    expect(config.apiKey).toBeUndefined();
  });

  it("leaves the config alone when the deprecated HELIUS_API_KEY is set", async () => {
    process.env.HELIUS_API_KEY = "env-key";
    expect(await setUpLogin("jwt", {})).toMatchObject({ credential: { status: "ENV" } });
    expect(config.apiKey).toBeUndefined();
  });

  it("reports the project's key limit", async () => {
    mockCreateApiToken.mockRejectedValue(new HeliusHttpError(409, "HTTP 409: You have reached the max amount of keys for your plan"));
    expect(await setUpLogin("jwt", {})).toMatchObject({ credential: { status: "KEY_LIMIT" } });
    expect(config.apiKey).toBeUndefined();
  });

  it("hands over a created token it could not save", async () => {
    mockSetApiKey.mockImplementationOnce(() => { throw new Error("EACCES: permission denied"); });
    expect(await setUpLogin("jwt", {})).toMatchObject({
      credential: { status: "CREATED_NOT_SAVED", key: SECRET, tokenId: "tok-1", error: "EACCES: permission denied" },
    });
  });

  it("reports other failures without failing the login", async () => {
    mockCreateApiToken.mockRejectedValue(new HeliusHttpError(500, "HTTP 500: API token creation failed"));
    expect(await setUpLogin("jwt", {})).toMatchObject({
      credential: { status: "FAILED", error: "HTTP 500: API token creation failed" },
    });
  });
});

describe("setUpLogin: switching projects", () => {
  const A_KEY = "project-a-key";
  const forbidden = () => new HeliusHttpError(403, "HTTP 403: Forbidden");

  beforeEach(() => {
    mockListProjects.mockResolvedValue([{ id: "p1", name: "A" }, { id: "p2", name: "B" }]);
    config.projectId = "p1";
    config.apiKey = A_KEY;
  });

  it("removes A's key when B's tokens cannot be listed and none can be created", async () => {
    mockListApiTokens.mockRejectedValue(forbidden());
    mockCreateApiToken.mockRejectedValue(forbidden());
    const setup = await setUpLogin("jwt", { project: "p2" });
    expect(setup).toMatchObject({ credential: { status: "FAILED", removed: A_KEY } });
    expect(config).toEqual({ projectId: "p2" });
  });

  it("removes A's key when B is at its key limit", async () => {
    mockCreateApiToken.mockRejectedValue(new HeliusHttpError(409, "HTTP 409: You have reached the max amount of keys for your plan"));
    const setup = await setUpLogin("jwt", { project: "p2" });
    expect(setup).toMatchObject({ credential: { status: "KEY_LIMIT", removed: A_KEY } });
    expect(config).toEqual({ projectId: "p2" });
  });

  it("replaces A's key with a new token when B's tokens cannot be listed", async () => {
    mockListApiTokens.mockRejectedValue(forbidden());
    const setup = await setUpLogin("jwt", { project: "p2" });
    expect(setup).toMatchObject({ credential: { status: "CREATED", replaced: A_KEY } });
    expect(config).toEqual({ projectId: "p2", apiKey: SECRET });
  });

  it("keeps a saved key that is on B", async () => {
    mockGetProject.mockResolvedValue({ apiKeys: [{ keyId: A_KEY }] });
    expect(await setUpLogin("jwt", { project: "p2" })).toMatchObject({ credential: { status: "KEPT" } });
    expect(config.apiKey).toBe(A_KEY);
  });

  it("with --no-api-token, removes A's key unless it is on B", async () => {
    expect(await setUpLogin("jwt", { project: "p2", apiToken: false }))
      .toMatchObject({ credential: { status: "SKIPPED", removed: A_KEY } });
    expect(config.apiKey).toBeUndefined();
    expect(mockCreateApiToken).not.toHaveBeenCalled();

    config.projectId = "p1";
    config.apiKey = A_KEY;
    mockGetProject.mockResolvedValue({ apiKeys: [{ keyId: A_KEY }] });
    expect(await setUpLogin("jwt", { project: "p2", apiToken: false }))
      .toMatchObject({ credential: { status: "SKIPPED", removed: null } });
    expect(config.apiKey).toBe(A_KEY);
  });

  it("with HELIUS_API_TOKEN set, still removes A's saved key", async () => {
    process.env.HELIUS_API_TOKEN = "hts_env-token";
    expect(await setUpLogin("jwt", { project: "p2" })).toMatchObject({ credential: { status: "ENV", removed: A_KEY } });
    expect(config.apiKey).toBeUndefined();
  });

  it("without a switch, still removes a key shown to be from another project", async () => {
    mockCreateApiToken.mockRejectedValue(new HeliusHttpError(409, "HTTP 409: max keys"));
    expect(await setUpLogin("jwt", { project: "p1" })).toMatchObject({ credential: { status: "KEY_LIMIT", removed: A_KEY } });
    expect(config.apiKey).toBeUndefined();
  });

  it("without a switch, keeps a key it cannot check even when setup fails", async () => {
    mockListApiTokens.mockRejectedValue(forbidden());
    mockGetProject.mockRejectedValueOnce(new HeliusHttpError(500, "HTTP 500: boom"));
    expect(await setUpLogin("jwt", { project: "p1" })).toMatchObject({ credential: { status: "FAILED", removed: null } });
    expect(config.apiKey).toBe(A_KEY);
  });

  it("reports the removed key masked, in JSON and in print", async () => {
    mockCreateApiToken.mockRejectedValue(new HeliusHttpError(409, "HTTP 409: max keys"));
    const setup = await setUpLogin("jwt", { project: "p2" });
    const json = loginSetupJson(setup) as { credential: Record<string, unknown> };
    expect(json.credential).toEqual({ status: "KEY_LIMIT", removed: true, removedKey: "proj••••" });

    const out: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { out.push(a.join(" ")); });
    try {
      printLoginSetup(setup);
    } finally {
      log.mockRestore();
    }
    const text = out.join("\n");
    expect(text).toContain("Removed your saved key proj••••");
    expect(text).toContain("previousApiKey");
    expect(text).not.toContain(A_KEY);
  });
});

describe("loginSetupJson", () => {
  it("masks the key", async () => {
    const json = loginSetupJson(await setUpLogin("jwt", {}));
    expect(json).toEqual({
      status: "READY",
      project: { id: "p1", name: "Main" },
      credential: {
        status: "CREATED",
        key: "hts_••••WXYZ",
        tokenId: "tok-1",
        description: "Helius CLI (test-host)",
        replaced: false,
        replacedKey: null,
      },
    });
    expect(JSON.stringify(json)).not.toContain(SECRET);
  });

  it("gives the secret of a token it could not save, since it exists nowhere else", async () => {
    mockSetApiKey.mockImplementationOnce(() => { throw new Error("EACCES: permission denied"); });
    const json = loginSetupJson(await setUpLogin("jwt", {})) as { credential: Record<string, unknown> };
    expect(json.credential).toMatchObject({ status: "CREATED_NOT_SAVED", secret: SECRET, error: "EACCES: permission denied" });
  });
});

describe("printLoginSetup", () => {
  it("names the saved key it replaced, masked", async () => {
    config.apiKey = "someone-elses-key";
    const out: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { out.push(a.join(" ")); });
    try {
      printLoginSetup(await setUpLogin("jwt", {}));
    } finally {
      log.mockRestore();
    }
    const text = out.join("\n");
    expect(text).toContain("It replaces your saved key some••••");
    expect(text).toContain("kept as previousApiKey");
    expect(text).not.toContain("someone-elses-key");
    expect(text).not.toContain(SECRET);
  });

  it("prints a token it could not save, in full, once", async () => {
    mockSetApiKey.mockImplementationOnce(() => { throw new Error("EACCES: permission denied"); });
    const out: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { out.push(a.join(" ")); });
    try {
      printLoginSetup(await setUpLogin("jwt", {}));
    } finally {
      log.mockRestore();
    }
    const text = out.join("\n");
    expect(text.split(SECRET)).toHaveLength(2);
    expect(text).toContain("could not be saved");
  });

  it("reports the replaced key in JSON, masked", async () => {
    config.apiKey = "someone-elses-key";
    const json = loginSetupJson(await setUpLogin("jwt", {})) as { credential: Record<string, unknown> };
    expect(json.credential).toMatchObject({ replaced: true, replacedKey: "some••••" });
  });
});

describe("setUpLogin: project prompt", () => {
  const TWO = [{ id: "p1", name: "A" }, { id: "p2", name: "B" }];
  let isTTY: boolean | undefined;
  let rl: EventEmitter & { question: ReturnType<typeof vi.fn>; close: () => void };
  let log: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    isTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    mockListProjects.mockResolvedValue(TWO);
    rl = Object.assign(new EventEmitter(), {
      question: vi.fn(),
      close: () => rl.emit("close"),
    });
    vi.spyOn(readline, "createInterface").mockReturnValue(rl as never);
    log = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    Object.defineProperty(process.stdin, "isTTY", { value: isTTY, configurable: true });
    vi.restoreAllMocks();
  });

  it("asks which project, and uses the answer", async () => {
    rl.question.mockImplementation((_q: string, answer: (a: string) => void) => answer("2"));
    expect(await setUpLogin("jwt", {})).toMatchObject({ status: "READY", project: { id: "p2" } });
    expect(config.projectId).toBe("p2");
  });

  it("asks again after an answer that is not a project number", async () => {
    const answers = ["9", "x", "1"];
    rl.question.mockImplementation((_q: string, answer: (a: string) => void) => answer(answers.shift()!));
    expect(await setUpLogin("jwt", {})).toMatchObject({ project: { id: "p1" } });
    expect(rl.question).toHaveBeenCalledTimes(3);
  });

  it("stops asking on Ctrl-C instead of hanging", async () => {
    rl.question.mockImplementation(() => rl.emit("SIGINT"));
    expect(await setUpLogin("jwt", {})).toMatchObject({ status: "CHOOSE_PROJECT" });
    expect(config.projectId).toBeUndefined();
    expect(mockCreateApiToken).not.toHaveBeenCalled();
  });

  it("stops asking when input ends", async () => {
    rl.question.mockImplementation(() => rl.close());
    expect(await setUpLogin("jwt", {})).toMatchObject({ status: "CHOOSE_PROJECT" });
    expect(log).toHaveBeenCalled();
  });

  it("does not ask in agent-friendly --json mode", async () => {
    expect(await setUpLogin("jwt", { json: true })).toMatchObject({ status: "CHOOSE_PROJECT" });
    expect(rl.question).not.toHaveBeenCalled();
  });
});
