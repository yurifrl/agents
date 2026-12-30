# ax — remote agent execution

ax runs agent tasks on cluster workers instead of your laptop. Control plane is
`ax-server` (gRPC, ns `ax-system`); the `ax` CLI talks to it. Runtime secrets live
in ExternalSecrets (`gemini` key); workloads deploy through ArgoCD:

- `k8s/applications/ax.yaml` — app (chart `k8s/charts/ax` + support chart VS)
- `k8s/applications/istio-gateway.yaml` — LB ports (incl. the ax CLI listener)
- `k8s/charts/support-cluster/templates/gateways.yaml` — gateway servers

The substrate chat proof of concept lives in
[`poc/substrate-chat/`](../poc/substrate-chat/README.md); run it with
`task run-poc` and open http://127.0.0.1:4747.

## Access

Use the tailnet VirtualService for API requests. For sandbox commands,
set `ATENET_ROUTER_ADDR` to a trusted direct guest endpoint (host:port).

```bash
export AX_SERVER=http://ax.syscd.space:18080
ax get tasks
```

- Port 18080 is plaintext h2c, routed only for `ax.syscd.space` on the
  tailscale gateway — never on the public cloudflare domains (the API has no
  auth).
- `https://ax.syscd.space:443` works for `curl`, but **not** for the CLI
  (insecure client + TLS listener → `error reading server preface:
  connection reset by peer`).

## Commands

```bash
export AX_SERVER=http://ax.syscd.space:18080

ax get tasks                 # list tasks
ax get task <name>           # full task spec
ax get workspaces            # list workspaces
ax get workspace <name>      # workspace detail (git repos, mcp servers)
ax get models                # list models
ax get model <name>
ax version
```

Task lifecycle — new tasks start **Suspended**; resume schedules the worker:

```bash
ax apply -f task.yaml        # create from manifest (or -f - for stdin)
ax resume <name>             # resume a suspended task (also: resume task <name>)
ATENET_ROUTER_ADDR=${ATENET_ROUTER_ADDR:?} ax ssh <name>                # shell into the task's worker (debug: true required)
ax delete task <name>        # delete — kind is required: task|workspace|model
```

## Example: define a task

Minimal working set (hello / workspace+file / agent+model) lives in
[`examples/ax/`](../examples/ax/README.md). Smallest Task:

```yaml
apiVersion: ax.io/v1alpha1
kind: Task
metadata:
  name: demo
  atespace: default          # atespace scope (ax -a flag default: "default")
spec:
  # Digest pin required: tag-only images fail at resume
  # (TemplateCreationFailed) — pin like `crane digest <image>` gives.
  image: alpine@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc
  command:
    - /bin/sh
    - -c
    - |
      echo hello from a cluster worker
  debug: true
```

```bash
ax apply -f task.yaml        # → Suspended (actor reserved, nothing runs)
ax resume demo               # → Running; spec.command execs on the worker
…
ax delete task demo
```

Workspaces are separate objects (`ax get workspaces`) that register git repos;
models select the LLM provider (`gemini-flash` → google, key from ExternalSecret
`gemini`). See `ax get task <name>` output for how an existing task references them.

## Troubleshooting

- **`error reading server preface ... connection reset by peer`** — the CLI
  dialed TLS. Set `AX_SERVER=http://ax.syscd.space:18080` (scheme `http://`,
  port `18080`).
- **After chart changes** — nothing syncs by hand: commit + push, wait for
  ArgoCD (`kubectl get application ax -n argocd`), verify with
  `AX_SERVER=... ax get tasks`. Never `kubectl apply`.
- **Istio protocol** — ax-server's Service port must be named `grpc`
  (h2c upstream); the gateway plaintext listener is `protocol: HTTP2`. If
  gRPC through the gateway breaks, check
  `istioctl pc cluster <gateway-pod> -n istio-system | grep ax` shows the
  `-h2` cluster.
