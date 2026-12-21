/**
 * Request testnet funds for a given address over the faucet's public v3
 * proof-of-work API (https://faucet.sui.io/how-to-use/#automation): fetch a
 * challenge, solve it locally, submit once. The payout is never retried here;
 * an error that carries a transaction digest must be resolved before asking
 * again.
 *
 * Waits 3s after a successful request so the new coin object becomes visible
 * to subsequent RPC reads.
 */
import { FaucetError, getFaucetHost, requestSuiFromFaucetV3 } from '@mysten/sui/faucet';

/**
 * Hook timeout per faucet call: the SDK gives fetch + solve + submit 180s by
 * default (solving time follows the faucet's current difficulty), plus slack.
 */
export const FAUCET_HOOK_TIMEOUT_MS = 210_000;

export async function fundFromFaucet(address: string): Promise<void> {
  try {
    await requestSuiFromFaucetV3({ host: getFaucetHost('testnet'), recipient: address });
  } catch (err) {
    if (err instanceof FaucetError) {
      const digest = err.digest ? `, tx ${err.digest}` : '';
      throw new Error(`Faucet failed: ${err.status} ${err.code ?? ''} ${err.message}${digest}`, {
        cause: err,
      });
    }
    throw err;
  }
  // Wait for the gas object to be visible on RPC.
  await new Promise((resolve) => setTimeout(resolve, 3000));
}
