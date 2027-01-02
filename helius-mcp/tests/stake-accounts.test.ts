import { expect, it, vi } from 'vitest';
import { callActionHandler } from '../src/router/action-handlers.js';

const client = vi.hoisted(() => ({
  getEpochInfo: vi.fn(async () => ({ epoch: 900n })),
  stake: { getHeliusStakeAccounts: vi.fn() },
}));

vi.mock('../src/utils/helius.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/utils/helius.js')>();
  return {
    ...original,
    hasApiKey: vi.fn(() => true),
    getHeliusClient: vi.fn(() => client),
  };
});

it.each([
  ['18446744073709551615', 'Active'],
  ['901', 'Deactivating'],
  ['900', 'Deactivating'],
  ['899', 'Inactive'],
])('shows stake with deactivation epoch %s as %s in epoch 900', async (deactivationEpoch, status) => {
  const delegation = { activationEpoch: '800', deactivationEpoch, stake: '1000000000' };
  client.stake.getHeliusStakeAccounts.mockResolvedValue([
    { pubkey: 'StakeAccount', account: { lamports: 1_000_000_000n, data: { parsed: { info: { stake: { delegation } } } } } },
  ]);

  const result = await callActionHandler('getStakeAccounts', { wallet: 'So11111111111111111111111111111111111111112' }, {});

  expect(result.content?.[0]?.text).toContain(`**Status:** ${status}\n`);
});
