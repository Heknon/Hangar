# Generated from providers/aws/src/permissions.ts by `bun run generate`. Do not edit: change the permission list instead.

variable "trusted_principal_arn" {
  description = "The IAM user or role whose keys the Hangar broker holds: the only principal that may assume the role."
  type        = string
}

variable "external_id" {
  description = "The ExternalId Hangar showed when you added the provider (unique to it): AssumeRole must carry it."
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

variable "zones" {
  description = "With create_network: the availability zones to make a subnet in."
  type        = list(string)
  default     = []
}

variable "broker_cidrs" {
  description = "With create_network: the addresses the broker dials instances from (the security group opens 32768-60999 to them)."
  type        = list(string)
  default     = []
}
