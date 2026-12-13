import bs58 from 'bs58';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const scan = vi.hoisted(() => vi.fn());
const rpc = vi.hoisted(() => vi.fn());

vi.mock('../src/utils/helius.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/utils/helius.js')>();
  return {
    ...original,
    hasApiKey: vi.fn(() => true),
    getNetwork: vi.fn(() => 'mainnet-beta'),
    rpcRequest: rpc,
    getHeliusClient: vi.fn(() => ({ parsedEvents: { scan } })),
  };
});

import { callActionHandler } from '../src/router/action-handlers.js';
import { getNetwork } from '../src/utils/helius.js';
import { TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from '../src/tools/wallet-exposure.js';

const OWNER = '86xCnPeV69n6t3DnyGvkKobf9FdN2H9oiVDdaMpo2MMY';
const DRAINER = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
const ACCT = '2miRNER2n3iNTCZmJSk5bnVgsMLjeiLtVVqjgUuhuyvd';
const MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const DAPP = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4';

const approveData = (() => { const b = new Uint8Array(9); b[0] = 4; new DataView(b.buffer).setBigUint64(1, 5_000_000n, true); return bs58.encode(b); })();
const approveTx = {
  signature: 'APPROVE_SIG',
  parserStatus: 'OK',
  parsed: { slot: 100, blockTime: 1_790_000_000, instructions: [
    { instructionIndex: 0, innerInstructionIndex: null, stackHeight: 1, programId: DAPP, rawAccounts: [], rawData: '2' },
    { instructionIndex: 1, innerInstructionIndex: null, stackHeight: 1, programId: TOKEN_PROGRAM, rawAccounts: [ACCT, DRAINER, OWNER], rawData: approveData },
  ] },
};
const scanSummary = (credits: number) => ({ stoppedOn: 'windowEnd', scannedTransactions: 900, matchedTransactions: 1, scannedThrough: { slot: 1, blockTime: 1 }, creditsCharged: credits });

function liveAccounts(programId: string, delegated: boolean) {
  if (programId !== TOKEN_PROGRAM) return { value: [] };
  return { value: [{ pubkey: ACCT, account: { data: { parsed: { info: {
    mint: MINT, owner: OWNER,
    tokenAmount: { amount: '5000000', decimals: 6, uiAmountString: '5' },
    ...(delegated ? { delegate: DRAINER, delegatedAmount: { amount: '5000000', decimals: 6, uiAmountString: '5' } } : {}),
  } } } } }] };
}

function mockRpc(delegated = true) {
  rpc.mockImplementation(async (method: string, params: unknown[]) => {
    if (method === 'getTokenAccountsByOwner') return liveAccounts((params[1] as { programId: string }).programId, delegated);
    if (method === 'getLatestBlockhash') return { value: { blockhash: 'EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N', lastValidBlockHeight: 123 } };
    throw new Error(`unexpected ${method}`);
  });
}

async function run(params: Record<string, unknown>) {
  const result = await callActionHandler('auditWalletExposure', params, {});
  return { text: result.content?.[0]?.text ?? '', isError: result.isError };
}

beforeEach(() => {
  scan.mockReset();
  rpc.mockReset();
  vi.mocked(getNetwork).mockReturnValue('mainnet-beta');
});

describe('auditWalletExposure', () => {
  it('joins a live delegate to its approval, flags HIGH, and returns an unsigned revoke', async () => {
    mockRpc();
    scan.mockResolvedValueOnce({ data: [approveTx], scan: scanSummary(12) });
    const { text, isError } = await run({ address: OWNER });

    expect(isError).toBeFalsy();
    expect(text).toContain('HIGH');
    expect(text).toContain(DRAINER);
    expect(text).toContain('APPROVE_SIG');
    expect(text).toContain(DAPP);
    expect(text).toMatch(/unsigned/i);
    expect(text).toMatch(/Credits charged:\*\* 12/);

    const req = scan.mock.calls[0][0];
    expect(req.address).toBe(OWNER);
    expect(req.match.programs).toEqual([
      { programId: TOKEN_PROGRAM, discriminators: ['04', '05', '06', '0d'] },
      { programId: TOKEN_2022_PROGRAM, discriminators: ['04', '05', '06', '0d'] },
    ]);
  });

  it('keeps paginating while a paginationToken is returned, even on empty pages', async () => {
    mockRpc();
    scan
      .mockResolvedValueOnce({ data: [], scan: scanSummary(11), paginationToken: 'p2' })
      .mockResolvedValueOnce({ data: [approveTx], scan: scanSummary(11) });
    const { text } = await run({ address: OWNER });
    expect(scan).toHaveBeenCalledTimes(2);
    expect(scan.mock.calls[1][0].paginationToken).toBe('p2');
    expect(text).toContain('APPROVE_SIG');
  });

  it('stops at the credit cap and says the history scan is incomplete', async () => {
    mockRpc();
    scan.mockResolvedValue({ data: [], scan: scanSummary(30), paginationToken: 'more' });
    const { text } = await run({ address: OWNER, maxCredits: 50 });
    expect(scan).toHaveBeenCalledTimes(2);
    expect(text).toMatch(/incomplete/i);
  });

  it('clean wallet: no findings, no revoke transaction, no blockhash fetch', async () => {
    mockRpc(false);
    scan.mockResolvedValueOnce({ data: [], scan: scanSummary(10) });
    const { text } = await run({ address: OWNER });
    expect(text).toMatch(/No live delegates/i);
    expect(rpc.mock.calls.some(([m]) => m === 'getLatestBlockhash')).toBe(false);
  });

  it('is mainnet only', async () => {
    vi.mocked(getNetwork).mockReturnValue('devnet');
    const { isError, text } = await run({ address: OWNER });
    expect(isError).toBe(true);
    expect(text).toMatch(/mainnet/i);
    expect(scan).not.toHaveBeenCalled();
  });

  it('rejects an invalid address before spending credits', async () => {
    const { isError } = await run({ address: 'not-an-address' });
    expect(isError).toBe(true);
    expect(scan).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });
});
