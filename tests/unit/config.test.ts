import { describe, it, expect, beforeEach } from 'vitest';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import {
  bootstrapConfig,
  loadConfig,
  parseEnvFile,
  sealServerConfigs,
  CHANNEL_LOG_TESTNET,
  KNOWN_SEAL_SERVERS_TESTNET,
  SEAL_MAINNET_COMMITTEE_AGGREGATOR,
  SEAL_TESTNET_COMMITTEE_AGGREGATOR,
} from '../../src/config.js';

// Every case points WAS_HOME at a fresh tmp dir — never the real ~/.
describe('loadConfig', () => {
  let home: string;
  const key = Ed25519Keypair.generate().getSecretKey();
  beforeEach(() => {
    home = join(mkdtempSync(join(tmpdir(), 'wa-cfg-')), 'was');
  });

  it('bootstraps a key into config.env (0600, dir 0700) when none is set', () => {
    const { config, configFile, created } = bootstrapConfig({ WAS_HOME: home });
    expect(created).toBe(true);
    expect(configFile).toBe(join(home, 'config.env'));
    expect(statSync(configFile).mode & 0o777).toBe(0o600);
    expect(statSync(home).mode & 0o777).toBe(0o700);
    const file = parseEnvFile(readFileSync(configFile, 'utf-8'));
    expect(file.SUI_PRIVATE_KEY).toMatch(/^suiprivkey1/);
    expect(file.SUI_NETWORK).toBe('testnet');
    expect(file.SEAL_SERVERS).toBe(
      `${KNOWN_SEAL_SERVERS_TESTNET['mysten-testnet-1']},${KNOWN_SEAL_SERVERS_TESTNET['mysten-testnet-2']}`,
    );
    expect(config.privateKey).toBe(file.SUI_PRIVATE_KEY);
    expect(config.sealServers).toHaveLength(2);
    expect(config.relayerUrl).toBeUndefined();
    expect(config.home).toBe(home);
    expect(config.logDir).toBe(join(home, 'log'));
    expect(config.walrusStorageEpochs).toBe(30);

    // Second start reuses the stored key.
    const again = bootstrapConfig({ WAS_HOME: home });
    expect(again.created).toBe(false);
    expect(again.config.privateKey).toBe(config.privateKey);
  });

  it('defaults Seal servers on testnet when a user-supplied config omits them', () => {
    const cfg = loadConfig({ WAS_HOME: home, SUI_PRIVATE_KEY: key });
    expect(cfg.sealServers).toEqual([
      KNOWN_SEAL_SERVERS_TESTNET['mysten-testnet-1'],
      KNOWN_SEAL_SERVERS_TESTNET['mysten-testnet-2'],
    ]);
  });

  it('process env wins over config.env', () => {
    bootstrapConfig({ WAS_HOME: home });
    const cfg = loadConfig({
      WAS_HOME: home,
      SUI_PRIVATE_KEY: key,
      SEAL_SERVERS: '0xabc,0xdef',
      RELAYER_URL: 'http://localhost:3000',
    });
    expect(cfg.privateKey).toBe(key);
    expect(cfg.sealServers).toEqual(['0xabc', '0xdef']);
    expect(cfg.relayerUrl).toBe('http://localhost:3000');
  });

  it('does not generate a key when env provides one', () => {
    const { created } = bootstrapConfig({ WAS_HOME: home, SUI_PRIVATE_KEY: key });
    expect(created).toBe(false);
  });

  it('reads config.env values (comments + quotes ok)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wa-cfg2-'));
    writeFileSync(join(dir, 'config.env'), `# comment\nSUI_PRIVATE_KEY="${key}"\nWALRUS_STORAGE_EPOCHS=7\n`);
    const cfg = loadConfig({ WAS_HOME: dir });
    expect(cfg.privateKey).toBe(key);
    expect(cfg.walrusStorageEpochs).toBe(7);
  });

  it('defaults network to testnet', () => {
    expect(loadConfig({ WAS_HOME: home, SUI_PRIVATE_KEY: key }).network).toBe('testnet');
  });

  it('uses the published channel_log, testnet Walrus and key-server verification by default', () => {
    const cfg = loadConfig({ WAS_HOME: home, SUI_PRIVATE_KEY: key });
    expect(cfg.channelLog).toEqual(CHANNEL_LOG_TESTNET);
    expect(cfg.walrusPublisherUrl).toBe('https://publisher.walrus-testnet.walrus.space');
    expect(cfg.sealVerifyKeyServers).toBe(true);
    expect(cfg.sealApiKey).toBeUndefined();
  });

  it('SEAL_VERIFY_KEY_SERVERS=false turns key-server verification off', () => {
    const cfg = loadConfig({ WAS_HOME: home, SUI_PRIVATE_KEY: key, SEAL_VERIFY_KEY_SERVERS: 'false' });
    expect(cfg.sealVerifyKeyServers).toBe(false);
  });

  it('rejects an unknown SUI_NETWORK', () => {
    expect(() => loadConfig({ WAS_HOME: home, SUI_PRIVATE_KEY: key, SUI_NETWORK: 'devnet' })).toThrowError(
      /SUI_NETWORK/,
    );
  });

  const MAINNET_BASE = {
    SUI_NETWORK: 'mainnet',
    WALRUS_PUBLISHER_URL: 'https://publisher.example.com',
    SEAL_API_KEY: 'enoki-test-key',
  };

  it('accepts mainnet with a relayer, defaulting to mainnet endpoints and the Seal committee', () => {
    const cfg = loadConfig({
      WAS_HOME: home,
      SUI_PRIVATE_KEY: key,
      ...MAINNET_BASE,
      RELAYER_URL: 'https://relayer.example.com',
    });
    expect(cfg.network).toBe('mainnet');
    expect(cfg.rpcUrls).toEqual(['https://fullnode.mainnet.sui.io:443']);
    expect(cfg.walrusAggregatorUrl).toBe('https://aggregator.walrus-mainnet.walrus.space');
    expect(cfg.walrusPublisherUrl).toBe('https://publisher.example.com');
    expect(cfg.sealServers).toEqual([SEAL_MAINNET_COMMITTEE_AGGREGATOR]);
    expect(cfg.channelLog).toBeUndefined();
  });

  it('accepts serverless mainnet once channel_log IDs are configured', () => {
    const cfg = loadConfig({
      WAS_HOME: home,
      SUI_PRIVATE_KEY: key,
      ...MAINNET_BASE,
      CHANNEL_LOG_PACKAGE_ID: '0xpkg',
      CHANNEL_LOG_REGISTRY_ID: '0xreg',
    });
    expect(cfg.relayerUrl).toBeUndefined();
    expect(cfg.channelLog).toEqual({ packageId: '0xpkg', registryId: '0xreg' });
  });

  it('rejects mainnet with no relayer and no channel_log package', () => {
    expect(() => loadConfig({ WAS_HOME: home, SUI_PRIVATE_KEY: key, ...MAINNET_BASE })).toThrowError(
      /RELAYER_URL.*CHANNEL_LOG_PACKAGE_ID/,
    );
  });

  it('rejects mainnet without a Walrus publisher or a committee API key, naming both', () => {
    let message = '';
    try {
      loadConfig({
        WAS_HOME: home,
        SUI_PRIVATE_KEY: key,
        SUI_NETWORK: 'mainnet',
        RELAYER_URL: 'https://relayer.example.com',
      });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/WALRUS_PUBLISHER_URL/);
    expect(message).toMatch(/SEAL_API_KEY/);
  });

  it('needs no SEAL_API_KEY on mainnet when SEAL_SERVERS names your own key servers', () => {
    const cfg = loadConfig({
      WAS_HOME: home,
      SUI_PRIVATE_KEY: key,
      SUI_NETWORK: 'mainnet',
      RELAYER_URL: 'https://relayer.example.com',
      WALRUS_PUBLISHER_URL: 'https://publisher.example.com',
      SEAL_SERVERS: '0xmine1,0xmine2',
    });
    expect(cfg.sealServers).toEqual(['0xmine1', '0xmine2']);
  });

  it('rejects testnet Seal servers left in config.env after switching to mainnet', () => {
    bootstrapConfig({ WAS_HOME: home });
    expect(() =>
      loadConfig({ WAS_HOME: home, ...MAINNET_BASE, RELAYER_URL: 'https://relayer.example.com' }),
    ).toThrowError(/SEAL_SERVERS lists testnet key servers/);
  });

  it('a first start with SUI_NETWORK=mainnet writes no testnet Seal servers', () => {
    const { config, configFile } = bootstrapConfig({
      WAS_HOME: home,
      ...MAINNET_BASE,
      RELAYER_URL: 'https://relayer.example.com',
    });
    const file = parseEnvFile(readFileSync(configFile, 'utf-8'));
    expect(file.SUI_NETWORK).toBe('mainnet');
    expect(file.SEAL_SERVERS).toBeUndefined();
    expect(config.sealServers).toEqual([SEAL_MAINNET_COMMITTEE_AGGREGATOR]);
  });

  it('requires both CHANNEL_LOG IDs together', () => {
    expect(() =>
      loadConfig({ WAS_HOME: home, SUI_PRIVATE_KEY: key, CHANNEL_LOG_PACKAGE_ID: '0xpkg' }),
    ).toThrowError(/CHANNEL_LOG_REGISTRY_ID/);
  });
});

describe('sealServerConfigs', () => {
  it('adds the aggregator URL and API key to committee servers only', () => {
    expect(
      sealServerConfigs({
        sealServers: ['0xind', SEAL_MAINNET_COMMITTEE_AGGREGATOR],
        sealApiKey: 'k',
      }),
    ).toEqual([
      { objectId: '0xind', weight: 1 },
      {
        objectId: SEAL_MAINNET_COMMITTEE_AGGREGATOR,
        weight: 1,
        aggregatorUrl: 'https://seal-aggregator-mainnet.mystenlabs.com',
        apiKeyName: 'X-API-Key',
        apiKey: 'k',
      },
    ]);
  });

  it('leaves the API key off when none is configured', () => {
    expect(sealServerConfigs({ sealServers: [SEAL_TESTNET_COMMITTEE_AGGREGATOR] })).toEqual([
      {
        objectId: SEAL_TESTNET_COMMITTEE_AGGREGATOR,
        weight: 1,
        aggregatorUrl: 'https://seal-aggregator-testnet.mystenlabs.com',
      },
    ]);
  });
});
