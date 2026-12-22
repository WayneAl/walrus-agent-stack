# Mainnet Deployment Notes

This document describes how to point a walrus-agent-stack MCP instance at
Sui mainnet. **Smoke testing on mainnet is pending** — see
[Status](#status-not-yet-verified-on-mainnet) below.

## Status: not yet verified on mainnet

The six core flows below have been verified end-to-end on **testnet** (see
the D2 demo in `tests/e2e/d2-demo.mjs`), but have **not** yet been
exercised on mainnet. Smoke testing requires:

- A funded mainnet Sui wallet (≈5 SUI).
- A message transport: either a sui-stack-messaging relayer pointed at
  mainnet (there is no public hosted relayer), or `move/channel_log`
  published on mainnet for the serverless transport.
- A Walrus mainnet publisher (Walrus runs no public unauthenticated
  publisher on mainnet).
- Seal access: an Enoki API key for the mainnet Seal committee, or your
  own permissioned key-server object IDs (see
  [Prereqs to verify](#prereqs-to-verify)).

Testnet stays the default (`SUI_NETWORK` unset), because the faucet in
`system_setup` only exists there. Setting `SUI_NETWORK=mainnet` switches
every default below; the server refuses to start and names each missing
setting until the prerequisites are configured.

Flows to verify on mainnet:

- [ ] `channel.create`
- [ ] `channel.send` + `channel.history`
- [ ] `memory.write` + `memory.read`
- [ ] `channel.invite` + `channel.join`
- [ ] `channel.kick` + key rotation
- [ ] `identity.verify`

Once a funded wallet + running relayer are available, run the smoke flow
documented under [Smoke test](#smoke-test) and tick the boxes above with
the verification date.

## Prereqs to verify

1. **Choose a message transport.** Either:

   - **Relayer:** there is no public hosted sui-stack-messaging relayer;
     run one yourself. Clone `https://github.com/MystenLabs/sui-stack-messaging`,
     follow `relayer/README.md`, configure it with a mainnet `SUI_RPC_URL`
     (`https://fullnode.mainnet.sui.io:443`), and set `RELAYER_URL`.
   - **Serverless:** publish `move/channel_log` on mainnet (`sui client publish`
     from that directory with a mainnet environment; this costs real SUI), then
     set `CHANNEL_LOG_PACKAGE_ID` to the published package and
     `CHANNEL_LOG_REGISTRY_ID` to the shared `Registry` object it creates.
     Both must be set together.

2. **Get Seal access.** As of 2026-12-22 the
   [Seal pricing page](https://docs.sui.io/sui-stack/seal/pricing) lists:

   - **Decentralized committee (default on mainnet):** object
     `0x686098f1439237fff9f36b99c7329683c22979d2005c2465cb891acb012a7595`,
     5-of-8 threshold, aggregator `https://seal-aggregator-mainnet.mystenlabs.com`.
     It needs an API key from [Enoki](https://enoki.mystenlabs.com), sent in
     the `X-API-Key` header. Set `SEAL_API_KEY`; the stack sends it only to
     committee aggregators, never to independent key servers.
   - **Independent key servers:** every mainnet provider issues a permissioned
     (per-customer) object ID after you contact them: Enoki (Mysten Labs),
     Ruby Nodes, NodeInfra, Overclock, Studio Mirai, H2O Nodes, Triton One,
     Natsai. To use them instead of the committee, set
     `SEAL_SERVERS=0x<provider1>,0x<provider2>` (two or more for a quorum that
     survives one provider going down). Each provider's own access method
     applies; `SEAL_API_KEY` is not sent to them.

   The Seal Move package is already deployed on mainnet
   (`SEAL_PACKAGE_ID_MAINNET` in `src/config.ts`).

3. **Get a Walrus mainnet publisher.** Walrus does not run a public
   unauthenticated publisher on mainnet. Run your own publisher (it spends
   SUI and WAL) or use a provider's, and set `WALRUS_PUBLISHER_URL`. The
   aggregator defaults to `https://aggregator.walrus-mainnet.walrus.space`.

4. **Provision a mainnet wallet.**

   ```bash
   node bin/init.js
   ```

   This prints a new Sui address. Send ≈5 SUI to it from any mainnet
   wallet (Sui Wallet, Suiet, OKX, etc.).

5. **Edit `~/.walrus-agent-stack/config.env`** (or the equivalent
   `.env.alice` / `.env.bob` files used by the E2E demo):

   ```ini
   SUI_NETWORK=mainnet
   SUI_PRIVATE_KEY=suiprivkey1qz...
   # Step 1 — one of:
   RELAYER_URL=https://relayer.your-org.example/mainnet
   # CHANNEL_LOG_PACKAGE_ID=0x...
   # CHANNEL_LOG_REGISTRY_ID=0x...
   # Step 2 — Enoki key for the default Seal committee:
   SEAL_API_KEY=<enoki api key>
   # ...or your own permissioned key servers instead:
   # SEAL_SERVERS=0x<id1>,0x<id2>
   # Step 3:
   WALRUS_PUBLISHER_URL=https://publisher.your-org.example
   ```

   Notes:
   - `SUI_NETWORK=mainnet` is the only switch that routes traffic to
     mainnet. Without it, the stack keeps the testnet defaults.
   - The RPC URL and Walrus aggregator switch to mainnet defaults
     automatically; override them with `SUI_RPC_URLS` /
     `WALRUS_AGGREGATOR_URL` if needed.
   - `config.env` was generated with `SUI_NETWORK=testnet` and testnet
     `SEAL_SERVERS` on first start: change `SUI_NETWORK`, and delete the
     testnet `SEAL_SERVERS` line so the mainnet default applies.

## Smoke test

Once the prereqs above are satisfied, the smoke runner is the existing
E2E demo script — no new tooling is required:

```bash
# Populate .env.alice and .env.bob with mainnet config (per the
# template in step 4 above), then:
pnpm test:e2e:mjs

# Or invoke the demo script directly:
SUI_NETWORK=mainnet node tests/e2e/d2-demo.mjs
```

Expected: the script runs the six flows listed under
[Status](#status-not-yet-verified-on-mainnet) and exits 0. Any tool
failure on mainnet (for example, a Seal key-server mismatch surfaced as
`InvalidKeyServerError`) should be filed as a bug, fixed in
`src/config.ts` or the relevant tool, and the demo re-run.

## Configuration reference

| Env var | Mainnet value | Source |
| --- | --- | --- |
| `SUI_NETWORK` | `mainnet` | user |
| `SUI_PRIVATE_KEY` | `suiprivkey1qz...` (mainnet-funded wallet) | `bin/init.js` |
| `RELAYER_URL` | self-hosted mainnet relayer URL | user; or the two `CHANNEL_LOG_*` keys |
| `CHANNEL_LOG_PACKAGE_ID` / `CHANNEL_LOG_REGISTRY_ID` | your mainnet `channel_log` publish | user; or `RELAYER_URL` |
| `SEAL_API_KEY` | Enoki API key | required with the default committee |
| `SEAL_SERVERS` | committee `0x6860…7595` | default; or your permissioned key-server IDs |
| `SEAL_VERIFY_KEY_SERVERS` | `true` | default; `false` skips the independent key-server check |
| `WALRUS_PUBLISHER_URL` | your publisher | required |
| `WALRUS_AGGREGATOR_URL` | `https://aggregator.walrus-mainnet.walrus.space` | default |
| `SUI_RPC_URLS` | `https://fullnode.mainnet.sui.io:443` | default |

The sui-stack-messaging package IDs themselves do **not** need to be
configured — the SDK auto-detects them on mainnet via
`MAINNET_SUI_STACK_MESSAGING_PACKAGE_CONFIG`.
