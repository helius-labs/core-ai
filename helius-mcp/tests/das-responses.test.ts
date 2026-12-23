import { beforeEach, describe, expect, it, vi } from 'vitest';
import { callActionHandler } from '../src/router/action-handlers.js';

const client = vi.hoisted(() => ({
  getSignaturesForAsset: vi.fn(),
  getNftEditions: vi.fn(),
}));

vi.mock('../src/utils/helius.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/utils/helius.js')>();
  return {
    ...original,
    hasApiKey: vi.fn(() => true),
    getHeliusClient: vi.fn(() => client),
  };
});

const ASSET_A = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4';
const ASSET_B = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const ROOT_A = '86xCnPeV69n6t3DnyGvkKobf9FdN2H9oiVDdaMpo2MMY';

async function run(action: string, params: Record<string, unknown>): Promise<string> {
  const result = await callActionHandler(action as never, params, {});
  expect(result.isError, result.content?.[0]?.text).not.toBe(true);
  return result.content?.[0]?.text ?? '';
}

beforeEach(() => {
  for (const mock of Object.values(client)) mock.mockReset();
});

describe('getSignaturesForAsset', () => {
  it('prints the signature and operation from each [signature, type] pair', async () => {
    client.getSignaturesForAsset.mockResolvedValueOnce({
      total: 2,
      limit: 20,
      page: 1,
      items: [['5nLi8m72bU6PBcz4', 'MintToCollectionV1'], ['323Ag4J69gagBt3n', 'Transfer']],
    });
    const text = await run('getSignaturesForAsset', { id: ASSET_A });
    expect(text).toContain('1. 5nLi8m72bU6PBcz4 (MintToCollectionV1)');
    expect(text).toContain('2. 323Ag4J69gagBt3n (Transfer)');
  });
});

describe('getNftEditions', () => {
  it('prints the edition number', async () => {
    client.getNftEditions.mockResolvedValueOnce({
      total: 1,
      editions: [{ mint: ASSET_B, edition_address: ROOT_A, edition: 7 }],
    });
    expect(await run('getNftEditions', { mint: ASSET_A })).toContain('1. Edition #7');
  });
});
