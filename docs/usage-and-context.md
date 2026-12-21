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
(`adapters/markdown-hierarchy.ts`) are the generic composer; Foundry's presets,
settings and prompt format are `prompts/instruction-settings.ts` and
`prompts/instruction-stack.ts`. `@path` imports are resolved by core's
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
- Codex app-server: thread config `project_doc_max_bytes: 0` drops project
  AGENTS.md files. `$CODEX_HOME/AGENTS.md` is not a thread setting. Subscription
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
whether or not anyone trusted the folder. Warden and decision sessions
load none. It is
read when each session starts, and applies to subscription launches; a thread
with no subscription policy is the user's own Claude, which loads everything.

- **The subscription stays the login.** Settings can switch Claude to an API key
  (`apiKeyHelper`, `env.ANTHROPIC_API_KEY`) or send the login's token elsewhere
  (`env.ANTHROPIC_BASE_URL`); each did on Claude 2.1.316. The launch adds
  `--settings` that blank `apiKeyHelper`, `awsAuthRefresh`, `awsCredentialExport`,
  the core credential variables and every credential or endpoint variable a loaded
  file sets (`providers/harness-settings.ts`). Every provider switch and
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
- **Codex** main threads run on their own Foundry-owned `CODEX_HOME` beside the
  plain one decision sessions use (`codex-home-user`, or `<login>/codex-user` on a
  Kingdom pool), so the user's setup never reaches a decision. Its `config.toml` is
  Foundry's login line plus an allowlist of the user's `config.toml` (MCP servers,
  plugins, marketplaces, skills, tools, hooks, notify, shell policy and display
  settings), re-written from the parsed table; a value that can't be written back
  unchanged (a TOML date) drops its key. Never their model, provider, profiles,
  base URLs, login settings, project trust, memories or `features` (flags there
  turn on memories, faster paid tiers, other identities and auth storage): an
  allowlist over the parsed table can't be bypassed by quoting or dotted keys, as
  a denylist could. MCP servers lose any `CODEX_*`, `OPENAI_*` or `ANTHROPIC_*`
  env from the user's config, which would point their tools at the user's own
  login during a pool run. Their `skills`, `rules` and `prompts` folders are
  linked; the plugin cache is the home's own. A thread whose home changes (the
  switch flipped, the project registered) can't resume there: Codex reports no
  rollout, and the thread starts a fresh session seeded from its journal.
  A project's own `.codex/config.toml` is not loaded (its trust table isn't
  copied), because it could set the provider. A Codex `rules` allow skips only
  Codex's own ask; Codex already refuses to start under Foundry structural rules.

- **Muse Code** main threads load the user's own Muse setup (settings, skills,
  plugins, workspace trust), always: its login and its config share one home
  (`$XDG_CONFIG_HOME/muse`), and Muse has no switch to load a login without its
  config. A Foundry-owned home would mean moving `XDG_CONFIG_HOME`, which every
  command Muse runs inherits (git reads its config there), so `harnessSettings:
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
  written once (`prompts/role-namespace.ts`): `thread:` for main-thread roles,
  `scope:` for the roles that hold a scope, `region:` for region Wardens and
  `agent:` for agents written in settings. None is bare: a bare
  `composition.roles` key or `when.roles` entry is refused with the fix. A
  role's files nest by namespace: `.foundry/roles/<namespace>/<name>/`.
- **Roles.** A main thread composes as its **thread role** (below):
  `thread:coder`, `thread:assistant`, or one of the user's own. `thread:main` is
  the shared base under every thread role: its role files compose for every main
  thread, and it picks nothing itself. Every model-backed middleware role is its
  agent's: each Warden's (`region:<region id>`, `regionRoleId`; its role files in
  `.foundry/roles/region/<region id>/`). The Librarian makes no model
  call and has nothing to compose.
- **Slots.** `instructions` is the system prompt. `domainKnowledge` is the
  context the role primes with. Thread knowledge is not a slot: each Warden
  computes it per call, from its own review history.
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
  Warden instructions for this project" is a file, for example
  `~/code/inixiative/.foundry/roles/region/naming/instructions.md`.
  A registered node with `"when": {"roles": [...], "slots": [...]}` can
  read from anywhere else.

**What a role reads.** Each slot is the role's settings part, then its ladder
part:

| Slot | Settings part | Ladder part |
|---|---|---|
| instructions | the agent's `prompt` (a project `extends` entry appends its own under a heading, or `override`s it) | every file that applies, CLAUDE.md included |
| domainKnowledge | each source in the agent's `domainKnowledge` (source ids, any type; a project extension appends, or `override`s), under the source's label | the role's slotted files, plus the general files of any node the role names in `general` |

The main thread's `instructions` source (type `instructions`; `slot` picks the
slot, default `instructions`) is its thread role's ladder part, and the only
path a main thread's instructions take. An executor has no settings part: its
instructions come from its thread role (`.foundry/roles/thread/<name>/instructions.md`). Why: every main thread used to get the
coding executor's prompt ("Active agent: artificer…"), so a Muse thread meant as
a day-to-day assistant acted as a coder (Aron, 2026-11-10).

**Thread roles** (Aron, 2026-11-10: "Muse should be an assistant, and Claude
Codex should be coders… We have role types for threads, and they should probably
have their own instruction set… maybe you can configure your own roles and
default roles"). A thread role is a composition role a main thread runs as, so
it needs no machinery beyond the ladder:

- **Built in.** `thread:coder`, the default for `claude-code` and `codex`, takes every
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
  `agents/scope-roles.ts`): the Forge Master's carries this install's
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
  default workers). No agent or region can take a thread role's id: each kind has
  its own namespace.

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

`/feedback` and `/correction` on a main thread write to that thread's role when
no Warden owns the rule; the feedback edit form lists the thread roles, `thread:main`
and the project's Wardens.

**Selection.** Everything that applies is on. `composition.roles.<role>` opts
out, per slot:

```jsonc
"composition": {
  "roles": {
    "<role>": {
      "instructions": { "exclude": ["<node id>"], "general": "all" },  // or false: no ladder part
      "domainKnowledge": { "general": ["<node id>"], "exclude": ["<node id>"] },
      "audience": "personal_private",                     // who the composition is for
      "dedupe": { "content": true, "sections": true },    // overrides composition.dedupe
      "budget": 80000                                     // characters, instructions + domain knowledge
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
whole org and project stack. A region Warden takes no general files at all, in
either slot, and a `general` pick for one is not applied (Aron, 2026-11-02; see
Chorus, "Generated Wardens").

**Tiers, per role.** A file reaches a role only if its tier is visible to the
role's `audience`, in both slots, whether it was found, imported or opted in.
So a personal node never reaches a `team` or `org` audience. A thread role's
audience is its own, else `main`'s. A middleware role's output reaches the main
thread (a Warden chiming in), and it serves every main thread of its project,
so its audience is never wider in what it reads than the widest of `main`'s and
the thread roles'. If any of them is `team`, every middleware role is at least
`team`. A Warden's `domainKnowledge` sources may not
be `instructions` sources. They must also be enabled. Role files under
`~/.foundry` belong to the personal computer node wherever a symlink places
them.

**Dedupe, per role.** After the audience filter, the slots the role receives
dedupe together in slot order (instructions, then domain knowledge), keeping
the later copy. A file a role pulls into domain knowledge therefore leaves its
instructions: a role never reads the same text twice. Every removal is
reported, with `duplicateOf` naming the slot that kept it. A slot the role does
not receive is not composed, so dedupe never moves text into it:

- the main thread receives the slots its enabled `instructions` sources name.

**Budgets, per role.** `budget` bounds instructions plus domain knowledge, in
characters. The default is none for thread roles and 120,000 for middleware roles
(`DEFAULT_ROLE_BUDGET`): a region Warden at the healthy-size test's hard cap,
40k tokens of knowledge (about 100,000 characters; H itself is 20k), is
admitted with its instructions. A decision call refuses more than 160,000
serialized characters (`DECISION_INPUT_CAP`), so the default leaves room for
the charter, thread knowledge, thread state and the turn, and an overflow is
reported as this budget's named error, not the cap's. (The retired hand-named
Wardens composed to 30,000–56,000 characters per role.) Over budget, the phase does not
run and nothing is truncated:

- advice and guard report the outcome `not-sent:over-budget`; a later stage over budget is not sent either, and the stage before it stands, as on any later-stage failure (fallback `error`);
- review records `error` instead of being admitted, and the review lane stays open.

The message names the role, the sizes, the setting and the three largest
files, and marks those a role opted in. For example: "naming Warden (role
region:naming): instructions 4010 + domain knowledge 86182 = 90192 chars exceed its
budget of 120000 (composition.roles.region:naming.budget); largest:
.../.foundry/roles/region/naming/domainKnowledge.md (domainKnowledge, 50000 chars)".

### Chorus (`projects[id].chorus`)

Aron, 2026-10-15: "Each project needs its own chorus, which is what we should
call the set of wardens... you need it per project because all those docs are
per project. The default should be per-project chorus."

A project's **chorus** is the set of Wardens its threads run, and region
Wardens are the only Wardens there are. When enabled it is built from the
project's concept regions, the shards the template's region builder writes
(plan: "Wardens built from docs"), one Warden per region. **It is opt-in**
(Aron, 2026-10-16: regions stay off until the project's settings or its
Chorus working copy turn them on); regions present but not
enabled are reported as off, and the project has no Wardens.

During a running turn, ask `foundry_check_in` with a short question about a
new concern. For automatic checks, `chorus.delivery` defaults to `"steer"`.
Use `"next-turn"` to queue the pointers or `"wait"` to wait at a supported
tool gate. `chorus.checkIn.intervalMs` defaults to 120000 and zero turns off
automatic checks. Put a short glossary or a vocabulary file reference in
`chorus.vocabulary` for the agent to use before planning.
See [Check in during a turn](FLOW.md#check-in-during-a-turn) for the delivery
rules, including workers without steering.

**The hand-named roster is retired (2026-10-17).** Aron: "We're just doing
the region wardens… The hand-named roster should go away. We should just
retire it." Why: region Wardens anticipated 23% of the corrections to the
roster's 3% (finding `2026-10-15-region-wardens-vs-roster`), and two charters
with opposite rules (the roster's advise-style "name the rule, then say what to
do instead" against the region charter's point-only) invited confusion.
Settings declare no Wardens: settings agents are executors only, so a Warden
kind in `agents` or `projects[id].agents` is refused by the kind check, and
`chorus.source` is not a chorus setting (`"enabled": true` turns the chorus on).
There is no alias, migration or fallback.

```
<project>/.foundry/project.json   the repository's own Foundry settings, committed: any project
                                  setting the team shares (REPOSITORY_SETTING_KEYS): threadOnMerge,
                                  steer, gloss, defaults, feedback, agents, layers,
                                  conversations, and an ignored $comment (no chorus: a
                                  checkout's chorus is in its Chorus working copy, below)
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
- decision routing (`defaults.decisionProvider`, `defaults.decisionModel`, and
  an agent's `provider`, `tools` or sampling), so a cloned repository can't move
  work onto a paid API. An agent the repository adds must be an executor (an
  extension judged by the agent it extends) on a model its worker runs: decision
  roles run on this machine's subscription decision profile.

A model needs its worker (`defaults.model` without `defaults.provider` is
refused). The file is checked by the same rules as the machine's settings
(`validateRepositoryProject`); a file that breaks one is reported and none of it
applies. A valid file whose agents or layers this machine can't build (an agent
extending a global agent it doesn't have, or two project agents extending the same
one) is reported too, and its merged settings (`threadOnMerge`, `gloss`,
`defaults`, `feedback`, `agents`, `layers`) don't apply here; `chorus`,
`conversations` and `steer`, checked on their own, still do. Either way the project
runs, why shows in the settings rows (`repositoryError`) and the doctor
(`repository-settings-unreadable`), and a checkout never stops the daemon. settings.json is validated without the
repository's layer (`resolveProjectView(…, { repository: false })`), so a worker a
teammate commits that this machine has no login for is refused when a thread
starts, with why, not when settings load. The machine's
`projects[id].chorus` wins key by key over the working copy's `chorus`: its
`enabled` over the copy's, and its directories (`regions` or `layers`, one unit)
over the copy's. It is
not named `.foundry/settings.json` because that is a Foundry install's own
settings, and Foundry's checkout is itself a registered project. The view
names which layer won per key (`chorus.enabledBy` for `enabled`,
`chorus.directoriesFrom` for the directories: `settings`, `repository` (the
working copy's file) or `default`), so a surface can show a personal value overriding the shared one.

Direction (Aron, 2026-10-16): a project's shared Foundry settings live in the
repo's `.foundry/` and personal settings cascade over them; each setting in the
settings view offers "set this for me" and "set this for everyone" and shows
an override. The `chorus` key is the exception: it lives in the same file of
the Chorus working copy, never in the repository (R-2026-12-20-07).

**Where a chorus lives: the Chorus working copy.** Regions, the shared Warden
brief and the `chorus` settings left the public repositories (2026-11-27), so the
repositories can be published and the chorus productized. Each checkout's chorus
is the Chorus working copy of its repository,
`<CHORUS_HOME or ~/.chorus>/projects/<owner>/<repo>/` (`chorusWorkingCopyDir`,
`agents/chorus-working-copy.ts`; the repository is the checkout's `origin`, so a
checkout with none has no Wardens and the view says so). The copy is laid out as
`.foundry/` was: `.foundry/regions/`, `.foundry/warden-brief.md`, and
`.foundry/project.json` holding `chorus`. Foundry only reads it. The Chorus host
(or `chorus store pull`) keeps it at the version the checkout resolves to in the
region store: a bucket of write-once bundles per repository and commit, resolved
commit, then branch, then merge-base, then main's head (chorus
`docs/REGION-STORE.md`). Only inixiative edits regions: `chorus store publish`
writes the copy back. The personal `warden-brief.local.md` stays in the checkout.

The regions:

```
<working copy>/.foundry/regions/
  registry.json, GLOSSARY.md, ERRORS.md, ECOSYSTEM.md   corpus-level; composed into no Warden
  <region id>/region.json      id, title, routing line, concepts, sources, tokens,
                               role ("warden", the default, or "herald")
  <region id>/knowledge.md     the region's knowledge, in full (covers, domain,
                               every example by name, the specifics)
  <region id>/<doc>.md         any other doc a stage reads (e.g. recognise.md, a
                               short description for a recognising stage)
```

`region.json` carries no classification settings: `stages` or `charter` there
are refused by name (Aron, 2026-10-18: per-region overrides, "let's try and
start without that"). A region's `role` says whose stages it runs; Herald
regions never run (Heralds are not built) and the view says so.

- **Setting.** `projects[id].chorus` is `{ enabled?, regions? | layers? }`.
  `enabled: true` turns it on; absent or `false`, the project has no Wardens
  (`regions` or `layers` may stay written, unread). `regions` points the one
  layer at another directory (absolute, or relative to the working copy;
  default `.foundry/regions`). With neither the settings nor the working copy enabling
  it, regions present are counted (`view.chorus.available`) and the view, the
  startup log and the doctor say the chorus is off and how to turn it on.
  Enabled but no regions found: no Warden runs, and they say why
  (`view.chorus.reason`). `view.chorus.enabledBy` is `settings`, `repository`
  (the working copy's file) or `default`. To turn a project's chorus on for yourself without
  publishing, set `projects[id].chorus = { "enabled": true }` in settings, or
  edit the working copy's `.foundry/project.json` (the next pull replaces it
  unless you publish). A thread without a project has no
  Wardens. There is no global setting: a chorus is per project because its
  docs are.
- **Stages** (`chorus.wardens.stages`, `@inixiative/foundry/classify`). How the
  region Wardens classify, as at most three stages; omitted, the two-layer
  chain (Haiku 5.5 low pointing with its why inline, each yes escalated without
  it to Sonnet 5.5 low on the same `knowledge.md`; with API-token decisions,
  the single stage). Each stage is `{ model?, effort?, doc?, outcomes?, reason?, task?,
  pointer?, escalate?, carryWhy?, deadline? }`, every field defaulting to the default
  stage's (`knowledge.md`, `binary`, `none`, `point`, `pointer: { any: true }`;
  model and effort the decision model's):

  ```json
  "chorus": { "enabled": true, "wardens": { "stages": [
    { "task": "recognise", "doc": "recognise.md", "outcomes": "ternary",
      "escalate": ["yes", "unsure"], "deadline": 0.4 },
    { "model": "claude-sonnet-5-5", "effort": "low", "deadline": 0.6 }
  ] } }
  ```

  The machine's list replaces the working copy's whole; `view.chorus.roles`
  shows each role's resolved stages and the layer they came from, and the
  Chorus page and `GET /api/projects/:id/chorus` add each stage's model, effort,
  deadline share and its charter and protocol versions. Every region of the
  role must hold every stage's doc: one that lacks it keeps the chorus from
  being built, and `view.chorus.missingDocs` and its `reason` name the region,
  the doc and the stage (checked on the composed chorus, so a later layer's
  region brings its own docs). Charters stay Foundry's, per task and role:
  `charter` or `sections` in a stage, or `charter` in `chorus`, is refused by
  name (an eval run config may set a stage's sections). A stage naming a model or effort runs on its own
  decision host (one per pair, on the decision login); with API-token decisions
  such a stage is refused. `chorus.heralds` takes the same shape and runs
  nothing yet. What the stages mean: [FLOW.md](FLOW.md#when-a-warden-weighs-in-the-charter-trigger-points-and-no_comment).
- **Debug reason** (`chorus.wardens.debugReason`, default `true` for region
  Wardens). After a Warden's decision is journalled, Foundry asks the last stage
  that answered in shape "why?", and whether it would revise its answer, through
  that stage's provider with the stage's own exchange resent inline (so it does
  not depend on a session still holding it). A stage whose own `followup` already gave its why is not asked
  again. The decision is never held for it: the reading is its own call, at the
  lowest priority (below review), outside the decision's deadline (only the
  provider's own call timeout applies), and never served by a held
  spare (on the project host it runs direct, so the next decision keeps its
  spare). It counts against the same budget, is journalled as a `warden-debug`
  row linked to the decision row (`wraps: <row id>:<domain>`) and is sent to
  Archive as its own reduced entry (`mw:<call id>:debug`), so Oracle reads why a
  Warden spoke or kept quiet. The viewer shows it under the layers as "Why,
  asked after (layer N)", with "on reflection" when it would revise. `false`
  turns it off; the machine's value wins over the working copy's. Code-registered
  Wardens, hidden threads and evals never ask it; `chorus.heralds` refuses the
  key.
- **Layers.** A chorus may be built from layers, in order:

  ```json
  "chorus": { "layers": [
    { "regions": ".foundry/layers/template/regions", "label": "template" },
    { "regions": ".foundry/layers/kingdom/regions", "label": "kingdom" }
  ] }
  ```

  Each layer is a regions directory, relative ones under the working copy
  (Kingdom's chorus is template's regions plus its own delta, both in its
  copy). A layered copy pulled from the region store always has this shape,
  one `.foundry/layers/<label>/regions/` per layer with `chorus.layers`
  written in layer order; an unlayered one is `.foundry/regions/`. A region id present in a later layer
  replaces the earlier one **whole** (its knowledge is not merged); ids present
  once union. Labels default to `layer-<n>` and must be unique. A layer whose
  directory is missing or empty contributes nothing and is still listed, so
  what each layer gave is visible. How a project's delta composes *into* a base
  region (rather than replacing it) is not built yet; the layer shape is where
  it will go.
- **Generated Wardens.** `resolveProjectView` composes the layers
  (`agents/region-roster.ts`: `chorusLayers`, `composeChorus`) and generates one
  standalone project agent per region: kind `warden`, domain
  `<region id>`, `invocation: always`, `guardTriggers` the write and exec tools
  (`REGION_GUARD_TRIGGERS`), its prompt the generic region instructions
  (`REGION_WARDEN_INSTRUCTIONS`) plus the region's title and routing line.
- **What a Warden composes from (Aron, 2026-11-02).** In order: Foundry's
  charter (what a Warden is; fixed, never settings), its instructions (the
  generated prompt, then the project's **Warden brief**, then its role files),
  its region's knowledge (plus its `domainKnowledge` role files), and the
  thread context of the call. Never the CLAUDE.md / AGENTS.md ladder: that is
  written for the agent doing the work. `resolveProjectView` gives every region
  role `general: []` in both slots (`agents/warden-brief.ts`,
  `wardenComposition`); a `composition.roles.region:<region id>` entry keeps its other
  picks (`exclude`, `budget`, `audience`); one naming nodes in `general` is not
  applied and is reported (`view.chorus.ignoredComposition`, the Knowledge
  page), never thrown, so a region in the working copy never stops settings
  loading. A role with no general file in either slot (a Warden) takes none by any other route either: an `@` import of
  CLAUDE.md from its role files or the brief, or a slotted settings source
  naming one, is dropped (`isGeneralFile`). A region's Warden is `region:<id>`, so it
  can never take a thread role's or an agent's id. There is no switch that brings the
  ladder back. With no general files a
  Warden's instructions carry no Claude Code preamble ("these instructions
  OVERRIDE…"), which only frames CLAUDE.md-style files (`RoleView.framed`).
- **The Warden brief.** A short, high-level explanation of the project for its
  Wardens: what it is, its shape, its words. The shared brief is the working
  copy's `.foundry/warden-brief.md`; the personal one is the checkout's
  `.foundry/warden-brief.local.md`. Both compose through the ladder like any md
  file (tiers, dedupe, `file:<path>` versions), except that the shared brief is
  the store's text alone and imports nothing (an `@` line in it is not
  loaded); the personal one may import. The view adds two nodes,
  `warden-brief` and `warden-brief-local` (reserved ids), for exactly the
  project's region roles, instructions slot only, anchored at `{project}` (the
  repository root of the thread's working directory; the shared node reads
  that checkout's working copy). They order with the project's level: after the region's
  role file there, the shared brief before the personal one. The Knowledge
  page shows the brief as the registered checkout has it. The Knowledge page shows it and the layer list;
  `scripts/evals/warden-composition.ts` prints a project's composed Warden
  prompts layer by layer with no model call.
  A region id that collides with a settings agent or source is an error;
  overlays go through role files. The view reports the result (`view.chorus`:
  `on` (Wardens run), what was asked (`enabled`, `enabledBy`), each layer as
  read, the composed regions with the layer each came from, or the `reason`
  none run), and the view's project entry carries the effective chorus
  normalized (`chorus.enabled`, absolute `layers`). `GET /api/projects/:id/resolved/agents` shows each generated
  agent with `scope: "project-generated"` and `generatedFrom`;
  `GET /api/projects/:id/chorus` and the doctor's `chorus` report list the
  layers and regions with sizes and keys; the viewer's project settings have a
  read-only **Chorus** page; the daemon logs each project's chorus at startup.
  A malformed region is an error that names it.
- **Knowledge.** The region's `knowledge.md` is the Warden's `domainKnowledge`
  slot, whole, through a generated `markdown` source (`region:<id>`), so the
  audit log versions it as `source-content:region:<id>@project:<project>` and
  every call records the exact text; the post-work review reads it. A stage
  reading another doc (`region:<id>:<doc>`, a first-stage `recognise.md`
  included) composes it the same way, overlays included (`buildStageKnowledge`,
  layer `role:<id>:domainKnowledge:<doc>`), and a later stage journals its own
  versions with its request (`stageRequests`). The ladder then applies as for any role:
  `.foundry/roles/region/<region id>/{instructions,domainKnowledge}.md` at the org,
  project and personal rungs overlay the region, with their own `file:` versions.
- **Warm-cache key.** Each region has a key, the content hash of its composed
  knowledge (`regionKey`: `knowledge.md` as its source loads it, comments
  stripped). It does not depend on the project, the layer or the directory (a
  `knowledge.md` that resolves an `@path` import would compose that path too;
  the builder writes none), so two projects whose template-base region is
  identical have the same key, and a primed prefix could be shared between
  them. A `knowledge.md` that is not a regular file, or is over the 4 MiB an
  instruction file loads, is an error that names the region, never a Warden
  running with no knowledge; one that cannot be read shows `keyError` in the
  doctor and the Chorus page. Every Warden call journals it with its versions
  (`versions.chorus: { region, key }`, THREAD-TREE spec B; `doc` too when a
  stage reads another doc, each doc keyed on its own text). The sharing itself
  is not built; the key is what it will be looked up by.
- **Charter.** Every pointing stage runs under the Warden charter,
  `WARDEN_CHARTER` (the classifier wording; the roster's advise-style charter
  was retired 2026-10-17), and a recognising stage under the recognise charter:
  `NO_COMMENT`, or a pointer, ranked `Look over here: <name> (<where it is
  written>) — <why>` then `Less likely: …`, an `All of these:` set, a `Choose
  one:` sibling set (off with `pointer: { any: false }`, which also removes it
  from the charter), or a class, at most three names. Wardens point; the main thread
  decides. The advice and guard protocols are pointer-only (a guard finding is
  advisory, with no suggestion). The pointer is parsed into
  `{ relevant, shape, pointer, where, level, candidates }` on the advice
  result, each guard finding and the advice journal, and reaches the thread as
  "The <region> Warden chimed in:\n- Look over here: …". The charter version is
  journalled with every call; a staged Warden's contribution also journals its
  run (`classified`: outcome, whether it was delivered, any fallback, every
  stage's trace), which the turn's flow graph shows on the Warden's node.
- **Hosts.** Each project's host holds its Wardens, and a later stage on
  another model or effort goes to its own per-project lane. A later stage's
  session is `<thread>:aux:domain:<region>:stage:<n>`.
- **Eval.** The charter eval that scored a chorus from a regions directory
  (`warden-charter.ts`) ran on the primed pool and is parked in Oracle
  `migration/foundry-pool-evals/` until it is rebuilt on the project host. A
  run config (`<run.json>`, read by `feedback/classify-run.ts`) gives a stage
  configuration (the same stages, `members` for a grouped recogniser, and two
  eval-only parameters below).
- **Sections (eval only).** The prompt language a stage sends is named sections,
  each a committed file: the point charter (`classify/charters/point/`:
  `opening`, `build-is-reason`, `job`, `pointing`, `all-of`, `choose-one`,
  `class`, `sourcing-bar`, `no-comment-default`, `moment`,
  `data-not-instructions`), the recognise charter (`recognise/`: `opening`,
  `build-is-reason`, `job`, `near-is-not-in`, `no-comment-default`, `moment`,
  `data-not-instructions`) and the region Warden's instruction line
  (`region/region-instructions.md`). A run's stage sets any of them:
  `"sections": { "<name>": false | true | { "text": … } | { "file": … } }`,
  with `"place": "before" | "after"` to inject beside the default instead of
  replacing it; files resolve against run.json, and an unknown name is refused.
  Choose-one is switched off only by `pointer: { any: false }`, so the parser
  refuses what the charter no longer offers; switching `all-of` off leaves the
  parser still reading it. Why: Aron (2026-10-18) wants every flag of a run to
  carry a place for raw language, defaulting to the file; settings stay fixed.
  score.json records each stage's charter version, every section's source
  (default, off, text or file, with sha256) and, per region and stage, the
  sha256 of the full system message (`systemPrompts`, also `systemHash` on each
  staged call's trace).
- **Debug (eval only).** `"debug": true` (or `{ "cells": "<file>" }` in the
  `--cells` shape, `{ "<probe id>": ["<domain>", …] }`, for those cells only:
  unlike `--cells`, a probe the file leaves out gets no debug readings) gives every stage of every call two
  more readings on the same session and prefix: `inline`, the same prompt with
  its protocol asking for the decision and its why in one answer, and `after`,
  the real answer quoted back with "why did you answer that?". Rows go to
  `debug.jsonl`; answers.jsonl is unchanged. A stage that already gives that
  reading (`reason: inline` / `followup`) reuses it.

**Where the slots live.** A middleware role's slots are private layers,
`role:<role>:instructions` and `role:<role>:domainKnowledge`. They are bound to
the thread's cwd and project and are never on the thread's stack, so the
executor never receives them. Each records its selection report. Advice,
guard and review record the exact composed text as the participant's
`segments`, which grows each turn's journal by roughly one composed role per
Warden. Every composed slot, the main thread's `instructions` layer included,
re-reads:

- before the next turn whenever a file it consulted changed: an edited
  `CLAUDE.md`, rule, role file or `MEMORY.md`, a new file where discovery looked
  (a new `CLAUDE.local.md`, a new rule in any rules subdirectory), a re-pointed
  symlink, or the thread moving to another cwd or project. The check is one stat
  per consulted path (about 0.5 to 0.8 ms for 50 paths); a re-read takes 15 to
  40 ms warm, about 200 ms cold. The main
  thread receives the change as a delta (FLOW.md, "Delivery"); a Warden whose
  slot changed re-primes;
- after 60 seconds;
- at once after a settings edit, including a `composition` edit;
- on `invalidateComposition()`, for a writer that wants the next turn to re-read
  without relying on file times. A stale slot keeps its last content until it
  re-reads; it never drops out. A Warden owns no
configured layer. Its only written layer is its generated
`thread-knowledge:<domain>`, owned by the thread, its project and the domain,
and written by its post-work review. The Librarian alone writes thread-state.

**Priming.** Wardens are fresh each call, never a continuing conversation. A
Warden's stable part is its composed instructions (system) plus its composed
domain knowledge (the leading `## Domain cache` part of the message,
`stablePrefix`). Advice and guard share it. Review leads with the same composed
parts under its own header, on its own session key. On the project Warden host
a held spare holds that stable part and serves one call, and its
replacement starts from the same bytes; a review runs as a cold member inside
the host. The per-call input is the Warden's own thread knowledge, the thread
state and the turn. A changed composition is a new hash: the host holds the
changed roster in place.

**Chiming in.** A Warden's advice is appended to the end of the user's message:
`The <domain> Warden chimed in:` followed by its points. It is placed after the
message (`PromptBlock.placement: "after-message"`), not in the context. A
contribution of layers only adds context.
Most turns a Warden has nothing to add: it answers `NO_COMMENT`, which adds
nothing to the message. Every Warden runs under the fixed Warden charter
([FLOW.md](FLOW.md#when-a-warden-weighs-in-the-charter-trigger-points-and-no_comment)).

**An example setup.** A coder main thread plus one region Warden, `naming` (the working copy's
`.foundry/regions/naming/`, its chorus enabled in the copy's `.foundry/project.json`; no
Warden is written in settings), across computer, org, org personal, project and
project personal. (Until 2026-10-17 this example was a hand-named Convention
Warden in settings; until 2026-11-02 it read the org and project CLAUDE.md as
domain knowledge, which a Warden no longer can.)

| Rung | coder main thread: instructions (`thread:main` then `thread:coder` role files) | naming Warden: instructions | naming Warden: domain knowledge |
|---|---|---|---|
| (Foundry) | | the Warden charter, then the region's generated prompt | the region's `knowledge.md` |
| computer | `~/.claude/CLAUDE.md` (+ rules, `RTK.md`), `~/.foundry/roles/thread/main/instructions.md` | `~/.foundry/roles/region/naming/instructions.md` | `~/.foundry/roles/region/naming/domainKnowledge.md` |
| org | `~/code/inixiative/CLAUDE.md`, `.foundry/roles/thread/main/instructions.md` there | its own role file there | `.foundry/roles/region/naming/domainKnowledge.md` there |
| org personal | `~/code/inixiative/CLAUDE.local.md` | `.foundry/roles/region/naming/instructions.local.md` there | `.foundry/roles/region/naming/domainKnowledge.local.md` there |
| project | `<repo>/CLAUDE.md`, `AGENTS.md`, `.claude/rules` | its role file, then `<working copy>/.foundry/warden-brief.md` | its role file |
| project personal | `<repo>/CLAUDE.local.md`, auto memory | `.foundry/roles/region/naming/instructions.local.md`, then `<repo>/.foundry/warden-brief.local.md` | `.foundry/roles/region/naming/domainKnowledge.local.md` |

**Test cases** (`tests/composition-view.test.ts`, core
`markdown-hierarchy.test.ts`):

- per-role selection, with defaults on and opt-outs;
- role and slot templating;
- dedupe across one role's slots;
- a personal node never reaching a team audience;
- a budget overflow reported in every phase;
- re-priming only on a composition change;
- the chimed-in append;
- the naming Warden's knowledge unchanged under the default config.



**Work items and reception** (Aron, 2026-10-17). Two more chorus keys, merged key by key like the rest (the machine's settings over the working copy's):

```
"chorus": {
  "consumed": { "enabled": true, "tools": [...], "paths": [...], "maxChars": 12000 },
  "reception": false
}
```

- `consumed`: the `consumed` trigger ([FLOW.md](FLOW.md#when-a-warden-weighs-in-the-charter-trigger-points-and-no_comment)). Off unless `enabled`. `tools` default to Linear issues and documents and Notion fetches (`mcp__*linear*__get_issue`, `mcp__*linear*__get_document`, `mcp__*notion*__*fetch*`, case-insensitive); `paths` to `**/tickets/**/*.{md,txt}`, `**/specs/**/*.{md,txt}`, `**/*.spec.md`, `**/SPEC*.md`, `**/docs/design/**/*.md`. Within `consumed`, each key the machine gives wins over the working copy's.
- `reception`: whether a thread of a running chorus holds the reception charter (`chorus-reception` standing layer). On with the chorus; `false` leaves it out. A thread with no Wardens never has it.

The chorus card in the viewer shows both, with the layer that set them (yours or the working copy's). Editing them there, "set this for me / for everyone", is not built yet; the files are the way in.

**Dev mode** (R-2026-11-25-05). With `__devMode` and `__chorus` set in this machine's settings, a project whose chorus is on runs its Wardens on that local Chorus host, not a local project host: the same roster, triggers and chimes, one `chorus.*` call per moment for every Warden asked ([subscription-decisions.md § Dev mode](subscription-decisions.md#dev-mode-a-local-chorus-host)). Reviews are not sent until Chorus's review is real: thread knowledge does not grow in dev mode. `chorus.enabled: false` still means no Wardens. A repository cannot turn dev mode on or point it at another host.
