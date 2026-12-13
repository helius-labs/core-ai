import bs58 from 'bs58';
import { describe, expect, it } from 'vitest';
import { getBase64Encoder, getCompiledTransactionMessageDecoder, getTransactionDecoder } from '@solana/kit';
import {
  TOKEN_2022_PROGRAM,
  TOKEN_PROGRAM,
  assessExposure,
  buildUnsignedRevokeTransaction,
  decodeTokenAuthorityEvents,
  type LiveTokenAccount,
} from '../src/tools/wallet-exposure.js';

const OWNER = '86xCnPeV69n6t3DnyGvkKobf9FdN2H9oiVDdaMpo2MMY';
const DRAINER = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
const ACCT_A = '2miRNER2n3iNTCZmJSk5bnVgsMLjeiLtVVqjgUuhuyvd';
const ACCT_B = '8Kbb4aifqNoaahe6nXjDAxczh9ZNWA5JifDimUzAA5ZU';
const MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const DAPP = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4';

function u64(n: bigint) {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, n, true);
  return b;
}
const data = (...parts: (number | Uint8Array)[]) =>
  bs58.encode(Uint8Array.from(parts.flatMap((p) => (typeof p === 'number' ? [p] : [...p]))));

function tx(signature: string, slot: number, instructions: { programId: string; rawAccounts: string[]; rawData: string }[]) {
  return {
    signature,
    parserStatus: 'OK',
    parsed: {
      slot,
      blockTime: 1_790_000_000 + slot,
      instructions: instructions.map((ix, i) => ({ instructionIndex: i, innerInstructionIndex: null, stackHeight: 1, ...ix })),
    },
  } as never;
}

const approve = (acct: string, delegate: string, amount: bigint, program = TOKEN_PROGRAM) => ({
  programId: program, rawAccounts: [acct, delegate, OWNER], rawData: data(4, u64(amount)),
});
const approveChecked = (acct: string, delegate: string, amount: bigint) => ({
  programId: TOKEN_PROGRAM, rawAccounts: [acct, MINT, delegate, OWNER], rawData: data(13, u64(amount), 6),
});
const revoke = (acct: string) => ({ programId: TOKEN_PROGRAM, rawAccounts: [acct, OWNER], rawData: data(5) });
const setOwner = (acct: string, current: string, next: string) => ({
  programId: TOKEN_PROGRAM, rawAccounts: [acct, current], rawData: data(6, 2, 1, bs58.decode(next)),
});
const initAccount3 = (acct: string) => ({ programId: TOKEN_PROGRAM, rawAccounts: [acct, MINT], rawData: data(18, bs58.decode(OWNER)) });
const dappIx = { programId: DAPP, rawAccounts: [], rawData: data(1) };

const live = (overrides: Partial<LiveTokenAccount>): LiveTokenAccount => ({
  address: ACCT_A, mint: MINT, programId: TOKEN_PROGRAM, amount: 5_000_000n, delegate: DRAINER, delegatedAmount: 5_000_000n, ...overrides,
});

describe('decodeTokenAuthorityEvents', () => {
  it('decodes approve, approve_checked, revoke and set_authority from raw instruction data', () => {
    const events = decodeTokenAuthorityEvents([
      tx('s1', 10, [dappIx, approve(ACCT_A, DRAINER, 7n)]),
      tx('s2', 11, [approveChecked(ACCT_B, DRAINER, 9n)]),
      tx('s3', 12, [revoke(ACCT_B)]),
      tx('s4', 13, [setOwner(ACCT_A, OWNER, DRAINER)]),
    ]);
    expect(events.map((e) => e.kind)).toEqual(['approve', 'approve', 'revoke', 'setOwner']);
    expect(events[0]).toMatchObject({ tokenAccount: ACCT_A, delegate: DRAINER, amount: 7n, signature: 's1', requestedBy: [DAPP] });
    expect(events[1]).toMatchObject({ tokenAccount: ACCT_B, delegate: DRAINER, amount: 9n });
    expect(events[3]).toMatchObject({ tokenAccount: ACCT_A, previousOwner: OWNER, newOwner: DRAINER, mintTimeHandoff: false });
  });

  it('marks set_authority in the same tx as initialize_account as a mint-time handoff', () => {
    const [ev] = decodeTokenAuthorityEvents([tx('s1', 10, [initAccount3(ACCT_A), setOwner(ACCT_A, OWNER, DRAINER)])]).filter((e) => e.kind === 'setOwner');
    expect(ev).toMatchObject({ mintTimeHandoff: true });
  });

  it('ignores other programs and other token instructions', () => {
    expect(decodeTokenAuthorityEvents([tx('s1', 1, [dappIx, { programId: TOKEN_PROGRAM, rawAccounts: [ACCT_A, ACCT_B, OWNER], rawData: data(3, u64(1n)) }])])).toEqual([]);
  });
});

describe('assessExposure', () => {
  it('HIGH: live delegate over a funded account, joined to the approve that created it', () => {
    const events = decodeTokenAuthorityEvents([tx('s1', 10, [dappIx, approve(ACCT_A, DRAINER, 5_000_000n)])]);
    const r = assessExposure(OWNER, [live({})], events);
    expect(r.findings[0]).toMatchObject({ severity: 'HIGH', kind: 'liveDelegate', tokenAccount: ACCT_A, delegate: DRAINER, approvalSignature: 's1', requestedBy: [DAPP] });
    expect(r.revokable.map((a) => a.address)).toEqual([ACCT_A]);
  });

  it('MEDIUM: live delegate over an empty account (still revokable)', () => {
    const r = assessExposure(OWNER, [live({ amount: 0n })], []);
    expect(r.findings[0]).toMatchObject({ severity: 'MEDIUM' });
    expect(r.revokable).toHaveLength(1);
  });

  it('HIGH: owner of an already-owned token account was changed away from the wallet', () => {
    const r = assessExposure(OWNER, [], decodeTokenAuthorityEvents([tx('s4', 13, [setOwner(ACCT_A, OWNER, DRAINER)])]));
    expect(r.findings[0]).toMatchObject({ severity: 'HIGH', kind: 'ownerChanged', tokenAccount: ACCT_A, newOwner: DRAINER });
    expect(r.revokable).toEqual([]);
  });

  it('skips mint-time owner handoffs', () => {
    const r = assessExposure(OWNER, [], decodeTokenAuthorityEvents([tx('s1', 10, [initAccount3(ACCT_A), setOwner(ACCT_A, OWNER, DRAINER)])]));
    expect(r.findings).toEqual([]);
  });

  it('INFO: approvals that are no longer live (revoked or replaced)', () => {
    const events = decodeTokenAuthorityEvents([tx('s1', 10, [approve(ACCT_B, DRAINER, 1n)]), tx('s2', 11, [revoke(ACCT_B)])]);
    const r = assessExposure(OWNER, [], events);
    expect(r.findings).toEqual([expect.objectContaining({ severity: 'INFO', kind: 'pastApproval', tokenAccount: ACCT_B, revoked: true })]);
  });

  it('orders HIGH, then MEDIUM, then INFO', () => {
    const events = decodeTokenAuthorityEvents([tx('s0', 5, [approve(ACCT_B, DRAINER, 1n)]), tx('s1', 6, [revoke(ACCT_B)])]);
    const r = assessExposure(OWNER, [live({ address: 'C'.repeat(32), amount: 0n }), live({})], events);
    expect(r.findings.map((f) => f.severity)).toEqual(['HIGH', 'MEDIUM', 'INFO']);
  });
});

describe('buildUnsignedRevokeTransaction', () => {
  it('builds one revoke per account under the right token program, paid by the owner, with no signatures', () => {
    const wire = buildUnsignedRevokeTransaction(OWNER, [
      { address: ACCT_A, programId: TOKEN_PROGRAM },
      { address: ACCT_B, programId: TOKEN_2022_PROGRAM },
    ], { blockhash: 'EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N', lastValidBlockHeight: 100n });

    const decoded = getTransactionDecoder().decode(getBase64Encoder().encode(wire));
    expect(Object.values(decoded.signatures).every((s) => s === null)).toBe(true);
    const msg = getCompiledTransactionMessageDecoder().decode(decoded.messageBytes);
    expect(msg.staticAccounts[0]).toBe(OWNER);
    expect(msg.instructions).toHaveLength(2);
    const programs = msg.instructions.map((ix) => msg.staticAccounts[ix.programAddressIndex]);
    expect(programs).toEqual([TOKEN_PROGRAM, TOKEN_2022_PROGRAM]);
    expect(msg.instructions.map((ix) => [...(ix.data ?? [])])).toEqual([[5], [5]]);
  });

  it('refuses to build an empty transaction', () => {
    expect(() => buildUnsignedRevokeTransaction(OWNER, [], { blockhash: 'EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N', lastValidBlockHeight: 1n })).toThrow();
  });
});
