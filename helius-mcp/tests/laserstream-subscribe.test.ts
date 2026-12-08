import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/utils/config.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/utils/config.js')>();
  return { ...original, getSharedApiKey: vi.fn(() => undefined) };
});
import { dispatchRoutedTool } from '../src/router/dispatch.js';
import { setApiKey, setNetwork } from '../src/utils/helius.js';

/**
 * laserstreamSubscribe prints code the model pastes into a project, so it has
 * to run against the published `helius-laserstream` SDK as written.
 */

const JUP = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4';

async function subscribeText(params: Record<string, unknown>) {
  const result = await dispatchRoutedTool('heliusStreaming', { action: 'laserstreamSubscribe', detail: 'full', ...params }, {});
  return { text: result.content.map((c) => c.text).join('\n'), isError: result.isError };
}

function exampleCode(text: string): string {
  const match = text.match(/```typescript\n([\s\S]*?)```/);
  expect(match, text).not.toBeNull();
  return match![1];
}

beforeEach(() => {
  setApiKey('0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0');
  setNetwork('mainnet-beta');
});

afterAll(() => setApiKey(''));

describe('laserstreamSubscribe example code', () => {
  it('imports the published SDK package', async () => {
    const { text, isError } = await subscribeText({ transactionAccountInclude: [JUP] });
    expect(isError, text).toBeFalsy();
    expect(text).toContain('from "helius-laserstream"');
    expect(text).toContain('npm install helius-laserstream');
    expect(text).not.toContain('@helius/laserstream');
  });

  it('keys every filter by a filter name, as the subscribe request maps require', async () => {
    const { text } = await subscribeText({
      subscribeSlots: true,
      subscribeAccounts: [JUP],
      transactionAccountInclude: [JUP],
      subscribeBlocks: true,
      subscribeBlocksMeta: true,
      subscribeEntries: true,
    });
    const code = exampleCode(text);
    expect(code).toContain('"slots":{"helius-mcp":{');
    expect(code).toContain(`"accounts":{"helius-mcp":{"account":["${JUP}"]}}`);
    expect(code).toContain(`"transactions":{"helius-mcp":{"accountInclude":["${JUP}"]}}`);
    expect(code).toContain('"blocks":{"helius-mcp":{}}');
    expect(code).toContain('"blocksMeta":{"helius-mcp":{}}');
    expect(code).toContain('"entry":{"helius-mcp":{}}');
    expect(code).not.toContain('"entries"');
  });

  it('passes commitment as the SDK enum and fromSlot as a number', async () => {
    const { text } = await subscribeText({ transactionAccountInclude: [JUP], commitment: 'confirmed', fromSlot: '400000000' });
    const code = exampleCode(text);
    expect(code).toContain('import { subscribe, CommitmentLevel } from "helius-laserstream";');
    expect(code).toContain('"commitment":CommitmentLevel.CONFIRMED');
    expect(code).toContain('"fromSlot":400000000');
    expect(code).not.toContain('"fromSlot":"400000000"');
  });

  it('imports only subscribe when no commitment is set', async () => {
    const { text } = await subscribeText({ transactionAccountInclude: [JUP] });
    expect(exampleCode(text)).toContain('import { subscribe } from "helius-laserstream";');
  });
});

describe('laserstreamSubscribe replay warnings', () => {
  it('points a fromSlot at subscribeReplayInfo instead of a fixed slot count', async () => {
    const { text } = await subscribeText({ transactionAccountInclude: [JUP], fromSlot: '400000000' });
    expect(text).toContain('subscribeReplayInfo()');
    expect(text).not.toMatch(/\d{3},\d{3} slots/);
  });

  it('warns that genesis is out of range without quoting a slot count', async () => {
    const { text } = await subscribeText({ transactionAccountInclude: [JUP], fromSlot: '0' });
    expect(text).toContain('fromSlot is 0 (genesis)');
    expect(text).toContain('about the last 48 hours');
    expect(text).not.toContain('432,000');
  });
});
