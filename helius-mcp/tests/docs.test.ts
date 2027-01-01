import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DOCS_INDEX,
  clearDocsCache,
  extractSections,
  fetchDoc,
  getAvailableDocTopics,
  inferDocTopic,
  maskFencedCode,
} from '../src/utils/docs.js';
import { registerDocsTools } from '../src/tools/docs.js';
import { registerSolanaKnowledgeTools } from '../src/tools/solana-knowledge.js';

// The docs live on the published Helius docs site. Every DOCS_INDEX path is
// resolved against this origin, so a wrong origin silently breaks every
// doc-backed tool at once rather than failing loudly at build time.
const DOCS_ORIGIN = 'https://www.helius.dev/docs';

/** Records the URLs fetchDoc requests, without touching the network. */
function stubFetch(body = '# doc'): string[] {
  const requested: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: unknown) => {
      requested.push(String(url));
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        text: async () => body,
      } as unknown as Response;
    })
  );
  return requested;
}

describe('DOCS_INDEX', () => {
  beforeEach(() => {
    clearDocsCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('gives every topic an llms.txt or markdown page path and a description', () => {
    for (const [key, info] of Object.entries(DOCS_INDEX)) {
      expect(info.path, key).toMatch(/^\/[\w\-/]*(llms\.txt|\.md)$/);
      expect(info.description.length, key).toBeGreaterThan(0);
    }
  });

  it('indexes the products launched since the Enhanced APIs', () => {
    for (const key of [
      'parsed-events', 'parsed-streams', 'pre-confirmations', 'preprocessed-transactions',
      'mev-protect', 'backrun-rebates', 'gatekeeper', 'admin-api', 'waas', 'privacy',
      'historical-accounts', 'troubleshoot-network',
    ]) {
      expect(DOCS_INDEX[key], key).toBeDefined();
    }
  });

  it('points gatekeeper at the FAQ, not the removed product pages', () => {
    expect(DOCS_INDEX.gatekeeper.path).toBe('/faqs/gatekeeper.md');
    expect(DOCS_INDEX['troubleshoot-network'].path).toBe('/rpc/troubleshoot-network-issues.md');
    expect(DOCS_INDEX.gatekeeper.description).not.toContain('(beta)');
  });

  it('resolves every topic against the published docs site and nowhere else', async () => {
    const requested = stubFetch();

    for (const key of getAvailableDocTopics()) {
      await fetchDoc(key);
    }

    const expected = Object.values(DOCS_INDEX).map((info) => `${DOCS_ORIGIN}${info.path}`);
    expect(requested).toHaveLength(Object.keys(DOCS_INDEX).length);
    expect(new Set(requested)).toEqual(new Set(expected));
  });
});

describe('inferDocTopic', () => {
  it('routes new products ahead of the legacy keywords that would otherwise capture them', () => {
    expect(inferDocTopic('how do I parse a transaction')).toBe('parsed-events');
    expect(inferDocTopic('parsed transaction history for an address')).toBe('parsed-events');
    expect(inferDocTopic('stream parsed transactions for a program')).toBe('parsed-events');
    expect(inferDocTopic('parsed streams websocket filters')).toBe('parsed-streams');
    expect(inferDocTopic('preconfirmation latency')).toBe('pre-confirmations');
    expect(inferDocTopic('preprocessed transaction stream')).toBe('preprocessed-transactions');
    expect(inferDocTopic('protect my swap from MEV sandwiches')).toBe('mev-protect');
    expect(inferDocTopic('earn rebates on sends')).toBe('backrun-rebates');
    expect(inferDocTopic('embedded wallet for my app')).toBe('waas');
    expect(inferDocTopic('check my project credit usage')).toBe('admin-api');
  });

  it('routes connection symptoms to network troubleshooting ahead of topic names and keywords', () => {
    expect(inferDocTopic('my rpc requests are slow')).toBe('troubleshoot-network');
    expect(inferDocTopic('getProgramAccounts keeps timing out')).toBe('troubleshoot-network');
    expect(inferDocTopic('request timeout from Brazil')).toBe('troubleshoot-network');
    expect(inferDocTopic('websocket keeps disconnecting')).toBe('troubleshoot-network');
    expect(inferDocTopic('dropped websocket connection')).toBe('troubleshoot-network');
    expect(inferDocTopic('high latency on mobile')).toBe('troubleshoot-network');
  });

  it('leaves a product phrase ahead of a symptom', () => {
    expect(inferDocTopic('preconf stream disconnects')).toBe('pre-confirmations');
  });

  it('sends transaction-landing problems to Sender, not network troubleshooting', () => {
    for (const query of [
      'my transactions are being dropped',
      'transaction timed out blockhash expired',
      'sender transactions dropped',
      'dropped transactions during congestion',
      'tx not landing',
      'blockhash not found when sending',
    ]) {
      expect(inferDocTopic(query), query).toBe('sender');
    }
  });

  it('does not treat other transaction or wallet questions as network symptoms', () => {
    expect(inferDocTopic('transaction history is slow')).toBe('parsed-events');
    expect(inferDocTopic('phantom wallet disconnect')).toBe('wallet-api');
    for (const query of ['transaction history is slow', 'phantom wallet disconnect', 'landing page timeout']) {
      expect(inferDocTopic(query), query).not.toBe('troubleshoot-network');
    }
  });

  it('routes Gatekeeper, Z2, and beta host questions to the Gatekeeper FAQ', () => {
    expect(inferDocTopic('what is gatekeeper')).toBe('gatekeeper');
    expect(inferDocTopic('should I use the z2 endpoint')).toBe('gatekeeper');
    expect(inferDocTopic('do I still need beta.helius-rpc.com')).toBe('gatekeeper');
    expect(inferDocTopic('Method not found on mainnet websocket')).toBe('gatekeeper');
  });

  it('prefers an exact topic name, longest first', () => {
    expect(inferDocTopic('enhanced-websockets filters')).toBe('enhanced-websockets');
    expect(inferDocTopic('enhanced-transactions migration')).toBe('enhanced-transactions');
  });

  it('matches "ws" only as a whole word', () => {
    expect(inferDocTopic('ws reconnect strategy')).toBe('enhanced-websockets');
    expect(inferDocTopic('show me the news')).toBeUndefined();
  });

  it('keeps the existing routes for established products', () => {
    expect(inferDocTopic('nft collection listing')).toBe('das');
    expect(inferDocTopic('grpc subscription')).toBe('laserstream');
    expect(inferDocTopic('raw shreds over udp')).toBe('shred-delivery');
    expect(inferDocTopic('submit a bundle')).toBe('sender');
  });
});

// Same shape as the `troubleshoot-network` page: a shell script whose comments
// look like h1 headings, with more of the section after the code block.
const DOC_WITH_SCRIPT = [
  '# Troubleshoot',
  '',
  '## Step 3: Compare the Routes',
  '',
  'Run this script:',
  '',
  '```bash compare-routes.sh theme={"system"}',
  '#!/usr/bin/env bash',
  '# Usage: bash compare-routes.sh',
  'set -euo pipefail',
  '```',
  '',
  'Pick the faster route.',
  '',
  '## Step 4: Trace the Path',
  '',
  'Run `mtr`.',
].join('\n');

const STEP_3 = DOC_WITH_SCRIPT.slice(
  DOC_WITH_SCRIPT.indexOf('## Step 3'),
  DOC_WITH_SCRIPT.indexOf('## Step 4')
).trimEnd();

describe('extractSections', () => {
  it('keeps a section whole when its code block has # comments', () => {
    expect(extractSections(DOC_WITH_SCRIPT, 'Step 3')?.trimEnd()).toBe(STEP_3);
    expect(
      extractSections(DOC_WITH_SCRIPT, ['step 3'], { includeLooseMatches: false })?.trimEnd()
    ).toBe(STEP_3);
  });

  it('does not take a code comment for a matching header', () => {
    expect(extractSections(DOC_WITH_SCRIPT, 'usage', { includeLooseMatches: false })).toBeNull();
    expect(extractSections(DOC_WITH_SCRIPT, 'usage')).toBe('# Usage: bash compare-routes.sh');
  });

  it('returns null for empty content or no match', () => {
    expect(extractSections('', 'step')).toBeNull();
    expect(extractSections(DOC_WITH_SCRIPT, 'webhooks')).toBeNull();
  });
});

describe('maskFencedCode', () => {
  it('leaves text without a code block unchanged', () => {
    for (const text of ['', '# Title\n\nBody', '```inline``` code\n\n## Next']) {
      expect(maskFencedCode(text)).toBe(text);
    }
  });

  it('blanks only the fenced lines and keeps line numbers', () => {
    expect(maskFencedCode('a\n```sh\n# b\n```\n# c')).toBe('a\n\n\n\n# c');
    expect(maskFencedCode('a\r\n~~~\r\n# b\r\n~~~\r\n# c')).toBe('a\r\n\n\n\n# c');
    expect(maskFencedCode('1. ```sh\n   # b\n   ```\n# c')).toBe('\n\n\n# c');
  });

  it('closes a fence only with one of the same kind and at least its length', () => {
    expect(maskFencedCode('````md\n```sh\n# a\n```\n~~~~\n# b\n````\n# c')).toBe('\n\n\n\n\n\n\n# c');
  });
});

describe('doc lookups on pages with # comments in code blocks', () => {
  type Handler = (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>;
  const handlers: Record<string, Handler> = {};
  const registry = {
    registerAction: (name: string, _desc: string, _schema: unknown, handler: Handler) => {
      handlers[name] = handler;
    },
  } as never;
  registerDocsTools(registry);
  registerSolanaKnowledgeTools(registry);

  beforeEach(() => {
    clearDocsCache();
    stubFetch(DOC_WITH_SCRIPT);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('lookupHeliusDocs returns the whole section', async () => {
    const result = await handlers.lookupHeliusDocs({ topic: 'troubleshoot-network', section: 'Step 3' });
    expect(result.content[0].text).toContain(STEP_3);
  });

  it('lookupHeliusDocs does not list code comments as available sections', async () => {
    const result = await handlers.lookupHeliusDocs({ topic: 'troubleshoot-network', section: 'webhooks' });
    expect(result.content[0].text).toContain(
      '- Troubleshoot\n- Step 3: Compare the Routes\n- Step 4: Trace the Path\n'
    );
  });

  it('searchSolanaDocs returns the whole section', async () => {
    const result = await handlers.searchSolanaDocs({ query: 'compare the routes' });
    expect(result.content[0].text).toContain(STEP_3);
  });
});
