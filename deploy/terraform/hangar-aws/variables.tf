# Generated from providers/aws/src/permissions.ts by `bun run generate`. Do not edit: change the permission list instead.

variable "oidc_issuer" {
  description = "Keyless sign-in (recommended): Hangar's identity issuer URL (https, public). The role trusts it as an IAM OIDC provider, pinning the audience and the subject provider:<external_id>. Empty: trusted_principal_arn with the ExternalId instead."
  type        = string
  default     = ""
  validation {
    condition     = var.oidc_issuer == "" || can(regex("^https://[^/]+(/[^/]+)*$", var.oidc_issuer))
    error_message = "The issuer must be an https URL without a trailing slash."
  }
}

variable "create_oidc_provider" {
  description = "With oidc_issuer: make the account's IAM OIDC provider for it. False when the account already has one for that URL (an account holds one per URL); it must list the audience sts.amazonaws.com."
  type        = bool
  default     = true
}

variable "trusted_principal_arn" {
  description = "Without oidc_issuer: the IAM user or role whose keys the Hangar broker holds, the only principal that may assume the role."
  type        = string
  default     = ""
}

variable "external_id" {
  description = "The External ID Hangar showed you. Keyless, the token's subject is provider:<external_id>; with a key, AssumeRole must carry it."
  type        = string
  validation {
    condition     = length(var.external_id) >= 16
    error_message = "Use the ExternalId Hangar gave you."
  }
}

variable "role_name" {
  description = "The role Hangar assumes. Its permission to check itself is limited to roles named hangar*."
  type        = string
  default     = "hangar"
  validation {
    condition     = startswith(var.role_name, "hangar")
    error_message = "The role's name must start with hangar."
  }
}

variable "instance_profile_name" {
  description = "The instance role and profile environments' instances get. The role may pass only roles named hangar-instance*."
  type        = string
  default     = "hangar-instance"
  validation {
    condition     = startswith(var.instance_profile_name, "hangar-instance")
    error_message = "The name must start with hangar-instance."
  }
}

variable "snapshot_bucket" {
  description = "A bucket for snapshots (disks): empty for none. With create_bucket, made here; otherwise an existing one the role gets access to."
  type        = string
  default     = ""
}

variable "create_bucket" {
  description = "Make snapshot_bucket here, with public access blocked, default encryption, TLS only and the cleanup rule."
  type        = bool
  default     = false
}

variable "create_network" {
  description = "Make a VPC with a public subnet in each of zones and a security group, instead of using your own."
  type        = bool
  default     = false
}

variable "create_spot_role" {
  description = "Make EC2 Spot's service-linked role (AWSServiceRoleForEC2Spot), which spot launches need. Leave false when the account has it (one per account; making it twice fails)."
  type        = bool
  default     = false
}

variable "zones" {
  description = "With create_network: the availability zones to make a subnet in."
  type        = list(string)
  default     = []
}

variable "subnet_ids" {
  description = "Your own subnets Hangar may launch into (the provider's subnetIds). The ones create_network makes, and any tagged hangar-managed=true, need not be listed."
  type        = list(string)
  default     = []
}

variable "security_group_ids" {
  description = "Your own security groups Hangar may launch with (the provider's securityGroupIds). The one create_network makes, and any tagged hangar-managed=true, need not be listed."
  type        = list(string)
  default     = []
}

variable "broker_cidrs" {
  description = "With create_network: the addresses the broker dials instances from (the security group opens 32768-60999 to them)."
  type        = list(string)
  default     = []
}
