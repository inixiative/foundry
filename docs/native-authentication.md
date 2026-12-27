# Native runtime authentication

Foundry binds Claude Code and Codex sessions to credential sources at its existing native process launch boundary. No extra agent or daemon is needed. The runtime still consumes its normal configuration directory, environment or credential helper.

This implements local launch binding, profile ownership, source-specific session history and pre-dispatch checks. The native Kingdom integration now resolves capacities, obtains each run's token and hands it to the CLI from a private file. Pair Foundry with Kingdom (`bun run kingdom pair`), then configure `kingdomInference` (sources keyed by Kingdom owner key, each `credentialFile` the Signet file a paired integration holds), `defaults.kingdomOwnerKey` and per-thread `kingdomInferenceAssignments`. The manually configured sources below remain useful for other gateways or existing native profiles; do not combine them with Kingdom assignments. Native subscription enrollment and OAuth refresh custody are not implemented by this launcher.

## Configure a source

Merge these fields into `.foundry/settings.json`; retain the rest of your existing configuration. The endpoint and UUIDs below are examples. The endpoint must implement the runtime's native inference protocol; Kingdom's existing operation/access route is not a drop-in inference endpoint.

```json
{
  "nativeAuthentication": [
    {
      "id": "a0566af5-80b6-4238-85f3-333841bc5a3e",
      "integrationId": "2617c05a-f3c2-4f7d-9b29-603d1666908a",
      "runtime": "claude",
      "mode": "gateway",
      "baseUrl": "https://gateway.example",
      "credential": {
        "type": "environment",
        "variable": "INITIATIVE_GATEWAY_TOKEN"
      }
    }
  ],
  "defaults": {
    "provider": "claude-code",
    "model": "fable",
    "nativeAuthenticationId": "a0566af5-80b6-4238-85f3-333841bc5a3e"
  },
  "nativeAuthenticationSelections": {
    "357a825b-c5c3-4268-b3de-b47c2670e2a1": "a0566af5-80b6-4238-85f3-333841bc5a3e"
  }
}
```

Supply the named environment variable to the Foundry process through your existing secret mechanism. Settings store the reference only. Unknown inline secret fields are rejected. URLs cannot contain credentials, query strings or fragments; remote endpoints require HTTPS. Loopback HTTP is accepted for local probes.

For Codex use runtime `codex`, provider `codex`, your selected Codex model, and a Responses-compatible base URL (usually ending in `/v1`). Source selection is per thread within the configured native runtime. A wrong-runtime or missing source fails closed. A configured default applies to all otherwise unassigned threads, including auxiliary work. Configuration edits take effect on restart; no live selection/revocation UI has been added.

## Credential delivery and renewal

| Mode | Native presentation | Renewal owner |
| --- | --- | --- |
| Gateway, environment | Codex provider `env_key`; Claude `ANTHROPIC_AUTH_TOKEN` | Operator supplies the token before launch; a running child does not observe later parent environment changes |
| Gateway, command | Codex provider auth command; Claude `apiKeyHelper` | Native CLI invokes the configured helper; the helper must obtain an authorized token |
| Native profile | Existing `CODEX_HOME` or `CLAUDE_CONFIG_DIR` | Native CLI maintains its existing login |

A command credential replaces the environment credential object:

```json
{
  "type": "command",
  "command": "/absolute/path/to/token-helper",
  "args": ["--account", "work"],
  "refreshIntervalMs": 300000
}
```

A custom executable must already exist and print the token expected by the CLI. For a Kingdom run Foundry writes the run's token to a private file and the helper prints that file; a manual gateway source supplies its own helper. Arguments and paths are configuration, not secret storage; never put tokens in arguments. Foundry passes the refresh interval into the native helper configuration. It is a cache/refresh setting, not a guarantee that authentication can renew unattended. A Kingdom run has one token for as long as the run lasts, so nothing renews it: Kingdom checks the run on every call, so revoking the Signet stops the next one. Foundry asks for the token again each time it starts, which ends the one before. Native-profile mode leaves native refresh behavior in the CLI and cannot promise to disable it through Kingdom.

Refresh is distinct from buying capacity, consuming account resets or switching subscriptions. Passkey/MFA user presence cannot be replaced by a saved password bundle.

For an existing native login, use a source with the same UUID fields and runtime, `"mode": "native-profile"`, and `"profileDirectory": "/absolute/path/to/existing/profile"`. Foundry references that directory; it does not copy, export, sign in or refresh credentials itself. Existing profile settings may select another endpoint/account, so the binding describes the chosen profile rather than independently proving provider identity.

`privateHome: true` (Codex native profiles only; the subscription worker uses it) runs the child on a Foundry-owned `CODEX_HOME` at `<directory>/<source UUID>/codex-home` instead of the profile. It holds Foundry's `config.toml` and the profile's `auth.json` as a symlink, so the profile stays the one refresh target and lock holder while none of its instructions, memories, config or history reach the child. Claude cannot do the same: a different `CLAUDE_CONFIG_DIR` selects a different keychain credential.

## Concurrency, history and revocation

Gateway profiles live under `.foundry/runtime-profiles/<source UUID>/<binding hash>`. Separate threads can run concurrently. A filesystem lock prevents two Foundry processes from owning the same profile simultaneously. Configuration is written only after acquiring ownership. Profile history is retained after exit to support cold resumption; configuration/source changes produce a new history namespace. Retired profiles need explicit lifecycle cleanup after confirming they are unused.

Outside subscription mode, a native profile has one Foundry process owner at a time to avoid multiple refresh writers, and Foundry refuses native-profile auxiliary sessions. Startup is subscription-only by default: the subscription worker is a shared holder of the user's login, like the user's own concurrent CLI sessions. Wardens use none of this machine's logins: they run on the project's hosted Chorus. See [subscription-only Foundry](subscription-decisions.md). An external CLI does not honor Foundry's lock; coordinate external use of the same profile as well.

Session history keys include source UUID and source configuration hash. A warm session cannot silently change sources, and legacy ambient history is not automatically resumed. Checks run before send and again immediately before the substrate writes queued work, including after asynchronous admission checks. A revoked source stops subsequent launches and sends. An already admitted turn or active stream requires separate cancellation.

The exported `NativeAuthentication` manager exposes `select(threadId, sourceId)` and `revoke(sourceId)`. Supply it as `authentication` to `ClaudeCodeSessionAdapter` or `CodexSessionAdapter`, then use the existing `SessionBackedProvider`. Release the old settled session through the provider's existing owned-admission release path before creating a replacement after selection changes; central sessions do not have an unrestricted hot-switch/release API. In-memory revocation lasts for that manager's lifetime; durable policy enforcement belongs at Kingdom's request boundary.

A Kingdom token is independently revocable only where a gateway checks Kingdom's current authorization. Handing out an upstream token gives the recipient upstream authority until the provider expires or revokes it. Launch checks cannot claw that token back. Separate config directories prevent accidental credential mixing; they are not an OS security boundary against another process running as the same user.

## Ownership recovery

Normal child exit releases `.foundry-auth-lock`. Cleanup errors remain visible as an unknown release result; Foundry does not report successful release when it cannot verify ownership. The owner records its native child's PID once spawned. A later launch reclaims a lock only when both the recorded owner and that child are dead; a reused PID reads as alive, so mistakes fall on the side of refusing. A lock without a recorded child (a crash between lock and spawn, or one written by an older release) is never reclaimed automatically: verify that the recorded Foundry owner **and its native children** are dead before removing only that stale lock. Never delete a live owner's lock or a whole native credential directory.

## Package and validation

Foundry depends on the published `@inixiative/agent-session` (`^0.2.0`), released through the inixiative release train's agentic lane. Version 0.2.0 carries the `prewrite-v1` admission contract and the `optional-max-turns-v1` turn-budget protocol; 0.1.0 lacked both. Its `src/` files are byte-identical to the source snapshot reviewed at agent-session `dbdb923`, which Foundry previously vendored.

Install integrity comes from the committed `bun.lock`, which records the exact resolved version and the registry's `sha512` integrity. `bun install --frozen-lockfile` refuses a tarball that does not match, so a new agent-session version reaches Foundry only through a reviewed lockfile change. The lockfile does not bind the tarball to a git revision; to re-verify an installed tree file by file, regenerate the private Lab's reviewed manifest from the installed package and run its `check-native-adoption.ts` against it.

```sh
bun install --frozen-lockfile --ignore-scripts
bun test packages/foundry/tests/native-authentication.test.ts packages/foundry/tests/session-adapter.test.ts packages/foundry/tests/session-backed-provider.test.ts
bun run typecheck
```

Controlled tests cover child environment isolation, lock contention, queued revocation, source-scoped resumption, cleanup failures and conflicting CLI overrides. Unit checks use controlled processes and synthetic tokens. The subsequent Kingdom integration additionally runs the installed Claude/Codex CLIs and actual helper through localhost HTTP and disposable PostgreSQL with synthetic provider responses. This validates local transport/configuration and cap enforcement; a bounded live-source pilot and subscription-specific enrollment remain separate.

See [runtime credential research](../../kingdom/docs/runtime-credential-research.md) for the official runtime contracts and local profile probes.


### Initial launch-binding validation recorded 2026-09-10

- Focused authentication/adapter/provider tests: 51 passed, 174 assertions.
- Typecheck: both packages passed.
- Installed package check: all 7 files match the complete snapshot manifest; prewrite and default/bounded/unbounded turn-budget contracts passed with controlled spawns.
- Full Foundry suite after snapshot installation: 1,404 passed, 8 skipped, 3 failed. Remaining failures are the message-delivery exact-object expectation, an owned-host exit-confirmation test, and the viewer's closed-local-import-graph assertion. The full suite is not green. Earlier diagnostic subprocess timeouts did not reproduce in this run.
- Fable 5.1 review: fixed the Codex attached-argument bypass and deferred profile creation until launch. Retained profile history for resumption instead of deleting it on release. Retained explicit cleanup failure reporting instead of silently accepting missing/changed lock ownership; a controlled regression verifies the unknown release result.

No actual credentials were imported and no deployment occurred. The Kingdom integration exercises its actual helper against a local HTTP server with synthetic provider credentials and responses. Live provider inference remains untested. See the Kingdom setup guide for the implemented gateway and remaining rollout limits.

### Kingdom integration validation — 2026-09-10

- Focused Foundry authentication, adapter and provider tests: 55 passed. Foundry typechecks passed.
- Kingdom package tests: 17 passed; Kingdom frontend client test: 1 passed; API integration tests: 70 passed against disposable PostgreSQL.
- Opt-in native CLI proof passed for installed Claude Code 2.1.258 and Codex 0.153.4. Both returned synthetic provider output through the actual token helper and local Kingdom gateway. Model-discovery probes are not implemented; unknown fixture models use the CLI's fallback metadata.
- Kingdom monorepo typechecks, post-Biome lint checks and CI rules passed. Canonical `kingdom:check` remains blocked by two formatting errors in concurrent archive work; it did not reach its full backend/frontend suites.
- The final broader Foundry run recorded 1,413 passes, 8 skips and the same three failures listed above. It is not a fully green repository-wide result.
- Adversarial review addressed missing final usage, credential replacement races, exhausted preferred capacities, binding retry identity, token lifetime, beta pricing headers and terminal-stream cancellation. Automatic renewal disabled plus a lost first token response requires a new-run recovery.

## Kingdom-held subscription logins

A project can run on a subscription login Kingdom holds instead of this machine's own (Aron, 2026-10-12: "each project should be able to have a pool assigned to it"). Design, provider policies and open security items: Kingdom's `docs/SUBSCRIPTION-CAPACITY.md`.

1. **Store a login.** `bun run kingdom login claude|codex|muse|grok --owner <paired id | owner key | organization id>` runs the native sign-in in a throwaway config dir. For Claude that is `claude setup-token`, Anthropic's own flow; for Codex, `codex login`; for Grok, `grok login` with a page and a code (agent-session's `startSignIn`); for Muse Code, Meta's device sign-in (`museDeviceLogin`), the flow the `muse` launcher's `device_login` runs: Foundry shows the page and the code, opens the page, and polls `auth.meta.com` until you approve. It never runs the CLI, so the user's own `~/.config/muse` and keychain entry are not touched, and the token is never printed. It hands the result to that owner's Kingdom as this Installation (`setSubscriptionLogin`) and deletes the dir. A setup-token printed by Claude is masked in the output. The login lands on an Integration of the Foundry's owner, which must be a person (a user or a membership), never an organization.
2. **Assign the pool in Kingdom.** Add the login's capacity to a pool, set the Kingdom project's pool, and grant this Foundry's integration a Signet with `subscription.use` on the login(s) for that project.
3. **Point the Foundry project at it.** `bun run kingdom capacity <foundry project id> kingdom --kingdom <paired id> --signet <signet id> [--project <kingdom project id>]`. `capacity: local` (the default) keeps today's behaviour. Restart Foundry: routing is built at startup.

At run time `ProjectCapacityAuthentication` sends each thread of a kingdom project to `KingdomSubscriptionAuthentication`. That resolves a run (`authentication: subscription`; Kingdom picks the login from the project's pool). The native child gets one config dir per Kingdom integration: `.foundry/kingdom/subscriptions/<integrationId>/<runtime>`.

Claude, Codex and Grok always call Kingdom's gateway; only Muse Code still uses a released login (and Foundry refuses a proxied Muse run with a message to update Foundry).

**Through Kingdom** (`access/gateway/<run>`). The login stays in Kingdom, which signs each call with it, so a Signet's limits and its revocation hold on every call and not only at launch. The unmodified CLI gets Kingdom's address and its run's token (`renewRun`), which works at no other address and ends with the run. This is for your own use of your own login on your own development work; it is not a way to resell or share a subscription.

- **Claude** gets `ANTHROPIC_BASE_URL`, the run's token as `CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST`, with which it ignores any address a settings file names, and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`: without it Claude Code sends its feature flag and settings calls to Anthropic with the run's token, whatever the address (seen 2026-12-27 on 2.1.332).
- **Codex** gets the address as `-c` arguments and the token in `FOUNDRY_GATEWAY_TOKEN`. Not in `config.toml`: the address names one run, and every thread on a login shares that file; a repository's own `.codex/config.toml` would also outrank it.
- **Grok** reads its address only from the `config.toml` in its home, so each thread has a home of its own on the login, `.../<integrationId>/grok/<hash of the thread>`, which also holds the sessions it resumes. Agent-session writes the file (`agentLaunch`): the address and the thread's own model and effort, because the CLI refuses a model, and drops an effort, its config does not list. The token is only in `AGENT_GATEWAY_TOKEN`.

Checked 2026-12-27 with Grok 1.0.121 in a container with no network, through `AcpSessionAdapter`: every model call came to Kingdom's stand-in with the run's token, also when the thread's model was not the worker's default, a second launch resumed the first one's session, and a write the tool gate refused was not made. A repository's own `.grok/config.toml` naming another address was ignored, and so was a login in the user's `~/.grok`. A resumed session also opens a connection to `cli-chat-proxy.grok.com`: a bare `GET /` with no token, login or body. **Not checked: a real Grok login, through Kingdom or this machine's own.**

Measured 2026-12-25 with Claude Code 2.1.358 and Codex 0.179.0 against a listener in Kingdom's place: each answered from it, with the run's token on every model call, and Claude did so in a repository whose settings named another address.

In subscription mode one filter (`boundLaunchEnvironment`) runs after the launch and passes only named variables. **A variable a launch sets must be named there too**, or the CLI never gets it: from 2026-12-25 to 2026-12-27 Claude's address and Codex's token were dropped there, and Claude sent its run token to Anthropic.

**Handed out** (`access/releaseSubscription`), for Muse Code until its calls can go through Kingdom. Kingdom releases the login on every launch (each release is Kingdom usage), and Foundry refuses a released login for any other.

- **Muse Code** reads its login only from `$XDG_CONFIG_HOME/muse/auth.json` (`MUSE_AUTH_PATH` is honoured by the launcher but not by the 1.4.14 binary, measured), so the login gets its own config home, `.../<integrationId>/muse/muse-config`, with a file-backed login (`mechanism: oauth`, `storage: file`) in `muse/auth.json` (0600), deleted when the last holder releases. Every command Muse runs inherits `XDG_CONFIG_HOME`, so every other entry of the user's own config home (`$XDG_CONFIG_HOME`, else `~/.config`: git, gh and the rest) is linked in, and in `muse/` the user's files (`settings.json`, `trust.json`) are private copies, their folders links (`shareMuseUserConfig`, on the CORE-003 linking primitive). Their `auth.json` is never reached. `XDG_DATA_HOME` stays the user's, so sessions, resume and Archive capture are unchanged. A program that creates a new config directory writes it into the login's home, not the user's.

A handed-out login's rate-limit events go back to Kingdom (`reportSubscriptionLimits`; Kingdom reads the limits of proxied calls itself), so the pool skips an exhausted login; a reading carries only windows (Muse's tier and plan are not part of Kingdom's strict reading). Every other thread keeps the machine's own login.

**A rejected login.** A Muse token has no expiry; Kingdom learns it is dead only from the machine. When a Muse turn fails (not a cancel) or its host does not start, the launch's `loginFailed` asks `muse usage --json`, in a throwaway config home holding that launch's token, whether Meta rejects the login. Only an answer naming `credential_rejected` counts; a network error, a timeout or anything else does not, and the check runs at most once every five minutes per launch, so a one-off failure never sends a working login back. A confirmed rejection ends the session (its host holds the dead token) and is reported once (`access/reportCredentialRejected` with the release's `executionId` and `credentialVersion`); Kingdom marks the login as needing a new sign-in, the next launch resolves again (another login in the pool, or Kingdom's refusal, which then names the rejected login and the fix: `bun run kingdom login muse`). Every other login's calls go through Kingdom, which sees provider rejections directly.

**A refused run.** A subscription run through Kingdom can end while its session is warm: the Signet was revoked, or the login left the project's pool. When a turn fails, `loginFailed` asks Kingdom for the same run again, which changes nothing there. If Kingdom refuses it, the session ends and the next turn asks for a new run. After any other failure the run is kept, so a Kingdom that is briefly away never moves a thread to another login.
