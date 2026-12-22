import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { z } from 'zod';

export const ConfigSchema = z.object({
  privateKey: z.string().min(1),
  network: z.enum(['mainnet', 'testnet']).default('testnet'),
  // Absent → serverless transport (Sui `channel_log` + Walrus); set → HTTP relayer.
  relayerUrl: z.string().url().optional(),
  sealServers: z.array(z.string()),
  // Sent as `X-API-Key` to Seal committee aggregators only (mainnet needs an
  // Enoki key). Never sent to independent key servers.
  sealApiKey: z.string().min(1).optional(),
  // Check each independent key server's /service endpoint before using it.
  // @mysten/seal >=1.3 defaults this to false; we keep the stricter default.
  sealVerifyKeyServers: z.boolean(),
  rpcUrls: z.array(z.string().url()).min(1),
  // $WAS_HOME: holds config.env, session.json, log/ and outbox/.
  home: z.string(),
  logDir: z.string(),
  walrusPublisherUrl: z.string().url(),
  walrusAggregatorUrl: z.string().url(),
  walrusStorageEpochs: z.number().int().positive(),
  // Serverless message index; absent → RELAYER_URL must be set.
  channelLog: z.object({ packageId: z.string().min(1), registryId: z.string().min(1) }).optional(),
});

export type Config = z.infer<typeof ConfigSchema>;

export type ConfigEnv = NodeJS.ProcessEnv;

const DEFAULT_RPC_TESTNET = 'https://fullnode.testnet.sui.io:443';
const DEFAULT_RPC_MAINNET = 'https://fullnode.mainnet.sui.io:443';

const DEFAULT_WALRUS_PUBLISHER_TESTNET = 'https://publisher.walrus-testnet.walrus.space';
const DEFAULT_WALRUS_AGGREGATOR_TESTNET = 'https://aggregator.walrus-testnet.walrus.space';
// Mainnet has no public unauthenticated publisher (docs.wal.app network
// reference), so WALRUS_PUBLISHER_URL must be set there.
const DEFAULT_WALRUS_AGGREGATOR_MAINNET = 'https://aggregator.walrus-mainnet.walrus.space';

// Seal Move package IDs (verified from https://seal-docs.wal.app/UsingSeal).
export const SEAL_PACKAGE_ID_TESTNET =
  '0x4016869413374eaa71df2a043d1660ed7bc927ab7962831f8b07efbc7efdb2c3';
export const SEAL_PACKAGE_ID_MAINNET =
  '0xcb83a248bda5f7a0a431e6bf9e96d184e604130ec5218696e3f1211113b447b7';

// `channel_log` Move package (move/channel_log): the serverless message index
// the SuiWalrusTransport posts to. Published on testnet 2026-09-23, digest
// 8ohK5NxBBsuqWgBZbLJ9cLiky8gaPRkUMXEdsGtbn3o9. Not yet on mainnet: after
// publishing it there, set CHANNEL_LOG_PACKAGE_ID + CHANNEL_LOG_REGISTRY_ID.
export const CHANNEL_LOG_TESTNET = {
  packageId: '0x04d4a5ff8e98fc8eb51f946b46cb07c2152d0f142e62be312e19425094e913f1',
  registryId: '0xab7abf4bdc9f1374dc2ae65b295e0e01d54912525e96e76db807ff1016066a64',
} as const;

// Known Seal key-server object IDs (source: https://seal-docs.wal.app/Pricing).
//
// All testnet servers below run in "Open mode" — no API key, source-IP rate
// limiting only. The first two (mysten-testnet-1/2) are the historical
// default and match what sui-stack-messaging/chat-app ships with. The rest
// are third-party operators verified by the Seal team. Choose 2+ of these
// (any operators) for a quorum that survives one provider going down.
//
// `SEAL_SERVERS` (comma-separated, env or config.env) is the runtime source of
// truth; first-run bootstrap writes the two Mysten servers into config.env.
export const KNOWN_SEAL_SERVERS_TESTNET = {
  'mysten-testnet-1':
    '0x73d05d62c18d9374e3ea529e8e0ed6161da1a141a94d3f76ae3fe4e99356db75',
  'mysten-testnet-2':
    '0xf5d14a81a982144ae441cd7d64b09027f116a468bd36e7eca494f750591623c8',
  'ruby-nodes':
    '0x6068c0acb197dddbacd4746a9de7f025b2ed5a5b6c1b1ab44dade4426d141da2',
  'nodeinfra':
    '0x5466b7df5c15b508678d51496ada8afab0d6f70a01c10613123382b1b8131007',
  'studio-mirai':
    '0x164ac3d2b3b8694b8181c13f671950004765c23f270321a45fdd04d40cccf0f2',
  'overclock':
    '0x9c949e53c36ab7a9c484ed9e8b43267a77d4b8d70e79aa6b39042e3d4c434105',
  'h2o-nodes':
    '0x39cef09b24b667bc6ed54f7159d82352fe2d5dd97ca9a5beaa1d21aa774f25a2',
  'triton-one':
    '0x4cded1abeb52a22b6becb42a91d3686a4c901cf52eee16234214d0b5b2da4c46',
  'natsai':
    '0x3c93ec1474454e1b47cf485a4e5361a5878d722b9492daf10ef626a76adc3dad',
  'mhax-io':
    '0x6a0726a1ea3d62ba2f2ae51104f2c3633c003fb75621d06fde47f04dc930ba06',
} as const;

// Decentralized committee aggregator (testnet): a single object ID that fronts
// a 3-of-5 threshold committee (Mysten Labs / Natsai / Overclock / NodeInfra
// / Ruby Nodes). Aggregator: https://seal-aggregator-testnet.mystenlabs.com.
// Counts as one server in `serverConfigs`; preferred default for new apps.
export const SEAL_TESTNET_COMMITTEE_AGGREGATOR =
  '0xb012378c9f3799fb5b1a7083da74a4069e3c3f1c93de0b27212a5799ce1e1e98';

// Decentralized committee (mainnet): 5-of-8 (Mysten Labs / Natsai / NodeInfra /
// Ruby Nodes / Overclock / H2O Nodes / Triton One / one more). Needs an Enoki
// API key in the `X-API-Key` header (SEAL_API_KEY). Source:
// https://docs.sui.io/sui-stack/seal/pricing (read 2026-12-22).
export const SEAL_MAINNET_COMMITTEE_AGGREGATOR =
  '0x686098f1439237fff9f36b99c7329683c22979d2005c2465cb891acb012a7595';

// Committee object ID → the aggregator that every fetch-key call goes through.
export const SEAL_COMMITTEE_AGGREGATOR_URLS: Readonly<Record<string, string>> = {
  [SEAL_TESTNET_COMMITTEE_AGGREGATOR]: 'https://seal-aggregator-testnet.mystenlabs.com',
  [SEAL_MAINNET_COMMITTEE_AGGREGATOR]: 'https://seal-aggregator-mainnet.mystenlabs.com',
};

// Mainnet independent key servers are all permissioned (per-customer object
// IDs from Enoki, Ruby Nodes, NodeInfra, Overclock, Studio Mirai, H2O Nodes,
// Triton One, Natsai), so the mainnet default is the committee. See docs/MAINNET.md.
export const KNOWN_SEAL_SERVERS_MAINNET: readonly string[] = [SEAL_MAINNET_COMMITTEE_AGGREGATOR];

export function wasHome(env: ConfigEnv = process.env): string {
  return env.WAS_HOME ?? join(homedir(), '.walrus-agent-stack');
}

/** Parse `KEY=VALUE` lines; `#` comments, blank lines and surrounding quotes allowed. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
    out[key] = value;
  }
  return out;
}

export interface BootstrapResult {
  config: Config;
  configFile: string;
  /** True when this call generated a new key and wrote config.env. */
  created: boolean;
}

/**
 * Load config from `$WAS_HOME/config.env` overlaid by `env` (env wins). With
 * no `SUI_PRIVATE_KEY` anywhere, generate an Ed25519 testnet key and write it
 * to config.env (0600, dir 0700) so first start needs no manual setup.
 * `WAS_HOME` is read from `env` only — tests pass a tmp dir there.
 */
export function bootstrapConfig(env: ConfigEnv = process.env): BootstrapResult {
  const home = wasHome(env);
  const configFile = join(home, 'config.env');
  const fromFile = existsSync(configFile) ? parseEnvFile(readFileSync(configFile, 'utf-8')) : {};
  const merged: Record<string, string | undefined> = { ...fromFile };
  for (const [k, v] of Object.entries(env)) if (v !== undefined) merged[k] = v;

  let created = false;
  if (!merged.SUI_PRIVATE_KEY) {
    // A first start with SUI_NETWORK=mainnet in env gets no testnet Seal servers.
    const firstNetwork = parseNetwork(merged.SUI_NETWORK);
    const generated: Record<string, string> = {
      SUI_PRIVATE_KEY: Ed25519Keypair.generate().getSecretKey(),
      SUI_NETWORK: firstNetwork,
      ...(firstNetwork === 'testnet'
        ? {
            SEAL_SERVERS: [
              KNOWN_SEAL_SERVERS_TESTNET['mysten-testnet-1'],
              KNOWN_SEAL_SERVERS_TESTNET['mysten-testnet-2'],
            ].join(','),
          }
        : {}),
    };
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const lines = [
      '# walrus-agent-stack config — generated on first start. Edit to override;',
      '# process environment variables take precedence over this file.',
      ...Object.entries({ ...fromFile, ...generated }).map(([k, v]) => `${k}=${v}`),
      '',
    ];
    writeFileSync(configFile, lines.join('\n'), { mode: 0o600 });
    chmodSync(configFile, 0o600); // mode is ignored when the file already existed
    created = true;
    // Env wins over the file, except that an unset key means env had no opinion.
    for (const [k, v] of Object.entries(generated)) if (!env[k]) merged[k] = v;
  }

  const network = parseNetwork(merged.SUI_NETWORK);
  const relayerUrl = merged.RELAYER_URL || undefined;
  const sealServers = merged.SEAL_SERVERS
    ? merged.SEAL_SERVERS.split(',').map((id) => id.trim()).filter(Boolean)
    : network === 'testnet'
      ? [KNOWN_SEAL_SERVERS_TESTNET['mysten-testnet-1'], KNOWN_SEAL_SERVERS_TESTNET['mysten-testnet-2']]
      : [...KNOWN_SEAL_SERVERS_MAINNET];
  const sealApiKey = merged.SEAL_API_KEY || undefined;
  const channelLog = resolveChannelLog(merged, network);

  if (network === 'mainnet') {
    const problems: string[] = [];
    if (!relayerUrl && !channelLog) {
      problems.push(
        'set RELAYER_URL, or publish move/channel_log on mainnet and set CHANNEL_LOG_PACKAGE_ID + CHANNEL_LOG_REGISTRY_ID',
      );
    }
    const testnetSeal = new Set<string>([
      ...Object.values(KNOWN_SEAL_SERVERS_TESTNET),
      SEAL_TESTNET_COMMITTEE_AGGREGATOR,
    ]);
    if (sealServers.some((id) => testnetSeal.has(id))) {
      problems.push(
        'SEAL_SERVERS lists testnet key servers (config.env was generated for testnet); remove that line to use the mainnet committee, or list mainnet servers',
      );
    }
    if (!merged.WALRUS_PUBLISHER_URL) {
      problems.push('set WALRUS_PUBLISHER_URL (Walrus runs no public unauthenticated publisher on mainnet)');
    }
    if (!sealApiKey && sealServers.includes(SEAL_MAINNET_COMMITTEE_AGGREGATOR)) {
      problems.push('set SEAL_API_KEY (Enoki API key for the mainnet Seal committee), or SEAL_SERVERS with your own key servers');
    }
    if (problems.length > 0) {
      throw new Error(`SUI_NETWORK=mainnet: ${problems.join('; ')}. See docs/MAINNET.md.`);
    }
  }

  const config = ConfigSchema.parse({
    privateKey: merged.SUI_PRIVATE_KEY,
    network,
    relayerUrl,
    sealServers,
    sealApiKey,
    sealVerifyKeyServers: parseBool(merged.SEAL_VERIFY_KEY_SERVERS, true),
    rpcUrls: (merged.SUI_RPC_URLS ?? (network === 'mainnet' ? DEFAULT_RPC_MAINNET : DEFAULT_RPC_TESTNET)).split(','),
    home,
    logDir: merged.LOG_DIR ?? join(home, 'log'),
    walrusPublisherUrl: merged.WALRUS_PUBLISHER_URL ?? DEFAULT_WALRUS_PUBLISHER_TESTNET,
    walrusAggregatorUrl:
      merged.WALRUS_AGGREGATOR_URL ??
      (network === 'mainnet' ? DEFAULT_WALRUS_AGGREGATOR_MAINNET : DEFAULT_WALRUS_AGGREGATOR_TESTNET),
    walrusStorageEpochs: merged.WALRUS_STORAGE_EPOCHS ? Number(merged.WALRUS_STORAGE_EPOCHS) : 30,
    channelLog,
  });
  return { config, configFile, created };
}

function parseNetwork(value: string | undefined): 'mainnet' | 'testnet' {
  const v = (value ?? 'testnet').trim().toLowerCase();
  if (v === 'testnet' || v === 'mainnet') return v;
  throw new Error(`SUI_NETWORK must be "testnet" or "mainnet", got "${value}"`);
}

function parseBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === '') return fallback;
  const v = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  throw new Error(`expected a boolean, got "${value}"`);
}

/** CHANNEL_LOG_* override both IDs together; testnet falls back to the published package. */
function resolveChannelLog(
  merged: Record<string, string | undefined>,
  network: 'mainnet' | 'testnet',
): { packageId: string; registryId: string } | undefined {
  const packageId = merged.CHANNEL_LOG_PACKAGE_ID || undefined;
  const registryId = merged.CHANNEL_LOG_REGISTRY_ID || undefined;
  if (packageId && registryId) return { packageId, registryId };
  if (packageId || registryId) {
    throw new Error('CHANNEL_LOG_PACKAGE_ID and CHANNEL_LOG_REGISTRY_ID must be set together');
  }
  return network === 'testnet' ? { ...CHANNEL_LOG_TESTNET } : undefined;
}

/** Seal `serverConfigs`: committee IDs get their aggregator URL and the API key. */
export function sealServerConfigs(config: Pick<Config, 'sealServers' | 'sealApiKey'>): Array<{
  objectId: string;
  weight: number;
  aggregatorUrl?: string;
  apiKeyName?: string;
  apiKey?: string;
}> {
  return config.sealServers.map((objectId) => {
    const aggregatorUrl = SEAL_COMMITTEE_AGGREGATOR_URLS[objectId];
    if (!aggregatorUrl) return { objectId, weight: 1 };
    return config.sealApiKey
      ? { objectId, weight: 1, aggregatorUrl, apiKeyName: 'X-API-Key', apiKey: config.sealApiKey }
      : { objectId, weight: 1, aggregatorUrl };
  });
}

export function loadConfig(env: ConfigEnv = process.env): Config {
  return bootstrapConfig(env).config;
}
