import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Call sites that helius-sdk >= 3.4.1 type-checks for the first time. Before
// that, the SDK's declarations did not resolve under NodeNext and every SDK
// call here was `any`, which hid the bugs these tests pin.

const state = vi.hoisted(() => ({
  project: {} as Record<string, unknown>,
  webhookCreate: vi.fn(),
  getBalance: vi.fn(),
}));

vi.mock('../src/utils/config.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/utils/config.js')>();
  return {
    ...original,
    getJwt: vi.fn(() => 'test-jwt'),
    getSharedApiKey: vi.fn(() => undefined),
    getPreferences: vi.fn(() => ({})),
  };
});

vi.mock('helius-sdk/auth/listProjects', () => ({
  listProjects: vi.fn(async () => [{ id: 'project-1' }]),
}));
vi.mock('helius-sdk/auth/getProject', () => ({
  getProject: vi.fn(async () => state.project),
}));

vi.mock('../src/utils/helius.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/utils/helius.js')>();
  return {
    ...original,
    hasApiKey: vi.fn(() => true),
    getHeliusClient: vi.fn(() => ({
      getBalance: state.getBalance,
      webhooks: { create: state.webhookCreate },
    })),
  };
});

import { dispatchRoutedTool } from '../src/router/dispatch.js';
import type { RoutedPublicToolName } from '../src/router/action-groups.js';
import { setApiKey } from '../src/utils/helius.js';

async function call(tool: RoutedPublicToolName, action: string, params: Record<string, unknown> = {}) {
  const result = await dispatchRoutedTool(tool, { action, detail: 'full', ...params }, {}, 'full');
  return { text: result.content.map((c) => c.text).join('\n'), isError: result.isError };
}

const savedKey = process.env.HELIUS_API_KEY;

beforeEach(() => {
  setApiKey('test-key');
  state.webhookCreate.mockReset();
  state.getBalance.mockReset();
});

afterAll(() => {
  if (savedKey !== undefined) process.env.HELIUS_API_KEY = savedKey;
  setApiKey('');
});

const creditsUsage = (overrides: Record<string, number> = {}) => ({
  totalCreditsUsed: 250_000,
  remainingCredits: 750_000,
  remainingPrepaidCredits: 0,
  prepaidCreditsUsed: 0,
  overageCreditsUsed: 0,
  overageCost: 0,
  webhookUsage: 0,
  apiUsage: 0,
  rpcUsage: 0,
  rpcGPAUsage: 0,
  ...overrides,
});

describe('getAccountPlan credits', () => {
  it('reports remaining credits from creditsUsage, not 0 / 0', async () => {
    state.project = {
      subscriptionPlanDetails: { currentPlan: 'developer', upcomingPlan: 'developer', isUpgrading: false },
      creditsUsage: creditsUsage(),
    };
    const { text } = await call('heliusAccount', 'getAccountPlan');
    expect(text).toContain('**Remaining:** 750,000 / 1,000,000 (25.0% used)');
    expect(text).not.toContain('Prepaid');
  });

  it('adds a prepaid line when the project has prepaid credits', async () => {
    state.project = {
      subscriptionPlanDetails: { currentPlan: 'agent', upcomingPlan: 'agent', isUpgrading: false },
      creditsUsage: creditsUsage({ remainingPrepaidCredits: 900_000, prepaidCreditsUsed: 100_000 }),
    };
    const { text } = await call('heliusAccount', 'getAccountPlan');
    expect(text).toContain('**Prepaid:** 900,000 remaining (100,000 used)');
  });

  it('says usage is unavailable rather than printing zeros', async () => {
    state.project = {
      subscriptionPlanDetails: { currentPlan: 'free', upcomingPlan: 'free', isUpgrading: false },
    };
    const { text } = await call('heliusAccount', 'getAccountPlan');
    expect(text).toContain('Credit usage is not available');
    expect(text).not.toContain('0 / 0');
  });
});

describe('createWebhook', () => {
  it('sends transactionTypes ["ANY"] when none are given', async () => {
    state.webhookCreate.mockResolvedValueOnce({ webhookID: 'id', webhookURL: 'https://example.com/hook' });
    await call('heliusStreaming', 'createWebhook', {
      webhookURL: 'https://example.com/hook',
      webhookType: 'enhanced',
      accountAddresses: ['JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4'],
    });
    expect(state.webhookCreate).toHaveBeenCalledWith(expect.objectContaining({ transactionTypes: ['ANY'] }));
  });

  it('passes the given transactionTypes through', async () => {
    state.webhookCreate.mockResolvedValueOnce({ webhookID: 'id', webhookURL: 'https://example.com/hook' });
    await call('heliusStreaming', 'createWebhook', {
      webhookURL: 'https://example.com/hook',
      webhookType: 'enhanced',
      accountAddresses: ['JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4'],
      transactionTypes: ['SWAP'],
    });
    expect(state.webhookCreate).toHaveBeenCalledWith(expect.objectContaining({ transactionTypes: ['SWAP'] }));
  });
});

describe('getBalance', () => {
  it('rejects a malformed address as INVALID_ADDRESS without calling the RPC', async () => {
    const { text, isError } = await call('heliusWallet', 'getBalance', { address: 'notanaddress' });
    expect(isError).toBe(true);
    expect(text).toContain('Invalid Solana address');
    expect(state.getBalance).not.toHaveBeenCalled();
  });
});
