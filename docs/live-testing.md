# Live-first testing

Foundry's hardest failures happen only against the real CLIs and the real launchd environment. Examples: a LaunchAgent PATH that found a broken `claude` and no `node`; `ProcessType: Background` throttling every CLI; `claude auth status` taking 3–7 s under launchd; cold `codex exec` calls timing out. Recorded fixtures would have passed all of them. Replays give fast, deterministic protocol parsing. Live runs are the truth, so they run often and the fixtures stay fresh.

## Tiers

| Command | What runs | When |
|---|---|---|
| `bun run test` | Replays only: no network and no CLI calls. Includes the freshness check. | Every change; CI |
| `bun run test:live` | The same cassette-backed tests run live against this machine's subscriptions: Claude on `~/.claude`, Codex's ChatGPT login on `~/.codex`, and local Kingdom. Every cassette is re-recorded, then everything replays. | Nightly, and after any CLI upgrade, agent-session minor release or patch that changes how an agent is launched |
| `bun run test:live:daemon` | A small live smoke inside a throwaway LaunchAgent that uses the installed daemon's PATH and ProcessType and has no terminal environment. It runs the status probes. | Nightly, and after any daemon/plist change |
| `bun run vcr:refresh` | `test:live`, then `test:live:daemon`. Exits non-zero on any failure or drift. | The scheduled job |
| `bun run test:live:api` | The API-key provider smoke. It uses paid keys from `.env`, so it is off the subscription cadence. | On demand |

A release train runs `train:adopt`, which is `test:live` without the Muse session. On a Mac, Muse saves its login in the person's own keychain, and a train runs with nobody watching. Muse's recordings go stale with every minor release of `@inixiative/agent-session`, so the train leaves that branch marked incomplete, and a person runs `test:live` on it. A patch release leaves every recording fresh.

Run live tiers from a worktree, never from the checkout the daemon runs. They rewrite cassettes, and `vcr:refresh` refuses to run in the daemon's checkout.

The live tiers resolve `claude`, `codex` and `node` exactly as `daemon:install` does (`resolveDaemonPath`). They start test processes with a clean environment, so no parent Claude Code session variable, credential or wrapper leaks in.

Each process may make at most 80 live calls (`FOUNDRY_VCR_MAX_LIVE`). A full live run makes over 40 (the status probes many tests share are recorded once per run and replayed after that); at the old cap of 40 the last scenario in the run was refused, which showed up as a call "not admitted". If local Kingdom (`FOUNDRY_VCR_KINGDOM_URL`, default `http://127.0.0.1:8200`) is down, its scenarios are skipped and its cassettes are not refreshed; the age limit catches that eventually.

**Limit: the live tier runs the real login, not Foundry's profile composition.** Tests build Foundry against temporary profiles, so the recorder runs the real CLI with the account's own HOME, drops a temporary `CLAUDE_CONFIG_DIR`/`CODEX_HOME` and uses the daemon's PATH. A composed private Codex home stays private: the recorder runs it on a copy of its config with the account's `~/.codex/auth.json` linked in, so live calls prove that no user instructions load. The CLI protocol, the login, latency and launchd behaviour are live. How Foundry composes profile environments is covered by the unit tests.

## The VCR

The VCR is `packages/foundry/src/vcr/`, ported from the template's `packages/shared/src/vcr`. It keeps the template's API: `new VCR(dir, { service, version, sanitizers })`, `queue(method, name)`, `capture`, `captureResponse`, the static version cache, `cliVersion` and `fetchVersion`. `FOUNDRY_VCR=record|replay` sets the mode explicitly. Replay never calls live, and a missing cassette is an error rather than a silent recording.

Foundry's transports are its seams:

- **Process stdio** (`ProcessCassettes`): Claude stream-json sessions through `@inixiative/agent-session`, Codex app-server JSON-RPC sessions, and the `claude auth status` probe. Each stdout and stderr line is tagged with the number of stdin events (writes, or `end`) that preceded it. Replay releases a line once the same number of stdin events has happened, so turns replay in their live order with no timers. Replay also:
  - remaps JSON-RPC request ids;
  - fills `{{cwd}}` back in with the replay's working directory;
  - refuses any stdin line that differs from the recording after the same scrubbing (only JSON-RPC request ids may differ), and refuses to end stdin before every recorded line was sent.
- **HTTP** (`httpCassettes`): a `fetch` for the Kingdom endpoints, in the template's captureResponse shape plus the request. Replay refuses a different method or path.
- **WebSocket** (`webSocketCassettes`): received frames are tagged with how many frames the client had sent. Replay refuses a sent frame that differs from the recording.

Test helpers are in `packages/foundry/tests/helpers/vcr.ts`: `recordedClaudeStatus`, `recordedCodexStatus` and `recordedMuseStatus` expose `statusChecks` and `statusSpawn`, and `recordedMuseConnect` exposes `connect` and `launches`.

## Cassettes

Cassettes live at `packages/foundry/tests/fixtures/vcr/<service>/<method>.<name>.json`:

```json
{
  "version": "2.1.281",
  "status": 0,
  "body": { "kind": "process", "argv": ["claude", "--print", "..."], "cwd": "{{cwd}}", "stdin": ["..."], "stdinEnded": false,
            "frames": [{ "after": 1, "stream": "stdout", "data": "{\"type\":\"system\",\"subtype\":\"init\",...}" }],
            "exit": { "after": 2, "code": null, "killed": true } },
  "recorded": { "service": "claude", "cli": "claude", "model": "claude-haiku-4-5-20251001", "recordedAt": "2026-09-24T05:01:54Z",
                "agentSession": "0.2.0", "environment": "terminal", "durationMs": 3689 }
}
```

`version` is the CLI version. For Kingdom, which has no CLI, it is a hash of its OpenAPI document.

`outcome.<name>.json` cassettes hold the conclusion Foundry reached live, such as content, evidence and release state. Every replay must reach the same conclusion, and a live run also replays in-process and compares.

### Scrubbing

Nothing is written unscrubbed:

- **Paths.** The working directory becomes `{{cwd}}`, the temp directory becomes `{{tmp}}` and the account home becomes `~`. The username and hostname are replaced.
- **Secrets.** Tokens are replaced wherever they appear: `sk-…`, `sk-ant-…`, `kingdom_…`, JWTs, GitHub and Slack tokens, and bearer credentials.
- **Identity.** Emails are replaced. Values under identity or secret keys are redacted, including every value nested under such a key (`account: { name }`): email, org/account/user ids and names, plan and subscription type, installation id, authorization, tokens, cookies. A redacted UUID keeps its UUID format.
- **Account connectors.** The claude.ai connectors an account has enabled are dropped from the lists a session prints about itself: `mcp_servers` (`source: "claudeai"`), `tools`, `slash_commands` and `commands` (the `mcp__claude_ai_` prefix). They describe the account, and a cassette would otherwise drift whenever the account adds one. A call to one stays, since that is drift to review.
- **Status output.** `claude auth status --json` prints the account (email, org id and name, plan). Only `loggedIn` and `authMethod` are kept, and output that does not parse is withheld whole. The Codex app-server's `account/read` keeps only the login method (`account.type`: `chatgpt`, `apiKey` or `amazonBedrock`); every other account field is redacted.

The freshness check also fails any cassette that contains a home path, an email, a token, or an unredacted identity key, including one inside JSON embedded in a protocol line.

## Freshness rules

`bun run test`, and therefore CI, fails when any of these is true:

1. A cassette is older than `maxAgeDays` (14) in `packages/foundry/tests/fixtures/vcr/policy.json`.
2. A cassette was recorded on a CLI older than the **blessed** version in `policy.json`. A successful full `test:live` raises the blessed versions to what it recorded on.
3. A cassette was recorded on a CLI older than the **installed** one on this machine (the one first on PATH). CI has none installed, so there only the blessed versions apply. This means that after `claude` or `codex` auto-updates, local `bun run test` fails until `bun run test:live` re-records.
4. A cassette was recorded through an `@inixiative/agent-session` older than the blessed one, or than the installed minor release. A patch doesn't count: a replay runs its code and fails on any line sent to the agent that differs from the recording. It does not compare launch arguments or environment, except those a scenario's outcome names, so after a patch that changes how an agent is launched, run `bun run test:live`.
5. A `.pending.json` cassette exists: that is unreviewed drift.
6. A cassette contains a leak.

Rule 1 makes CI fail 14 days after the last committed refresh. The refresh has to be scheduled and its cassettes committed, or every PR goes red.

## Drift

A live run compares each new recording's structure with the committed cassette. The structure is the event kinds, their key paths and types, the exit code and the argv flags.

- **Protocol drift** is a new or missing event kind, a changed field or a changed exit code. The committed cassette is kept, the new recording is written as `<name>.pending.json`, and the run fails with the differences listed. It is never overwritten silently. Review each one:
  - if it is a CLI or protocol change that Foundry must handle, fix Foundry;
  - if it is an intended change, run `bun run vcr:accept`.
- **Volatile differences** are printed as `notice:` lines but do not hold a recording back. These are changes that follow model behavior or transient service state: thinking tokens, rate-limit events, reconnect errors, CLI stderr logging, MCP startup chatter, Codex's `skills/changed` pings (no content, and not sent on every run), Claude UI chatter (`system:commands_changed`, `system:ui_invalidate`), Claude's prompt-cache diagnostics (`message.diagnostics`: a reason on a cache miss, `null` on a hit) and `user_message_uuid`/`user_message_uuids` (on a turn's first assistant event, so they move when the model skips thinking).
- Model text is not structure. It differs on every run. What a turn did is structure: an assistant turn's content-block types (text, tool_use) and a status probe's kept answer are part of the kind.
- Once a recording drifts, every other recording of that test is held back with it, those written before the drift too: each earlier one moves to `.pending.json` and its committed cassette is restored. So committed cassettes always come from one run, and the replay never mixes a new recording with an old one.
- **A failed live run** holds back every recording it changed as `.pending.json` and restores the committed cassettes, even when the structure matched. The replay pass then runs against the committed cassettes.
- `bun run test:live -t "<filter>"` leaves earlier pending drift alone; a full run supersedes it.

The launchd smoke writes its recordings to a scratch directory and reports how they differ from the committed cassettes, along with each call's latency under launchd next to the terminal recording's.

## Adding a scenario

1. Put the test in a file listed in `scripts/vcr/shared.ts` `LIVE_FILES`.
2. Drive Foundry through a recorded transport, and queue one cassette name per expected launch.
3. Assert on what live must satisfy, and prove the replay matches live with `sameAsLive(vcr, name, outcome)`.
4. Run `bun run test:live -t "<name>"` to record it. Read the cassette before committing it.
