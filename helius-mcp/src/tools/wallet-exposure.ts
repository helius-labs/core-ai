import bs58 from 'bs58';
import {
  address,
  appendTransactionMessageInstructions,
  blockhash as toBlockhash,
  compileTransaction,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from '@solana/kit';
import { getRevokeInstruction } from '@solana-program/token';
import type { ParsedTransactionResult } from 'helius-sdk/parsedEvents/types';
import { z } from 'zod';
import type { ActionRegistry } from '../router/action-registry.js';
import { getHeliusClient, getNetwork, hasApiKey, rpcRequest } from '../utils/helius.js';
import { formatAddress, formatTimestamp } from '../utils/formatters.js';
import { handleToolError, http400Error, isValidAddressFormat, mcpError, mcpText } from '../utils/errors.js';
import { contextFromExtra } from '../utils/request-context.js';
import { noApiKeyResponse } from './shared.js';

/**
 * Wallet exposure audit: join a wallet's live SPL Token / Token-2022 delegates to the
 * approve / set_authority history that created them, score the risk, and plan an unsigned
 * revoke. Pure functions here; the action handler lives in `registerWalletExposureTools`.
 */

export const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const TOKEN_PROGRAMS = new Set([TOKEN_PROGRAM, TOKEN_2022_PROGRAM]);

/** SPL Token instruction discriminators (shared by Token-2022). */
export const IX = {
  initializeAccount: 1,
  approve: 4,
  revoke: 5,
  setAuthority: 6,
  approveChecked: 13,
  initializeAccount2: 16,
  initializeAccount3: 18,
} as const;
const INIT_ACCOUNT = new Set<number>([IX.initializeAccount, IX.initializeAccount2, IX.initializeAccount3]);
/** `AuthorityType::AccountOwner` in SetAuthority. */
const AUTHORITY_ACCOUNT_OWNER = 2;

/** Max revoke instructions per transaction (stays well under the 1232-byte limit). */
export const MAX_REVOKES_PER_TX = 20;

interface EventBase { signature: string; slot: number; blockTime: number | null; programId: string; tokenAccount: string; requestedBy: string[] }
export type AuthorityEvent =
  | (EventBase & { kind: 'approve'; delegate: string; amount: bigint })
  | (EventBase & { kind: 'revoke' })
  | (EventBase & { kind: 'setOwner'; previousOwner: string; newOwner: string | null; mintTimeHandoff: boolean });

export interface LiveTokenAccount {
  address: string;
  mint: string;
  programId: string;
  amount: bigint;
  delegate: string | null;
  delegatedAmount: bigint;
  decimals?: number;
}

export type Severity = 'HIGH' | 'MEDIUM' | 'INFO';
export type Finding =
  | { severity: Severity; kind: 'liveDelegate'; tokenAccount: string; mint: string; programId: string; delegate: string; balance: bigint; delegatedAmount: bigint; approvalSignature: string | null; approvedAt: number | null; requestedBy: string[] }
  | { severity: 'HIGH'; kind: 'ownerChanged'; tokenAccount: string; newOwner: string | null; signature: string; blockTime: number | null; requestedBy: string[] }
  | { severity: 'INFO'; kind: 'pastApproval'; tokenAccount: string; delegate: string; signature: string; blockTime: number | null; revoked: boolean };

function u64At(bytes: Uint8Array, offset: number): bigint {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(offset, true);
}

/** Decode approve / approve_checked / revoke / set_authority(AccountOwner) from parsed Scan results. */
export function decodeTokenAuthorityEvents(results: ParsedTransactionResult[]): AuthorityEvent[] {
  const events: AuthorityEvent[] = [];
  for (const result of results) {
    const parsed = (result as { parsed?: { slot: number; blockTime?: number | null; instructions?: { programId: string; rawAccounts: string[]; rawData: string }[] } }).parsed;
    if (!parsed?.instructions) continue;
    const decoded = parsed.instructions.map((ix) => {
      try { return { ix, data: bs58.decode(ix.rawData) }; } catch { return { ix, data: new Uint8Array() }; }
    });
    const requestedBy = [...new Set(parsed.instructions.map((ix) => ix.programId).filter((p) => !TOKEN_PROGRAMS.has(p) && !NON_DAPP_PROGRAMS.has(p)))];
    const initialized = new Set(decoded.filter(({ ix, data }) => TOKEN_PROGRAMS.has(ix.programId) && INIT_ACCOUNT.has(data[0])).map(({ ix }) => ix.rawAccounts[0]));
    const base = (programId: string, tokenAccount: string) => ({ signature: result.signature, slot: parsed.slot, blockTime: parsed.blockTime ?? null, programId, tokenAccount, requestedBy });

    for (const { ix, data } of decoded) {
      if (!TOKEN_PROGRAMS.has(ix.programId) || data.length === 0) continue;
      const a = ix.rawAccounts;
      switch (data[0]) {
        case IX.approve:
          if (data.length >= 9 && a.length >= 3) events.push({ ...base(ix.programId, a[0]), kind: 'approve', delegate: a[1], amount: u64At(data, 1) });
          break;
        case IX.approveChecked:
          if (data.length >= 9 && a.length >= 4) events.push({ ...base(ix.programId, a[0]), kind: 'approve', delegate: a[2], amount: u64At(data, 1) });
          break;
        case IX.revoke:
          if (a.length >= 1) events.push({ ...base(ix.programId, a[0]), kind: 'revoke' });
          break;
        case IX.setAuthority:
          if (data.length >= 3 && data[1] === AUTHORITY_ACCOUNT_OWNER && a.length >= 2) {
            const newOwner = data[2] === 1 && data.length >= 35 ? bs58.encode(data.slice(3, 35)) : null;
            events.push({ ...base(ix.programId, a[0]), kind: 'setOwner', previousOwner: a[1], newOwner, mintTimeHandoff: initialized.has(a[0]) });
          }
          break;
      }
    }
  }
  return events;
}

/** Programs that appear in almost every transaction and never "request" an approval. */
const NON_DAPP_PROGRAMS = new Set([
  'ComputeBudget111111111111111111111111111111',
  '11111111111111111111111111111111',
  'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
  'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr',
  'Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo',
]);

const SEVERITY_ORDER: Record<Severity, number> = { HIGH: 0, MEDIUM: 1, INFO: 2 };

/** Score a wallet's exposure from its live token accounts and its authority history. */
export function assessExposure(owner: string, live: LiveTokenAccount[], events: AuthorityEvent[]): { findings: Finding[]; revokable: { address: string; programId: string }[] } {
  const byTime = [...events].sort((a, b) => a.slot - b.slot);
  const findings: Finding[] = [];
  const liveDelegated = live.filter((acct) => acct.delegate);

  for (const acct of liveDelegated) {
    const approval = byTime.filter((e) => e.kind === 'approve' && e.tokenAccount === acct.address && e.delegate === acct.delegate).at(-1);
    findings.push({
      severity: acct.amount > 0n && acct.delegatedAmount > 0n ? 'HIGH' : 'MEDIUM',
      kind: 'liveDelegate',
      tokenAccount: acct.address,
      mint: acct.mint,
      programId: acct.programId,
      delegate: acct.delegate!,
      balance: acct.amount,
      delegatedAmount: acct.delegatedAmount,
      approvalSignature: approval?.signature ?? null,
      approvedAt: approval?.blockTime ?? null,
      requestedBy: approval?.requestedBy ?? [],
    });
  }

  for (const e of byTime) {
    if (e.kind === 'setOwner' && !e.mintTimeHandoff && e.previousOwner === owner && e.newOwner !== owner) {
      findings.push({ severity: 'HIGH', kind: 'ownerChanged', tokenAccount: e.tokenAccount, newOwner: e.newOwner, signature: e.signature, blockTime: e.blockTime, requestedBy: e.requestedBy });
    }
  }

  const liveKeys = new Set(liveDelegated.map((a) => `${a.address}:${a.delegate}`));
  for (const e of byTime) {
    if (e.kind !== 'approve' || liveKeys.has(`${e.tokenAccount}:${e.delegate}`)) continue;
    const revoked = byTime.some((r) => r.kind === 'revoke' && r.tokenAccount === e.tokenAccount && r.slot >= e.slot);
    findings.push({ severity: 'INFO', kind: 'pastApproval', tokenAccount: e.tokenAccount, delegate: e.delegate, signature: e.signature, blockTime: e.blockTime, revoked });
  }

  findings.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  return { findings, revokable: liveDelegated.map((a) => ({ address: a.address, programId: a.programId })) };
}

/**
 * Unsigned transaction that revokes every listed delegate, paid by `owner`.
 * Returned as a base64 wire transaction with empty signature slots: it is never signed or sent here.
 */
export function buildUnsignedRevokeTransaction(
  owner: string,
  accounts: { address: string; programId: string }[],
  lifetime: { blockhash: string; lastValidBlockHeight: bigint },
): string {
  if (accounts.length === 0) throw new Error('Nothing to revoke');
  if (accounts.length > MAX_REVOKES_PER_TX) throw new Error(`At most ${MAX_REVOKES_PER_TX} revokes per transaction`);
  const ownerAddress = address(owner);
  const instructions = accounts.map((a) => getRevokeInstruction(
    { source: address(a.address), owner: ownerAddress },
    { programAddress: address(a.programId) },
  ));
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(ownerAddress, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: toBlockhash(lifetime.blockhash), lastValidBlockHeight: lifetime.lastValidBlockHeight }, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  return getBase64EncodedWireTransaction(compileTransaction(message));
}

const TITLE = 'Wallet Exposure Audit';
const DISCRIMINATORS = ['04', '05', '06', '0d'];
export const DEFAULT_MAX_CREDITS = 100;

interface ParsedTokenAccountsResponse {
  value: { pubkey: string; account: { data: { parsed?: { info?: {
    mint?: string;
    tokenAmount?: { amount?: string; decimals?: number };
    delegate?: string;
    delegatedAmount?: { amount?: string };
  } } } } }[];
}

async function fetchLiveTokenAccounts(owner: string, programId: string, ctx: ReturnType<typeof contextFromExtra>): Promise<LiveTokenAccount[]> {
  const res = await rpcRequest<ParsedTokenAccountsResponse>('getTokenAccountsByOwner', [owner, { programId }, { encoding: 'jsonParsed' }], ctx);
  return (res?.value ?? []).map(({ pubkey, account }) => {
    const info = account?.data?.parsed?.info ?? {};
    return {
      address: pubkey,
      mint: info.mint ?? '',
      programId,
      amount: BigInt(info.tokenAmount?.amount ?? '0'),
      delegate: info.delegate ?? null,
      delegatedAmount: BigInt(info.delegatedAmount?.amount ?? '0'),
      decimals: info.tokenAmount?.decimals,
    };
  });
}

function formatAmount(raw: bigint, decimals?: number): string {
  if (decimals === undefined || decimals === 0) return raw.toLocaleString();
  const s = raw.toString().padStart(decimals + 1, '0');
  const whole = s.slice(0, -decimals);
  const frac = s.slice(-decimals).replace(/0+$/, '');
  return `${BigInt(whole).toLocaleString()}${frac ? `.${frac}` : ''}`;
}

function describeFinding(f: Finding, decimalsByAccount: Map<string, number | undefined>): string {
  const when = (t: number | null) => (t ? formatTimestamp(t) : 'unknown time');
  const dapps = (p: string[]) => (p.length ? ` | requested by ${p.map((x) => `\`${x}\``).join(', ')}` : '');
  switch (f.kind) {
    case 'liveDelegate': {
      const dec = decimalsByAccount.get(f.tokenAccount);
      const origin = f.approvalSignature ? ` | approved \`${f.approvalSignature}\` (${when(f.approvedAt)})${dapps(f.requestedBy)}` : ' | approval not found in the scanned history';
      return `- **${f.severity}** live delegate \`${f.delegate}\` on token account \`${f.tokenAccount}\` (mint \`${f.mint}\`) | balance ${formatAmount(f.balance, dec)} | delegated ${formatAmount(f.delegatedAmount, dec)}${origin}`;
    }
    case 'ownerChanged':
      return `- **HIGH** owner of token account \`${f.tokenAccount}\` changed away from this wallet to \`${f.newOwner ?? 'none'}\` in \`${f.signature}\` (${when(f.blockTime)})${dapps(f.requestedBy)}. A revoke cannot undo this.`;
    case 'pastApproval':
      return `- **INFO** past approval of \`${f.delegate}\` on \`${f.tokenAccount}\` in \`${f.signature}\` (${when(f.blockTime)}), ${f.revoked ? 'later revoked' : 'no longer live'}`;
  }
}

export function registerWalletExposureTools(registry: ActionRegistry) {
  registry.registerAction(
    'auditWalletExposure',
    'BEST FOR: "is my wallet exposed?" / drain checks. Joins the wallet\'s live SPL Token and Token-2022 delegates (getTokenAccountsByOwner) to the approve, revoke, and set_authority history that created them (Parsed Events Scan), scores each HIGH / MEDIUM / INFO, names the program that requested each approval, and returns an UNSIGNED revoke transaction for the live delegates. Never signs or sends. HIGH = live delegate over a funded account, or a token account whose owner was changed away from the wallet; MEDIUM = live delegate over an empty account; INFO = past approvals no longer live. Mainnet only. Cost: Scan credits (10 plus 1 per history page per request), capped by maxCredits (default 100), plus standard RPC.',
    {
      address: z.string().describe('Wallet (owner) address to audit.'),
      maxCredits: z.number().int().min(10).max(1_000).optional().default(DEFAULT_MAX_CREDITS).describe('Most Scan credits to spend on history (10-1,000, default 100). The audit says when the history scan stopped early.'),
    },
    async ({ address: owner, maxCredits }, extra) => {
      const ctx = contextFromExtra(extra);
      if (!hasApiKey(ctx)) return noApiKeyResponse();
      if (getNetwork(ctx) === 'devnet') {
        return mcpError(`**${TITLE}**\n\nThe audit uses Parsed Events Scan, which serves mainnet only.`, {
          type: 'UNSUPPORTED', code: 'MAINNET_ONLY', retryable: false,
          recovery: 'Set the session network to mainnet-beta and audit a mainnet wallet.',
        });
      }
      if (!isValidAddressFormat(owner)) {
        return mcpError(`**${TITLE}**\n\n\`${owner}\` is not a valid Solana address.`, {
          type: 'VALIDATION', code: 'INVALID_ADDRESS', retryable: false, recovery: 'Pass the base58 wallet address to audit.',
        });
      }

      const cap = maxCredits ?? DEFAULT_MAX_CREDITS;
      const helius = getHeliusClient(ctx);
      let live: LiveTokenAccount[];
      const history: ParsedTransactionResult[] = [];
      let credits = 0;
      let scanned = 0;
      let incomplete = false;
      try {
        live = (await Promise.all([TOKEN_PROGRAM, TOKEN_2022_PROGRAM].map((p) => fetchLiveTokenAccounts(owner, p, ctx)))).flat();
        let paginationToken: string | undefined;
        do {
          const result = await helius.parsedEvents.scan({
            address: owner,
            match: { programs: [TOKEN_PROGRAM, TOKEN_2022_PROGRAM].map((programId) => ({ programId, discriminators: DISCRIMINATORS })) },
            returnShape: 'transactions',
            limit: 100,
            sortOrder: 'desc',
            ...(paginationToken ? { paginationToken } : {}),
          } as never) as { data?: ParsedTransactionResult[]; scan: { creditsCharged: number; scannedTransactions: number }; paginationToken?: string | null };
          history.push(...(result.data ?? []));
          credits += result.scan?.creditsCharged ?? 0;
          scanned += result.scan?.scannedTransactions ?? 0;
          // Keep going while the server hands back a token, even when a page has no matches.
          paginationToken = result.paginationToken || undefined;
          if (paginationToken && credits >= cap) { incomplete = true; break; }
        } while (paginationToken);
      } catch (err) {
        return handleToolError(err, 'Error auditing wallet exposure', [http400Error(`${TITLE} Error`)]);
      }

      const { findings, revokable } = assessExposure(owner, live, decodeTokenAuthorityEvents(history));
      const decimalsByAccount = new Map(live.map((a) => [a.address, a.decimals]));
      const count = (s: Severity) => findings.filter((f) => f.severity === s).length;
      const lines = [
        `**${TITLE} for ${formatAddress(owner)}**`,
        '',
        findings.some((f) => f.severity !== 'INFO')
          ? `**Summary:** ${count('HIGH')} HIGH, ${count('MEDIUM')} MEDIUM, ${count('INFO')} INFO. ${revokable.length} live delegate(s) can be revoked.`
          : `**Summary:** No live delegates or owner changes found${count('INFO') ? ` (${count('INFO')} past approval(s) no longer live)` : ''}.`,
        '',
        `**Scan:** ${scanned.toLocaleString()} transactions scanned | **Credits charged:** ${credits}${incomplete ? ` | history scan **incomplete** (stopped at the ${cap}-credit cap; raise \`maxCredits\` to scan further)` : ''}`,
      ];
      if (findings.length) lines.push('', '**Findings:**', ...findings.map((f) => describeFinding(f, decimalsByAccount)));

      if (revokable.length) {
        const batch = revokable.slice(0, MAX_REVOKES_PER_TX);
        try {
          const bh = await rpcRequest<{ value: { blockhash: string; lastValidBlockHeight: number } }>('getLatestBlockhash', [{ commitment: 'finalized' }], ctx);
          const wire = buildUnsignedRevokeTransaction(owner, batch, { blockhash: bh.value.blockhash, lastValidBlockHeight: BigInt(bh.value.lastValidBlockHeight) });
          lines.push(
            '',
            `**Unsigned revoke transaction** (${batch.length} revoke${batch.length > 1 ? 's' : ''}, fee payer = this wallet, base64). Not signed or sent: review it, then sign and send it with the wallet. The blockhash expires in about a minute; run the audit again for a fresh one.`,
            '',
            '```',
            wire,
            '```',
          );
          if (revokable.length > batch.length) lines.push(`${revokable.length - batch.length} more delegate(s) need another revoke transaction: revoke these first, then audit again.`);
        } catch (err) {
          lines.push('', `Could not build the revoke transaction: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      return mcpText(lines.join('\n'));
    },
  );
}
