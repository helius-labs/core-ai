import { describe, expect, it, vi } from 'vitest';
import { callActionHandler } from '../src/router/action-handlers.js';

const client = vi.hoisted(() => ({ getAssetsByOwner: vi.fn(), searchAssets: vi.fn() }));

vi.mock('../src/utils/helius.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/utils/helius.js')>();
  return {
    ...original,
    hasApiKey: vi.fn(() => true),
    getHeliusClient: vi.fn(() => client),
  };
});

const address = 'So11111111111111111111111111111111111111112';
const symbols = (count: number) => Array.from({ length: count }, (_, i) => `T${i + 1}`);

async function balances(names: string[], options: { nfts?: number; oversized?: string; maxLimit?: number; failPage?: number } = {}) {
  const tokens = names.map(symbol => ({
    id: symbol, interface: 'FungibleToken',
    token_info: { symbol, balance: 1, price_info: { total_price: 1 } },
  }));
  const mixed = [...Array(options.nfts ?? 0).fill({ interface: 'V1_NFT' }), ...tokens];
  async function fetch({ page, limit, tokenType }: { page: number; limit: number; tokenType?: string }) {
    if (page === options.failPage) throw new Error('Unavailable');
    const assets = tokenType === 'fungible' ? tokens : mixed;
    const items = assets.slice((page - 1) * limit, page * limit);
    if (options.oversized && items.some(item => item.id === options.oversized && limit > (options.maxLimit ?? 0))) {
      throw new Error('Response is too big');
    }
    return { items };
  }
  client.getAssetsByOwner.mockImplementation(fetch);
  client.searchAssets.mockImplementation(fetch);
  const result = await callActionHandler('getTokenBalances', { address }, {});
  return result.content?.[0]?.text ?? '';
}

function listed(text: string) {
  return Array.from(text.matchAll(/^- \*\*(.*?)\*\*/gm), match => match[1]);
}

describe('getTokenBalances', () => {
  it('excludes NFTs before applying the cap', async () => {
    expect(listed(await balances(['USDC', 'JUP'], { nfts: 100 }))).toEqual(['USDC', 'JUP']);
  });

  it('keeps the original range when retrying page three', async () => {
    const text = await balances(symbols(28), { oversized: 'T23', maxLimit: 2 });
    expect(listed(text)).toEqual(symbols(28));
    expect(text).toContain('**Total Value:** $28.00');
  });

  it('resumes at the first unread token when a later batch is too big', async () => {
    client.searchAssets.mockClear();
    const text = await balances(symbols(9), { oversized: 'T9', maxLimit: 1 });
    expect(listed(text)).toEqual(symbols(9));
    expect(text).toContain('**Total Value:** $9.00');

    // After tokens 1–5 succeed, read 6 alone to align the next two-token page.
    const ranges = client.searchAssets.mock.calls.map(([{ page, limit }]) => [
      (page - 1) * limit + 1, page * limit,
    ]);
    expect(ranges).toEqual([
      [1, 10], [1, 5], [6, 10], [6, 6], [7, 8], [9, 10], [9, 9], [10, 10],
    ]);
  });

  it('continues on the next aligned page after skipping an oversized singleton', async () => {
    const text = await balances(symbols(31), { oversized: 'T26' });
    expect(listed(text)).toEqual(symbols(31).filter(name => name !== 'T26'));
    expect(text).toContain('1 oversized tokens skipped');
    expect(text).toContain('**Total Value:** $30.00');
  });

  it('skips only a token that cannot fit alone', async () => {
    const text = await balances(symbols(28), { oversized: 'T24' });
    expect(listed(text)).toEqual(symbols(28).filter(name => name !== 'T24'));
    expect(text).toContain('incomplete');
  });

  it('warns about a failed page and keeps later results', async () => {
    const text = await balances(symbols(21), { failPage: 2 });
    expect(listed(text)).toEqual([...symbols(10), 'T21']);
    expect(text).toContain('incomplete');
  });

  it('ignores failed pages after the last page', async () => {
    const text = await balances(symbols(12), { failPage: 7 });
    expect(listed(text)).toEqual(symbols(12));
    expect(text).not.toContain('incomplete');
  });

  it('distinguishes missing data from an empty wallet', async () => {
    expect(await balances(['T24'], { oversized: 'T24' })).toContain('incomplete');
    expect(await balances([])).toContain('No tokens found.');
  });

  it('lists exactly one full page', async () => {
    expect(listed(await balances(symbols(10)))).toEqual(symbols(10));
  });

  it('reports the token cap', async () => {
    const text = await balances(symbols(101));
    expect(listed(text)).toEqual(symbols(100));
    expect(text).toContain('first 100 tokens');
  });
});
