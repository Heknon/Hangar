# Generated from providers/kubernetes/src/access.ts by `bun run generate`. Do not edit: change the permission list instead.
# Exactly what a hangar_provider resource of kind kubernetes needs, with the cluster's API server.

output "namespace" {
  description = "The namespace environments run in."
  value       = local.namespace
}

output "service_account" {
  description = "The identity Hangar signs in as."
  value       = kubernetes_service_account_v1.hangar.metadata[0].name
}

output "token" {
  description = "The service account's token (auth.token)."
  value       = var.create_token ? kubernetes_secret_v1.token[0].data["token"] : null
  sensitive   = true
}

output "ca_certificate" {
  description = "The cluster's CA certificate (caCertificate)."
  value       = var.create_token ? kubernetes_secret_v1.token[0].data["ca.crt"] : null
}
