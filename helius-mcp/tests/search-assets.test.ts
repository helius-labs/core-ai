import { beforeEach, describe, expect, it, vi } from 'vitest';
import { callActionHandler } from '../src/router/action-handlers.js';

const searchAssets = vi.hoisted(() => vi.fn());

vi.mock('../src/utils/helius.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/utils/helius.js')>();
  return {
    ...original,
    hasApiKey: vi.fn(() => true),
    getHeliusClient: vi.fn(() => ({ searchAssets })),
  };
});

const OWNER = '86xCnPeV69n6t3DnyGvkKobf9FdN2H9oiVDdaMpo2MMY';
const OTHER = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4';

beforeEach(() => {
  searchAssets.mockReset().mockResolvedValue({ items: [], total: 0 });
});

describe('searchAssets with combined filters', () => {
  it('passes authorityAddress through', async () => {
    await callActionHandler('searchAssets', { ownerAddress: OWNER, authorityAddress: OTHER }, {});
    expect(searchAssets).toHaveBeenCalledWith({ page: 1, limit: 20, ownerAddress: OWNER, authorityAddress: OTHER });
  });

  it('sends onlyVerified as creatorVerified', async () => {
    await callActionHandler('searchAssets', { ownerAddress: OWNER, creatorAddress: OTHER, onlyVerified: true }, {});
    expect(searchAssets).toHaveBeenCalledWith({
      page: 1, limit: 20, ownerAddress: OWNER, creatorAddress: OTHER, creatorVerified: true,
    });
  });

  it('leaves creatorVerified out when onlyVerified is not set', async () => {
    await callActionHandler('searchAssets', { ownerAddress: OWNER, creatorAddress: OTHER }, {});
    expect(searchAssets).toHaveBeenCalledWith({ page: 1, limit: 20, ownerAddress: OWNER, creatorAddress: OTHER });
  });
});
