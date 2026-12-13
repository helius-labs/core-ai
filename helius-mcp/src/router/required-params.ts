import type { ActionName } from './actions.js';

/**
 * Map of actions to their required top-level parameters.
 *
 * Only actions with unambiguous required fields are listed here.
 * Actions with "one-of" requirements (e.g. getAsset needs `id` OR `ids`)
 * or no required params are omitted — those rely on bespoke handler validation.
 */
export const ACTION_REQUIRED_PARAMS: Partial<Record<ActionName, string[]>> = {
  // Wallet
  getBalance: ['address'],
  getTokenBalances: ['address'],
  getWalletBalances: ['address'],
  getWalletBalanceAt: ['address', 'mint'],
  getWalletHistory: ['address'],
  getWalletTransfers: ['address'],
  getWalletIdentity: ['address'],
  batchWalletIdentity: ['entries'],
  getWalletFundedBy: ['address'],

  // Transaction
  parseTransactions: ['signatures'],
  getTransactionHistory: ['address'],
  scanTransactionHistory: ['address'],
  getTransfersByAddress: ['address'],
  auditWalletExposure: ['address'],

  // Asset
  getAssetsByOwner: ['address'],
  getAssetsByGroup: ['groupKey', 'groupValue'],
  getAssetProof: ['id'],
  getAssetProofBatch: ['ids'],
  getSignaturesForAsset: ['id'],
  getNftEditions: ['mint'],

  // Chain
  getTokenHolders: ['mint'],
  getHistoricalAccountInfo: ['address'],
  getHistoricalTokenAccountsByOwner: ['address'],
  getProgramAccounts: ['programId'],
  getBlock: ['slot'],
  simulateTransaction: ['transaction'],
  simulateBundle: ['transactions'],
  getBundleStatuses: ['bundleIds'],
  getWithdrawableAmount: ['stakeAccount'],

  // Streaming
  createWebhook: ['webhookURL', 'accountAddresses'],
  getWebhookByID: ['webhookID'],
  updateWebhook: ['webhookID'],
  deleteWebhook: ['webhookID'],
  toggleWebhook: ['webhookID', 'active'],
  accountSubscribe: ['account'],
  describeProgram: ['program'],

  // Knowledge
  troubleshootError: ['errorCode'],
  recommendStack: ['description'],
  getSIMD: ['number'],
  searchSolanaDocs: ['query'],
  readSolanaSourceFile: ['path'],
  compareHeliusPlans: ['category'],

  // Write
  transferSol: ['recipientAddress'],
  transferToken: ['recipientAddress', 'mintAddress'],
  stakeSOL: ['amount'],
  unstakeSOL: ['stakeAccount'],
  withdrawStake: ['stakeAccount'],

  // Compression
  getCompressedAccountsByOwner: ['owner'],
  getCompressedBalanceByOwner: ['owner'],
  getCompressedMintTokenHolders: ['mint'],
  getCompressedTokenAccountsByOwner: ['owner'],
  getCompressedTokenAccountsByDelegate: ['delegate'],
  getCompressedTokenBalancesByOwnerV2: ['owner'],
  getCompressedAccountProof: ['hash'],
  getCompressionSignaturesForAccount: ['hash'],
  getCompressionSignaturesForAddress: ['address'],
  getCompressionSignaturesForOwner: ['owner'],
  getCompressionSignaturesForTokenOwner: ['owner'],
  getTransactionWithCompressionInfo: ['signature'],

  // Privacy (the tag reads take `tags` or `ringProgramId`, so their handlers check)
  getShieldedTransactionsByNullifiers: ['nullifiers'],
  getShieldedTransactionsBySignature: ['signature'],
  getMerkleProofs: ['treeAccount', 'leaves'],
  getNonInclusionProofs: ['treeAccount', 'leaves'],
  getUserRecords: ['owners'],
};
