{{/* Generated from providers/kubernetes/src/access.ts by `bun run generate`. Do not edit: change the permission list instead. */}}
{{- define "hangar.namespace" -}}
{{- default .Release.Namespace .Values.namespace.name -}}
{{- end -}}
