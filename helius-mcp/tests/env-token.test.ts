import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { envApiToken, resetEnvTokenWarning } from '../src/utils/env-token.js';

const saved = { token: process.env.HELIUS_API_TOKEN, key: process.env.HELIUS_API_KEY };
let stderr: ReturnType<typeof vi.spyOn>;
let stdout: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  resetEnvTokenWarning();
  delete process.env.HELIUS_API_TOKEN;
  delete process.env.HELIUS_API_KEY;
  stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
  stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  if (saved.token === undefined) delete process.env.HELIUS_API_TOKEN; else process.env.HELIUS_API_TOKEN = saved.token;
  if (saved.key === undefined) delete process.env.HELIUS_API_KEY; else process.env.HELIUS_API_KEY = saved.key;
});

describe('envApiToken', () => {
  it('reads HELIUS_API_TOKEN without a warning', () => {
    process.env.HELIUS_API_TOKEN = 'hts_token';
    expect(envApiToken()).toBe('hts_token');
    expect(stderr).not.toHaveBeenCalled();
  });

  it('prefers HELIUS_API_TOKEN over HELIUS_API_KEY', () => {
    process.env.HELIUS_API_TOKEN = 'hts_token';
    process.env.HELIUS_API_KEY = 'old-key';
    expect(envApiToken()).toBe('hts_token');
  });

  it('still reads HELIUS_API_KEY, warning once on stderr, never stdout', () => {
    process.env.HELIUS_API_KEY = 'old-key';
    expect(envApiToken()).toBe('old-key');
    expect(envApiToken()).toBe('old-key');
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(stderr).toHaveBeenCalledWith(expect.stringMatching(/HELIUS_API_KEY is deprecated.*HELIUS_API_TOKEN/));
    expect(stdout).not.toHaveBeenCalled();
  });

  it('is undefined when neither is set', () => {
    expect(envApiToken()).toBeUndefined();
  });
});
