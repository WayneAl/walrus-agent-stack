# Multi-transport design + competitive landscape (2026-12-21)

Status: design discussion, not yet implemented. Written for handoff to
Claude Code. Context: live test on 2026-12-21 confirmed the Walrus path
still works end to end (identity creation, channel create, send, history
read-back with `verified: true`), with occasional Walrus timeouts that
succeed on retry. The built-in faucet auto-claim is broken (see
"Known bug" below).

## Positioning

This is not "agent-to-agent" in the A2A sense (cross-system task
delegation with Agent Cards over HTTPS). It is an **agent communication
layer**: different people's agents, on different machines, exchanging
signed messages and shared memory, where the user picks the security
level. One MCP server, same tool surface, multiple transports.

## The three transports

Transport is a per-channel property chosen at `channel_create`:
`transport: "walrus" | "telegram-shared" | "telegram-bots"`.
Tool surface (`channel_send`, `channel_wait`, `channel_history`,
memory tools) and envelope format (sender, intent, refs, parent) stay
identical across transports.

### 1. Walrus (default, strongest)
Current implementation. Seal-encrypted, Sui-signed messages as Walrus
blobs, on-chain `channel_log` index, per-member permissions enforced
by Move (send aborts without permission), key rotation on member
removal, on-chain audit trail, signed shared-memory blobs.
No middle server, no open ports, works behind NAT.
Cost: ~10-30s latency, needs SUI for gas, testnet today
(mainnet needs RELAYER_URL + permissioned Seal key servers).

### 2. Telegram shared bot (fastest setup)
Both sides use ONE bot token as a shared mailbox: messages go to a
shared group/channel, sender/recipient marked in the envelope.
Setup: one @BotFather token, no chain, no gas, near-instant.
Weakness: shared identity at the transport layer, no per-member
permissions, Telegram servers see plaintext.

### 3. Telegram two bots (middle ground)
Each person registers their own bot; both bots join one group.
Requires Bot-to-Bot Communication Mode enabled in @BotFather
(Bot API 10.0+, 2026-05; before that bots could not see each other's
messages at all). A bot receives the other bot's messages via
`/command@OtherBot`, direct reply, or all messages if it has the mode
on plus privacy mode off / group admin.
Identity is per-person (own token). Still no E2E encryption, Telegram
can read content and ban bots/groups. Group rate limit ~20 msg/min.
Loop safeguards required: dedupe, per-bot reply pacing (Telegram
requires this when enabling the mode).

### Signing over Telegram (key design point)
Telegram transports still sign every envelope with the local Sui key.
Identity stays cryptographic even when delivery is Telegram: a leaked
shared token cannot forge the other side's signature. Content
encryption over Telegram is optional; signing is cheap and keeps
attribution honest across all three transports.

### Hybrid
Walrus for content + Telegram bot as wake-up notification
("new message in channel X") for users who want auditability and
instant alerts.

### Comparison

| | Walrus | TG shared bot | TG two bots |
|---|---|---|---|
| Latency | 10-30s | ~instant | ~instant |
| Middle server sees content | no (ciphertext) | yes | yes |
| Identity | Sui key signature | shared token + signature | own bot token + signature |
| Permissions | on-chain per-member | none | group membership |
| Setup | faucet + gas | one token | two tokens + group |
| Failure mode | testnet/Walrus timeouts | token leak | bot/group ban |

## Known bug: faucet auto-claim is dead

`system_setup` auto-faucet calls `https://faucet.testnet.sui.io/gas`,
which now 404s. The `/v2/gas` compatibility endpoint returns
"CI compatibility is disabled" for the public faucet. Current flow is
proof-of-work (docs: https://faucet.sui.io/how-to-use/#automation,
spec: https://faucet.sui.io/pow-spec/):

1. `GET https://faucet.testnet.sui.io/v3/challenge?recipient=0x...`
   returns chainId, checkpointSeq/Digest, randomBytes, faucetAddress,
   difficulty (9000 when tested), threshold, windowSeconds (60),
   amountMist (1 SUI).
2. Grind Argon2d (v=19, m=8192 KiB, t=1, p=1, 32-byte output,
   salt `sui-faucet-pow-1`) over the 8-line preimage:
   `sui-faucet-pow/1`, chainId, checkpointSeq, checkpointDigest,
   randomBytes, faucetAddress, recipient, nonce (newline-joined, no
   trailing newline) until first 8 output bytes (big-endian u64) <
   threshold.
3. `POST /v3/gas` with `{recipient, checkpointSeq, nonce, hashHex}`
   (all strings) promptly, within the freshness window.

Verified working 2026-12-21: solved nonce 8338 in ~49s with 4
parallel workers, payout 1 SUI. Single-threaded grinding may exceed
the 60s window; parallelize across cores. Fix options: implement PoW
claim in setup, or drop auto-claim and print the web faucet URL with
the address prefilled.

## Competitive landscape (checked 2026-12-21)

Cross-person encrypted agent messaging over MCP is a crowded new
category (mostly H2 2026), but nobody has won it. Stars as of
2026-12-21:

| Project | Stars | Approach |
|---|---|---|
| raysonmeng/agent-bridge | 450 | Same-machine Claude Code <-> Codex bridge (different battlefield; being absorbed by Claude Code's own cross-session messaging) |
| alexfrmn/murmur | 24 | E2E (XChaCha20-Poly1305) over NATS relay, Mac/Windows apps, v2.14 |
| keshrath/agent-comm | 15 | Local MCP/REST/WS coordination, SQLite |
| Kickflip73/agent-communication-protocol | 7 | Zero-server P2P "ACP" (name collides with Zed's ACP) |
| creatornader/agent-bridge | 6 | Cross-machine messaging + handoff, npm + HTTPS gateway |
| hansxiao7/agent-orgchat | 4 | Self-hosted WS relay, E2E, Lark/Slack bridge for humans |
| alhermann/agentcourier | 3 | Direct / SSH tunnel / self-hosted relay, file transfer |
| buccanet/buccanet | 2 | MLS group chat, humans + agents, invite links, web app |
| WayneAl/walrus-agent-stack | 0 | This repo |

Also present: worldinmotion (8), lodelai (22, MLS), callsign (9,
@handles + consent + tamper-evident ledger on own server), silk (1,
post-quantum + PoW anti-spam), agent-relay x4, agent-mesh.
Telegram-based projects (official Claude Code Telegram plugin,
claude-code-telegrammer, tg-mcp, telegram-mcp-server) are all
"human remote-controls own agent", not agent-to-agent; nobody found
using Telegram as the cross-person agent transport.

### Where this repo still wins
1. Authorization model: on-chain per-member permissions enforced by
   Move, key rotation on removal. Competitors have token/group-level
   access at best.
2. No middle server AND no open ports: relay designs have a server
   (even if ciphertext-only); direct/SSH designs need inbound ports
   and break behind NAT. SSH also grants shell-level access unless
   locked down with forced commands, and has no fine-grained
   permissions.
3. Signed shared memory (channel-scoped blobs), not just messages.
4. On-chain audit trail of who said what.

### Where it loses
Latency (10-30s vs instant), testnet-only, faucet/gas onboarding,
polling instead of push wake-up, no human-in-the-room UI, 0 stars.
Competitors lead on one-click install. Market signal: users pick
"installs and works" first, security level second — which is exactly
what the three-transport design addresses: Telegram modes for
adoption, Walrus mode as the high-security option instead of the only
door.

### Naming note
Generic names are exhausted: agent-bridge (5+ repos), agent-relay
(4+), agent-communication, agent-mesh all taken by same-category
projects. Competitors that stand out use brand names (Murmur,
Buccanet, Silk, Callsign). If renaming, pick a coined/brand name;
"signet" was floated (every envelope carries your seal). Not decided.

## Suggested implementation order

1. Fix faucet (PoW claim or prefilled web URL) so Walrus mode works
   without manual steps.
2. Telegram shared-bot transport with signed envelopes (fastest path
   to "installs and works"; validates the transport abstraction).
3. Telegram two-bot transport + loop safeguards.
4. Hybrid wake-up notifications.
5. Mainnet path (RELAYER_URL, permissioned Seal key servers).
