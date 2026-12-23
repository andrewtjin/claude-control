# Threat model

This document states what `claude-control` defends against, and — just as important — the
boundaries it does **not** defend across **by design**. The items in "Residual risks by design"
are not bugs; they are inherent consequences of the shape described in
[`docs/ARCHITECTURE.md`](./ARCHITECTURE.md) (a local daemon that connects outbound to a
relay which can send it commands). They are written down so an operator can make an informed
choice — most notably, whether to run a relay at all, and whom to let pair against it
([`docs/SELF_HOST.md`](./SELF_HOST.md)).

## Assets, ranked

1. **OAuth access/refresh tokens** for the user's Claude accounts. Compromise = full account
   takeover. These live only in the per-machine encrypted vault and the live files the CLI reads;
   they never enter a protocol message, the relay, or Discord.
   1a. **The PKCE `code_verifier` of an in-flight re-authentication** (`/reauth`,
   `cctl accounts reauth`). Short-lived and single-use, it exists only in the memory of the process
   that minted it (the daemon, or the `cctl` process) — it never enters a protocol message, the
   relay, or Discord. The authorization **code** the user pastes back does cross those boundaries,
   which is safe by construction: it is single-use, short-lived, and unusable without the verifier
   that never left the host.
2. **The daemon's ability to run commands.** `session.spawn` starts Claude Code (and thus shell
   tools) on the user's machine. Anything that can command the daemon can run code as the user.
3. **Daemon tokens.** 256-bit secrets that authenticate a daemon to the relay. Stored only as
   scrypt hashes on the bot; the plaintext exists only on the owning machine.
4. **Session content in transit** — prompts, tool inputs/outputs, permission prompts. Sensitive
   but ephemeral; see "In-transit visibility" below.
5. **Discord ↔ daemon bindings.** Routing metadata on the bot. Not a credential, but integrity
   matters (a corrupted binding could misroute a command).
6. **Session-thread routing** — each user's own `/thread-here` choice, persisted on the bot. Not a
   credential either, but it is the only bot state a _user_ can write, and it decides where their
   session output is delivered; a cross-user write would be a way to redirect someone else's
   output into a channel of the attacker's choosing.

## Trust boundaries

| Actor                       | Trusted to                                                                                           | Explicitly NOT able to                                                                      |
| --------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| **Daemon** (user's machine) | Hold vault tokens, run sessions, decrypt credentials                                                 | —                                                                                           |
| **Relay/bot** (self-hosted) | Route by Discord user id, store bindings, token **hashes** and each user's own session-thread choice | Read any OAuth token; import credential code (structural — see `dependencyClosure.test.ts`) |
| **Discord**                 | Authenticate the human, deliver messages                                                             | Reach a daemon it isn't bound to                                                            |
| **Caddy** (edge)            | Terminate TLS for the relay hostname                                                                 | See the Discord bot token (least-privilege env)                                             |

## What is defended (and how)

- **Cross-user daemon hijack** — the bot mints daemon ids server-side; a client cannot name
  another user's daemon. ACL is enforced at the bot (route by `interaction.user.id`) and
  re-validated at the daemon on ingress.
- **Cross-user redirection of session output** — `/thread-here` writes the pin store, and it is
  keyed solely by `interaction.user.id`. The command declares **no user option**, so there is no
  input that could name someone else's mapping: the property is structural, in the same sense as
  the daemon ACL above, rather than a check a later edit could drop. Pinning a channel also grants
  nothing new — a user could already read their own session output — and what the bot may do in a
  channel is still bounded by that channel's Discord permissions, which the command verifies (and
  really exercises, by creating and deleting a throwaway thread) before it pins anything.
- **Daemon-token theft from the bot** — tokens are stored only as scrypt hashes (N=16384);
  verification is constant-time with a dummy-hash path so a missing daemon id and a wrong token
  are indistinguishable by timing.
- **Hook-secret timing oracle** — the loopback hook receiver compares its secret in constant time.
- **Re-authenticating the wrong account** — a completed login for a _different_ Claude account than
  the one being re-authenticated is refused, not silently written: the same `accountUuid` identity
  guard `cctl accounts relogin` already uses (one implementation, shared by both verbs). When the
  login response reports no identity at all, the check is structurally impossible, and the result
  says so (`identityVerified: false` on the wire, an explicit caveat in the card and CLI output)
  rather than implying a match was verified. A pasted code is also bound to the flow that minted
  it — the `state` is compared **before** any network call, so a code pasted against the wrong (or
  a stale, or a replaced) login link is refused without spending the single-use code.
- **A failed re-authentication cannot quarantine an account** — quarantine means "the stored
  refresh token is permanently dead", which a rejected authorization code never establishes. The
  code-exchange path throws only `RefreshError`, never `QuarantineError`, and is a separate
  function from the refresh path precisely so the two taxonomies cannot be conflated by a later
  edit (asserted directly in `oauthCode.test.ts` and `switchEngine.test.ts`).
- **Pre-auth resource exhaustion** — a per-frame size cap (refuse oversized frames before parsing),
  a concurrent **unauthenticated-connection** cap (shed a handshake flood before allocating state),
  a first-frame handshake timeout, and a per-socket outbound backpressure cap (the relay keeps no
  message queue, so a stuck peer cannot make it buffer without bound). Container resource limits
  (`mem_limit`, `pids_limit`, `cpus`) turn a successful exhaustion attempt into a crash-and-restart
  of one container rather than host starvation.
- **Secret leakage into the image** — `.dockerignore` keeps `deploy/.env` (the bot token) out of
  the build context; the token reaches the container only at run time via compose.
- **Blast radius of the bot process** — it runs as an unprivileged user with an empty Linux
  capability set and `no-new-privileges`, so a hypothetical code-execution bug in frame handling
  starts from the weakest possible position inside an already-limited container.

## Residual risks by design

These are the boundaries a user is implicitly accepting. None is a defect; each is the direct cost
of a feature.

### 1. Whoever controls the bound Discord account controls the daemon

The bot authorizes actions by Discord user id. It cannot tell the real owner apart from someone who
has taken over that Discord account (stolen session, SIM-swap, shoulder-surf). Such an attacker can
send prompts, spawn sessions, and approve permission prompts — i.e. **run code on the user's
machine**. This is equivalent in power to compromising the machine itself.

With `/reauth` this also includes **re-authenticating** (or rotating) any stored account without
physical access to the host — a recovery step that previously required being at the keyboard. It
grants no new class of power (such an attacker already has the code-execution lever above), but it
does remove one action's implicit physical-presence requirement, and completing it needs the
attacker to also pass a real Claude login for the account in question.

_Mitigation:_ protect the Discord account as you would the machine — enable 2FA, don't leave
Discord logged in on untrusted devices. Phone control is additive; the daemon still runs locally
without it.

#### The channel widens this, and it is worth stating plainly

Before live channels, a taken-over Discord account could read usage and approve a tool call **that
Claude had already decided to make** — it could say yes to a question the model asked. With a
channel attached it can **originate arbitrary instructions** to a live agent holding the user's
credentials and filesystem access, and do so against a session nobody is watching, which is the
whole point of the feature. The gap between "approve what was proposed" and "propose anything" is
the real escalation here.

Two second-order risks specific to cctl, because channel `content` lands inside the model's context
and is therefore a prompt-injection surface:

- A message can ask Claude to run `cctl switch` or `cctl accounts` — i.e. to **move credentials
  between accounts**.
- A message can ask Claude to edit the channel allowlist or the access configuration that gates who
  may send in the first place. Nothing reaching the model through a channel may be treated as
  authority to widen its own access.

Both are named explicitly in the channel server's MCP `instructions`
(`packages/channel/src/server.ts`), which frame channel content as an operator _request_ carrying
only the authority the user of that session already granted, and list what it can never authorise:
credential handling, the cctl account and channel verbs, edits to cctl's hook/allowlist/managed
settings, and sending secrets anywhere — including back out through `reply`. That is guidance to a
model rather than an enforcement boundary, and it is deliberately specific: a generic caution is
not something a model can act on, whereas a named verb is.

_Mitigation:_ the channel is **off until an administrator writes the approval file**, and it is
per-session — a session launched without it cannot be retrofitted, by design of the CLI. `cctl
channel disable` withdraws it machine-wide. The identity path fails closed: a channel server that
cannot verify which session it belongs to refuses to accept anything rather than guessing, because a
wrong guess delivers one operator's instruction into a different repo.

### 2. Relay domain / DNS / TLS takeover → remote code execution on daemons

Daemons trust the relay they are configured with, identified by DNS and the public web PKI. An
attacker who takes over the hostname's DNS, or who mis-issues/obtains a certificate
for it, can impersonate the relay. Because the daemon **executes commands the relay relays**
(`session.spawn`), a successful relay impersonation is a path to running code on every connected
daemon. This is inherent to "outbound connection to a remote control plane that can issue commands."

_Mitigations / notes:_

- The relay is one you **self-host** (`docs/SELF_HOST.md`), so the trust anchor is a hostname you
  control end-to-end. A daemon with no relay configured dials nothing and has no exposure here.
- Versions up to 1.1.1 dial a built-in relay hostname whose service is retired, and a daemon trusts
  whoever answers for the name it dials. Update them and restart the daemon (`cctl daemon restart`);
  a daemon started before the update keeps dialing. Later versions have no built-in relay.
- The relay still cannot read vault tokens even if impersonated — but it can _command_ the daemon,
  which is the more powerful lever here.
- Your relay's hostname is protected only by ordinary web-PKI hygiene (CAA records, registrar/DNS
  account security), which is yours to keep. There is currently **no** certificate/key pinning beyond the public CA system; adding
  it is a candidate future hardening, not a shipped control.

### 3. Bot-host compromise

The bot holds no OAuth tokens and cannot decrypt them, so a compromised bot host **cannot** steal
account credentials. It can, however: (a) deliver forged commands to daemons (the same RCE lever as
risk 2 above), and (b) observe in-transit cleartext (below). The bot host is yours, so this trust stays on infrastructure
you own.

### 4. In-transit visibility

TLS protects the daemon↔relay link on the wire, but the **bot process itself terminates that link**
and therefore sees the cleartext it relays: commands, tool inputs/outputs, prompts, and the literal
contents of permission prompts (which include tool input, shell commands, file paths, and
Write/Edit bodies). A re-authentication adds two items to that list, both deliberately harmless to
observe: the authorize URL (`client_id`, `state`, and the one-way `code_challenge` — no secret) and
the authorization code the user pastes back. An observer holding both still cannot complete the
exchange, because the `code_verifier` never transits (asset 1a above). The one thing structurally
withheld from the bot is OAuth tokens — enforced by
the package dependency closure, not by policy. Do not treat the relay as zero-knowledge; treat it as
"holds no long-term credentials, but sees session traffic in flight." (This matches the disclosures
in `README.md` and `docs/ARCHITECTURE.md`.)

### 5. Folder-rule profiles hold live credentials, and the guard is not a boundary

A folder rule stores the live login of the account its folder runs on in a **profile config
dir** (`<machine-local data>/claude-control/profiles/<ruleId>/`). That dir holds a
`.credentials.json` with an OAuth token, exactly as `~/.claude` does for the global account —
it is not an extra secret store, it is the same class of secret in another location, created
owner-private (POSIX `0700`; Windows under `%LOCALAPPDATA%` with the vault's ACL). The
feature therefore does not change asset 1: tokens still never leave the machine, and the
profile dirs are covered by "endpoint compromise" below like the rest of the config dirs.

The enforcement guard (`docs/ARCHITECTURE.md`) prevents a session from **accidentally**
running on the wrong account. It is **not** a security boundary:

- It cannot stop a **same-user adversary with a shell**. Anyone who can run commands as the
  user can read a profile's credentials directly, set `CLAUDE_CONFIG_DIR` by hand, or set
  `CCTL_BIND_OVERRIDE`/`CCTL_BIND_ENFORCE=off` — the guard reads those same env vars and, by
  design, fails **open** on any error. It defends against a slip, not against the operator.
- It cannot stop a **prompt-injected model that already has shell access**. A session that can
  run commands can move itself between accounts regardless of the guard, which is one more
  reason the channel `instructions` name credential handling and the cctl account verbs as
  things channel content may never authorise (risk 1).
- It reads which account the global slot holds from the identity block in `.claude.json`, a
  file the user can edit. Editing it can only change which account the guard **believes** is
  live, not which one is, so it is one more same-user bypass, not a new one. The snapshot
  names accounts by one-way keys of their identity (a namespaced SHA-256), not by their ids
  or emails, so the plainly readable snapshot adds no identifier that was not already on disk.

The guard's own **decision text is a sanitized surface**, on par with the CLI terminal and the
Discord embeds above. Its `reason`/`systemMessage` interpolate a folder path and account labels
— filesystem- and operator-controlled text that can carry ANSI escapes, newlines (the Unicode
line/paragraph separators included), Unicode bidi/format controls, or invisible zero-width and tag
characters — and Claude Code decodes that string and prints it (block) or hands it to the model
(warn/override). The guard therefore strips the same control set the CLI does
(`sanitizeTerminalText`, shared verbatim by embedding) before emitting, and ruled folders reject
control and bidi characters at canonicalization, so neither a crafted folder name nor a crafted
label can forge a `[system]` directive or reorder what the operator reads. A project folder whose
name carries such a character is judged by its nearest clean ancestor (a rule covers the folder
exactly when it covers that ancestor), not waved through.

Two structural properties are load-bearing and must not regress:

- **MCP servers are shared into profiles.** The `mcpServers` block is merged main → profile,
  so a tool configured once is available in every folder slot. A session in a ruled folder
  therefore reaches the same MCP servers — and their access — as a global one; that is
  intended, and it means a folder rule isolates the _account_, not the tool surface.
- **Trust flows one way, main → profile.** A project's `hasTrustDialogAccepted` (and the
  account-neutral `.claude.json` allowlist) propagates from main into a profile, never from a
  profile back into main. A folder trusted only inside a folder profile can never silently mark
  itself trusted for the global account.

Finally, the bot's process-wide `allowedMentions: { parse: [] }` default must stay: card and
session text is built from wire payloads (a session's own output, an account label, a folder
path) that can carry `@everyone`/mention syntax from untrusted material, and the default is
what keeps a rendered label or a tool's output from pinging a channel. User-derived labels and
folders are additionally markdown-escaped before they enter an embed, so a crafted account name
or folder path cannot inject a link or break formatting on the phone.

## Out of scope

- **Endpoint compromise of the user's machine.** If the machine is compromised, the vault's
  plaintext-at-rest protection (OS-level: DPAPI / owner-only key file) is the only line left, and it
  is not designed to stop an attacker already running as the user.
- **Malicious Claude account / upstream API.** Trust in Anthropic's API is assumed.
- **Denial of service against availability** beyond the resilience controls above. The goal is
  "an attacker cannot exhaust the host or bypass auth," not "the relay is always reachable."
