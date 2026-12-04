{{- define "ax.partOf" -}}
ax
{{- end -}}

{{/*
nodeSelector for every ax pod template. Defaults to amd64 when `nodeSelector`
is absent (legacy default from the single-arch image builds); the images are
now multi-arch, so profiles set `nodeSelector: {}` to run anywhere.
*/}}
{{- define "ax.nodeSelector" -}}
{{- $sel := dict "kubernetes.io/arch" "amd64" -}}
{{- if hasKey .Values "nodeSelector" -}}
{{- $sel = .Values.nodeSelector -}}
{{- end -}}
{{- if not (empty $sel) -}}
{{- toYaml $sel -}}
{{- end -}}
{{- end -}}
