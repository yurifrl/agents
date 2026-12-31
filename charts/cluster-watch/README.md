# cluster-watch

An AI agent that checks the home cluster every hour and posts what is broken to
Discord: pods that are down, Argo CD apps that are out of sync or unhealthy, and
other errors, each with its cause.

It shows what a declarative agent on Substrate looks like. The agent is one
file, [`agent.yaml`](agent.yaml): what it may reach, the tools it is made of,
its instructions, the shape of its report, and its spending limit.

## One check

```
CronJob pod (a few minutes per hour)           Substrate sandbox (asleep in between)
┌─────────────────────────────────┐            ┌──────────────────────────────┐
│ run.ts    1 wake the sandbox ───┼──────────▶ │ omp, on a model at OpenRouter│
│ kubectl proxy, read-only ◀──────┼─ 2 look ── │   kubectl get / describe / … │
│ run.ts :8080 ◀──────────────────┼─ 3 report ─│   JSON that fits the schema  │
│ run.ts    4 post to Discord     │            │   kept as last.json          │
│           5 suspend ────────────┼──────────▶ │ asleep, disk and all         │
└─────────────────────────────────┘            └──────────────────────────────┘
```

The sandbox keeps its disk while it sleeps, so the agent compares with its last
report and says what is new, what is still broken and what got fixed. A check
that fails starts over with a fresh sandbox, so the one after it calls everything
new.

It posts every hour, also when all is well, and it posts when the check itself
fails. No message means the watcher is down.

## What it can't do

- It holds no secret. The OpenRouter key is added to its requests outside the
  sandbox, and only `run.ts` has the Discord webhook.
- It can't change the cluster. Its role is `get` and `list` on a short list of
  resources, without Secrets and ConfigMaps ([`rbac.yaml`](templates/rbac.yaml)),
  and the proxy refuses writes as well.
- It can reach OpenRouter and those two ports, nothing else. The ports exist
  only while the pod runs.
- It can't change its own instructions, so text in a log that fools one check
  doesn't stay for the next. Only its last report carries over.

omp stops a check at `maxCost` dollars or `maxTime`. That limit sits inside the
sandbox, so for a hard cap set a credit limit on the OpenRouter key itself.

The agent reads pod logs, and what it reads goes to the model through OpenRouter.

## Connect Discord

Until this is done, the message goes to the job's log.

1. In Discord: channel settings, Integrations, Webhooks, New Webhook, copy the URL.
2. Put it in 1Password, vault `Kubernetes`, item `cluster-watch`, field
   `DISCORD_WEBHOOK_URL`.
3. Set `discord.enabled: true` in [`values.yaml`](values.yaml) and push.

## Change it

Edit `agent.yaml` or `values.yaml` and push; Argo CD applies it. The agent is
named after a hash of its definition, so the next check builds a new one, which
starts without a memory, and deletes the old one.

```sh
bun test                                  # run.ts, against a fake ax and Discord
helm unittest .                           # the manifests
kubectl logs -n cluster-watch -l app=cluster-watch -c run    # the last checks
```
