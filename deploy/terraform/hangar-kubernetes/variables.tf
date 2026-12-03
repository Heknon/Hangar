# Generated from providers/kubernetes/src/access.ts by `bun run generate`. Do not edit: change the permission list instead.
variable "namespace" {
  description = "The namespace environments run in."
  type        = string
}

variable "create_namespace" {
  description = "Create the namespace here."
  type        = bool
  default     = false
}

variable "service_account" {
  description = "The identity Hangar signs in as. The Role and its binding take this name too."
  type        = string
  default     = "hangar"
}

variable "diagnostics" {
  description = "events and pods/log: lets Hangar explain why an environment failed to start."
  type        = bool
  default     = true
}

variable "disks" {
  description = "volumesnapshots: disk snapshots and disk fork where the cluster has the VolumeSnapshot API."
  type        = bool
  default     = true
}

variable "reads" {
  description = "storageclasses, csidrivers and volumesnapshotclasses (a ClusterRole): lets the probe tell why a disk cannot be copied, without a test copy."
  type        = bool
  default     = true
}

variable "create_token" {
  description = "A long-lived token Secret for the service account, to give Hangar."
  type        = bool
  default     = true
}

variable "volume_snapshot_class" {
  description = "A VolumeSnapshotClass for a CSI driver, for disk snapshots. Needs the external-snapshotter CRDs."
  type = object({
    name            = string
    driver          = string
    deletion_policy = optional(string, "Delete")
  })
  default = null
}
