import { beforeEach, describe, expect, it, vi } from 'vitest';

const webhooks = vi.hoisted(() => ({ get: vi.fn(), create: vi.fn(), update: vi.fn() }));

vi.mock('../src/utils/helius.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/utils/helius.js')>();
  return {
    ...original,
    hasApiKey: vi.fn(() => true),
    getHeliusClient: vi.fn(() => ({ webhooks })),
  };
});

import { dispatchRoutedTool } from '../src/router/dispatch.js';

const SECRET = 'Bearer fixture-secret';
const ID = '0e8250a1-ceec-4757-ad69-cc6473085bfa';
const config = {
  webhookURL: 'https://example.com/hook',
  webhookType: 'enhanced',
  accountAddresses: ['JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4'],
  transactionTypes: ['SWAP'],
};

async function call(action: string, params: Record<string, unknown>) {
  const result = await dispatchRoutedTool('heliusStreaming', { action, detail: 'full', ...params }, {});
  return JSON.stringify(result);
}

beforeEach(() => {
  for (const method of Object.values(webhooks)) method.mockReset().mockResolvedValue({ webhookID: ID, ...config });
});

describe('webhook authHeader', () => {
  it('updateWebhook sends a new header with the rest of the webhook, and does not print it', async () => {
    const output = await call('updateWebhook', { webhookID: ID, webhookURL: 'https://example.com/new', authHeader: SECRET });
    expect(webhooks.update).toHaveBeenCalledWith(ID, { ...config, webhookURL: 'https://example.com/new', authHeader: SECRET });
    expect(output).not.toContain(SECRET);
  });

  it('updateWebhook leaves the header out when none is given, which keeps the saved one', async () => {
    await call('updateWebhook', { webhookID: ID, transactionTypes: ['NFT_SALE'] });
    expect(webhooks.update).toHaveBeenCalledWith(ID, { ...config, transactionTypes: ['NFT_SALE'] });
  });

  it('createWebhook sends the header, and does not print it', async () => {
    const output = await call('createWebhook', { ...config, authHeader: SECRET });
    expect(webhooks.create).toHaveBeenCalledWith({ ...config, authHeader: SECRET });
    expect(output).not.toContain(SECRET);
  });

  it('createWebhook leaves the header out when none is given', async () => {
    await call('createWebhook', config);
    expect(webhooks.create).toHaveBeenCalledWith(config);
  });

  it.each([
    ['createWebhook', 'empty', config, ''],
    ['createWebhook', 'whitespace-only', config, ' \t'],
    ['updateWebhook', 'empty', { webhookID: ID }, ''],
    ['updateWebhook', 'whitespace-only', { webhookID: ID }, ' \t'],
  ])('%s rejects an %s header before any API call', async (action, _kind, params, authHeader) => {
    const output = await call(action, { ...params, authHeader });
    expect(output).toContain('authHeader must not be blank');
    for (const method of Object.values(webhooks)) expect(method).not.toHaveBeenCalled();
  });
});
