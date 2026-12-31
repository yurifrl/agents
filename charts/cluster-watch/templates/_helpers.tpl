{{- /* Where the sandbox finds the job's pod. */ -}}
{{- define "cluster-watch.host" -}}
cluster-watch.{{ .Release.Namespace }}.svc.cluster.local
{{- end }}

{{- /* agent.yaml, filled in for a given name. tpl needs Template in its context. */ -}}
{{- define "cluster-watch.render" -}}
{{- $root := .root -}}
{{- tpl ($root.Files.Get "agent.yaml") (dict "name" .name "host" (include "cluster-watch.host" $root) "Values" $root.Values "Template" $root.Template) -}}
{{- end }}

{{- /* The agent is named after its own content, values included, so an edit makes
a new one. Hashed with a fixed name, so the hash doesn't depend on itself. */ -}}
{{- define "cluster-watch.name" -}}
cluster-watch-{{ include "cluster-watch.render" (dict "root" . "name" "NAME") | sha256sum | trunc 8 }}
{{- end }}
