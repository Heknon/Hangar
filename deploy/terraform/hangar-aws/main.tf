# Generated from providers/aws/src/permissions.ts by `bun run generate`. Do not edit: change the permission list instead.
#
# Describe, Pricing and Cost Explorer actions cannot be scoped by tag: the role can read every EC2 resource's description and every price in the account. Everything it changes is limited to resources tagged hangar-managed=true.

data "aws_partition" "current" {}
data "aws_caller_identity" "current" {}

locals {
  partition = data.aws_partition.current.partition
  account   = data.aws_caller_identity.current.account_id
  bucket    = var.snapshot_bucket
  keyless   = var.oidc_issuer != ""
  oidc_host = trimprefix(var.oidc_issuer, "https://")
  # The OIDC provider made here, or the account's own for that URL.
  oidc_provider_arn = try(aws_iam_openid_connect_provider.hangar[0].arn, "arn:${local.partition}:iam::${local.account}:oidc-provider/${local.oidc_host}")
  # The subnets and security groups listed, as ARNs; the last matches none, so the list is never empty.
  launch_into = concat(
    [for id in var.subnet_ids : "arn:*:ec2:*:*:subnet/${id}"],
    [for id in var.security_group_ids : "arn:*:ec2:*:*:security-group/${id}"],
    ["arn:*:ec2:*:*:subnet/"],
  )
}

# ---- Keyless sign-in: the broker's identity issuer as an IAM OIDC provider ----

resource "aws_iam_openid_connect_provider" "hangar" {
  count          = local.keyless && var.create_oidc_provider ? 1 : 0
  url            = var.oidc_issuer
  client_id_list = ["sts.amazonaws.com"]
  tags           = { "hangar-managed" = "true" }
}

# ---- The role Hangar assumes ----

resource "aws_iam_role" "hangar" {
  name = var.role_name
  assume_role_policy = local.keyless ? jsonencode({
      "Version": "2012-10-17",
      "Statement": [
        {
          "Effect": "Allow",
          "Principal": {
            "Federated": "${local.oidc_provider_arn}"
          },
          "Action": "sts:AssumeRoleWithWebIdentity",
          "Condition": {
            "StringEquals": {
              "${local.oidc_host}:aud": "sts.amazonaws.com",
              "${local.oidc_host}:sub": "provider:${var.external_id}"
            }
          }
        }
      ]
    }) : jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { AWS = var.trusted_principal_arn }
      Action    = "sts:AssumeRole"
      Condition = { StringEquals = { "sts:ExternalId" = var.external_id } }
    }]
  })
  tags = { "hangar-managed" = "true" }
  lifecycle {
    precondition {
      condition     = local.keyless || var.trusted_principal_arn != ""
      error_message = "Set oidc_issuer (keyless, recommended) or trusted_principal_arn."
    }
  }
}

resource "aws_iam_role_policy" "hangar" {
  name = "hangar"
  role = aws_iam_role.hangar.id
  policy = jsonencode({
    "Version": "2012-10-17",
    "Statement": [
      {
        "Sid": "CreateTagged",
        "Effect": "Allow",
        "Action": [
          "ec2:CreateSnapshot",
          "ec2:CreateVolume",
          "ec2:RunInstances"
        ],
        "Resource": [
          "arn:${local.partition}:ec2:*:${local.account}:instance/*",
          "arn:${local.partition}:ec2:*:${local.account}:volume/*",
          "arn:${local.partition}:ec2:*:${local.account}:network-interface/*",
          "arn:${local.partition}:ec2:*::snapshot/*"
        ],
        "Condition": {
          "StringEquals": {
            "aws:RequestTag/hangar-managed": "true"
          }
        }
      },
      {
        "Sid": "ActOnTagged",
        "Effect": "Allow",
        "Action": [
          "ec2:AttachVolume",
          "ec2:CreateSnapshot",
          "ec2:CreateVolume",
          "ec2:DeleteSnapshot",
          "ec2:DeleteVolume",
          "ec2:DetachVolume",
          "ec2:RunInstances",
          "ec2:StartInstances",
          "ec2:StopInstances",
          "ec2:TerminateInstances"
        ],
        "Resource": "*",
        "Condition": {
          "StringEquals": {
            "aws:ResourceTag/hangar-managed": "true"
          }
        }
      },
      {
        "Sid": "LaunchFromImages",
        "Effect": "Allow",
        "Action": [
          "ec2:RunInstances"
        ],
        "Resource": "arn:${local.partition}:ec2:*::image/*",
        "Condition": {
          "StringEquals": {
            "ec2:Owner": [
              "amazon",
              "099720109477"
            ]
          }
        }
      },
      {
        "Sid": "LaunchFromOwnImages",
        "Effect": "Allow",
        "Action": [
          "ec2:RunInstances"
        ],
        "Resource": "arn:${local.partition}:ec2:*:*:image/*",
        "Condition": {
          "StringEquals": {
            "aws:ResourceTag/hangar-managed": "true"
          }
        }
      },
      {
        "Sid": "LaunchIntoTagged",
        "Effect": "Allow",
        "Action": [
          "ec2:RunInstances"
        ],
        "Resource": [
          "arn:${local.partition}:ec2:*:${local.account}:subnet/*",
          "arn:${local.partition}:ec2:*:${local.account}:security-group/*"
        ],
        "Condition": {
          "StringEquals": {
            "aws:ResourceTag/hangar-managed": "true"
          }
        }
      },
      {
        "Sid": "LaunchIntoListed",
        "Effect": "Allow",
        "Action": [
          "ec2:RunInstances"
        ],
        "Resource": local.launch_into
      },
      {
        "Sid": "TagOnCreate",
        "Effect": "Allow",
        "Action": [
          "ec2:CreateTags"
        ],
        "Resource": "*",
        "Condition": {
          "StringEquals": {
            "ec2:CreateAction": [
              "RunInstances",
              "CreateVolume",
              "CreateSnapshot"
            ]
          }
        }
      },
      {
        "Sid": "Describe",
        "Effect": "Allow",
        "Action": [
          "ec2:DescribeInstances",
          "ec2:DescribeVolumes",
          "ec2:DescribeSnapshots",
          "ec2:DescribeSubnets",
          "ec2:DescribeSecurityGroups",
          "ec2:DescribeAvailabilityZones",
          "ec2:DescribeInstanceTypes",
          "ec2:DescribeInstanceTypeOfferings"
        ],
        "Resource": "*"
      },
      {
        "Sid": "CommandsOnTagged",
        "Effect": "Allow",
        "Action": [
          "ssm:SendCommand"
        ],
        "Resource": "arn:${local.partition}:ec2:*:${local.account}:instance/*",
        "Condition": {
          "StringEquals": {
            "ssm:resourceTag/hangar-managed": "true"
          }
        }
      },
      {
        "Sid": "CommandDocument",
        "Effect": "Allow",
        "Action": [
          "ssm:SendCommand"
        ],
        "Resource": "arn:${local.partition}:ssm:*::document/AWS-RunShellScript"
      },
      {
        "Sid": "CommandResults",
        "Effect": "Allow",
        "Action": [
          "ssm:GetCommandInvocation",
          "ssm:DescribeInstanceInformation"
        ],
        "Resource": "*"
      },
      {
        "Sid": "Definitions",
        "Effect": "Allow",
        "Action": [
          "ssm:PutParameter",
          "ssm:GetParameter",
          "ssm:GetParametersByPath",
          "ssm:DeleteParameter"
        ],
        "Resource": "arn:${local.partition}:ssm:*:${local.account}:parameter/hangar/*"
      },
      {
        "Sid": "UbuntuAmi",
        "Effect": "Allow",
        "Action": [
          "ssm:GetParameter"
        ],
        "Resource": "arn:${local.partition}:ssm:*::parameter/aws/service/canonical/*"
      },
      {
        "Sid": "PassInstanceRole",
        "Effect": "Allow",
        "Action": [
          "iam:PassRole"
        ],
        "Resource": "arn:${local.partition}:iam::${local.account}:role/hangar-instance*",
        "Condition": {
          "StringEquals": {
            "iam:PassedToService": "ec2.amazonaws.com"
          }
        }
      },
      {
        "Sid": "Reads",
        "Effect": "Allow",
        "Action": [
          "pricing:GetProducts",
          "ec2:DescribeSpotPriceHistory",
          "servicequotas:GetServiceQuota",
          "ce:GetCostAndUsage"
        ],
        "Resource": "*"
      },
      {
        "Sid": "SimulateSelf",
        "Effect": "Allow",
        "Action": [
          "iam:SimulatePrincipalPolicy"
        ],
        "Resource": "arn:${local.partition}:iam::${local.account}:role/hangar*"
      },
      {
        "Sid": "SpotRoleRead",
        "Effect": "Allow",
        "Action": [
          "iam:GetRole"
        ],
        "Resource": "arn:${local.partition}:iam::${local.account}:role/aws-service-role/spot.amazonaws.com/AWSServiceRoleForEC2Spot"
      }
    ]
  })
}

resource "aws_iam_role_policy" "snapshot_bucket" {
  count = var.snapshot_bucket == "" ? 0 : 1
  name  = "hangar-snapshot-bucket"
  role  = aws_iam_role.hangar.id
  policy = jsonencode({
    "Version": "2012-10-17",
    "Statement": [
      {
        "Sid": "SnapshotObjects",
        "Effect": "Allow",
        "Action": [
          "s3:PutObject",
          "s3:GetObject",
          "s3:DeleteObject"
        ],
        "Resource": "arn:${local.partition}:s3:::${local.bucket}/*"
      },
      {
        "Sid": "SnapshotBucket",
        "Effect": "Allow",
        "Action": [
          "s3:ListBucket",
          "s3:CreateBucket",
          "s3:PutBucketTagging",
          "s3:GetBucketTagging",
          "s3:PutBucketPublicAccessBlock",
          "s3:PutEncryptionConfiguration",
          "s3:PutBucketPolicy",
          "s3:PutLifecycleConfiguration"
        ],
        "Resource": "arn:${local.partition}:s3:::${local.bucket}"
      }
    ]
  })
}

# ---- The instances' role: the SSM agent registers, nothing else ----

resource "aws_iam_role" "instance" {
  name = var.instance_profile_name
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "ec2.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
  tags = { "hangar-managed" = "true" }
}

# Not AmazonSSMManagedInstanceCore: only what the SSM agent needs (no Parameter Store, no S3).
resource "aws_iam_role_policy" "instance" {
  name   = "hangar-instance"
  role   = aws_iam_role.instance.id
  policy = jsonencode({
    "Version": "2012-10-17",
    "Statement": [
      {
        "Sid": "AgentRegisters",
        "Effect": "Allow",
        "Action": [
          "ssm:UpdateInstanceInformation"
        ],
        "Resource": "*"
      },
      {
        "Sid": "AgentCommands",
        "Effect": "Allow",
        "Action": [
          "ec2messages:AcknowledgeMessage",
          "ec2messages:DeleteMessage",
          "ec2messages:FailMessage",
          "ec2messages:GetEndpoint",
          "ec2messages:GetMessages",
          "ec2messages:SendReply"
        ],
        "Resource": "*"
      },
      {
        "Sid": "AgentChannels",
        "Effect": "Allow",
        "Action": [
          "ssmmessages:CreateControlChannel",
          "ssmmessages:CreateDataChannel",
          "ssmmessages:OpenControlChannel",
          "ssmmessages:OpenDataChannel"
        ],
        "Resource": "*"
      }
    ]
  })
}

resource "aws_iam_instance_profile" "instance" {
  name = var.instance_profile_name
  role = aws_iam_role.instance.name
}

# ---- The snapshot bucket ----

resource "aws_s3_bucket" "snapshots" {
  count  = var.create_bucket && var.snapshot_bucket != "" ? 1 : 0
  bucket = var.snapshot_bucket
  tags   = { "hangar-managed" = "true" }
}

resource "aws_s3_bucket_public_access_block" "snapshots" {
  count                   = length(aws_s3_bucket.snapshots)
  bucket                  = aws_s3_bucket.snapshots[0].id
  block_public_acls       = true
  ignore_public_acls      = true
  block_public_policy     = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "snapshots" {
  count  = length(aws_s3_bucket.snapshots)
  bucket = aws_s3_bucket.snapshots[0].id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_policy" "snapshots" {
  count  = length(aws_s3_bucket.snapshots)
  bucket = aws_s3_bucket.snapshots[0].id
  policy = jsonencode({
    "Version": "2012-10-17",
    "Statement": [
      {
        "Sid": "TlsOnly",
        "Effect": "Deny",
        "Principal": "*",
        "Action": "s3:*",
        "Resource": [
          "${aws_s3_bucket.snapshots[0].arn}",
          "${aws_s3_bucket.snapshots[0].arn}/*"
        ],
        "Condition": {
          "Bool": {
            "aws:SecureTransport": "false"
          }
        }
      }
    ]
  })
  depends_on = [aws_s3_bucket_public_access_block.snapshots]
}

# Named snapshots share the key space with automatic ones, so no current object ever expires here: retention
# is the broker's. The rule clears only unfinished uploads and old versions.
resource "aws_s3_bucket_lifecycle_configuration" "snapshots" {
  count  = length(aws_s3_bucket.snapshots)
  bucket = aws_s3_bucket.snapshots[0].id
  rule {
    id     = "hangar-cleanup"
    status = "Enabled"
    filter {}
    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
    noncurrent_version_expiration {
      noncurrent_days = 7
    }
  }
}

# ---- EC2 Spot's service-linked role, optional (one per account) ----

resource "aws_iam_service_linked_role" "spot" {
  count            = var.create_spot_role ? 1 : 0
  aws_service_name = "spot.amazonaws.com"
}

# ---- An optional network ----

resource "aws_vpc" "hangar" {
  count                = var.create_network ? 1 : 0
  cidr_block           = "10.42.0.0/16"
  enable_dns_hostnames = true
  tags                 = { Name = "hangar", "hangar-managed" = "true" }
}

resource "aws_internet_gateway" "hangar" {
  count  = length(aws_vpc.hangar)
  vpc_id = aws_vpc.hangar[0].id
  tags   = { Name = "hangar", "hangar-managed" = "true" }
}

resource "aws_subnet" "hangar" {
  count                   = var.create_network ? length(var.zones) : 0
  vpc_id                  = aws_vpc.hangar[0].id
  availability_zone       = var.zones[count.index]
  cidr_block              = cidrsubnet("10.42.0.0/16", 4, count.index)
  map_public_ip_on_launch = true
  tags                    = { Name = "hangar-${var.zones[count.index]}", "hangar-managed" = "true" }
}

resource "aws_route_table" "hangar" {
  count  = length(aws_vpc.hangar)
  vpc_id = aws_vpc.hangar[0].id
  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.hangar[0].id
  }
  tags = { Name = "hangar", "hangar-managed" = "true" }
}

resource "aws_route_table_association" "hangar" {
  count          = length(aws_subnet.hangar)
  subnet_id      = aws_subnet.hangar[count.index].id
  route_table_id = aws_route_table.hangar[0].id
}

resource "aws_security_group" "hangar" {
  count       = length(aws_vpc.hangar)
  name        = "hangar"
  description = "Hangar environments: the broker dials their published ports"
  vpc_id      = aws_vpc.hangar[0].id
  ingress {
    description = "published runtime ports, from the broker"
    from_port   = 32768
    to_port     = 60999
    protocol    = "tcp"
    cidr_blocks = var.broker_cidrs
  }
  ingress {
    description = "environments on the same network dial each other"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    self        = true
  }
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
  tags = { Name = "hangar", "hangar-managed" = "true" }
}
