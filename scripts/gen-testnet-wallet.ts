#!/usr/bin/env tsx
/**
 * Generate a fresh Ed25519 testnet keypair and (optionally) request faucet funds.
 *
 * Outputs to stdout — the user copies values into `.env.testnet`.
 * The script intentionally never writes to disk so secrets stay under user control.
 *
 * Usage:
 *   pnpm tsx scripts/gen-testnet-wallet.ts            # generate + faucet
 *   pnpm tsx scripts/gen-testnet-wallet.ts --no-faucet
 */

import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { FaucetError, getFaucetHost, requestSuiFromFaucetV3 } from '@mysten/sui/faucet';

// Public faucet automation is the v3 proof-of-work API
// (https://faucet.sui.io/how-to-use/#automation): fetch a challenge, solve it
// locally, submit once. The legacy /v2/gas and /gas paths are not for public use.
async function requestFaucet(recipient: string): Promise<void> {
  try {
    const res = await requestSuiFromFaucetV3({ host: getFaucetHost('testnet'), recipient });
    console.log(`Faucet OK: ${Number(res.amountMist) / 1e9} SUI, tx ${res.digest}`);
  } catch (err) {
    if (err instanceof FaucetError) {
      const digest = err.digest ? ` (tx ${err.digest}: check it before requesting again)` : '';
      console.log(`Faucet ${err.status} ${err.code ?? ''}: ${err.message}${digest}`);
    } else {
      console.log(`Faucet request failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    console.log(`Fall back to the web faucet: https://faucet.sui.io/?address=${recipient}`);
  }
}

async function main(): Promise<void> {
  const skipFaucet = process.argv.includes('--no-faucet');
  const kp = Ed25519Keypair.generate();
  const address = kp.toSuiAddress();
  const privateKey = kp.getSecretKey(); // Bech32 "suiprivkey1..."

  console.log('# === Fresh testnet keypair ===');
  console.log(`# Generated at ${new Date().toISOString()}`);
  console.log(`# Address: ${address}`);
  console.log('# Copy the following line into .env.testnet (this file is gitignored):');
  console.log();
  console.log(`SUI_PRIVATE_KEY=${privateKey}`);
  console.log();

  if (!skipFaucet) {
    console.log('Requesting faucet funds (solving the faucet proof of work)...');
    await requestFaucet(address);
  } else {
    console.log('Skipping faucet (--no-faucet).');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
