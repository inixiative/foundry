# Usage telemetry and native context budgets

Foundry preserves Claude's cache telemetry rather than reducing usage to input
and output. The parser lives in `@inixiative/agent-session`
([agent-session PR #4](https://github.com/inixiative/agent-session/pull/4)); Foundry
consumes the published package (`^0.2.0`), pinned to an exact tarball integrity by
the committed `bun.lock`.

## Counters and tags

- `input` excludes Claude's disjoint cache input counters; `output` includes thinking.
- `cacheRead` and `cacheWrite` count reused and newly cached input tokens.
- `cacheWrite5m` / `cacheWrite1h` are subsets of `cacheWrite`.
- `thinking` is a subset of `output`.
- `providerUsage` retains the original usage object, including service tier,
  nested details and unrecognized future tags. It stays on individual records;
  totals aggregate only numeric counters.

Optional counters remain absent when unreported. Old analytics records therefore
show an em dash, not a fabricated cache miss. Total tokens and cumulative token
budgets include `input + output + cacheRead + cacheWrite`; do not add TTL or
thinking breakdowns again. Cost estimates still use the configured input/output
price table and do not account for cache-write premiums or subscription quota.
Use the preserved counters to audit usage; estimated dollars are not an account
usage-limit measurement.

Native result events are whole-turn aggregates. Request `usage` events preserve
message/request IDs, model and tags in their raw envelope, including incomplete
turns. Snapshots can repeat across content blocks: do not sum them with terminal
result totals. Interrupted-turn request evidence is retained, but completed-turn
session totals do not invent missing final usage.

The analytics call log shows cache reads and writes separately from Foundry's
response-cache flag. Hover cache writes for the TTL breakdown and cache reads
for the original usage tags. JSONL appends are serialized so concurrent calls
cannot overwrite each other; a call that crosses a token budget is still saved.

## Attribution and window readings

`TokenTracker` (foundry-core) is the one usage record. A `UsageEntry` carries
`provider`, `model`, `effort`, `agentId`, `threadId`, `spanId`, the login it ran
on (`integrationId`: a Kingdom Integration id or a local label such as
`setup-token:<sha256 prefix>`, never the credential) and free `attribution` keys
(an Oracle replay sets `fixtureId`, `arm`, `runId`, `role`).
`recordWindows` stores a reading of the login's usage windows (percent used and
reset time per window id, blocked/reached flags, its phase and how it was read)
beside the calls; it spends nothing. `usageRecord(filter)` returns the selected
calls, their `totals` and readings. `windowDelta` gives the growth between two
readings and lists a window whose reset time moved under `reset` instead, since
its growth is unknown. A window covers the whole login, so its growth is an upper
bound on what the calls between the readings spent. A login that reports no
windows (a `claude setup-token` over get_usage) has token counts only. The
viewer's call log keeps each call's effort, login and attribution.

## Native compaction

`ClaudeCodeSessionAdapter` defaults to:

```ts
contextBudget: { maxTokens: 200_000, compactAt: 0.8 }
```

This sets `CLAUDE_CODE_AUTO_COMPACT_WINDOW=200000` and
`CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=80` for the child process, including resumed and
forked sessions. Existing native `session_compact` events continue to invalidate
the hydration ledger. Foundry does not send extra model calls or run a separate
summarization loop.

Configure the `vendors.anthropic.subscription.contextBudget` field (Claude Code is Anthropic's subscription mode) in
`.foundry/settings.json`, or pass it directly to either constructor. `false`
explicitly delegates the policy to the CLI's inherited environment/settings.
An enabled policy overrides inherited compaction-disabling environment flags.
The window must be an integer from 100k to 1M; `compactAt` must be at least 0.01
and below 1 to leave headroom. Restart existing sessions to apply a policy change.

Claude's documented controls set an **auto-compaction target**, not a hard
per-request admission ceiling. At the default, compaction is requested around
160k; large tool responses may overshoot and native runtime/model behavior can
compact earlier. The model's full window still determines the CLI status-line
percentage. Use a current Claude Code version supporting these controls; custom
spawners must pass through the supplied environment.
See [Claude Code environment variables](https://code.claude.com/docs/en/env-vars).

This policy is independent of Foundry's per-layer context caches and its
cumulative token/spend budgets. Compaction can cause a new cache prefix to be
written; the telemetry makes that cost visible rather than promising to eliminate
cache writes.

## Standing instructions

Foundry composes a session's instruction files itself, for any harness: an
`instructions` source (type `instructions`, on the default `instructions` layer)
composes them for the thread's location (its cwd, worktree or project, and the
project's Kingdom owner) on each warm. What it reads is a **registered
hierarchy**: a ladder or tree of nodes, each a level (`computer`, `org`,
`project`, or any other name), shared or personal, with its files and corpus
tier. Core's `discoverHierarchy` / `dedupeHierarchy`
(`packages/core/src/adapters/markdown-hierarchy.ts`) are the generic composer; Foundry's presets,
settings and prompt format are `packages/foundry/src/prompts/instruction-settings.ts` and
`packages/foundry/src/prompts/instruction-stack.ts`. `@path` imports are resolved by core's
`readInstructionFile`, which `claudemdSource` also uses.

### The default ladder

With nothing configured, the ladder is the `claude-code` preset: Claude Code's
own discovery, unchanged.

| Node | Files | Tier |
|---|---|---|
| managed | `/Library/Application Support/ClaudeCode/CLAUDE.md` (`/etc/claude-code/` on Linux) | org |
| global | Claude: `~/.claude/CLAUDE.md` and path-free `~/.claude/rules/**`. Codex: `$CODEX_HOME/AGENTS.override.md`, else `AGENTS.md`. Also the home directory's own `CLAUDE.md` / `AGENTS.md` | personal_private |
| org | the files below, in directories above the repository (e.g. `~/code/inixiative/CLAUDE.md`) | org |
| project | per directory from the repository root to the cwd: `CLAUDE.md`, `.claude/CLAUDE.md`, path-free `.claude/rules/**`, `AGENTS.md`, `.claude/AGENTS.md` | team |
| local | `CLAUDE.local.md` in any of those directories | personal_private |
| memory | `~/.claude/projects/<repo>/memory/MEMORY.md`, first 200 lines or 25KB | personal_private |

The order matches what Claude Code 2.1.296 loads (checked live): managed, global,
then the root-to-cwd walk, then auto memory, each file followed by its imports.
A worktree's main checkout counts as the same repository, and auto memory is
keyed by it. The home directory's own files are personal (global level), and its
`.claude` is read only as the running harness's global level.

### Registering levels

`composition.nodes` registers more nodes, merged over the preset by id (a
preset id replaces that node; `enabled: false` removes it; `preset: "none"`
starts empty). Example: computer personal, the inixiative org and its personal
file, a project and its personal file.

```json
"composition": {
  "nodes": {
    "inixiative": {
      "scope": "org", "personal": false,
      "when": { "paths": ["~/code/inixiative"] },
      "sources": [{ "path": "{anchor}/docs/org/*.md" }]
    },
    "inixiative-personal": {
      "scope": "org", "personal": true, "parent": "inixiative",
      "sources": [{ "path": "~/.foundry/instructions/inixiative.md" }]
    },
    "foundry": {
      "scope": "project", "personal": false, "parent": "inixiative",
      "when": { "projects": ["foundry"] }, "anchor": "{projectPath}",
      "sources": [{ "path": "docs/claude/*.md" }]
    },
    "foundry-personal": {
      "scope": "project", "personal": true, "parent": "foundry",
      "sources": [{ "path": "~/.foundry/instructions/foundry.md" }]
    }
  }
}
```

The preset's `global` node is the computer-personal level, and its `org`,
`project` and `local` nodes still read every `CLAUDE.md` / `CLAUDE.local.md` on
the walk. A node's fields:

- `scope`, `personal`; `tier` defaults to personal_private when personal, team
  for a shared project node, org otherwise. A personal node's tier is always
  personal.
- `when`: applies when the cwd is inside one of `paths`, the thread's project is
  one of `projects`, the project's Kingdom owner key (`defaults.kingdomOwnerKey`,
  per project or global) is one of `owners`, and the harness is one of
  `harness`; every key listed must hold. `parent`: a child applies only where its
  parent applies.
- `sources`: `{ "path": ... }` is a file, a glob (expanded in path order) or a
  list whose first existing file loads; `{ "walk": [...], "span": {...} }` looks
  the files up in each directory from the filesystem root to the cwd, limited by
  `span` (`within`, `outside`, `only`, `except`). `rules: true` is rule-file
  handling (frontmatter stripped, `paths:` rules skipped); `raw` reads a file
  as is (no comment stripping, no imports) and `maxLines` / `maxBytes` cut a raw
  file. Glob characters count only in the configured pattern, never in a
  directory a variable names (`app/[slug]` is literal).
- Paths take `~/` and variables: `{home}`, `{cwd}`, `{project}` (the working
  tree root), `{repository}` (the main checkout), `{projectId}`, `{projectPath}`
  (the configured project), `{claudeConfigDir}`, `{codexHome}`, `{managed}`,
  `{claudeProjectKey}`, `{anchor}`, and `{dir}` inside a walk. A path naming an
  absent variable is skipped, a span exclusion (`outside`, `except`) naming one
  leaves the walk empty, and an `anchor` naming one keeps the node out: unknown
  places fail closed. Relative paths resolve against the anchor.
- `anchor`: the directory the node is about, which places it in the order.
  Default: the matched `when.paths` entry, else the parent's anchor; none means
  computer level.
- `imports` (`"anywhere"` or a list of roots, `{dir}` for the importing file's
  directory; default the repository or the file's own directory) and `owns`
  (`names`, `within`, `dirs`: paths that keep this node's tier when another
  file imports them).

**Order.** Computer-level nodes first, then each directory from the filesystem
root down to the cwd (a node sits at its anchor; walk files at their
directory); at one place, shared nodes before personal ones, each in ladder
order (a depth-first walk of the tree, preset first); within a node, its sources
in order. So: computer personal, org, org personal, project, project personal.

### Tiers and dedupe

Each file keeps the narrower of its node's tier and the tier of any node that
owns its path (as spelled or where its symlinks lead), whether a node found it
or a file imported it (a
`CLAUDE.local.md` imported by `CLAUDE.md`, or matched by a shared node's glob,
stays personal). A configured path or a walked file, like an import, never reads
a dotfile, key or credential file, judged on where its symlinks lead, and a
walked file is held to its node's import boundary on where it resolves: a
committed `CLAUDE.md` symlinked out of the repository is refused (one pointing
inside it, like Kingdom's `CLAUDE.md -> AI/ENTRYPOINT.md`, loads). A personal
node's file (`CLAUDE.local.md` pointing at private notes) may point anywhere: it
reaches no shared audience. Refused files are listed in the Selection panel.
A repository inside a credential directory (`~/.config/nvim`) has its
instruction files refused too. The role's
`composition.roles.<role>.audience` (default `personal_private`) filters by tier through the one
tier order (`CORPUS_TIERS`, narrowest first: an audience sees its own tier and every wider one), so
personal files never reach a `team` or `org` audience.

Then repeats are removed, keeping the most specific copy (the later one in the
order). Dedupe runs after the audience filter, so a personal copy never hides
the shared one from a team.

- **Same file** (real path): a second reach, a symlink, a file imported twice.
  It loads once, where first reached, as Claude Code does. A later reach that
  would give it a wider tier widens it, so a shared file imported first by a
  personal one still reaches the team (its own imports keep their tiers).
- **Identical content** (the same normalization, hashed): e.g. a worktree's
  `CLAUDE.md` and its main checkout's. The worktree's copy is kept.
- **Identical sections**: the same heading path (every enclosing heading,
  the document title included, so `Testing > Rules` never matches
  `Deploy > Rules`), heading and body with its subsections. Blank lines
  and spacing inside a line do not count; indentation does. Headings in code
  fences and frontmatter are not sections. The section is cut from the more
  general file, nothing else in it changes, and a file left empty is dropped.

`composition.dedupe` (`content`, `sections`, both default true; per role `composition.roles.<role>.dedupe`) turns the last
two off. Every removal is reported with the copy kept in its place: the layer's
**Selection** panel in the viewer lists the composed files, the files hidden from
the audience, and each duplicate with where it was kept.

Imports follow Claude Code: `@path` at a line start or after whitespace, relative
to the importing file, `~/` for home, absolute paths allowed, `\ ` for a space,
four hops at most, not inside code spans or fenced blocks, text files only.
Block-level HTML comments are stripped. Claude Code asks once before loading a
project file's import from outside the project. Foundry has no dialog, so a
project, org or local file imports only inside the repository or its own
directory tree, checked on the symlink target too; managed and global files
(`imports: "anywhere"`) import from anywhere, and a registered node sets its own
`imports`. Dotfiles (`.env`), key files and credential directories (`.ssh`,
`.aws`, `.config`, `.local`, `.git`, ...) never import, unlike Claude Code, and a
node's configured or walked files never read them either. The harness homes
(`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, as written and where their symlinks lead)
are judged only below themselves, so one under `~/.config` still loads. `claudemdSource` (a `markdown`
source naming one file) imports only within that file's directory.

Not composed: subdirectory files and path-scoped rules, which Claude Code loads
on demand as it touches files.

**One injection path.** `composition.harnessLoading` decides whether the
harness loads these files too. Absent, it is `suppress` when every view (global
and each enabled project) has an enabled layer reading an enabled `instructions`
source, and `load` otherwise, so no thread is left with neither. It applies on
restart.

- Claude Code: `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` on the worker. It drops every
  CLAUDE.md, rule, AGENTS.md and auto memory file, at launch and on demand.
  With `harnessSettings` on (below), `load` gives a main thread the
  CLAUDE.md files as Claude Code finds them; off, it keeps only auto memory.
- Codex app-server: thread config `project_doc_max_bytes: 0` and
  `'memories.use_memories': false` drop project AGENTS.md files and Codex
  memories. `$CODEX_HOME/AGENTS.md` is not a thread setting. Subscription
  and native-profile workers run on a Foundry-private CODEX_HOME without one, so
  Foundry composes the user's file; a worker on the user's own CODEX_HOME reads
  it natively, so Foundry leaves that level out.
- The off switch is kept through every authentication launch (subscription,
  gateway, Kingdom), which otherwise clear `CLAUDE_CODE_*` variables.

**The user's own Claude setup (CORE-003).** `composition.harnessSettings`
(`load`, the default, or `off`) decides whether a main thread's Claude loads the
user's settings, commands, skills, agents, plugins, hooks and permissions, as
their own Claude does. Inside a registered project it loads `user,project,local`;
elsewhere `user` only, because a project's committed hooks run in headless Claude
whether or not anyone trusted the folder. It is
read when each session starts, and applies to subscription launches; a thread
with no subscription policy is the user's own Claude, which loads everything.

- **The subscription stays the login.** Settings can switch Claude to an API key
  (`apiKeyHelper`, `env.ANTHROPIC_API_KEY`) or send the login's token elsewhere
  (`env.ANTHROPIC_BASE_URL`); each did on Claude 2.1.316. The launch adds
  `--settings` that blank `apiKeyHelper`, `awsAuthRefresh`, `awsCredentialExport`,
  the core credential variables and every credential or endpoint variable a loaded
  file sets (`packages/foundry/src/providers/harness-settings.ts`). Every provider switch and
  credential or endpoint variable Claude reads (Bedrock, Vertex, Foundry, AWS,
  Google Cloud, gateway, Mantle, federation, custom headers, unix socket) is blanked whatever
  the files say, because Claude re-reads settings during a session. Proxy and CA
  settings are blanked when a loaded file sets them. Flag settings outrank the
  user's, so the blanks win. A file that sets `CLAUDE_CODE_OAUTH_TOKEN` is
  refused. Hooks never see the login's token: Claude strips it from their
  environment (checked on 2.1.316).
- **Foundry's gate still sees every call.** Its PreToolUse callback runs over
  the control protocol, which `disableAllHooks` does not turn off. A structural
  deny beats a user allow rule. The launch's `--permission-mode` beats a settings
  `defaultMode`. A user allow rule skips only the runtime's own ask, as in their
  own Claude.
- **Kingdom pool logins** run in a Foundry-owned `CLAUDE_CONFIG_DIR`. The user's
  `settings.json` is copied into it (private, rewritten only when it changes) and
  their `commands`, `skills`, `agents` and `output-styles` folders are linked,
  swapped in by rename; a real folder found where a link goes is moved aside
  (`<name>.before-foundry-<time>`), not deleted. Plugins are not shared: every
  Claude on the login writes its own plugin state into `plugins/`, so a link
  would let pool sessions rewrite the user's. Nor are user-scope MCP servers
  (`~/.claude.json`).
- **Codex** main threads run on their own Foundry-owned `CODEX_HOME`
  (`codex-home-user`, or `<login>/codex-user` on a Kingdom pool). Its `config.toml` is
  Foundry's login line plus an allowlist of the user's `config.toml` (MCP servers,
  plugins, marketplaces, skills, tools, hooks, notify, shell policy and display
  settings), re-written from the parsed table; a value that can't be written back
  unchanged (a TOML date) drops its key. Never their model, provider, profiles,
  base URLs, login settings, project trust, memories or `features` (flags there
  turn on memories, faster paid tiers, other identities and auth storage): an
  allowlist over the parsed table can't be bypassed by quoting or dotted keys, as
  a denylist could. MCP servers lose any `CODEX_*`, `OPENAI_*`, `ANTHROPIC_*`, `CLAUDE_CONFIG_DIR`
  or `CLAUDE_CODE_OAUTH_TOKEN`
  env from the user's config, which would point their tools at the user's own
  login during a pool run. Their `rules` and `prompts` folders are
  linked, and `skills` is a directory of links to each of the user's skills
  beside Foundry's (`foundry-<name>`); the plugin cache is the home's own. A thread whose home changes (the
  switch flipped, the project registered) can't resume there: Codex reports no
  rollout, and the thread starts a fresh session seeded from its journal.
  A project's own `.codex/config.toml` is not loaded (its trust table isn't
  copied), because it could set the provider. A Codex `rules` allow skips only
  Codex's own ask; Codex already refuses to start under Foundry structural rules.

- **Muse Code** main threads load the user's own Muse setup (settings, skills,
  plugins, workspace trust), always: its login and its config share one home
  (`$XDG_CONFIG_HOME/muse`), and Muse has no switch to load a login without its
  config. On a Kingdom-pool login, Muse runs on a Foundry-owned `XDG_CONFIG_HOME` where
  everything else from the user's config home (git, gh, and the rest) is linked
  in entry by entry, `muse/` files (`settings.json`, `trust.json`) are private
  copies and `muse/` folders are links (never `auth.json` or dotfiles); on the
  user's own login, moving `XDG_CONFIG_HOME` would affect every command Muse
  runs (git reads its config there), so `harnessSettings:
  off` cannot apply to it. What could take the subscription away is closed
  outside the config: the provider is always `meta` (agent-session refuses any
  other on a resumed session), the model is Foundry's, and Meta's keys,
  endpoints and Muse's billing and approval switches never reach it. A
  contributor-mode setting in the user's own Muse settings is theirs and stays
  on. agent-session launches `muse serve --trust-workspace`, so a workspace's
  Muse skills and rules load in any working directory, registered project or
  not, and Muse reads the repository's AGENTS.md (and CLAUDE.md) itself beside
  what Foundry composes; neither has a switch through agent-session 0.8.0.

A settings file that still lists CLAUDE.md as a `markdown` source next to an
`instructions` source injects that file twice. Remove the `markdown` source.

A `markdown` source with a relative `uri` (`docs/`) names a path in the reading
thread's project, or its working directory when it has no project. It never
resolves against the daemon's own directory: unbound (the startup template) or
where the project has no such path, it reads nothing.

## Composition view

Aron, 2026-10-12: "It's the same composition where you have five or six
different things and they should all be at each level... Each of these
compositions is, by default, all on but you should be able to opt out of
certain things that really need to be separated. That view needs to be
formalized because that's how the whole system is working."

**The model: roles × slots × ladder nodes.** One ladder (the nodes above:
computer, org, org personal, project, project personal) composes every slot of
every role.

- **Role ids carry a namespace** (Aron, 2026-11-16: "we should really be using
  prefixes… such that we can't have this on pure names", after a region named
  `feedback` took the Feedback scope role's bare id and no Foundry with that
  project could boot). Every role id is `<namespace>:<name>`, the namespaces
  written once (`packages/foundry/src/prompts/role-namespace.ts`): `thread:` for main-thread roles,
  `scope:` for the roles that hold a scope and `agent:` for agents written in
  settings. None is bare: a bare
  `composition.roles` key or `when.roles` entry is refused with the fix. A
  role's files nest by namespace: `.foundry/roles/<namespace>/<name>/`.
- **Roles.** A main thread composes as its **thread role** (below):
  `thread:coder`, `thread:assistant`, or one of the user's own. `thread:main` is
  the shared base under every thread role: its role files compose for every main
  thread, and it picks nothing itself. The Librarian makes no model call and has
  nothing to compose. Wardens compose nothing here: they are the hosted Chorus's.
- **Slots.** `instructions` is the system prompt. `domainKnowledge` is the
  context the role primes with.
- **Nodes.** A node and each of its sources may name `when.roles` and
  `when.slots`, and paths take `{role}` and `{slot}`. A source that names no
  slot (on itself, its walk or its node), such as CLAUDE.md, composes the
  `instructions` slot. A source that names no role serves every role. The
  `claude-code` preset adds a role file at every rung, for every role and
  both slots:

| Rung | Role file | Tier |
|---|---|---|
| computer | `~/.foundry/roles/<role>/<slot>.md` | personal_private |
| org | `.foundry/roles/<role>/<slot>.md` in a directory above the repository | org |
| project | `.foundry/roles/<role>/<slot>.md` in the repository, root to cwd | team |
| org or project personal | `.foundry/roles/<role>/<slot>.local.md` in any of those directories | personal_private |

  `<role>` is the role's directory: its id with each `:` a folder. So "the org's
  coder instructions for this project" is a file, for example
  `~/code/inixiative/.foundry/roles/thread/coder/instructions.md`.
  A registered node with `"when": {"roles": [...], "slots": [...]}` can
  read from anywhere else.

**What a role reads.** Each slot is the role's ladder part:

| Slot | Ladder part |
|---|---|
| instructions | every file that applies, CLAUDE.md included |
| domainKnowledge | the role's slotted files, plus the general files of any node the role names in `general` |

The main thread's `instructions` source (type `instructions`; `slot` picks the
slot, default `instructions`) is its thread role's ladder part, and the only
path a main thread's instructions take. An executor adds none of its own: its
instructions come from its thread role (`.foundry/roles/thread/<name>/instructions.md`). Why: every main thread used to get the
coding executor's prompt ("Active agent: artificer…"), so a Muse thread meant as
a day-to-day assistant acted as a coder (Aron, 2026-11-10).

**Thread roles** (Aron, 2026-11-10: "Muse should be an assistant, and Claude
Codex should be coders… We have role types for threads, and they should probably
have their own instruction set… maybe you can configure your own roles and
default roles"). A thread role is a composition role a main thread runs as, so
it needs no machinery beyond the ladder:

- **Built in.** `thread:coder`, the default for `claude-code`, `codex`, `agy` and `gemini-cli`, takes every
  general file (CLAUDE.md, AGENTS.md, rules, auto memory), as Claude Code itself
  reads them. `thread:assistant`, the default for `muse`, takes general files only from
  the computer-level nodes (`managed`, `global`), so a repository's coding rules
  never reach it. A worker no role names composes as `thread:coder`. Foundry ships no
  role instructions: they are role files the user writes.
- **Scope roles.** `scope:forge` and `scope:feedback` are thread roles that hold a
  scope (Aron, 2026-11-14: "Forge Master and Feedback should just be threads…
  with their own sort of system prompts or scopes"). A thread lives in a project,
  in Global, or in one of these scopes: chosen by the New thread picker's
  **Where**, never by the role picker. A scope thread has no project, runs in the
  daemon's directory, reads general files from the computer-level nodes only (as
  `thread:assistant`), and holds its scope's brief as a standing layer (`scope-brief`,
  `packages/foundry/src/agents/scope-roles.ts`): the Forge Master's carries this install's
  configuration and is re-read each turn; the Feedback brief explains the inbox
  tools (`feedback_inbox`, `feedback_item`, `feedback_status`) that only a
  Feedback thread's MCP bridge registers. Neither is a worker's default, a
  project thread cannot take one, and a thread cannot move into or out of a
  scope by changing its role. The `threads` stream (Global) leaves scope threads
  out; `threads:@forge` and `threads:@feedback` list them.
- **Role files.** For thread role X, each rung reads `thread:main`'s role file, then
  X's (core `HierarchyLocation.baseRoles`). So `~/.foundry/roles/thread/main/instructions.md`
  reaches every main thread and `~/.foundry/roles/thread/assistant/instructions.md` only
  assistants.
- **Harness.** The personal global file follows the thread's worker: a Claude
  Code thread reads `~/.claude/CLAUDE.md`, a Codex thread `$CODEX_HOME/AGENTS.md`,
  a Muse thread neither (it is neither harness).
- **Per thread.** `ThreadMeta.role` is set when the thread is created: the role
  chosen (New thread picker, `POST /api/threads` `role`), else its worker's
  default. It changes any time (`PATCH /api/threads/:id` `role`, the header's
  Runs on picker) and applies from the next turn: the role and worker reach the
  instructions source through the thread's bound scope, so a change re-composes.
  A record with no role (from before thread roles), or with a role that is no
  longer a thread role, resolves to its worker's default when read; nothing
  rewrites it (records from before 2026-11-16 were moved to namespaced ids once,
  by a throwaway script, as settings keys and role folders were). A worker switch moves a thread on its
  old worker's default role to the new worker's (a Claude Code coder switched
  to Muse becomes an assistant); a role chosen otherwise stays.
- **Your own.** A `thread:<name>` entry with `thread` is a thread role; `thread`
  on any other namespace is refused. `defaultFor` moves
  workers to it from the built-ins (a worker has one default; two settings roles
  naming the same worker are refused). A built-in's entry merges over its built-in
  picks slot by slot, and its `thread` field by field (a new label keeps its
  default workers). No agent can take a thread role's id: each kind has its own
  namespace.

```jsonc
"composition": {
  "roles": {
    "thread:assistant": { "instructions": { "general": ["managed", "global", "project"] } },
    "thread:writer": {
      "thread": { "label": "Writer", "defaultFor": ["muse"] },
      "instructions": { "general": ["global"] }
    },
    "thread:main": { "audience": "personal_private" }   // main takes only audience
  }
}
```

`/feedback` and `/correction` on a main thread write to that thread's role; the
feedback edit form lists the thread roles and `thread:main`.

**Selection.** Everything that applies is on. `composition.roles.<role>` opts
out, per slot:

```jsonc
"composition": {
  "roles": {
    "<role>": {
      "instructions": { "exclude": ["<node id>"], "general": "all" },  // or false: no ladder part
      "domainKnowledge": { "general": ["<node id>"], "exclude": ["<node id>"] },
      "audience": "personal_private",                     // who the composition is for
      "dedupe": { "content": true, "sections": true }     // overrides composition.dedupe
    }
  }
}
```

`exclude` leaves a node out of that slot whole, its role files included.
`general` names the nodes whose general files (unslotted: CLAUDE.md, AGENTS.md,
rules, auto memory) compose into the slot. The default is `"all"` for
instructions and none for domain knowledge, and role files compose either way.
So a narrow role sets `"instructions": {"general": ["global"]}`: it keeps its
role files at every rung and reads only the personal global CLAUDE.md, not the
whole org and project stack.

**Tiers, per role.** A file reaches a role only if its tier is visible to the
role's `audience`, in both slots, whether it was found, imported or opted in.
So a personal node never reaches a `team` or `org` audience. A thread role's
audience is its own, else `thread:main`'s. Role files under
`~/.foundry` belong to the personal computer node wherever a symlink places
them.

**Dedupe, per role.** After the audience filter, the slots the role receives
dedupe together in slot order (instructions, then domain knowledge), keeping
the later copy. A file a role pulls into domain knowledge therefore leaves its
instructions: a role never reads the same text twice. Every removal is
reported, with `duplicateOf` naming the slot that kept it. A slot the role does
not receive is not composed, so dedupe never moves text into it:

- the main thread receives the slots its enabled `instructions` sources name.

### Chorus (`projects[id].chorus`)

Aron, 2026-10-15: "Each project needs its own chorus, which is what we should
call the set of wardens... you need it per project because all those docs are
per project. The default should be per-project chorus."

A project's **chorus** is the set of Wardens its threads hear. **It runs only on
the project's hosted Chorus, reached through Kingdom** (R-2026-12-21-03,
R-2026-12-21-06). Foundry holds no Warden, region, charter or classifier: at each
trigger point it makes one `chorus.*` call and delivers what comes back
([FLOW.md](FLOW.md#when-a-warden-weighs-in-trigger-points-and-no_comment)). Why:
Foundry used to run its own copy of the Wardens from a working copy of the
regions, and two copies drift; what a Warden is, what it knows and how it
decides now change in one place, and only Oracle writes regions.

**When a thread has Wardens.** Both, read live at every moment:

1. `projects[id].chorus.enabled` is `true` in this machine's settings (opt-in,
   Aron 2026-10-16); and
2. a hosted Chorus serves the project: it is linked to a Kingdom project
   (`projects[id].kingdomProject`), this Foundry is paired to that Kingdom, and
   Kingdom has granted it that project's Chorus.

Otherwise the project's threads have no Wardens, no call is made, and the
reason is shown (`projectChorusStatus`, `packages/foundry/src/providers/chorus-remotes.ts`):
Wardens not turned on, the project not connected to its Kingdom project, this
Foundry disconnected from its Kingdom, that Kingdom out of reach, or its Chorus
not granted. Each comes with what to do about it
(`packages/foundry/src/providers/hosted-chorus-project.ts`), and an editor shows
both in the thread ([FOUNDRY-ACP.md](reference/FOUNDRY-ACP.md)). `GET /api/projects/:id/chorus`
gives the status and the host's last report; the viewer's Knowledge and Wardens
page and `bun run doctor --chorus` show the same. A thread without a project has
none, and there is no local fallback and no developer mode that adds one.

**The setting** is this machine's only: `chorus` in a repository's
`.foundry/project.json` is refused, because Wardens are a service and nobody
configures one from a checkout (R-2026-12-21-01). It says whether this project's
threads ask, and how they take what is said, never how a Warden works:

| Key | Default | Meaning |
|---|---|---|
| `enabled` | absent (`false`) | Ask the project's hosted Chorus. |
| `reception` | on with the chorus | Whether the thread holds the reception charter (`chorus-reception` standing layer), how to read a chime. `false` leaves it out. A thread no Chorus has served never has it; one that has been served keeps it. |
| `consumed` | absent (off) | The `consumed` trigger, on with `enabled: true`: the chorus is asked when a thread takes in a work item. `tools` default to Linear issues and documents and Notion fetches (`mcp__*linear*__get_issue`, `mcp__*linear*__get_document`, `mcp__*notion*__*fetch*`, case-insensitive); `paths` to `**/tickets/**/*.{md,txt}`, `**/specs/**/*.{md,txt}`, `**/*.spec.md`, `**/SPEC*.md`, `**/docs/design/**/*.md`; `maxChars` clips the item. |
| `delivery` | `steer` | How turn-start advice and check-ins reach a running turn: `steer` (start immediately and steer chimes in as they arrive), `wait` before starting / at a supported tool gate, or queue for the `next-turn`. |
| `checkIn.intervalMs` | `0` | Off by default (R-2026-12-18-06): agents and subagents call `foundry_check_in` on judgment; set > 0 to opt into timed checks. |
| `vocabulary` | absent | A short glossary, or a vocabulary file reference, for the agent to use before planning. |
| `heralds` | absent | The socket only: Heralds are not built (AGENT-001) and nothing reads it. |

Any other key (`regions`, `layers`, `wardens`) is refused by name.

During a running turn, ask `foundry_check_in` with a short question about a
new concern. See [Check in during a turn](FLOW.md#check-in-during-a-turn) for the
delivery rules, including workers without steering.

**The host.** A project's Chorus host is touched when a thread of the project
opens or a turn starts, and read every 30 seconds after that without keeping it warm
(`chorus.projectActivity`, `touch` and `status`). A host that is starting, failed
or unreachable never holds a turn: the call comes back unanswered, the turn
goes on, and the strip says "the Wardens were not heard: <reason>" with Retry.
What a Warden missed on a user message it is asked on with the next one
([FLOW.md](FLOW.md#catching-up)).

**Chiming in.** A Warden's advice is appended to the end of the user's message:
`The <domain> Warden chimed in:` followed by its points. It is placed after the
message (`PromptBlock.placement: "after-message"`), not in the context. Most
turns a Warden has nothing to add: it answers `NO_COMMENT`, which adds nothing to
the message.

### Repository settings (`.foundry/project.json`)

```
<project>/.foundry/project.json   the repository's own Foundry settings, committed: any project
                                  setting the team shares (REPOSITORY_SETTING_KEYS): threadOnMerge,
                                  steer, gloss, defaults, feedback, agents, layers,
                                  conversations, and an ignored $comment (never chorus)
```

Every project setting is set for me or for everyone (Aron 2026-10-16): this
machine's `projects[id]` over the repository's file over Foundry's over the
default, read and written at a dotted path through `GET`/`PUT
/api/projects/:id/setting` (`effectiveProject`, `config-resolve.ts`). Records
(`agents`, `layers`) merge by id, the machine's entry replacing the repository's
whole; objects (`gloss`, `feedback`) merge field by field; a worker and its model
are one unit (FEAT-007): the worker comes from the layer that names it, and your
model wins whenever that worker runs it. Settings that belong to this machine or
this person have no "for everyone" form, and the file may not carry them
(`personalOnlySetting`), each for a reason:
- registration (`id`, `path`, `label`, `tags`, `description`, `enabled`, `status`);
- your subscriptions and Kingdom (`capacity`, `kingdomCapacity`, `kingdomProject`,
  `defaults.nativeAuthenticationId`, `defaults.kingdomOwnerKey`);
- `toolRules`, which gate what agents may run here, so a cloned repository can't
  loosen them;
- `sources`, which read files and Archive projects on this machine, so a cloned
  repository can't point them outside itself;
- `chorus`, since a checkout never configures a Warden;
- an agent's `provider`, `tools` or sampling, so a cloned repository can't move
  work onto a paid API. An agent the repository adds must be an executor (an
  extension judged by the agent it extends) on a model its worker runs.

A model needs its worker (`defaults.model` without `defaults.provider` is
refused). The file is checked by the same rules as the machine's settings
(`validateRepositoryProject`); a file that breaks one is reported and none of it
applies. A valid file whose agents or layers this machine can't build (an agent
extending a global agent it doesn't have, or two project agents extending the same
one) is reported too, and its merged settings (`threadOnMerge`, `gloss`,
`defaults`, `feedback`, `agents`, `layers`) don't apply here;
`conversations` and `steer`, checked on their own, still do. Either way the project
runs, why shows in the settings rows (`repositoryError`) and the doctor
(`repository-settings-unreadable`), and a checkout never stops the daemon. settings.json is validated without the
repository's layer (`resolveProjectView(…, { repository: false })`), so a worker a
teammate commits that this machine has no login for is refused when a thread
starts, with why, not when settings load. It is
not named `.foundry/settings.json` because that is a Foundry install's own
settings, and Foundry's checkout is itself a registered project.

Direction (Aron, 2026-10-16): a project's shared Foundry settings live in the
repo's `.foundry/` and personal settings cascade over them; each setting in the
settings view offers "set this for me" and "set this for everyone" and shows
an override. The `chorus` key is the exception: it is this machine's alone.

**When a composed slot re-reads.** The main thread's `instructions` layer
re-reads:

- before the next turn whenever a file it consulted changed: an edited
  `CLAUDE.md`, rule, role file or `MEMORY.md`, a new file where discovery looked
  (a new `CLAUDE.local.md`, a new rule in any rules subdirectory), a re-pointed
  symlink, or the thread moving to another cwd or project. The check is one stat
  per consulted path (about 0.5 to 0.8 ms for 50 paths); a re-read takes 15 to
  40 ms warm, about 200 ms cold. The
  thread receives the change as a delta (FLOW.md, "Delivery");
- after 60 seconds;
- at once after a settings edit, including a `composition` edit;
- when a writer says the files changed (`forgetSharedRoleViews`). A stale slot
  keeps its last content until it re-reads; it never drops out.

**An example setup.** A coder main thread across computer, org, org personal,
project and project personal:

| Rung | instructions (`thread:main` then `thread:coder` role files) |
|---|---|
| computer | `~/.claude/CLAUDE.md` (+ rules, `RTK.md`), `~/.foundry/roles/thread/main/instructions.md` |
| org | `~/code/inixiative/CLAUDE.md`, `.foundry/roles/thread/main/instructions.md` there |
| org personal | `~/code/inixiative/CLAUDE.local.md` |
| project | `<repo>/CLAUDE.md`, `AGENTS.md`, `.claude/rules` |
| project personal | `<repo>/CLAUDE.local.md`, auto memory |

**Test cases** (`packages/foundry/tests/composition-view.test.ts`, core
`markdown-hierarchy.test.ts`):

- per-role selection, with defaults on and opt-outs;
- role and slot templating;
- dedupe across one role's slots;
- a personal node never reaching a team audience.
