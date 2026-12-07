# boxd

Runs OpenCode sessions on private [boxd](https://boxd.sh) machines, one work per machine, and brings each transcript, its
files and its git back here.

A work is one task with one id, one machine (`oc-<workId>`), one root session and the child sessions its subagents start.
This machine is the source of truth; the work's machine is a cache with more CPU. A work can hibernate, wake or be
rebuilt, and its sessions, files and git come back through the ledger here.

## What it does

- Runs many OpenCode sessions in parallel, each on its own private boxd machine or in a slot on a shared one.
- Starts a work from its repository's warm image, so the checkout, the toolchain and the dependencies are already there.
- Submits prompts and steers a running session, then reads its phase, last message, cost and done report.
- Brings each work's transcript, files and git back into this machine's OpenCode, and keeps a durable copy of the ledger.
- Sleeps, resumes and drops works; nothing automatic ever drops one, and `drop` refuses commits that are not on a remote.

## How it fits together

```mermaid
flowchart LR
  Session["OpenCode session here"] --> Plugin["boxd plugin"]
  Plugin -->|"runs"| CLI["boxd CLI"]
  CLI --> Machine["Work machine"]
  Machine --> Guest["Guest OpenCode server"]
  Guest -->|"sessions, files, git"| Plugin
  Plugin --> Ledger[("Local ledger")]
```

The plugin holds no account and no credential. The boxd CLI on this machine is signed in separately, and every call to
boxd is that CLI's own.

## Where to start

| Goal | Page |
|---|---|
| Install the plugin | [Installation](getting-started/installation.md) |
| Make the first work | [Quick start](getting-started/quickstart.md) |
| Set every option | [Configuration](configuration.md) |
| Read each method and event | [Capabilities](capabilities.md) |
| Review credentials, grants and guards | [Security](security.md) |
| React to a work's changes | [Automations](automations.md) |
| Move from an earlier release | [Upgrading](guides/upgrading.md) |
| Work on the plugin | [Architecture](development/architecture.md) |
