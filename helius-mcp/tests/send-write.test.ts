import { describe, it, expect, vi } from 'vitest';
import type { HeliusClient } from 'helius-sdk';
import { sendWrite } from '../src/utils/helius.js';

function fakeClient() {
  const sendTransactionWithSender = vi.fn().mockResolvedValue('sig-sender');
  const sendSmartTransaction = vi.fn().mockResolvedValue('sig-smart');
  const client = { tx: { sendTransactionWithSender, sendSmartTransaction } } as unknown as HeliusClient;
  return { client, sendTransactionWithSender, sendSmartTransaction };
}

const input = { signers: [], instructions: [] };

describe('sendWrite', () => {
  it('sends through Helius Sender on mainnet, with no region', async () => {
    const { client, sendTransactionWithSender, sendSmartTransaction } = fakeClient();

    await expect(sendWrite(client, { apiKey: 'k', network: 'mainnet-beta' }, input)).resolves.toBe('sig-sender');
    expect(sendTransactionWithSender).toHaveBeenCalledWith(input);
    expect(sendSmartTransaction).not.toHaveBeenCalled();
  });

  it('sends through sendSmartTransaction on devnet, where Sender is unavailable', async () => {
    const { client, sendTransactionWithSender, sendSmartTransaction } = fakeClient();

    await expect(sendWrite(client, { apiKey: 'k', network: 'devnet' }, input)).resolves.toBe('sig-smart');
    expect(sendSmartTransaction).toHaveBeenCalledWith(input);
    expect(sendTransactionWithSender).not.toHaveBeenCalled();
  });
});
