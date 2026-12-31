# agents

Agent infrastructure and experiments for the home cluster: the ax substrate,
its charts, examples, and the substrate chat proof of concept.

## Contents

- `charts/` — Helm charts for ax and agent-substrate.
- `charts/cluster-watch/` — an agent that checks the cluster every hour and
  reports to Discord. See its [README](charts/cluster-watch/README.md).
- `examples/ax/` — runnable ax Task, Workspace, and Model examples.
- `poc/substrate-chat/` — web chat where every chat is an agent running in
  its own ax sandbox. See its [README](poc/substrate-chat/README.md).
- `docs/ax.md` — ax access, commands, and troubleshooting.

## Run the substrate chat POC

Needs Bun, Task, Go 1.27, kubectl, kube context `admin@talos-default`, and the
`claude-code` ax Gateway. From the repo root:

```sh
task run-poc
open http://127.0.0.1:4747
```
