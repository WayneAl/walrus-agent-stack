import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { ToolLog, type LogEntry } from '../../src/logging.js';
import {
  debugTool,
  resendTool,
  healthTool,
  setupTool,
  requestTestnetFaucet,
} from '../../src/tools/system.js';
import { Outbox } from '../../src/outbox.js';
import type { Dispatcher } from '../../src/mcp/dispatch.js';
import type { SdkContext } from '../../src/sdk-client.js';

describe('system_debug tool', () => {
  it('has correct name and non-empty description', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wa-sysdbg-'));
    const log = new ToolLog(dir);
    const tool = debugTool(log);
    expect(tool.name).toBe('system_debug');
    expect(typeof tool.description).toBe('string');
    expect((tool.description ?? '').length).toBeGreaterThan(0);
  });

  it('returns the most recent N entries in reverse order', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wa-sysdbg-'));
    const log = new ToolLog(dir);
    log.record({ tool: 'a', durationMs: 1, errorCode: null, inputHash: 'ha' });
    log.record({ tool: 'b', durationMs: 2, errorCode: null, inputHash: 'hb' });
    log.record({ tool: 'c', durationMs: 3, errorCode: 'INVALID_ARGS', inputHash: 'hc' });

    const tool = debugTool(log);
    const result = (await tool.handler({ limit: 2 })) as { entries: LogEntry[] };
    expect(result.entries.length).toBe(2);
    expect(result.entries[0]!.tool).toBe('c');
    expect(result.entries[1]!.tool).toBe('b');
    expect(result.entries[0]!.errorCode).toBe('INVALID_ARGS');
  });
});

interface ResendResult {
  id: string;
  status: 'sent' | 'failed';
  result?: unknown;
  error?: unknown;
}

describe('system_resend tool', () => {
  it('replays each pending item via the dispatcher; sent items leave the outbox, failed remain', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wa-resend-'));
    const outbox = new Outbox(dir);
    outbox.enqueue({ id: 'item-1', tool: 'channel.send', args: { channel_id: 'c', content: 'a' } });
    outbox.enqueue({ id: 'item-2', tool: 'channel.send', args: { channel_id: 'c', content: 'b' } });

    const invoke = vi
      .fn()
      .mockImplementationOnce(async () => ({ ok: true, which: 'item-1' }))
      .mockImplementationOnce(async () => {
        throw { code: 'RELAYER_UNREACHABLE', message: 'still down' };
      });
    const dispatcher = { invoke } as unknown as Dispatcher;

    const tool = resendTool(outbox, dispatcher);
    const res = (await tool.handler({})) as { processed: ResendResult[] };

    expect(invoke).toHaveBeenCalledTimes(2);
    expect(res.processed).toHaveLength(2);
    expect(res.processed[0]!.id).toBe('item-1');
    expect(res.processed[0]!.status).toBe('sent');
    expect(res.processed[0]!.result).toEqual({ ok: true, which: 'item-1' });
    expect(res.processed[1]!.id).toBe('item-2');
    expect(res.processed[1]!.status).toBe('failed');
    expect(res.processed[1]!.error).toMatchObject({ code: 'RELAYER_UNREACHABLE' });

    const remaining = outbox.pending();
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.id).toBe('item-2');
    // The failed item's attempt counter incremented before invoke.
    expect(remaining[0]!.attempts).toBe(1);
  });

  it('exposes the right tool name and description', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wa-resend-meta-'));
    const outbox = new Outbox(dir);
    const dispatcher = { invoke: vi.fn() } as unknown as Dispatcher;
    const tool = resendTool(outbox, dispatcher);
    expect(tool.name).toBe('system_resend');
    expect(tool.description).toBeTruthy();
  });
});

interface HealthResult {
  status: 'ok' | 'degraded';
  address: string;
  checks: Record<string, { ok: boolean; detail?: string }>;
}

function buildSdkStub(
  getBalance: (opts: { owner: string }) => Promise<unknown>,
  config: Record<string, unknown> = { relayerUrl: 'https://relayer.test.example.com' },
): {
  sdk: SdkContext;
  keypair: Ed25519Keypair;
} {
  const keypair = Ed25519Keypair.generate();
  const sdk = {
    keypair,
    config,
    client: {
      core: { getBalance },
    },
  } as unknown as SdkContext;
  return { sdk, keypair };
}

function fakeResponse(ok: boolean, status: number): Response {
  return { ok, status } as unknown as Response;
}

describe('system_health tool', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('has correct name and non-empty description', () => {
    const { sdk } = buildSdkStub(async () => ({
      balance: { coinType: '0x2::sui::SUI', balance: '0', coinBalance: '0' },
    }));
    const tool = healthTool(sdk);
    expect(tool.name).toBe('system_health');
    expect(typeof tool.description).toBe('string');
    expect((tool.description ?? '').length).toBeGreaterThan(0);
  });

  it('returns status ok with all probes green and the keypair address', async () => {
    const { sdk, keypair } = buildSdkStub(async () => ({
      balance: { coinType: '0x2::sui::SUI', balance: '12345', coinBalance: '12345' },
    }));
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(fakeResponse(true, 200));

    const tool = healthTool(sdk);
    const res = (await tool.handler({})) as HealthResult;

    expect(res.status).toBe('ok');
    expect(res.address).toBe(keypair.toSuiAddress());
    expect(res.checks.rpc!.ok).toBe(true);
    expect(res.checks.rpc!.detail).toContain('12345');
    expect(res.checks.relayer!.ok).toBe(true);
    expect(res.checks.walrus!.ok).toBe(true);
    expect(res.checks.seal!.ok).toBe(true);
    expect(vi.mocked(globalThis.fetch).mock.calls[0]![0]).toBe(
      'https://relayer.test.example.com/health_check',
    );
  });

  it('marks rpc failure as degraded while relayer can still be ok', async () => {
    const { sdk } = buildSdkStub(async () => {
      throw new Error('grpc unreachable');
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(fakeResponse(true, 200));

    const tool = healthTool(sdk);
    const res = (await tool.handler({})) as HealthResult;

    expect(res.status).toBe('degraded');
    expect(res.checks.rpc!.ok).toBe(false);
    expect(res.checks.rpc!.detail).toContain('grpc unreachable');
    expect(res.checks.relayer!.ok).toBe(true);
  });

  it('cascades relayer failure into walrus and seal probes', async () => {
    const { sdk } = buildSdkStub(async () => ({
      balance: { coinType: '0x2::sui::SUI', balance: '7', coinBalance: '7' },
    }));
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('relayer offline'));

    const tool = healthTool(sdk);
    const res = (await tool.handler({})) as HealthResult;

    expect(res.status).toBe('degraded');
    expect(res.checks.relayer!.ok).toBe(false);
    expect(res.checks.relayer!.detail).toContain('relayer offline');
    expect(res.checks.walrus!.ok).toBe(false);
    expect(res.checks.seal!.ok).toBe(false);
  });
});

const SERVERLESS_CONFIG = {
  network: 'testnet',
  walrusAggregatorUrl: 'https://aggregator.test',
  sealServers: ['0xs1', '0xs2'],
};

describe('system_health tool (serverless)', () => {
  it('probes rpc + Walrus aggregator and reports the relayer as serverless', async () => {
    const { sdk } = buildSdkStub(
      async () => ({ balance: { balance: '5' } }),
      SERVERLESS_CONFIG,
    );
    const fetchImpl = vi.fn(async () => fakeResponse(false, 404));
    const res = (await healthTool(sdk, fetchImpl).handler({})) as HealthResult;
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect((fetchImpl.mock.calls[0] as unknown[])[0]).toBe('https://aggregator.test');
    expect(res.checks.relayer).toEqual({ ok: true, detail: 'serverless (Sui + Walrus)' });
    // Any HTTP answer means the aggregator is reachable.
    expect(res.checks.walrus!.ok).toBe(true);
    expect(res.checks.seal!.ok).toBe(true);
    expect(res.status).toBe('ok');
  });

  it('marks walrus down when the aggregator is unreachable', async () => {
    const { sdk } = buildSdkStub(async () => ({ balance: { balance: '5' } }), SERVERLESS_CONFIG);
    const fetchImpl = vi.fn(async () => {
      throw new Error('fetch failed');
    });
    const res = (await healthTool(sdk, fetchImpl).handler({})) as HealthResult;
    expect(res.checks.walrus!.ok).toBe(false);
    expect(res.status).toBe('degraded');
  });
});

interface SetupResult {
  address: string;
  network: string;
  balance_sui: number;
  funded: boolean;
  faucet?: { ok: boolean; endpoint?: string; status?: number; code?: string; digest?: string };
  web_faucet: string;
  next_steps: string;
}

describe('system_setup tool', () => {
  it('skips the faucet when already funded', async () => {
    const { sdk, keypair } = buildSdkStub(
      async () => ({ balance: { balance: '1000000000' } }),
      SERVERLESS_CONFIG,
    );
    const requestFaucet = vi.fn();
    const tool = setupTool(sdk, requestFaucet);
    expect(tool.name).toBe('system_setup');
    const res = (await tool.handler({})) as SetupResult;
    const address = keypair.toSuiAddress();
    expect(res).toMatchObject({
      address,
      network: 'testnet',
      balance_sui: 1,
      funded: true,
      web_faucet: `https://faucet.sui.io/?address=${address}`,
    });
    expect(res.faucet).toBeUndefined();
    expect(requestFaucet).not.toHaveBeenCalled();
  });

  it('requests the faucet when under 0.05 SUI and re-reads the balance', async () => {
    const balances = ['0', '1000000000'];
    const { sdk, keypair } = buildSdkStub(
      async () => ({ balance: { balance: balances.shift() } }),
      SERVERLESS_CONFIG,
    );
    const requestFaucet = vi.fn(async () => ({
      ok: true,
      endpoint: 'https://faucet.testnet.sui.io/v3/gas',
      digest: TX_DIGEST,
      amount_sui: 1,
    }));
    const res = (await setupTool(sdk, requestFaucet).handler({})) as SetupResult;
    expect(requestFaucet).toHaveBeenCalledWith(keypair.toSuiAddress());
    expect(res.faucet).toMatchObject({ ok: true, digest: TX_DIGEST });
    expect(res.funded).toBe(true);
    expect(res.balance_sui).toBe(1);
  });

  it('reports a failed faucet and points at the web faucet', async () => {
    const { sdk } = buildSdkStub(async () => ({ balance: { balance: '0' } }), SERVERLESS_CONFIG);
    const requestFaucet = vi.fn(async () => ({ ok: false, status: 503, code: 'overloaded' }));
    const res = (await setupTool(sdk, requestFaucet).handler({})) as SetupResult;
    expect(requestFaucet).toHaveBeenCalledTimes(1);
    expect(res.funded).toBe(false);
    expect(res.faucet).toMatchObject({ ok: false, status: 503, code: 'overloaded' });
    expect(res.next_steps).toContain(res.web_faucet);
  });

  it('asks to check the payout transaction when the faucet returns a digest without success', async () => {
    const { sdk } = buildSdkStub(async () => ({ balance: { balance: '0' } }), SERVERLESS_CONFIG);
    const requestFaucet = vi.fn(async () => ({
      ok: false,
      status: 502,
      code: 'payout_status_unknown',
      digest: TX_DIGEST,
    }));
    const res = (await setupTool(sdk, requestFaucet).handler({})) as SetupResult;
    expect(res.funded).toBe(false);
    expect(res.next_steps).toContain(TX_DIGEST);
    expect(res.next_steps).not.toContain(res.web_faucet);
  });

  it('never calls the faucet on mainnet', async () => {
    const { sdk } = buildSdkStub(async () => ({ balance: { balance: '0' } }), {
      ...SERVERLESS_CONFIG,
      network: 'mainnet',
    });
    const requestFaucet = vi.fn();
    const res = (await setupTool(sdk, requestFaucet).handler({})) as SetupResult;
    expect(requestFaucet).not.toHaveBeenCalled();
    expect(res.funded).toBe(false);
  });
});

// Valid base58 32-byte digests (from the faucet's published PoW conformance vectors).
const TX_DIGEST = 'GzBdc9tbUe3s2PK1iVJcyQBj5TvdX7bJiAHWbhBDYiYb';
const CHAIN_ID = '8wWZfv1HjQxjB5ncmC9CQqqRqUMBiEZXnc5FhS9zRe1v';

function challengeFor(recipient: string) {
  return {
    version: 1,
    domain: 'sui-faucet-pow/1',
    algorithm: 'argon2d',
    argon2Version: 19,
    salt: 'sui-faucet-pow-1',
    memorySize: 8192,
    iterations: 1,
    parallelism: 1,
    hashLength: 32,
    chainId: CHAIN_ID,
    checkpointSeq: '1713342',
    checkpointDigest: TX_DIGEST,
    randomBytes: 'mJ4ZqDXQasy17GTiGfp0/OYAGCR+7reLM5+Gb39YtoAIaPuh1wj+z5J7po+eSze3',
    faucetAddress: '0x949cd75a2485cc18b8258634ffd9b849a687e2e2a0b4c2444a21f007fc79adc4',
    recipient,
    // Lowest difficulty the protocol allows, so the test solves in a few hashes.
    difficulty: '2',
    threshold: '9223372036854775808',
    windowSeconds: 60,
    amountMist: '1000000000',
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('requestTestnetFaucet (v3 proof of work)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('fetches a challenge, solves it and submits the proof once', async () => {
    const recipient = Ed25519Keypair.generate().toSuiAddress();
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse(challengeFor(recipient)))
      .mockResolvedValueOnce(
        jsonResponse({
          status: 'success',
          digest: TX_DIGEST,
          recipient,
          amountMist: '1000000000',
          difficulty: '2',
        }),
      );

    const res = await requestTestnetFaucet(recipient);

    expect(res).toEqual({
      ok: true,
      endpoint: 'https://faucet.testnet.sui.io/v3/gas',
      digest: TX_DIGEST,
      amount_sui: 1,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const [challengeUrl, challengeInit] = fetchSpy.mock.calls[0]!;
    expect(challengeUrl).toBe(
      `https://faucet.testnet.sui.io/v3/challenge?recipient=${encodeURIComponent(recipient)}`,
    );
    expect((challengeInit as RequestInit).method).toBe('GET');
    const [gasUrl, gasInit] = fetchSpy.mock.calls[1]!;
    expect(gasUrl).toBe('https://faucet.testnet.sui.io/v3/gas');
    expect((gasInit as RequestInit).method).toBe('POST');
    const proof = JSON.parse((gasInit as RequestInit).body as string) as Record<string, string>;
    expect(Object.keys(proof).sort()).toEqual(['checkpointSeq', 'hashHex', 'nonce', 'recipient']);
    expect(proof.recipient).toBe(recipient);
    expect(proof.checkpointSeq).toBe('1713342');
    expect(proof.nonce).toMatch(/^(0|[1-9][0-9]*)$/);
    expect(proof.hashHex).toMatch(/^[0-9a-f]{64}$/);
    // The first 8 bytes, big-endian, must be under the challenge's threshold.
    expect(BigInt(`0x${proof.hashHex!.slice(0, 16)}`) < 9223372036854775808n).toBe(true);
  });

  it('returns the faucet error code without retrying the payout', async () => {
    const recipient = Ed25519Keypair.generate().toSuiAddress();
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse(challengeFor(recipient)))
      .mockResolvedValueOnce(jsonResponse({ code: 'overloaded', error: 'faucet busy' }, 503));

    const res = await requestTestnetFaucet(recipient);

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(res).toMatchObject({ ok: false, status: 503, code: 'overloaded' });
    expect(res.digest).toBeUndefined();
  });

  it('keeps the payout digest from an uncertain result', async () => {
    const recipient = Ed25519Keypair.generate().toSuiAddress();
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse(challengeFor(recipient)))
      .mockResolvedValueOnce(
        jsonResponse({ code: 'payout_status_unknown', digest: TX_DIGEST }, 502),
      );

    const res = await requestTestnetFaucet(recipient);

    expect(res).toMatchObject({
      ok: false,
      status: 502,
      code: 'payout_status_unknown',
      digest: TX_DIGEST,
    });
  });

  it('reports HTTP 429 from the faucet', async () => {
    const recipient = Ed25519Keypair.generate().toSuiAddress();
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonResponse({}, 429));

    const res = await requestTestnetFaucet(recipient);

    expect(res).toMatchObject({ ok: false, status: 429 });
  });
});
