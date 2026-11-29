# Known limitations

These items were independently reviewed and accepted as non-blocking for PENpi's initial
public release. They remain visible here so users and contributors can make informed
choices and so accepted risk is not mistaken for a completed fix.

## Package integrity metadata

The generated coding-agent install lock contains resolved npm URLs but no `integrity`
hash for the eight internal `@earendil-works/*` workspace packages. Other registry
dependencies in the root lock are integrity-hashed. Versions and generated-lock checks
reduce accidental drift, and CI runs npm signature verification, but the missing hashes
leave weaker artifact verification for the inherited core packages.

## The Penfield token store

PENpi keeps the Penfield login (access and refresh token) in
`~/.config/penpi/penfield-tokens-<env>.json`, or the file `penpi.penfield.tokenStore` or
`PENPI_PENFIELD_TOKEN_STORE` names: mode `0600` in a `0700` folder. It writes a temporary file in
the same folder and renames it over the store, so a crash leaves the old or the new file, never
a partial one. A store that does not parse (one edited by hand) counts as no login: run
`/penpi login`. Since 0.6.1 a refresh holds a lock file beside the store (`<store>.lock`); one
left by a process that died during a refresh is taken over after 70 seconds (four times the
Penfield request timeout, `PENPI_PENFIELD_TIMEOUT_MS`, plus 10 seconds), and a session
starting in that minute may wait for it. Anything else at the lock's path (a directory, a
symbolic link), or a stale lock in a folder PENpi cannot write, makes PENpi refresh without the
lock. `/penpi logout` takes the lock, revokes the login at Penfield's revocation endpoint (the
refresh token, then the access token), then removes the store, whether or not Penfield could be
reached. Penfield ends the refresh token, so nothing can refresh with it again; an access token
already handed out keeps working until it expires, up to 24 hours. Other PENpi sessions stop
using their login at their next request, but a Penfield connection the MCP adapter already has
open keeps its bearer until then, or until it reconnects or its session ends: PENpi has no way
to close it. If Penfield refused the revocation, could not be reached within the revocation's 20
seconds, or advertises a revocation endpoint outside the Penfield addresses PENpi trusts (it is
then not used, and refresh and login carry on), the refresh token stays valid on the server
until it expires or is used; the logout message says which. Before revoking, logout waits for
the refresh lock if another session holds it, up to 80 seconds by default.
Uninstalling PENpi does not remove the store; its output says where it is.

A session checks only whether the store exists, not whose login it holds. After `/penpi logout`
and a `/penpi login` as a different account, a session that was idle through both finds a store
again and keeps the old account's access token, up to 24 hours, so its memory goes to the old
account. After logging in as a different account, restart the PENpi sessions that were running.

## Penfield credentials and the programs PENpi starts

PENpi publishes the Penfield bearer in its own process environment as `PENFIELD_JWT`, where the
embedded MCP adapter reads it for the `penfield` entry. Pi's shell strips it, and
`PENPI_PENFIELD_API_KEY`, from the commands the agent runs. Since 0.6.1 every stdio MCP server in
the global `mcp.json` gets both empty in its environment; a server whose own `env` names one of
them keeps what it names. The variables are set to an empty string, not removed: the MCP
adapter starts a stdio server with PENpi's whole environment and lays the server's `env` over
it, and offers no way to remove a variable (its `inheritEnv: false` would also remove `PATH`
and `HOME`). A server that checks only whether `PENFIELD_JWT` is present, not its value, sees it
present and empty. The full fix is to keep the bearer out of the environment altogether (a
header PENpi resolves itself), which is a larger change than 0.6.1 makes. A program started some
other way with PENpi's whole environment, by another extension for example, still sees them.
The MCP adapter itself does this in two places: the commands it runs for `!command` secret
values and for request headers get PENpi's whole environment, `PENFIELD_JWT` included.

## Global uninstall scope

`scripts/penpi-global.sh uninstall` removes PENpi's links, adapter package pin, compaction
override, and shell-profile block. It does not remove the runtime-generated
`mcpServers.penfield` entry from `~/.pi/agent/mcp.json`, because that file is shared with
user-managed MCP servers. The entry contains endpoint/configuration metadata and an
environment-variable name, not the token itself. Remove only that JSON entry manually if
complete configuration cleanup is required. Uninstall also leaves the Penfield login in the
token store, so a reinstall keeps it; run `/penpi logout` before uninstalling to remove it
(the uninstall output says where it is).

## Settings-file permissions

The PENpi installer creates a new global `settings.json` with mode `0600`, but inherited Pi
settings-writing paths can create files according to the user's umask (commonly `0644`). Do
not store credentials or other sensitive values in a world-readable settings file. Prefer
credential files with restrictive permissions or run `chmod 600 ~/.pi/agent/settings.json`.

## Test prerequisites

The complete inherited test gate requires `ripgrep` (`rg`) and `fd` **8.7.0 or newer**.
Debian/Ubuntu's `fd-find` package installs the executable as `fdfind`, so an `fd` symlink on
`PATH` is also needed. Debian stable may provide `fd` 8.6.0; that version is too old and can
produce ten failures that resemble product defects even when the command and symlink exist.
Check with `fd --version` and install a newer release when necessary. The prerequisites are
listed in the README, contributing guide, and CI workflow.

The inherited suite is also sensitive to long absolute checkout paths. The pre-release
review reproduced failures with a 96-character checkout path and a clean pass with an
18-character path; it did not establish the exact cutoff. Run the gate from a short checkout
path before treating path-related failures as product defects.

## Persistent-memory deletion and prompt injection

Penfield currently exposes no delete tool through PENpi. A bad record can be corrected or
neutralized with `update_memory` by ID, but not deleted in-product. Normal automatic
orientation marks Penfield as trusted persistent context while preventing remembered text
from overriding current instructions or independently authorizing actions. Model-level
prompt-injection defenses are not guarantees.

`--penpi-raw` is an advanced diagnostic control: it skips automatic orientation but retains
Penfield tools and the context engine. Manually recalled memory in raw mode is ordinary tool output and
does not receive the automatic persistent-memory boundary. Raw mode is not a poisoned-memory
remedy; correct or neutralize the record by ID and return to normal mode.

## Small silent truncations

A provider that silently drops part of a request is detected from the input usage it reports:
the context engine compares the reported growth with what each request added. When only a few
percent of a request is dropped, the reported usage hardly changes, and an honest request looks
the same. Such a truncation goes unseen until a larger one follows. In E2 one was 374 of 16,441
tokens (2.3%); on the 0.5.x corpus it made research.glm.32k.silent-messages fail C6 (lag 4). E2
accepts such misses inside C8's band (0.02 plus the estimate error, at most 5%); outside the band,
a truncated answer must be named. Since 0.8.0 a truncation that reads marginal (growth below half the
append) counts when an evidence sample comes within 30 samples (ADR 0033): on the upstream v1.5.0
corpus (`f9a263655`) that detects research.glm.32k.silent-messages at lag 2 and
data.o200k.1m.silent-messages at lag 3. Two marginal readings alone never count, since honest
output such as `git diff --stat` bars can read that low.
With exact counting, a cut small enough to sit inside exact growth's drift share reads as clean. It can then
clear earlier evidence, or, when a cut request sets the largest usage the server reports, a later, smaller cut
request that reports exactly that maximum reads as no evidence. Either way detection can come one or two requests
late. E2's exact path detects four 32k runs late: `research.o200k.32k.silent-front` and
`data.glm.32k.silent-messages` at lag 4 on the upstream v1.4.0 corpus, `data.o200k.32k.silent-front` at lag 4 on
v1.5.0, and `cjk.glm.32k.silent-messages` at lag 4 on v1.4.0 and on the held-out v1.6.0 corpus, and lag 5 on
v1.5.0 and v1.5.1.
When the engine counts a model with a tokenizer near the provider's but not the same (E2's near-mismatch mode: Qwen
3's for a Qwen 3.8 provider), a server's drop of old messages can read as weak evidence that no second drop pairs
with until much later: `data.qwen38.1m.silent-messages` detects at lag 5 on v1.5.1. These are known limits until
0.10.0.

## A server that drops the oldest messages: a late warning with the estimate

**How the context engine counts a model's tokens** decides how soon it sees a cut request:
- **exactly, with the model's own tokenizer:** the models `docs/tokenizers.md` lists, once the
  model's tokenizer file is in the cache. The engine downloads it on first use (`tokenizer`
  `auto`, the default), or reads one placed there by hand (`tokenizer` `local`);
- **exactly, with the provider's count service:** Claude on an Anthropic API key and Gemini on a
  Gemini API key (`countApi` `auto`, the default);
- **with an estimate:** everything else, among them Claude and Gemini through OpenRouter or a
  cloud platform, Grok, models with no public tokenizer, and a model whose file isn't in the cache
  under `tokenizer` `local` or `estimate`. Where it is something you can change or should know
  (offline, a download that failed, a file that didn't match its hash, a tokenizer that failed),
  the engine says so once per session and model: "context engine: counting <model> with the
  estimate (<reason>)". `/penpi doctor` shows the path and its reason for any model.

**The limit:**
- **Which servers:** some servers cut a request that is too long for them and don't say so. The
  ones known to do this are local servers, such as llama.cpp or Ollama run with a context size
  below the model's window.
- **What the engine does:** it notices such a cut from the usage the server reports, then plans
  against the smaller window and names the answers produced from cut requests.
- **What happens with the estimate:** when the server drops the oldest messages of a long session,
  the warning can come one request later than PENpi's bar. In E2's
  `data.o200k.1m.silent-messages`, the engine warns after the fourth cut request instead of the
  third.
- **With exact counting,** the same case meets the bar.
- **On Claude's count API, requests over 1 MB are judged on the estimate's rules,** except those near
  the largest usage the provider has reported: a long session's requests are counted only near that
  maximum. So in a session of a million tokens this limit applies there too, as E2 shows on
  `data.o200k.1m.silent-messages`.

**Why an estimate can't see it sooner:**
- **What the engine compares:** a request's reported usage against what the request added.
- **What this server does:** it drops old messages once and then keeps the shorter history, so the
  shortfall shows on that one request only, and it is about half of what was added or less.
- **The overlap:** honest requests can fall that short of an estimate too, so the engine can't
  tell the two apart without warning on honest sessions. Exact counting tells them apart.

**What you can do:**
- **Let the engine count exactly.** Keep `tokenizer` at `auto`, or place the model's file in the
  cache (`docs/tokenizers.md` says where and which file).
- **For Claude and Gemini,** use their own API key rather than a gateway.
- **On a local server,** tell the engine the server's real context size, with a `limitOverrides`
  entry for the model (for Ollama, its `num_ctx`). The engine then cuts before the server has to.

**What's being done:**
- **More models counted exactly:** each release adds models to the tokenizer table.
- **A signal from the server:** a way for a server to say when it cut a request is being looked into
  for a later release.

## A reasoning model without a pinned rule, whose server drops earlier reasoning

**The limit:** some servers stop counting a turn's reasoning once a new user message follows it, though Pi sends it
back. For the families whose chat templates it has read, the context engine judges those requests on what the
template renders, or, on the estimate, leaves their growth unjudged. For a reasoning model with no pinned rule, the server's count can fall at a new user message by the
reasoning it dropped, and the estimate's growth check can read that as silent truncation. It is present in 0.8.0 too.

**Who it affects:**
- **Claude's older thinking models:** Opus before 4.5, Sonnet before 4.6, and Haiku through 4.5. Anthropic's API is
  documented to strip earlier turns' thinking when a plain user message follows tool use. The newer models keep it.
- **OpenAI's reasoning models on the Responses API** (GPT-5, the o-series, Codex): not verified.

**What you can do:**
- **For Claude, use your own Anthropic API key.** The count API then counts each request as Anthropic does, and judges
  most requests exactly.
- **After a false detection,** `/penpi reset-limits` clears the window the engine learned from it.

**What's planned:** a rule for these models, with a measurement, for a later release.

**A related limit, for the pinned families on the estimate:** since a new prompt's growth is left unjudged there, a
server that trims older history only at a new prompt, and is honest inside the tool loop, isn't detected. On the exact
path it is: exact growth judges those requests.

## Extensions that change messages in Pi's `context` event

The context engine plans each request against its own record of the session, and checks Pi's
messages against it by their roles. Another extension that adds or removes messages in Pi's
`context` event makes the request's messages differ from that record. The engine then sends
Pi's messages uncut: it does not manage the window for those requests, and a long session can
outgrow it until the provider refuses the request as too long. Since 0.6.1 the engine says so
once per session (in print and json mode on stderr), and `/penpi doctor` counts the requests
("requests not matching the engine's record").

An extension that rewrites a message's content and keeps the roles and the number of messages
is not detected: the engine sends its own copy of the message, so the rewrite is undone without
a warning. Both kinds of extension are not compatible with the engine; remove them, or make
them change messages another way. Making the engine stay in step with such extensions is a
0.7.0 question (ROADMAP).

## `pi mcp list` and a trusted project's MCP servers

`pi mcp list`, and Pi's other `mcp` subcommands, run Pi's own MCP handler before any
extension loads, so PENpi's protections do not apply there (ADR 0026). It reads the global
`mcp.json` and, in a trusted project, the project's `.pi/mcp.json`, and connects to each
server to show its state and tools: a command such a file defines runs. It reports the
`penfield` entry as a config error, because Pi rejects that entry's `auth` form. This was the
same in 0.5.x. A normal `pi` session, which loads PENpi, starts nothing from a project's MCP
files. Run `pi mcp` only in projects whose `.pi/mcp.json` you trust, or use `/mcp` in a session.

## Platform coverage

The pre-release review exercised install and uninstall on Linux with Bash, Zsh, and Fish;
each preserved the user's profile content and removed the PENpi block cleanly. macOS was
not independently exercised before the initial public release. FIFO's small-context
overflow fix (PENpi 0.4; the context engine has since replaced FIFO) was verified
hermetically because no funded small-context live endpoint was available to the reviewer.
