// Phase 7 rehearsal helpers — wallet mint, faucet, persona env, MCP spawn,
// transcript recorder. Pure ESM, no TypeScript build step required.

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { decodeSuiPrivateKey } from '@mysten/sui/cryptography';
import {
  FaucetError,
  FaucetRateLimitError,
  getFaucetHost,
  requestSuiFromFaucetV3,
} from '@mysten/sui/faucet';
import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const FAUCET_HOST = getFaucetHost('testnet');
const FAUCET_ENDPOINT = `${FAUCET_HOST}/v3/gas`;

export function mintPersona(label) {
  const kp = new Ed25519Keypair();
  return {
    label,
    address: kp.toSuiAddress(),
    privateKey: kp.getSecretKey(),
  };
}

// Re-hydrate personas from a previously-kept env dir. Reads .env.<label>
// files in alphabetical order so the first N become alice/bob/carol/... by
// position rather than by filename label (so reuse works even if labels
// from a prior run differ).
export function loadPersonasFromEnvDir(envDir, labels) {
  const files = readdirSync(envDir)
    .filter((f) => f.startsWith('.env.'))
    .sort();
  if (files.length < labels.length) {
    throw new Error(
      `--reuse-personas: ${envDir} has ${files.length} .env files, need ${labels.length}`,
    );
  }
  return labels.map((label, i) => {
    const text = readFileSync(join(envDir, files[i]), 'utf8');
    const m = /^SUI_PRIVATE_KEY=(.+)$/m.exec(text);
    if (!m) throw new Error(`No SUI_PRIVATE_KEY in ${files[i]}`);
    const privateKey = m[1].trim();
    const { secretKey } = decodeSuiPrivateKey(privateKey);
    const kp = Ed25519Keypair.fromSecretKey(secretKey);
    return { label, address: kp.toSuiAddress(), privateKey };
  });
}

// Faucet codes where the server released the reservation and asks clients to
// back off (https://faucet.sui.io/how-to-use/#automation). Anything else,
// and any error carrying a payout digest, is not retried automatically.
const BACKOFF_CODES = new Set(['overloaded', 'funds_unavailable', 'not_ready']);

// Fund one address over the faucet's public v3 proof-of-work API. Proof of
// work replaced the old per-IP rate limit; each attempt fetches and solves a
// fresh challenge, and the payout itself is submitted once per attempt.
export async function fundPersona(address, log = console.log, { maxRetries = 5 } = {}) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const res = await requestSuiFromFaucetV3({ host: FAUCET_HOST, recipient: address });
      log(`  faucet ok -> ${address} (tx ${res.digest})`);
      return { ok: true, endpoint: FAUCET_ENDPOINT, digest: res.digest };
    } catch (err) {
      const retryable =
        err instanceof FaucetRateLimitError ||
        (err instanceof FaucetError && !err.digest && BACKOFF_CODES.has(err.code));
      const status = err instanceof FaucetRateLimitError ? 429 : err?.status;
      const body =
        err instanceof FaucetError
          ? `${err.code ?? 'error'}: ${err.message}${err.digest ? ` (tx ${err.digest}: check before retrying)` : ''}`
          : (err?.message ?? String(err));
      if (retryable && attempt < maxRetries) {
        const wait = 5 + attempt * 5; // 10s, 15s, 20s, ...
        log(`  faucet ${status} for ${address.slice(0, 10)}…: ${body}; backing off ${wait}s (attempt ${attempt}/${maxRetries})`);
        await sleep(wait * 1000);
        continue;
      }
      log(`  faucet ${status ?? 'error'}: ${body}`);
      return { ok: false, endpoint: FAUCET_ENDPOINT, status, body };
    }
  }
  return { ok: false, endpoint: FAUCET_ENDPOINT };
}

export function personaEnv(persona, baseEnv, logDir) {
  return {
    ...baseEnv,
    SUI_PRIVATE_KEY: persona.privateKey,
    LOG_DIR: logDir,
  };
}

export function writePersonaEnvFile(persona, env, dir) {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `.env.${persona.label}`);
  const lines = Object.entries(env)
    .filter(([k]) => k === k.toUpperCase())
    .map(([k, v]) => `${k}=${v}`);
  writeFileSync(path, lines.join('\n') + '\n', { mode: 0o600 });
  return path;
}

export async function spawnPersona(persona, env, cliPath) {
  const transport = new StdioClientTransport({
    command: 'node',
    args: [cliPath],
    env,
  });
  const client = new Client({ name: `phase7-${persona.label}`, version: '0.1.0' });
  await client.connect(transport);
  return client;
}

export function createRecorder(timelinePath) {
  mkdirSync(join(timelinePath, '..'), { recursive: true });
  writeFileSync(timelinePath, '');
  const events = [];

  function append(event) {
    const line = JSON.stringify(event);
    appendFileSync(timelinePath, line + '\n');
    events.push(event);
  }

  return {
    boot(persona) {
      append({
        ts: new Date().toISOString(),
        type: 'persona-up',
        persona: persona.label,
        address: persona.address,
      });
    },
    step(meta) {
      append({ ts: new Date().toISOString(), type: 'step', ...meta });
    },
    note(text) {
      append({ ts: new Date().toISOString(), type: 'note', text });
    },
    events: () => events,
  };
}

// Wrap a tool call: time it, parse result, record both args and result (or
// errorCode) to the recorder. Throws on tool error AFTER recording so the
// orchestrator can decide to swallow expected failures (e.g. post-kick read).
export async function call(client, persona, tool, args, recorder, { stepName } = {}) {
  const start = Date.now();
  let raw;
  try {
    raw = await client.callTool({ name: tool, arguments: args });
  } catch (err) {
    const latencyMs = Date.now() - start;
    recorder.step({
      persona: persona.label,
      address: persona.address,
      stepName,
      tool,
      args,
      latencyMs,
      errorCode: 'TRANSPORT_ERROR',
      errorMessage: err?.message ?? String(err),
    });
    throw err;
  }
  const latencyMs = Date.now() - start;
  const text = raw.content?.[0]?.text;
  if (raw.isError) {
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = { message: text };
    }
    recorder.step({
      persona: persona.label,
      address: persona.address,
      stepName,
      tool,
      args,
      latencyMs,
      errorCode: parsed?.code ?? 'TOOL_ERROR',
      errorMessage: parsed?.message ?? text,
    });
    const e = new Error(`Tool ${tool} errored: ${text}`);
    e.errorCode = parsed?.code ?? 'TOOL_ERROR';
    e.toolErrorBody = parsed;
    throw e;
  }
  if (!text) {
    recorder.step({
      persona: persona.label,
      address: persona.address,
      stepName,
      tool,
      args,
      latencyMs,
      errorCode: 'NO_CONTENT',
    });
    throw new Error(`No content from ${tool}: ${JSON.stringify(raw)}`);
  }
  const result = JSON.parse(text);
  recorder.step({
    persona: persona.label,
    address: persona.address,
    stepName,
    tool,
    args,
    result,
    latencyMs,
  });
  return result;
}

export function assert(cond, message) {
  if (!cond) {
    const e = new Error(`Assertion failed: ${message}`);
    e.isAssertion = true;
    throw e;
  }
}

export function shortAddr(a) {
  if (typeof a !== 'string') return String(a);
  return a.length > 14 ? `${a.slice(0, 8)}…${a.slice(-4)}` : a;
}

// Sleep helper used between faucet + first on-chain op.
export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
