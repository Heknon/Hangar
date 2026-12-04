# The AWS role's permissions

<!-- Generated from providers/aws/src/permissions.ts by `bun run generate`. Do not edit: change the permission list instead. -->

What the role Hangar assumes may do. The Terraform module and the CloudFormation template grant exactly this,
and the connection test asks IAM's policy simulator about every action. See [aws.md](aws.md).

| Permission | Need | Actions | Scope | Why |
| --- | --- | --- | --- | --- |
| launch instances, volumes and network interfaces | required | `ec2:RunInstances`, `ec2:CreateVolume` | resources tagged `hangar-managed=true` (tagged when made) | Each environment is an instance with an encrypted data volume, tagged as Hangar's when they are made. |
| launch from images, subnets and security groups | required | `ec2:RunInstances` | account-wide (image (Amazon's or Canonical's, or tagged hangar-managed), subnet and security-group (tagged hangar-managed, or listed in the setup)) | RunInstances also needs the AMI, the subnet and the security groups an instance uses. Only public images owned by Amazon or Canonical, or images tagged hangar-managed, and only subnets and security groups tagged hangar-managed or listed in the setup. |
| tag what it makes | required | `ec2:CreateTags` | account-wide (only while creating (ec2:CreateAction)) | Tags go on with the create (instance, volume, network interface, snapshot), never on anything else. |
| start, stop and remove its own instances and volumes | required | `ec2:StartInstances`, `ec2:StopInstances`, `ec2:TerminateInstances`, `ec2:AttachVolume`, `ec2:DetachVolume`, `ec2:DeleteVolume` | resources tagged `hangar-managed=true` | Pause, resume and delete, and moving a data volume to a new instance after a spot interruption. |
| describe EC2 | required | `ec2:DescribeInstances`, `ec2:DescribeVolumes`, `ec2:DescribeSnapshots`, `ec2:DescribeSubnets`, `ec2:DescribeSecurityGroups`, `ec2:DescribeAvailabilityZones`, `ec2:DescribeInstanceTypes`, `ec2:DescribeInstanceTypeOfferings` | account-wide | Status, placement and the probe. Describe calls cannot be limited to tagged resources: the role can read every instance's and volume's description in the region. |
| run commands on its own instances | required | `ssm:SendCommand` | resources tagged `hangar-managed=true` | Inputs and secrets reach the environment over SSM, sealed to the instance, never in user data or instance metadata. Also needs the AWS-RunShellScript document, which the setup grants. |
| read command results | required | `ssm:GetCommandInvocation`, `ssm:DescribeInstanceInformation` | account-wide | To read what a command answered and whether an instance's agent is online. SSM has no resource-level permissions for these. |
| keep environment definitions | required | `ssm:PutParameter`, `ssm:GetParameter`, `ssm:GetParametersByPath`, `ssm:DeleteParameter` | account-wide (parameter/hangar/*) | Each environment's definition (owner id, labels, its volume) is a SecureString under /hangar/, so status survives a broker restart. |
| read the Ubuntu AMI id | required | `ssm:GetParameter` | account-wide (parameter/aws/service/canonical/*) | The current Ubuntu 24.04 AMI is read from AWS's public parameter, unless the provider names an AMI. |
| pass the instance role | required | `iam:PassRole` | account-wide (role/hangar-instance*) | Instances get the hangar-instance profile, whose only policy (INSTANCE_POLICY) lets their SSM agent register and take commands: no Parameter Store, no S3. |
| disk snapshots | disks | `ec2:CreateSnapshot`, `ec2:DeleteSnapshot` | resources tagged `hangar-managed=true` | Disk snapshots and forks (a snapshot of the volume, then a new volume from it). Without these, only light snapshots. |
| snapshot bucket | disks | `s3:PutObject`, `s3:GetObject`, `s3:DeleteObject`, `s3:ListBucket` | account-wide (the snapshot bucket) | Light snapshots in the provider's own bucket, when it has one. Without, they go to the broker's store. |
| make the snapshot bucket | disks | `s3:CreateBucket`, `s3:PutBucketTagging`, `s3:GetBucketTagging`, `s3:PutBucketPublicAccessBlock`, `s3:PutEncryptionConfiguration`, `s3:PutBucketPolicy`, `s3:PutLifecycleConfiguration` | account-wide (the snapshot bucket) | Only when the provider makes its bucket on the connection test: blocks public access, encrypts, refuses plain HTTP and expires old snapshots. |
| prices | reads | `pricing:GetProducts`, `ec2:DescribeSpotPriceHistory` | account-wide | Live prices for estimates. Without, estimates use the prices bundled with this release. |
| quotas | reads | `servicequotas:GetServiceQuota` | account-wide | The probe reports how many vCPUs the account may run on demand and as spot. |
| billed cost | reads | `ce:GetCostAndUsage` | account-wide | What AWS billed each environment, by its hangar-env tag. Cost Explorer has no resource-level permissions. |
| check its own permissions | diagnostics | `iam:SimulatePrincipalPolicy` | account-wide (the role itself) | The connection test asks IAM's policy simulator which of these the role has. |
| check the spot role | diagnostics | `iam:GetRole` | account-wide (the EC2 Spot service-linked role (AWSServiceRoleForEC2Spot)) | With spot capacity, the connection test checks that the account has EC2 Spot's service-linked role. AWS makes it on the first spot request only for a caller that may create it, and this role may not. |

Describe, Pricing and Cost Explorer actions cannot be scoped by tag: the role can read every EC2 resource's description and every price in the account. Everything it changes is limited to resources tagged hangar-managed=true.
