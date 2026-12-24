import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiToken, isKeyLimitError, listApiTokens, matchesToken, type ApiToken } from "./api-tokens.js";
import { HeliusHttpError } from "./helius.js";

const fetchMock = vi.fn();

function respond(status: number, body: unknown) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  delete process.env.HELIUS_API_URL;
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.HELIUS_API_URL;
});

const TOKEN: ApiToken = {
  apiTokenID: "tok-1",
  status: "active",
  projectId: "p1",
  apiTokenVersion: 2,
  apiTokenDescription: "CI",
  apiTokenSecretFirstFour: "hts_",
  apiTokenSecretLastFour: "WXYZ",
  createdAt: "2026-12-21T00:00:00Z",
};

describe("api tokens client", () => {
  it("creates a token on the dashboard API with the session JWT", async () => {
    fetchMock.mockResolvedValue(respond(201, { ...TOKEN, apiTokenSecret: "hts_secret" }));
    const token = await createApiToken("jwt-1", "p/1", "CI");

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://dev-api.helius.xyz/v0/projects/p%2F1/api-tokens");
    expect(init.method).toBe("POST");
    expect(init.headers.Authorization).toBe("Bearer jwt-1");
    expect(JSON.parse(init.body)).toEqual({ apiTokenDescription: "CI" });
    expect(token.apiTokenSecret).toBe("hts_secret");
  });

  it("honors HELIUS_API_URL like helius-sdk does", async () => {
    process.env.HELIUS_API_URL = "https://staging.example/";
    fetchMock.mockResolvedValue(respond(200, []));
    await listApiTokens("jwt-1", "p1");
    expect(fetchMock.mock.calls[0][0]).toBe("https://staging.example/v0/projects/p1/api-tokens");
  });

  it("throws the API's message with its status", async () => {
    fetchMock.mockResolvedValue(respond(409, {
      message: "You have reached the max amount of keys for your plan",
      error: "Conflict",
      statusCode: 409,
    }));
    const error = await createApiToken("jwt-1", "p1", "CI").catch((e) => e);
    expect(error).toBeInstanceOf(HeliusHttpError);
    expect(error.message).toBe("HTTP 409: You have reached the max amount of keys for your plan");
    expect(isKeyLimitError(error)).toBe(true);
  });

  it("refuses a creation response without a secret", async () => {
    fetchMock.mockResolvedValue(respond(201, TOKEN));
    await expect(createApiToken("jwt-1", "p1", "CI")).rejects.toThrow(/Unexpected response/);
  });

  it("matches a secret to a token by the ends the API shows", () => {
    expect(matchesToken("hts_abcdefWXYZ", [TOKEN])).toBe(true);
    expect(matchesToken("hts_abcdefWXYA", [TOKEN])).toBe(false);
    expect(matchesToken("hts_abcdefWXYZ", [{ ...TOKEN, status: "disabled" }])).toBe(false);
  });
});
