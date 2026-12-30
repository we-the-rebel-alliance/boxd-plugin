# Security

## What leaves this machine

- The boxd CLI talks to boxd; the plugin never contacts boxd itself.
- A work's prompt, its listed files and its git identity go to the guest when you call `submit` or `ensure`.
- A guest's session export, its named files and its git patch and untracked files come back on `harvest`, into the
  ledger and this machine's OpenCode.
- The automation copies the ledger's records, exports, patches, untracked files and `ledger-id` to its registry
  machine in the organisation, by digest.
- Each daily cost event is spooled locally as a `cost.line@2` CloudEvent in the plugin's telemetry spool
  (`$XDG_DATA_HOME/opencode/plugin-data/boxd/events.jsonl`) for the host to ship; the plugin never opens OTLP itself.
  Each line carries the work's `product` and `role` labels, priced machine time, lowercase currency and `ratesSource`,
  with a 12-hex digest of the work and day as `request_id` and no payer, machine name, session id, prompt, reply, file,
  address or secret.
- `exec` runs exactly the argv you pass on the guest and returns the last 32 KiB of stdout and 8 KiB of stderr.

Nothing else is sent: no transcript is uploaded on a read, no file is copied in unless you name it, and status never
reads a guest.

## The registry machine

The first `ensure` commit that creates it makes the registry machine, and its preview names it. With `automation: "on"` the watcher may
make it without a preview; at `read-only` or with `automation: "off"` it is not made. At `ask-changes` without
`automation: "on"` only that `ensure` copies to it. It holds the ledger's durable copy: every record, export, patch and untracked file, so the same
transcripts and work data as the operator's machine. It is private to the operator: the plugin never shares it, and no
other member of the organisation can reach it. Its scheduled disk backups hold the same data.

## Credentials

- The plugin holds no credential. The boxd CLI's sign-in is its own; the model key is a sealed, host-bound `boxd env`
  secret or a guest's own `opencode auth login`.
- A work's OpenCode server starts from an allowlist: the machine's basics (`PATH`, `HOME`, the locale, proxy and
  certificate settings) and the variable names the work declares in `ensure` as `env`. The operator's other variables,
  such as `GH_TOKEN` or `CLAUDE_CODE_OAUTH_TOKEN`, are not in the server's environment, so the commands it starts
  directly do not inherit them. This does not stop a session from reading them: boxd's variables file
  (`/etc/profile.d/boxd-env.sh`) is readable by the guest user, a login shell (`bash -l`) sources it, and the guest
  user has passwordless sudo. Until a work's session runs as a user without these, treat every variable the machine
  holds as readable by the session. The ledger records the names, never the values. `ensure` restarts a server that
  runs with other variables once its session is idle, and answers `SESSION_BUSY` while it runs.
- A `workSecrets` value is minted by the command you name and copied straight to the helper's folder on the work's
  machine, then added to the server's environment under its name. This laptop keeps only the name: the value is not in
  the ledger, an event, a log line, a tool's output or any argv. It is a real value on the guest, so `exec` can print
  it, and at drop the configured `revoke` command runs with the work id.
- A secret that is not host-bound is a real value on the guest, and `exec` can print it.
- Model credentials are never baked into a golden image; a base that holds `auth.json` is refused.
- A work acts only with the identity it was given, never its operator's. `ensure` and `submit` refuse a work with
  `ACTS_AS_OPERATOR` when its machine holds a real token or key instead of a placeholder bound to one host (GitHub,
  model or cloud), in the helper's environment or in boxd's variables file `/etc/profile.d/boxd-env.sh`, a stored `gh`, git, AWS or gcloud login with a real value or in a form the check cannot read as a
  placeholder (the check fails closed, line by line for `.git-credentials`), or a git login for github.com with a real value, as boxd's git integration
  gives on a private machine. A placeholder is the identity the work was given, so
  `GH_TOKEN` as a `bxds_` placeholder with gh's credential helper passes. The refusal names what it found, never a
  value. `ensure` with `wait: "none"` does not set the machine up, so it does not check; the next `ensure` or `submit`
  does. To clear it, give the work a sealed secret with `boxd env set <KEY> <value> --secret --domains <hosts>`, run
  `boxd manage integrations disconnect git`, and unset any real token or key on the machine.
- Status and logs never carry a token, a URL query string or a credential: a failure reason is redacted and cut to 160
  characters. A fixture is recorded through the kit's redaction.

## Redaction

The guest's words (`lastText`, `tail`, a done report's `summary`, a file's text) are cut, redacted and marked untrusted
data. The plugin's own sentences never echo a provider's text into status. An event's title and labels are the plugin's
own words; a title that looks like a secret is refused for good.

## Preview, then commit

Every write is a declared action: `plan_<commit>` is a `plans: true` read that writes nothing and names the change, and
the write method takes only the `planId` the plan answered. The register mints that id at 128 random bits, keeps the
preview's whole answer, and hands it to the commit as the input it runs, so the commit runs only what the person
reviewed and nothing a caller changes after the confirmation reaches the write.

Under `access: "all"` a commit runs once the door's OpenCode rules allow it without a forced ask; `ask-changes` or the
person's own OpenCode ask rule prompts, `read-only` denies mutating methods, and `effect: "deny"` and user rules always
apply. An app with no agent confirms a commit with a host-signed, single-use grant bound to the commit method and the
exact `{ planId }` when it presents one: the plugin trusts the host's public keys the operator writes to the
`actionKeys` file, and spends each `jti` once in a file created with `link(2)`, which no restart forgets. Without a
grant the same access rules decide whether the commit runs or asks. A grant needs an exact bound in US dollars, while creating or running a machine bills by the hour with no hour cap and default or euro rate cards are never converted to dollars, so a call that creates or runs a paid machine is refused under a grant with `UNAVAILABLE`; in an agent session the commit follows `options.access` and the person's OpenCode rules, so `access: "all"` runs it unless a rule denies it and `ask-changes` prompts. `drop` and a golden-image prune are irreversible, and `drop`'s whole guard runs in the commit it protects.

`register` keeps each preview and its result in `opencode/plugin-data/boxd/execution.sqlite` in the person's data folder
(`$XDG_DATA_HOME`, otherwise `~/.local/share`), readable only by that person's account. It holds the whole preview, with
message text and names and whatever the question shortens, and no sign-in token or key. A plan can be committed for 15
minutes, including after a restart, and the commit still needs its confirmation under the door's rules. A preview's content is deleted when its commit ends,
or at the next preview or start after its 15 minutes if nobody commits it; its ids and times and the answer of a
successful commit stay for at least seven days, and a commit with an unknown outcome stays on record without the
content, so nothing is sent twice.

## The drop guard

`drop` destroys a machine. It refuses unless:

- the work is saved by a fresh harvest the guest's own sessions still match;
- the guest folder's git tree is known;
- every untracked or ignored path was harvested, by name and digest;
- every commit on a local branch, tag, stash or detached HEAD is on a remote ref. A guest that cannot tell is refused
  too, and the next step is to push.

The plugin never drops anything by itself.
