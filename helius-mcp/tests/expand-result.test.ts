import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchRoutedTool, expandStoredResult } from '../src/router/dispatch.js';
import { callActionHandler } from '../src/router/action-handlers.js';
import { clearStoredResults, MAX_STORED_TEXT_BYTES } from '../src/results/store.js';

vi.mock('../src/router/action-handlers.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/router/action-handlers.js')>();
  return { ...original, callActionHandler: vi.fn(original.callActionHandler) };
});

const handler = vi.mocked(callActionHandler);

const DOC = [
  '# Sender',
  'Intro paragraph.',
  '## Routing',
  'Routing details.',
  '## Tips',
  'Tip details.',
  `## Appendix\n${'a'.repeat(20_000)}TAIL`,
].join('\n\n');

function respond(text: string) {
  handler.mockResolvedValueOnce({ content: [{ type: 'text', text }] });
}

/** Dispatch with a summary so a handle comes back, and return its id and expansions. */
async function storeHandle(tool: Parameters<typeof dispatchRoutedTool>[0], params: Record<string, unknown>, text: string) {
  respond(text);
  const response = await dispatchRoutedTool(tool, { detail: 'summary', ...params }, {});
  const body = response.content[0].text;
  const resultId = body.match(/resultId:\s+(\S+)/)?.[1];
  expect(resultId, body).toBeTruthy();
  return { resultId: resultId!, expansions: body.match(/expand:\s+(.+)/)?.[1]?.split(', ') ?? [] };
}

beforeEach(() => {
  clearStoredResults();
  handler.mockReset();
});

describe('expandResult on a stored response', () => {
  it('reads a section without running the action again', async () => {
    const { resultId } = await storeHandle('heliusKnowledge', { action: 'getSenderInfo' }, DOC);
    expect(handler).toHaveBeenCalledTimes(1);

    const expanded = await expandStoredResult({ resultId, section: 'Tips' }, {});
    expect(expanded.content[0].text).toContain('Tip details.');
    expect(expanded.content[0].text).not.toContain('Routing details.');
    expect(expanded._meta).toMatchObject({ source: 'stored' });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('shows the response the summary came from, even if the source has changed since', async () => {
    const { resultId } = await storeHandle('heliusKnowledge', { action: 'getSenderInfo' }, DOC);
    respond('# Sender\n\nA newer version of the page.');

    const expanded = await expandStoredResult({ resultId, section: 'Routing' }, {});
    expect(expanded.content[0].text).toContain('Routing details.');
  });

  it('reads a range past the full-detail limit', async () => {
    const { resultId } = await storeHandle('heliusKnowledge', { action: 'getSenderInfo' }, DOC);
    const end = DOC.length;

    const expanded = await expandStoredResult({ resultId, range: `${end - 4}:${end}` }, {});
    expect(expanded.content[0].text).toBe('TAIL');
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('re-runs the action for a response too large to keep', async () => {
    const huge = `# Huge\n\n${'x'.repeat(MAX_STORED_TEXT_BYTES + 1)}`;
    const { resultId } = await storeHandle('heliusKnowledge', { action: 'getSenderInfo' }, huge);
    respond(huge);

    const expanded = await expandStoredResult({ resultId, range: '0:6' }, {});
    expect(expanded.content[0].text).toBe('# Huge');
    expect(expanded._meta).toMatchObject({ source: 'replayed' });
    expect(handler).toHaveBeenCalledTimes(2);
  });
});

describe('expandResult paging', () => {
  it('offers page and next for an action that pages by number, even when no page was passed', async () => {
    const { expansions } = await storeHandle('heliusAsset', { action: 'getAssetsByOwner', address: 'owner' }, 'page 1');
    expect(expansions).toEqual(expect.arrayContaining(['page', 'continuation']));
  });

  it('fetches the next page by number with continuation "next"', async () => {
    const { resultId } = await storeHandle('heliusAsset', { action: 'getAssetsByOwner', address: 'owner' }, 'page 1');
    respond('page 2');

    const expanded = await expandStoredResult({ resultId, continuation: 'next' }, {});
    expect(handler).toHaveBeenLastCalledWith('getAssetsByOwner', expect.objectContaining({ page: 2 }), {});
    expect(expanded.content[0].text).toContain('page 2');
  });

  it('fetches a given page', async () => {
    const { resultId } = await storeHandle('heliusAsset', { action: 'getAssetsByOwner', address: 'owner', page: 2 }, 'page 2');
    respond('page 5');

    await expandStoredResult({ resultId, page: 5 }, {});
    expect(handler).toHaveBeenLastCalledWith('getAssetsByOwner', expect.objectContaining({ page: 5 }), {});
  });

  it('refuses "next" on a result with no next page, without running anything', async () => {
    const { resultId } = await storeHandle('heliusKnowledge', { action: 'getSenderInfo' }, DOC);

    const expanded = await expandStoredResult({ resultId, continuation: 'next' }, {});
    expect(expanded.isError).toBe(true);
    expect(expanded._meta).toMatchObject({ code: 'NO_NEXT_PAGE' });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('refuses a page number for an action that does not page by number', async () => {
    const { resultId } = await storeHandle('heliusKnowledge', { action: 'getSenderInfo' }, DOC);

    const expanded = await expandStoredResult({ resultId, page: 2 }, {});
    expect(expanded._meta).toMatchObject({ code: 'NO_PAGES' });
    expect(expanded.content[0].text).toContain('getSenderInfo does not page by number.');
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('refuses a continuation other than "next", and page with continuation', async () => {
    const { resultId } = await storeHandle('heliusAsset', { action: 'getAssetsByOwner', address: 'owner' }, 'page 1');

    expect((await expandStoredResult({ resultId, continuation: 'TOKEN' }, {}))._meta).toMatchObject({ code: 'INVALID_EXPANSION' });
    expect((await expandStoredResult({ resultId, continuation: 'next', page: 3 }, {}))._meta).toMatchObject({ code: 'INVALID_EXPANSION' });
    expect(handler).toHaveBeenCalledTimes(1);
  });
});
