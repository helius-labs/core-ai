import { beforeEach, describe, expect, it, vi } from 'vitest';
import { callActionHandler } from '../src/router/action-handlers.js';

const client = vi.hoisted(() => ({
  getTokenLargestAccounts: vi.fn(),
  getMultipleAccounts: vi.fn(),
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

const mint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const account = (info: object) => ({ data: { parsed: { info } } });

async function holders(): Promise<string> {
  const result = await callActionHandler('getTokenHolders', { mint }, {});
  return result.content?.[0]?.text ?? '';
}

describe('getTokenHolders', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    client.getAsset.mockResolvedValue({ token_info: { symbol: 'USDC' } });
  });

  it('lists the owners of the largest token accounts', async () => {
    client.getTokenLargestAccounts.mockResolvedValue({
      value: [
        { address: 'AccountA', amount: '2500000', decimals: 6 },
        { address: 'AccountB', amount: '1000000', decimals: 6 },
        { address: 'AccountC', amount: '500000', decimals: 6 },
        { address: 'AccountD', amount: '0', decimals: 6 },
      ],
    });
    client.getMultipleAccounts.mockResolvedValue({
      value: [
        account({ owner: 'OwnerA', state: 'frozen' }),
        account({ owner: 'OwnerB', state: 'initialized', delegatedAmount: { amount: '1' } }),
        null,
      ],
    });

    const lines = (await holders()).split('\n').slice(2);

    expect(client.getTokenLargestAccounts).toHaveBeenCalledWith(mint);
    expect(client.getMultipleAccounts).toHaveBeenCalledWith(['AccountA', 'AccountB', 'AccountC'], { encoding: 'jsonParsed' });
    expect(lines).toEqual([
      '1. **OwnerA** — 2.5 USDC [Frozen]',
      '2. **OwnerB** — 1 USDC [Delegated]',
      '3. **token account AccountC** — 0.5 USDC',
    ]);
  });

  it('reports a token nobody holds', async () => {
    client.getTokenLargestAccounts.mockResolvedValue({ value: [] });

    expect(await holders()).toContain('No holders found.');
    expect(client.getMultipleAccounts).not.toHaveBeenCalled();
  });
});
