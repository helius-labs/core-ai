import { beforeEach, describe, expect, it, vi } from 'vitest';
import { callActionHandler } from '../src/router/action-handlers.js';

const client = vi.hoisted(() => ({
  getSignaturesForAsset: vi.fn(),
  getNftEditions: vi.fn(),
  getAssetProofBatch: vi.fn(),
  getAsset: vi.fn(),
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
const ROOT_B = 'So11111111111111111111111111111111111111112';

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

describe('getAssetProofBatch', () => {
  it('labels each proof with its own asset when the response order differs', async () => {
    client.getAssetProofBatch.mockResolvedValueOnce({
      [ASSET_B]: { root: ROOT_B },
      [ASSET_A]: { root: ROOT_A },
    });
    const text = await run('getAssetProofBatch', { ids: [ASSET_A, ASSET_B] });
    expect(text).toContain(`1. ${ASSET_A}\n   Root: ${ROOT_A}`);
    expect(text).toContain(`2. ${ASSET_B}\n   Root: ${ROOT_B}`);
  });

  it('reports a missing proof and still returns the others', async () => {
    client.getAssetProofBatch.mockResolvedValueOnce({ [ASSET_A]: null, [ASSET_B]: { root: ROOT_B } });
    const text = await run('getAssetProofBatch', { ids: [ASSET_A, ASSET_B] });
    expect(text).toContain(`1. ${ASSET_A}\n   No proof found`);
    expect(text).toContain(`2. ${ASSET_B}\n   Root: ${ROOT_B}`);
  });
});

describe('getAsset royalty', () => {
  it.each([[420, '4.2%'], [700, '7%'], [50, '0.5%']])('prints %i basis points as %s', async (basisPoints, expected) => {
    client.getAsset.mockResolvedValueOnce({
      id: ASSET_A,
      interface: 'V1_NFT',
      royalty: { percent: basisPoints / 10_000, basis_points: basisPoints },
    });
    expect(await run('getAsset', { id: ASSET_A })).toContain(`**Royalty:** ${expected}`);
  });
});
