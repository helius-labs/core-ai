import chalk from "chalk";
import { SENDER_FAST_URL } from "helius-sdk/transactions/types";

/** Why a Sender command refuses to run on devnet. */
export const SENDER_MAINNET_ONLY =
  "Helius Sender is available only on mainnet. Use --network mainnet, or send a devnet transaction with `helius send raw --network devnet`.";

/**
 * Sender used to have regional endpoints; it now has one, so `--region` does
 * nothing. The flag stays (hidden) so existing scripts keep working, and this
 * says on stderr that it was ignored. Stderr keeps `--json` stdout clean.
 */
export function warnIgnoredSenderRegion(region: string | undefined): void {
  if (!region) return;
  console.error(
    chalk.yellow(`  --region is ignored: Helius Sender has a single endpoint (${SENDER_FAST_URL}).`),
  );
}
