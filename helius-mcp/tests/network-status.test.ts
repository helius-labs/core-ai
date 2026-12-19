import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// getNetworkStatus used Promise.all, so one hung call (getSupply) failed the
// whole tool even though epoch, TPS and version answered.

const state = vi.hoisted(() => ({
  getEpochInfo: vi.fn(),
  getSupply: vi.fn(),
  getVersion: vi.fn(),
  getRecentPerformanceSamples: vi.fn(),
}));

vi.mock('../src/utils/config.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/utils/config.js')>();
  return {
    ...original,
    getSharedApiKey: vi.fn(() => undefined),
    getPreferences: vi.fn(() => ({})),
  };
});

vi.mock('../src/utils/helius.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/utils/helius.js')>();
  return {
    ...original,
    hasApiKey: vi.fn(() => true),
    getHeliusClient: vi.fn(() => state),
  };
});

import { dispatchRoutedTool } from '../src/router/dispatch.js';
import { setApiKey } from '../src/utils/helius.js';

async function call() {
  const result = await dispatchRoutedTool('heliusChain', { action: 'getNetworkStatus', detail: 'full' }, {}, 'full');
  return { text: result.content.map((c) => c.text).join('\n'), isError: result.isError };
}

const savedKey = process.env.HELIUS_API_KEY;

beforeEach(() => {
  setApiKey('test-key');
  state.getEpochInfo.mockReset().mockResolvedValue({
    epoch: 900n, slotIndex: 1000n, slotsInEpoch: 432000n, absoluteSlot: 388_801_000n, blockHeight: 366_000_000n,
  });
  state.getSupply.mockReset().mockResolvedValue({
    value: { total: 600_000_000_000_000_000n, circulating: 550_000_000_000_000_000n, nonCirculating: 50_000_000_000_000_000n },
  });
  state.getVersion.mockReset().mockResolvedValue({ 'solana-core': '4.5.0' });
  state.getRecentPerformanceSamples.mockReset().mockResolvedValue([
    { samplePeriodSecs: 60, numTransactions: 240_000n, numNonVoteTransactions: 60_000n },
  ]);
});

afterAll(() => {
  if (savedKey !== undefined) process.env.HELIUS_API_KEY = savedKey;
  setApiKey('');
});

describe('getNetworkStatus partial results', () => {
  it('shows every section when all calls succeed', async () => {
    const { text, isError } = await call();
    expect(isError).toBeFalsy();
    expect(text).toContain('**Epoch:**');
    expect(text).toContain('**SOL Supply:**');
    expect(text).toContain('**Cluster Version:** 4.5.0');
    expect(text).not.toContain('Unavailable');
  });

  it('still returns the other sections when getSupply fails', async () => {
    state.getSupply.mockRejectedValue(new Error('Request timed out after 30000ms (getSupply)'));
    const { text, isError } = await call();
    expect(isError).toBeFalsy();
    expect(text).toContain('**Epoch:**');
    expect(text).toContain('**TPS');
    expect(text).toContain('**Cluster Version:** 4.5.0');
    expect(text).not.toContain('**SOL Supply:**');
    expect(text).toContain('**Unavailable:**\n- SOL supply: Request timed out after 30000ms (getSupply)');
  });

  it('keeps the HTTP guidance when some calls are rate limited', async () => {
    const err = new Error('HTTP 429: Too Many Requests');
    state.getSupply.mockRejectedValue(err);
    state.getVersion.mockRejectedValue(err);
    state.getRecentPerformanceSamples.mockRejectedValue(err);
    const { text, isError } = await call();
    expect(isError).toBeFalsy();
    expect(text).toContain('**Epoch:**');
    expect(text).toContain('- SOL supply: HTTP 429: Too Many Requests');
    expect(text).toContain('- Cluster version: HTTP 429: Too Many Requests');
    expect(text).toContain('- TPS: HTTP 429: Too Many Requests');
    // One guidance paragraph, not one per failed call
    expect(text.match(/Rate limited\./g)).toHaveLength(1);
  });

  it('returns an error when every call fails', async () => {
    const err = new Error('network down');
    state.getEpochInfo.mockRejectedValue(err);
    state.getSupply.mockRejectedValue(err);
    state.getVersion.mockRejectedValue(err);
    state.getRecentPerformanceSamples.mockRejectedValue(err);
    const { isError } = await call();
    expect(isError).toBe(true);
  });
});
