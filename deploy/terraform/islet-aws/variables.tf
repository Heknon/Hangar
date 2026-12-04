# Generated from providers/aws/src/permissions.ts by `bun run generate`. Do not edit: change the permission list instead.

variable "oidc_issuer" {
  description = "Keyless sign-in (recommended): Islet's identity issuer URL (https, public). The role trusts it as an IAM OIDC provider, pinning the audience and the subject provider:<external_id>. Empty: trusted_principal_arn with the ExternalId instead."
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
  description = "Without oidc_issuer: the IAM user or role whose keys the Islet broker holds, the only principal that may assume the role."
  type        = string
  default     = ""
}

variable "external_id" {
  description = "The External ID Islet showed you. Keyless, the token's subject is provider:<external_id>; with a key, AssumeRole must carry it."
  type        = string
  validation {
    condition     = length(var.external_id) >= 16
    error_message = "Use the ExternalId Islet gave you."
  }
}

variable "role_name" {
  description = "The role Islet assumes. Its permission to check itself is limited to roles named islet*."
  type        = string
  default     = "islet"
  validation {
    condition     = startswith(var.role_name, "islet")
    error_message = "The role's name must start with islet."
  }
}

variable "instance_profile_name" {
  description = "The instance role and profile environments' instances get. The role may pass only roles named islet-instance*."
  type        = string
  default     = "islet-instance"
  validation {
    condition     = startswith(var.instance_profile_name, "islet-instance")
    error_message = "The name must start with islet-instance."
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
  description = "Your own subnets Islet may launch into (the provider's subnetIds). The ones create_network makes, and any tagged islet-managed=true, need not be listed."
  type        = list(string)
  default     = []
}

variable "security_group_ids" {
  description = "Your own security groups Islet may launch with (the provider's securityGroupIds). The one create_network makes, and any tagged islet-managed=true, need not be listed."
  type        = list(string)
  default     = []
}

variable "broker_cidrs" {
  description = "With create_network: the addresses the broker dials instances from (the security group opens 32768-60999 to them)."
  type        = list(string)
  default     = []
}
