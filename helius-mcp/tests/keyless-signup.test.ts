import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Projects no longer get an API key at creation. Signup must finish with a
// keyless project and offer `createApiToken`, rather than wait for a key.

const {
  getJwtMock, getSavedProjectIdMock, setSharedApiKeyMock, clearSharedApiKeyMock, listProjectsMock, getProjectMock,
  createApiTokenMock, listApiTokensMock, signupMock, isJwtExpiredMock,
} = vi.hoisted(() => ({
  isJwtExpiredMock: vi.fn(() => false),
  getJwtMock: vi.fn<() => string | undefined>(() => 'jwt-1'),
  getSavedProjectIdMock: vi.fn<() => string | undefined>(() => undefined),
  createApiTokenMock: vi.fn(),
  listApiTokensMock: vi.fn(),
  setSharedApiKeyMock: vi.fn(),
  clearSharedApiKeyMock: vi.fn(),
  listProjectsMock: vi.fn(),
  getProjectMock: vi.fn(),
  signupMock: vi.fn(),
}));

vi.mock('../src/utils/config.js', () => ({
  getSharedApiKey: vi.fn(() => undefined),
  loadConfig: vi.fn(() => ({})),
  saveConfig: vi.fn(),
  setSharedApiKey: setSharedApiKeyMock,
  clearSharedApiKey: clearSharedApiKeyMock,
  // Like the real one: a request with its own context never gets the host's session.
  getJwt: (ctx?: unknown) => (ctx ? undefined : getJwtMock()),
  isJwtExpired: isJwtExpiredMock,
  getSavedProjectId: getSavedProjectIdMock,
  selectProject: <T extends { id: string }>(projects: T[]) =>
    projects.find((p) => p.id === getSavedProjectIdMock()) ?? projects[0],
  setJwt: vi.fn(),
  getPreferences: vi.fn(() => ({})),
  savePreferences: vi.fn(),
  keypairExistsOnDisk: vi.fn(() => false),
  loadKeypairFromDisk: vi.fn(() => null),
  saveKeypairToDisk: vi.fn(),
  SHARED_CONFIG_PATH: '',
  KEYPAIR_PATH: '',
}));

vi.mock('helius-sdk', () => ({ createHelius: vi.fn(() => ({ mock: 'helius-client' })) }));
vi.mock('helius-sdk/auth/listProjects', () => ({ listProjects: listProjectsMock }));
vi.mock('helius-sdk/auth/getProject', () => ({ getProject: getProjectMock }));
vi.mock('../src/utils/api-tokens.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/utils/api-tokens.js')>()),
  createApiToken: createApiTokenMock,
  listApiTokens: listApiTokensMock,
  defaultTokenDescription: () => 'Helius MCP (test-host)',
}));
vi.mock('helius-sdk/auth/signup', () => ({ signup: signupMock }));
vi.mock('../src/utils/helius.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/utils/helius.js')>()),
  loadSignerOrFail: vi.fn(async () => ({ secretKey: new Uint8Array(64), walletAddress: 'Wallet111' })),
}));

type Result = { content: { type: string; text: string }[]; isError?: boolean };
type Handler = (args: unknown, extra?: unknown) => Promise<Result>;

async function captureHandlers(): Promise<Record<string, Handler>> {
  const { registerAuthTools } = await import('../src/tools/auth.js');
  const handlers: Record<string, Handler> = {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  registerAuthTools({ registerAction: (...args: any[]) => { handlers[args[0]] = args[args.length - 1]; } } as any);
  return handlers;
}

const PROJECT = { id: 'proj-1', users: [{ id: 'OwnerWallet', role: 'Owner', name: '', email: '' }] };

beforeEach(async () => {
  vi.clearAllMocks();
  delete process.env.HELIUS_MCP_SHARED_CREDENTIAL;
  delete process.env.HELIUS_API_KEY;
  delete process.env.HELIUS_API_TOKEN;
  getJwtMock.mockReturnValue('jwt-1');
  isJwtExpiredMock.mockReturnValue(false);
  setSharedApiKeyMock.mockImplementation(() => {});
  getSavedProjectIdMock.mockReturnValue(undefined);
  listApiTokensMock.mockResolvedValue([]);
  listProjectsMock.mockResolvedValue([PROJECT]);
  getProjectMock.mockResolvedValue({ apiKeys: [] });
  const { setApiKey } = await import('../src/utils/helius.js');
  setApiKey('');
});

describe('signup resume with a keyless project', () => {
  it('offers a project-specific token after signup and reuses it after approval', async () => {
    const { getApiKey } = await import('../src/utils/helius.js');
    const { signup, createApiToken } = await captureHandlers();
    getSavedProjectIdMock.mockReturnValue(PROJECT.id);
    listProjectsMock.mockResolvedValue([{ ...PROJECT, id: 'other' }, PROJECT]);
    createApiTokenMock.mockResolvedValue(CREATED_TOKEN);
    const { isError, content } = await signup({ mode: 'resume', plan: 'agent' });
    const text = content[0].text;

    expect(isError).toBeFalsy();
    expect(text).toContain('Signup complete');
    expect(text).toContain('Ask the user');
    expect(text).toContain('heliusAccount');
    expect(text).toContain('{"action":"createApiToken","projectId":"proj-1"}');
    expect(text).not.toMatch(/try again/i);
    expect(createApiTokenMock).not.toHaveBeenCalled();
    expect(setSharedApiKeyMock).not.toHaveBeenCalled();

    // After approval, the project list may have changed order or the default may differ.
    getSavedProjectIdMock.mockReturnValue('other');
    const created = await createApiToken({ projectId: PROJECT.id });
    expect(created.isError).toBeFalsy();
    expect(createApiTokenMock).toHaveBeenCalledWith('jwt-1', PROJECT.id, expect.any(String));
    expect(setSharedApiKeyMock).toHaveBeenCalledWith(SECRET);
    expect(getApiKey()).toBe(SECRET);

    getSavedProjectIdMock.mockReturnValue(PROJECT.id);
    listApiTokensMock.mockResolvedValue([TOKEN]);
    const resumed = await signup({ mode: 'resume', plan: 'agent' });
    expect(resumed.isError).toBeFalsy();
    expect(resumed.content[0].text).not.toContain('createApiToken');
    expect(resumed.content[0].text).not.toContain(SECRET);
    expect(getApiKey()).toBe(SECRET);
    expect(createApiTokenMock).toHaveBeenCalledTimes(1);
  });

  it('only advises waiting while there is no project', async () => {
    listProjectsMock.mockResolvedValue([]);
    const { signup } = await captureHandlers();
    const { content } = await signup({ mode: 'resume', plan: 'agent' });
    expect(content[0].text).toMatch(/try again/i);
    expect(content[0].text).not.toContain('createApiToken');
    expect(createApiTokenMock).not.toHaveBeenCalled();
  });

  it('drops a key left from another account, so tools stop billing it', async () => {
    const { setApiKey, hasApiKey } = await import('../src/utils/helius.js');
    setApiKey('account-a-key');
    const { signup } = await captureHandlers();
    await signup({ mode: 'resume', plan: 'agent' });

    expect(hasApiKey()).toBe(false);
    expect(clearSharedApiKeyMock).toHaveBeenCalled();
  });

  it('still configures the key when the project already has one', async () => {
    const key = '1a2b3c4d-1111-2222-3333-00000000beef';
    getProjectMock.mockResolvedValue({ apiKeys: [{ keyId: key }] });
    const { signup } = await captureHandlers();
    const { content } = await signup({ mode: 'resume', plan: 'agent' });

    expect(setSharedApiKeyMock).toHaveBeenCalledWith(key);
    // Masked: the key is configured and saved, so it has no reason to enter chat.
    expect(content[0].text).toContain('1a2b…beef');
    expect(content[0].text).not.toContain(key);
  });

  it('keeps a saved token that is on the project, even when the project has a classic key', async () => {
    const { setApiKey, getApiKey } = await import('../src/utils/helius.js');
    setApiKey(SECRET);
    getProjectMock.mockResolvedValue({ apiKeys: [{ keyId: '1a2b3c4d-1111-2222-3333-00000000beef' }] });
    listApiTokensMock.mockResolvedValue([TOKEN]);
    const { signup } = await captureHandlers();
    const { content } = await signup({ mode: 'resume', plan: 'agent' });

    expect(setSharedApiKeyMock).not.toHaveBeenCalled();
    expect(clearSharedApiKeyMock).not.toHaveBeenCalled();
    expect(getApiKey()).toBe(SECRET);
    expect(content[0].text).toContain('stays configured');
  });

  it('keeps a saved key it cannot check', async () => {
    const { setApiKey, getApiKey } = await import('../src/utils/helius.js');
    setApiKey(SECRET);
    getProjectMock
      .mockResolvedValueOnce({ apiKeys: [] }) // the signup's own read
      .mockRejectedValueOnce(new Error('network down'));
    const { signup } = await captureHandlers();
    await signup({ mode: 'resume', plan: 'agent' });

    expect(clearSharedApiKeyMock).not.toHaveBeenCalled();
    expect(getApiKey()).toBe(SECRET);
  });

  it('link mode keeps a saved token on an existing account', async () => {
    const { setApiKey, getApiKey } = await import('../src/utils/helius.js');
    setApiKey(SECRET);
    listApiTokensMock.mockResolvedValue([TOKEN]);
    signupMock.mockResolvedValue({
      kind: 'already_subscribed', jwt: 'jwt-1', refId: 'r', walletAddress: 'Wallet111', projectId: 'proj-1',
      apiKey: undefined, endpoints: undefined,
    });
    const { signup } = await captureHandlers();
    await signup({ mode: 'link', plan: 'agent' });

    expect(clearSharedApiKeyMock).not.toHaveBeenCalled();
    expect(getApiKey()).toBe(SECRET);
  });

  it('link mode handles an existing account with no key', async () => {
    signupMock.mockResolvedValue({
      kind: 'already_subscribed', jwt: 'jwt-1', refId: 'r', walletAddress: 'Wallet111', projectId: 'proj-1',
      apiKey: undefined, endpoints: undefined,
    });
    const { signup } = await captureHandlers();
    const { isError, content } = await signup({ mode: 'link', plan: 'agent' });

    expect(isError).toBeFalsy();
    expect(content[0].text).toContain('Helius Account Found');
    expect(content[0].text).toContain('createApiToken');
    expect(setSharedApiKeyMock).not.toHaveBeenCalled();
  });
});

const SECRET = 'hts_abcdefghijklmnopqrstuvWXYZ';
const TOKEN = {
  apiTokenID: 'tok-0',
  status: 'active',
  projectId: 'proj-1',
  apiTokenVersion: 2,
  apiTokenSecretFirstFour: 'hts_',
  apiTokenSecretLastFour: 'WXYZ',
};
const CREATED_TOKEN = {
  apiTokenID: 'tok-1',
  status: 'active',
  projectId: 'proj-1',
  apiTokenVersion: 2,
  apiTokenDescription: 'Helius MCP (test-host)',
  apiTokenSecretFirstFour: 'hts_',
  apiTokenSecretLastFour: 'WXYZ',
  createdAt: '2026-12-21T00:00:00Z',
  apiTokenSecret: SECRET,
};

describe('createApiToken', () => {
  it('creates an API token and configures it, shown masked', async () => {
    createApiTokenMock.mockResolvedValue(CREATED_TOKEN);
    const { createApiToken } = await captureHandlers();
    const { isError, content } = await createApiToken({});

    expect(isError).toBeFalsy();
    expect(createApiTokenMock).toHaveBeenCalledWith('jwt-1', 'proj-1', 'Helius MCP (test-host)');
    expect(setSharedApiKeyMock).toHaveBeenCalledWith(SECRET);
    // Shown masked, with placeholder RPC URLs, even at creation.
    expect(content[0].text).toContain('hts_…WXYZ');
    expect(content[0].text).toContain('https://mainnet.helius-rpc.com/?api-key=YOUR_HELIUS_API_KEY');
    expect(content[0].text).not.toContain(SECRET);
  });

  it('uses the project helius login saved', async () => {
    createApiTokenMock.mockResolvedValue(CREATED_TOKEN);
    getSavedProjectIdMock.mockReturnValue('proj-2');
    listProjectsMock.mockResolvedValue([PROJECT, { ...PROJECT, id: 'proj-2' }]);
    const { createApiToken } = await captureHandlers();
    await createApiToken({});

    expect(createApiTokenMock).toHaveBeenCalledWith('jwt-1', 'proj-2', expect.any(String));
  });

  it('explains the project\'s key limit', async () => {
    createApiTokenMock.mockRejectedValue(
      Object.assign(new Error('HTTP 409: You have reached the max amount of keys for your plan'), { statusCode: 409 }),
    );
    const { createApiToken } = await captureHandlers();
    const { isError, content } = await createApiToken({});

    expect(isError).toBe(true);
    expect(content[0].text).toContain('KEY_LIMIT_REACHED');
    expect(setSharedApiKeyMock).not.toHaveBeenCalled();
  });

  it('says where the full token is, without claiming the dashboard shows it', async () => {
    createApiTokenMock.mockResolvedValue(CREATED_TOKEN);
    const { createApiToken } = await captureHandlers();
    const { content } = await createApiToken({});

    expect(content[0].text).toMatch(/dashboard does not show it again/);
    expect(content[0].text).not.toContain('shown at https://dashboard.helius.dev/api-keys');
  });

  it.each([
    [401, 'SESSION_EXPIRED', /login/],
    [403, 'FORBIDDEN', /not a plan limit/],
  ])('answers a %i from the token API itself, without plan-upgrade guidance', async (status, code, text) => {
    createApiTokenMock.mockRejectedValue(Object.assign(new Error(`HTTP ${status}: nope`), { statusCode: status }));
    const { createApiToken } = await captureHandlers();
    const { isError, content } = await createApiToken({});

    expect(isError).toBe(true);
    expect(content[0].text).toContain(code);
    expect(content[0].text).toMatch(text);
    expect(content[0].text).not.toContain('previewUpgrade');
  });

  it.each([
    ['one of the project\'s keys', () => getProjectMock.mockResolvedValue({ apiKeys: [{ keyId: 'saved-classic-key-0001' }] }), 'saved-classic-key-0001'],
    ['one of the project\'s tokens', () => listApiTokensMock.mockResolvedValue([TOKEN]), SECRET],
    ['a key it cannot check', () => getProjectMock.mockRejectedValue(new Error('network down')), 'unknown-saved-key-0001'],
  ])('does not create a token when the configured key is %s', async (_, arrange, key) => {
    const { setApiKey, getApiKey } = await import('../src/utils/helius.js');
    setApiKey(key);
    arrange();
    const { createApiToken } = await captureHandlers();
    const { isError, content } = await createApiToken({});

    expect(isError).toBe(true);
    expect(content[0].text).toContain('KEY_ALREADY_CONFIGURED');
    expect(content[0].text).not.toContain(key);
    expect(createApiTokenMock).not.toHaveBeenCalled();
    expect(getApiKey()).toBe(key);
  });

  it('does not create a token when HELIUS_API_TOKEN is a key for the project', async () => {
    process.env.HELIUS_API_TOKEN = 'env-classic-key-0001';
    getProjectMock.mockResolvedValue({ apiKeys: [{ keyId: 'env-classic-key-0001' }] });
    const { createApiToken } = await captureHandlers();
    const { content } = await createApiToken({});

    expect(content[0].text).toContain('KEY_ALREADY_CONFIGURED');
    expect(createApiTokenMock).not.toHaveBeenCalled();
  });

  describe('checks keys in the order requests use them', () => {
    const PROJECT_KEY = 'project-classic-key-0001';
    const OTHER_KEY = 'other-project-key-0001';

    beforeEach(async () => {
      const config = await import('../src/utils/config.js');
      vi.mocked(config.getSharedApiKey).mockReturnValue(undefined);
      getProjectMock.mockResolvedValue({ apiKeys: [{ keyId: PROJECT_KEY }] });
    });

    afterEach(async () => {
      const config = await import('../src/utils/config.js');
      vi.mocked(config.getSharedApiKey).mockReturnValue(undefined);
      delete process.env.HELIUS_API_TOKEN;
    });

    async function savedKey(key: string) {
      const config = await import('../src/utils/config.js');
      vi.mocked(config.getSharedApiKey).mockReturnValue(key);
    }

    it('does not create a token when HELIUS_API_TOKEN is on the project and the saved key is not', async () => {
      process.env.HELIUS_API_TOKEN = PROJECT_KEY;
      await savedKey(OTHER_KEY);
      const { getApiKey } = await import('../src/utils/helius.js');
      const { createApiToken } = await captureHandlers();
      const { content } = await createApiToken({});

      expect(content[0].text).toContain('KEY_ALREADY_CONFIGURED');
      expect(createApiTokenMock).not.toHaveBeenCalled();
      expect(getApiKey()).toBe(PROJECT_KEY);
    });

    it('switches to the saved key when it is on the project and HELIUS_API_TOKEN is not', async () => {
      process.env.HELIUS_API_TOKEN = OTHER_KEY;
      await savedKey(PROJECT_KEY);
      const { getApiKey } = await import('../src/utils/helius.js');
      const { createApiToken } = await captureHandlers();
      const { isError, content } = await createApiToken({});

      expect(isError).toBeFalsy();
      expect(createApiTokenMock).not.toHaveBeenCalled();
      expect(getApiKey()).toBe(PROJECT_KEY);
      expect(content[0].text).toContain('No token created');
      expect(content[0].text).toContain('HELIUS_API_TOKEN');
      expect(content[0].text).not.toContain(PROJECT_KEY);
      expect(content[0].text).not.toContain(OTHER_KEY);
    });

    it('creates a token when neither is on the project', async () => {
      createApiTokenMock.mockResolvedValue(CREATED_TOKEN);
      getProjectMock.mockResolvedValue({ apiKeys: [] });
      process.env.HELIUS_API_TOKEN = OTHER_KEY;
      await savedKey('another-saved-key-0001');
      const { getApiKey } = await import('../src/utils/helius.js');
      const { createApiToken } = await captureHandlers();
      const { content } = await createApiToken({});

      expect(createApiTokenMock).toHaveBeenCalled();
      expect(getApiKey()).toBe(SECRET);
      expect(content[0].text).toContain('It replaces the saved key `anot…0001`');
      expect(content[0].text).toContain('takes precedence again after a restart');
    });

    it('on signup, switches to the saved key when HELIUS_API_TOKEN is from another project', async () => {
      process.env.HELIUS_API_TOKEN = OTHER_KEY;
      await savedKey(PROJECT_KEY);
      const { getApiKey } = await import('../src/utils/helius.js');
      const { signup } = await captureHandlers();
      const { content } = await signup({ mode: 'resume', plan: 'agent' });

      expect(getApiKey()).toBe(PROJECT_KEY);
      expect(setSharedApiKeyMock).not.toHaveBeenCalled();
      expect(content[0].text).toContain('stays configured');
      expect(content[0].text).toContain('HELIUS_API_TOKEN');
    });

    it('on signup, keeps HELIUS_API_TOKEN when it is on the project', async () => {
      process.env.HELIUS_API_TOKEN = PROJECT_KEY;
      await savedKey(OTHER_KEY);
      const { getApiKey } = await import('../src/utils/helius.js');
      const { signup } = await captureHandlers();
      const { content } = await signup({ mode: 'resume', plan: 'agent' });

      expect(getApiKey()).toBe(PROJECT_KEY);
      expect(content[0].text).toContain('stays configured');
    });
  });

  it('replaces a saved key from another project, and says it was kept', async () => {
    createApiTokenMock.mockResolvedValue(CREATED_TOKEN);
    const { setApiKey, getApiKey } = await import('../src/utils/helius.js');
    setApiKey('other-account-key-0001');
    const { createApiToken } = await captureHandlers();
    const { isError, content } = await createApiToken({});

    expect(isError).toBeFalsy();
    expect(getApiKey()).toBe(SECRET);
    expect(setSharedApiKeyMock).toHaveBeenCalledWith(SECRET);
    expect(content[0].text).toContain('It replaces the saved key `othe…0001`');
    expect(content[0].text).toContain('previousApiKey');
    expect(content[0].text).not.toContain('other-account-key-0001');
  });

  it('keeps the token for the session when the config cannot be written', async () => {
    createApiTokenMock.mockResolvedValue(CREATED_TOKEN);
    setSharedApiKeyMock.mockImplementation(() => { throw new Error('EACCES'); });
    const { getApiKey } = await import('../src/utils/helius.js');
    const { createApiToken } = await captureHandlers();
    const { isError, content } = await createApiToken({});

    expect(isError).toBeFalsy();
    expect(getApiKey()).toBe(SECRET);
    expect(content[0].text).toContain('could not be saved');
    expect(content[0].text).toContain('helius-cli@latest login');
    expect(content[0].text).not.toContain(SECRET);
  });

  it('refuses without a session', async () => {
    getJwtMock.mockReturnValue(undefined);
    const { createApiToken } = await captureHandlers();
    const { isError, content } = await createApiToken({});

    expect(isError).toBe(true);
    expect(content[0].text).toContain('NOT_AUTHENTICATED');
    expect(createApiTokenMock).not.toHaveBeenCalled();
  });

  it('rejects a project the account does not have', async () => {
    const { createApiToken } = await captureHandlers();
    const { isError, content } = await createApiToken({ projectId: 'proj-other' });

    expect(isError).toBe(true);
    expect(content[0].text).toContain('PROJECT_NOT_FOUND');
    expect(createApiTokenMock).not.toHaveBeenCalled();
  });

  it('refuses under a shared credential, before creating anything', async () => {
    process.env.HELIUS_MCP_SHARED_CREDENTIAL = '1';
    const { createApiToken } = await captureHandlers();
    const { isError } = await createApiToken({});

    expect(isError).toBe(true);
    expect(createApiTokenMock).not.toHaveBeenCalled();
  });
});

describe('a signed-in session with no key', () => {
  it('getAccountStatus shows the account and offers createApiToken', async () => {
    getProjectMock.mockResolvedValue({ apiKeys: [], subscriptionPlanDetails: { currentPlan: 'agent' } });
    const { getAccountStatus } = await captureHandlers();
    const { content } = await getAccountStatus({});
    const text = content[0].text;

    expect(text).not.toContain('Not authenticated');
    expect(text).toContain('proj-1');
    expect(text).toContain('createApiToken');
  });

  it('getAccountStatus lists the project\'s keys by name with masked IDs, never the full key', async () => {
    const full1 = '1a2b3c4d-0000-0000-0000-00000000beef';
    const full2 = '5e6f7a8b-0000-0000-0000-00000000cafe';
    getProjectMock.mockResolvedValue({
      apiKeys: [{ keyId: full1, keyName: 'default' }, { keyId: full2, keyName: '' }],
      subscriptionPlanDetails: { currentPlan: 'agent' },
    });
    const { getAccountStatus } = await captureHandlers();
    const { content } = await getAccountStatus({});
    const text = content[0].text;

    expect(text).not.toContain(full1);
    expect(text).not.toContain(full2);
    expect(text).toContain('default `1a2b…beef`');
    expect(text).toContain('`5e6f…cafe`');
    expect(text).not.toContain('createApiToken');
  });

  it('getAccountStatus has the user set the key from their terminal, not paste it into chat', async () => {
    getProjectMock.mockResolvedValue({
      apiKeys: [{ keyId: '1a2b3c4d-0000-0000-0000-00000000beef', keyName: 'default' }],
      subscriptionPlanDetails: { currentPlan: 'agent' },
    });
    const { getAccountStatus } = await captureHandlers();
    const { content } = await getAccountStatus({});
    const text = content[0].text;

    expect(text).toContain('config set-api-token <token>');
    expect(text).toContain('apitokens');
    expect(text).toMatch(/do not ask the user to paste the key/i);
  });

  it('picks up a key set from the terminal on the next call, with no restart', async () => {
    const config = await import('../src/utils/config.js');
    const { hasApiKey, getApiKey } = await import('../src/utils/helius.js');
    expect(hasApiKey()).toBe(false);

    // What `helius config set-api-token` writes to the shared config.
    vi.mocked(config.getSharedApiKey).mockReturnValue('terminal-set-key');
    try {
      expect(hasApiKey()).toBe(true);
      expect(getApiKey()).toBe('terminal-set-key');
    } finally {
      vi.mocked(config.getSharedApiKey).mockReturnValue(undefined);
    }
  });

  it('rebuilds the SDK client when the saved key changes under it', async () => {
    const config = await import('../src/utils/config.js');
    const { createHelius } = await import('helius-sdk');
    const { getHeliusClient } = await import('../src/utils/helius.js');
    try {
      vi.mocked(config.getSharedApiKey).mockReturnValue('first-terminal-key');
      getHeliusClient();
      getHeliusClient();
      expect(createHelius).toHaveBeenCalledTimes(1);

      // `helius login` in a terminal saved another key.
      vi.mocked(config.getSharedApiKey).mockReturnValue('second-terminal-key');
      getHeliusClient();
      expect(createHelius).toHaveBeenCalledTimes(2);
      expect(vi.mocked(createHelius).mock.calls[1][0]).toMatchObject({ apiKey: 'second-terminal-key' });
    } finally {
      vi.mocked(config.getSharedApiKey).mockReturnValue(undefined);
    }
  });

  it('getAccountStatus caps the key list', async () => {
    const apiKeys = Array.from({ length: 7 }, (_, i) => ({ keyId: `key${i + 1}-0000-0000-0000-000000000000`, keyName: `k${i + 1}` }));
    getProjectMock.mockResolvedValue({ apiKeys, subscriptionPlanDetails: { currentPlan: 'agent' } });
    const { getAccountStatus } = await captureHandlers();
    const { content } = await getAccountStatus({});
    const text = content[0].text;

    expect(text).toContain('k5 ');
    expect(text).not.toContain('k6 ');
    expect(text).toContain('2 more');
  });

  it('getAccountStatus does not list the host\'s keys under a shared credential', async () => {
    process.env.HELIUS_MCP_SHARED_CREDENTIAL = '1';
    getProjectMock.mockResolvedValue({
      apiKeys: [{ keyId: 'host-key', keyName: 'default' }],
      subscriptionPlanDetails: { currentPlan: 'agent' },
    });
    const { getAccountStatus } = await captureHandlers();
    const { content } = await getAccountStatus({});

    expect(content[0].text).not.toContain('host-key');
  });

  it('getStarted offers createApiToken rather than a fresh signup', async () => {
    const { getStarted } = await captureHandlers();
    const { content } = await getStarted({});

    expect(content[0].text).toContain('createApiToken');
    expect(content[0].text).not.toContain('Path C');
  });
  it('getAccountStatus explains tokens it cannot read', async () => {
    getProjectMock.mockResolvedValue({ apiKeys: [], subscriptionPlanDetails: { currentPlan: 'agent' } });
    const { apiTokenSecret: _secret, ...listed } = CREATED_TOKEN;
    listApiTokensMock.mockResolvedValue([listed]);
    const { getAccountStatus } = await captureHandlers();
    const { content } = await getAccountStatus({});
    const text = content[0].text;

    expect(text).toContain('1 API token(s)');
    expect(text).toContain('config set-api-token <token>');
  });

  it('getAccountStatus reports the project helius login saved', async () => {
    getSavedProjectIdMock.mockReturnValue('proj-2');
    listProjectsMock.mockResolvedValue([PROJECT, { ...PROJECT, id: 'proj-2' }]);
    getProjectMock.mockResolvedValue({ apiKeys: [], subscriptionPlanDetails: { currentPlan: 'agent' } });
    const { getAccountStatus } = await captureHandlers();
    const { content } = await getAccountStatus({});

    expect(getProjectMock).toHaveBeenCalledWith('jwt-1', 'proj-2', expect.any(String));
    expect(content[0].text).toContain('proj-2');
  });

  it('a tool that needs a key tells a signed-in user how to get one, not to sign up', async () => {
    const { noApiKeyResponse } = await import('../src/tools/shared.js');
    const text = noApiKeyResponse().content[0].text;

    expect(text).toContain("You're signed in");
    expect(text).toContain('createApiToken');
    expect(text).toContain('helius-cli@latest login');
    expect(text).not.toContain('Call `signup`');
  });

  it('an SDK tool with no key gets the same guidance', async () => {
    const { handleToolError, NoApiKeyError } = await import('../src/utils/errors.js');
    const response = handleToolError(new NoApiKeyError('NO_API_KEY: Set HELIUS_API_KEY'), 'Error fetching assets');

    expect(response.isError).toBe(true);
    expect(response.content[0].text).toContain("You're signed in");
  });

  it('an expired session gets the general guidance, which leads with helius login', async () => {
    isJwtExpiredMock.mockReturnValue(true);
    const { noApiKeyResponse } = await import('../src/tools/shared.js');
    const text = noApiKeyResponse().content[0].text;

    expect(text).not.toContain("You're signed in");
    expect(text.indexOf('helius-cli@latest login')).toBeLessThan(text.indexOf('Sign up here'));
  });

  it('a request with its own context never gets guidance from the host\'s session', async () => {
    const { noApiKeyResponse } = await import('../src/tools/shared.js');
    const text = noApiKeyResponse({ apiKey: undefined } as never).content[0].text;

    expect(text).not.toContain("You're signed in");
  });

  it('without a session, the guidance leads with helius login for an existing account', async () => {
    getJwtMock.mockReturnValue(undefined);
    const { noApiKeyResponse } = await import('../src/tools/shared.js');
    const text = noApiKeyResponse().content[0].text;

    expect(text.indexOf('helius-cli@latest login')).toBeLessThan(text.indexOf('Sign up here'));
  });
});
