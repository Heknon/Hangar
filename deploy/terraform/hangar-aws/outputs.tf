# Generated from providers/aws/src/permissions.ts by `bun run generate`. Do not edit: change the permission list instead.

output "role_arn" {
  description = "The role Hangar assumes (roleArn)."
  value       = aws_iam_role.hangar.arn
}

output "external_id" {
  description = "The External ID the role is bound to (externalId)."
  value       = var.external_id
}

output "oidc_provider_arn" {
  description = "Keyless: the IAM OIDC provider the role trusts, or empty."
  value       = local.keyless ? local.oidc_provider_arn : ""
}

output "instance_profile" {
  description = "The instance profile environments' instances get (instanceProfile)."
  value       = aws_iam_instance_profile.instance.name
}

output "subnet_ids" {
  description = "With create_network: the subnets (subnetIds)."
  value       = aws_subnet.hangar[*].id
}

output "security_group_ids" {
  description = "With create_network: the security group (securityGroupIds)."
  value       = aws_security_group.hangar[*].id
}

output "snapshot_bucket" {
  description = "The snapshot bucket (snapshotBucket), or empty."
  value       = var.snapshot_bucket
}
