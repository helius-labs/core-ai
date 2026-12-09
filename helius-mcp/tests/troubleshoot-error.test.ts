import { beforeAll, describe, expect, it } from 'vitest';
import { registerGuideTools } from '../src/tools/guides.js';

type Handler = (args: Record<string, unknown>, extra: unknown) => Promise<{ content: Array<{ text: string }> }>;

let troubleshoot: Handler;

beforeAll(() => {
  registerGuideTools({
    registerAction: (name: string, _desc: string, _schema: unknown, handler: Handler) => {
      if (name === 'troubleshootError') troubleshoot = handler;
    },
  } as never);
});

async function explain(errorCode: string): Promise<string> {
  return (await troubleshoot({ errorCode }, {})).content[0].text;
}

describe('troubleshootError', () => {
  it('diagnoses slow or dropped requests under `network` and its symptom aliases', async () => {
    for (const code of ['network', 'Network', 'timeout', 'ETIMEDOUT', 'ECONNRESET', 'slow', '000']) {
      const text = await explain(code);
      expect(text, code).toContain('# Error network: Slow, Timing-Out, or Dropped Requests');
      expect(text, code).toContain('`lookupHeliusDocs` topic `troubleshoot-network`');
    }
  });

  it('keeps mainnet as the default and offers Z2 only after measuring', async () => {
    const text = await explain('network');
    expect(text).toContain('Keep `mainnet.helius-rpc.com` as the default');
    expect(text.indexOf('measure the Z2 route')).toBeGreaterThan(-1);
    expect(text).toContain('status.helius.dev');
  });

  it('sends -32601 on a stream method to beta.helius-rpc.com', async () => {
    const text = await explain('-32601');
    expect(text).toContain('`preconfSubscribe`');
    expect(text).toContain('`wss://beta.helius-rpc.com`');
    expect(text).toContain('`wss://beta.helius-rpc.com/fast`');
    expect(text).toContain('`lookupHeliusDocs` topic `gatekeeper`');
  });

  it('points persistent WebSocket closures at network diagnosis', async () => {
    expect(await explain('1006')).toContain('`troubleshootError` code `network`');
  });

  it('still reports an unknown code as given and points at the network guide', async () => {
    const text = await explain('E_WEIRD');
    expect(text).toContain('# Error E_WEIRD');
    expect(text).toContain('This error code is not in our database.');
    expect(text).toContain('`lookupHeliusDocs` topic `troubleshoot-network`');
  });
});
