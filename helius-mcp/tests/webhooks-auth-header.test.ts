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

  // A 400 body is parsed as JSON before it is shown; a 500 is shown as is. The
  // quoted header is escaped in the body, so it does not appear there verbatim.
  it.each([
    ['createWebhook', 'create', config],
    ['updateWebhook', 'update', { webhookID: ID }],
  ].flatMap(([action, method, params]) => [400, 500].flatMap((status) =>
    [SECRET, 'Bearer "fixture-secret"', 'fixture-secret'].map((header) => [action, status, header, method, params] as const),
  )) as [string, number, string, 'create' | 'update', Record<string, unknown>][])(
    '%s redacts the header from a %s API error (%s)',
    async (action, status, authHeader, method, params) => {
      const body = JSON.stringify({ message: `bad authHeader: ${authHeader}, credential: ${authHeader.replace('Bearer ', '')}` });
      webhooks[method].mockRejectedValue(new Error(`HTTP error! status: ${status} - ${body}`));
      const output = await call(action, { ...params, authHeader });
      expect(webhooks[method]).toHaveBeenCalled();
      expect(output).toContain('bad authHeader: [redacted], credential: [redacted]');
      expect(output).not.toContain('fixture-secret');
    },
  );
});
