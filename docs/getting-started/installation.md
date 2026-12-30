# Installation

## Requirements

- OpenCode `2.6.7`, the supported and recommended host.
- The boxd CLI, signed in, on the `PATH` of the machine that runs OpenCode.
- A model key the works can reach: a sealed, host-bound `boxd env` secret, or `opencode auth login` on one machine.
- Linux or macOS where OpenCode runs.

## Install a release

`v0.1.9` is a release for OpenCode 2.6.7. Install its tag:

```sh
opencode plugin add github:we-the-rebel-alliance/boxd-plugin#v0.1.9
opencode reload
```

A Git install does not update by itself: remove the exact tag you installed and add the next one.

## Sign in

There is no sign-in in the plugin: it holds no account or credential. Sign in with the boxd CLI. The plugin runs your
own signed-in `boxd` CLI and never reads your boxd account or credentials. `probe` reports the local machine identity,
which is `os-user:<user>@<host>`, and `/boxd` says whether the CLI answered.

`NEEDS_SIGN_IN` means the CLI needs `boxd auth login`.

## Access

`access` is `all` (the default), `ask-changes` or `read-only`. Reads always run; `all` runs every non-denied method
without asking, `ask-changes` prompts for mutating methods, and `read-only` denies mutating methods. Your own OpenCode
permission rules and a method's `effect: "deny"` always apply. `exec` runs arbitrary argv on the guest: `access: "all"`
allows it unless a rule denies it, `ask-changes` prompts for it with the other mutating methods, and `read-only` denies
it.

The plugin's methods, their classes and their operations are in [Capabilities](../capabilities.md). Every option and its
default is in [Configuration](../configuration.md).

## First check

Run `/boxd` in a session. It reports the host and the plugin on it, no option problems, the fleet, the cost and one next
step. An agent session can call `boxd_status` for the same answer as the contract's status.

## Where the ledger lives

The plugin keeps its ledger at `~/.local/share/boxd-plugin/v1`: the works, their events, their cost and the exports it
harvested. The boxd CLI's own state is separate and the plugin never reads it.

## Next

[Quick start](quickstart.md) makes the first work.
