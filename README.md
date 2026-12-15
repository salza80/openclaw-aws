# openclaw-aws

[![CI](https://github.com/salza80/openclaw-aws/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/salza80/openclaw-aws/actions/workflows/ci.yml) [![Coverage](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/salza80/openclaw-aws/badges/coverage-badge.json)](https://github.com/salza80/openclaw-aws/actions/workflows/ci.yml)

Create OpenClaw hosts on AWS, run teams, and save their work before removing idle infrastructure. Use simple CLI commands or an optional local browser console. OpenRouter and Amazon Bedrock are supported.

## Install and create a claw

These instructions describe the current source. **The npm release containing these features is pending**; use a source build for now.

Requirements: Node.js 22.13+ (24.22.2 recommended), npm, an authenticated AWS CLI v2, and the AWS Session Manager plugin for interactive connections and dashboards. Your AWS identity needs permission to provision EC2, IAM, SSM and CloudFormation resources; recovery also uses S3 and Secrets Manager.

```bash
git clone https://github.com/salza80/openclaw-aws.git
cd openclaw-aws
nvm install && nvm use  # Or supply the Node version in .nvmrc
npm ci --ignore-scripts --no-audit --no-fund
npm run build
npm link --ignore-scripts --no-audit --no-fund

# Keep each project's local configuration in its own working directory.
mkdir ../my-claws && cd ../my-claws
read -rs OPENROUTER_API_KEY  # Enter your key privately, then press Return
export OPENROUTER_API_KEY
openclaw-aws create personal --provider openrouter --region eu-central-1 \
  --instance-type t3a.small --model openrouter/openai/gpt-4.1-nano
openclaw-aws status --name personal --runtime
openclaw-aws ui
```

`create` reviews provisioning and any required CDK bootstrap before approval. It uses the region's default VPC, an encrypted 30 GiB root disk and SSM access without public SSH or Gateway ports. Add `--profile work` to select an AWS profile. Named configurations live under `.openclaw-aws` in your working directory.

Fresh hosts use Ubuntu 24.04, OpenClaw 2026.11.1 and Node.js 24.22.2. A small startup launcher retrieves the installation through CloudFormation Init; fresh creation waits for authenticated Gateway health. Supported instances are x86_64 with at least 2 GiB RAM; small hosts receive managed swap. See [EC2 sizing](docs/ec2-sizing.md). Failed provisioning retains resources for inspection: check status and clean up deliberately to stop charges.

## Local console

The console groups native agents beneath their shared EC2 host and offers reviewed lifecycle, recovery, team and model operations. **Open OpenClaw** opens the native UI through SSM for conversations and agent activity.

![Local console showing a three-agent team, a stopped claw and an unreachable AWS context](docs/images/local-console-overview.jpg)

_Actual application screenshots with synthetic demo data; no live AWS operations or model calls are shown._

![An operation review identifying the host and the storage costs retained after stopping it](docs/images/local-console-review.jpg)

The console runs on loopback and keeps AWS credentials on your computer. See [pairing, reviews and interrupted operations](docs/local-console.md).

## Everyday commands

```bash
openclaw-aws list
openclaw-aws status --all
openclaw-aws stop --name personal
openclaw-aws start --name personal
openclaw-aws dashboard --name personal
openclaw-aws connect --name personal
openclaw-aws --help
```

Use `--name` to choose a deployment, or `use <name>` to change the default. `init` followed by `deploy` is also available for interactive configuration.

| Workflow | What it does                                                                                           | Guide                                                           |
| -------- | ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| Teams    | Multiple native agents with separate workspaces, roles and explicit communication policies on one host | [Teams](docs/teams.md)                                          |
| Models   | Change persistent defaults or an agent's model without rebuilding its instance                         | [Model management](docs/model-management.md)                    |
| Bedrock  | Optional instance-role inference billed through AWS; OpenRouter remains available                      | [Provider setup](docs/bedrock-provider-workflow.md)             |
| Backup   | Verify a complete installation in an independent encrypted recovery vault                              | [Backup and restore](docs/native-backup-transport.md)           |
| Archive  | Back up, verify, then delete the shared host and its owned source resources                            | [Archive](docs/archiving.md)                                    |
| Restore  | Recover saved identity and history onto a new host, then explicitly activate                           | [Recovery](docs/native-backup-transport.md#clean-client-helper) |
| Clone    | Copy supported knowledge and policy into a fresh identity with explicit credentials                    | [Independent copies](docs/independent-clones.md)                |

Team agents share the host's OS and AWS role; they are not isolated machines. OpenClaw owns coordination, conversations and schedules. This tool manages their AWS lifecycle.

## Save work, remove compute, return later

```bash
# Create an independent vault; retain the printed vault URI and recovery-key reference.
openclaw-aws vault create primary --region eu-central-1

# Use that vault's actual URI. Archive includes a verified backup and host teardown.
openclaw-aws archive --name personal --vault s3://YOUR_BUCKET/YOUR_PREFIX

# A clean client can discover backups without the original host or local config.
openclaw-aws backup list --vault s3://YOUR_BUCKET/YOUR_PREFIX --region eu-central-1
openclaw-aws restore --from BACKUP_UUID --vault s3://YOUR_BUCKET/YOUR_PREFIX \
  --region eu-central-1 --name personal-again
openclaw-aws restore activate --operation-id RESTORE_OPERATION_UUID
```

**Stop** retains the disk and other billable resources. **Archive** removes owned hosting resources while retaining recovery storage and its key, which can still incur charges. **Destroy** deletes instance data without creating a backup. Keep the vault URI and independent recovery-key reference before deleting local configuration. Restore and clone stage inactive hosts for deliberate activation; follow the linked guides before reconnecting integrations or resuming historical work.

Full integrated AWS acceptance remains tracked in [issue #28](https://github.com/salza80/openclaw-aws/issues/28). Local tests and demo screenshots do not establish that every live workflow has passed. This package targets fresh installations; it does not migrate older deployments or upgrade an existing host when the CLI is updated.

## Development

From the repository, use the Node version in `.nvmrc` and run `npm ci --ignore-scripts --no-audit --no-fund`, then:

```bash
npm run build
npm run typecheck
npm run lint
npm run format:check
npm test
```

[Repository guidance](AGENTS.md) · [OpenClaw documentation](https://docs.openclaw.ai/) · [MIT license](LICENSE)

### Fresh deployment ownership

Keep the private `.openclaw-aws/creations/<uuid>` directory, including after interrupted setup. It records intended parameter names, write progress and verified AWS identities without key values. Fresh provisioning reserves the Gateway parameter first. A failed operation can leave resources behind. Inspect the original operation before retrying.

In addition to provisioning permissions, the operator needs SSM parameter metadata and tag access (`DescribeParameters`, `ListTagsForResource`, `AddTagsToResource`), CloudFormation stack, template and resource reads, EC2 instance and volume reads, and IAM role and instance profile reads. Permit stack creation with tags and tagging of its resources. Restrict changes to ownership tags and parameter replacement to trusted administrators.

Use the generated stack name `OpenclawStack-<deployment>`. The CLI checks stack absence immediately before CDK deployment. Keep other writers out of the selected stack and parameter namespace during provisioning. Independent AWS writes can race a preflight check.

SSM deletion accepts a name without a version condition. An inventory check cannot make deletion atomic. Restrict permission to retag, delete and recreate managed parameters, and exclude other writers during cleanup. If a delete response is lost, preserve the private operation journal. An outstanding delete with a still-visible name requires inspection before further cleanup.

### Destroy and interrupted cleanup

`openclaw-aws destroy --name personal` deletes instance data without a backup. Use archive to retain work. The review identifies the account, region, original stack, host resources, operation ID and parameter names. Use `--delete-config` to remove an unchanged configuration after successful cleanup. Otherwise the local configuration stays. `--all` reviews all configured targets before asking for **DESTROY ALL**. Each target is rechecked under lock. A later failure stops the batch and reports completed targets. `--force` skips only a single host prompt.

A missing stack never automatically deletes credentials. To review leftovers, run `openclaw-aws destroy --orphan <operation-uuid>` in the original working directory. Use the UUID from the review or inspect the nonsecret intent in `.openclaw-aws/creations/<uuid>`. This path also works before a configuration was saved. It requires evidence that CDK was never dispatched or that the original stack, host and disk are gone. It cannot remove a host. Type **CLEAN UP** only after reviewing the target. Preserve `.openclaw-aws/teardowns` for retries.

If a delete response was lost, retry orphan review to verify the remaining inventory. An unresolved intent with the parameter still present stops automatic cleanup. Inspect CloudTrail, SSM ownership and the original operation with an AWS administrator before further action. Never remove the journal to force a retry. Independent vaults, keys and shared infrastructure can continue to incur charges.

### Live acceptance checklist for ownership changes

[Issue #44](https://github.com/salza80/openclaw-aws/issues/44) requires its own approved disposable account, region, names and resource types, spend cap, deadline and cleanup scope. Keep it open until evidence is recorded.

- Record redacted inventories before and after each scenario. Never include secret values or session tokens.
- Verify single and mixed-provider teams, interrupted creation, orphan review, and refusal of same-name replacements and ambiguous bulk targets.
- Archive a disposable host, resume from an empty directory and verify restore and clone cleanup. Confirm foreign resources remain unchanged.
- Account for all stacks, reviews, EC2 hosts, disks, role policies, networking, logs and parameters. Record retained vaults, key versions and costs. Purge only resources explicitly authorized for removal. Report unrun cases separately.
