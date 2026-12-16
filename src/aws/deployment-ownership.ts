import { isDeepStrictEqual } from 'node:util';
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { ListTagsForResourceCommand, SSMClient } from '@aws-sdk/client-ssm';
import { awsClientConfig, type AwsTarget } from './target.js';
import { partition } from './vault-security.js';
import { creationTags } from './creation-tags.js';
import { inspectRecoverySource } from './recovery-source.js';
import {
  archiveParameters,
  planArchiveDeletion,
  type ArchiveDeletionPlan,
  type ArchiveParameter,
} from './archive-deletion.js';
import type { CommandContext } from '../cli/utils/context.js';
import { getGatewayTokenParamName } from '../cli/utils/api-keys.js';

export interface DeploymentOwner {
  kind: 'fresh' | 'recovery';
  id: string;
  name: string;
  account: string;
  region: string;
  partition: string;
}
export interface PreStackEvidence {
  names: string[];
  writes: number;
  confirmed: number;
  dispatched: boolean;
}
export type CredentialPlan = { owner: DeploymentOwner } & (
  | { kind: 'host'; deletion: ArchiveDeletionPlan }
  | { kind: 'pre-stack'; parameters: ArchiveParameter[]; evidence: PreStackEvidence }
);

export function assertOwner(target: AwsTarget, owner: DeploymentOwner, stackId?: string) {
  const tags = creationTags(owner.name, owner.id);
  if (
    !['fresh', 'recovery'].includes(owner.kind) ||
    owner.account !== target.account ||
    owner.region !== target.region ||
    owner.partition !== partition(target) ||
    (stackId !== undefined &&
      !stackId.startsWith(
        `arn:${owner.partition}:cloudformation:${owner.region}:${owner.account}:stack/OpenclawStack-${owner.name}/`,
      ))
  )
    throw new Error('Ownership record belongs to another AWS target');
  return owner.kind === 'fresh' ? tags : { 'openclaw-aws:restore-id': owner.id };
}

export async function lookupHostingStack(target: AwsTarget, name: string) {
  const client = new CloudFormationClient(awsClientConfig(target));
  const stackName = 'OpenclawStack-' + name;
  try {
    const result = await client.send(new DescribeStacksCommand({ StackName: stackName }), {
      abortSignal: AbortSignal.timeout(30000),
    });
    const stack = result.Stacks?.[0];
    if (
      result.Stacks?.length !== 1 ||
      !stack?.StackId ||
      stack.StackName !== stackName ||
      !stack.StackStatus
    )
      throw new Error('Incomplete stack inspection');
    return stack;
  } catch (error) {
    if (
      error instanceof Error &&
      error.name === 'ValidationError' &&
      error.message === `Stack with id ${stackName} does not exist`
    )
      return undefined;
    throw error;
  } finally {
    client.destroy();
  }
}

function verifyTags(
  actual: { Key?: string; Value?: string }[] | undefined,
  expected: Record<string, string>,
  stackId?: string,
) {
  const reserved: Record<string, string | undefined> = {
    'openclaw-aws:create-id': undefined,
    'openclaw-aws:restore-id': undefined,
    'openclaw-aws:deployment-id': stackId,
    'openclaw-aws:team-create-id': expected['openclaw-aws:create-id'],
    'openclaw-aws:deployment-name': undefined,
    'openclaw-aws:managed-by': undefined,
    ...expected,
  };
  if (
    !actual ||
    actual.some(
      ({ Key, Value }) =>
        !Key || (Object.hasOwn(reserved, Key) && (!Value || reserved[Key] !== Value)),
    ) ||
    new Set(actual.map((t) => t.Key)).size !== actual.length ||
    Object.entries(expected).some(
      ([key, value]) =>
        actual.filter((t) => t.Key === key).length !== 1 ||
        !actual.some((t) => t.Key === key && t.Value === value),
    )
  )
    throw new Error('Deployment ownership tags are missing or changed');
}

export async function verifyParameterTags(
  target: AwsTarget,
  owner: DeploymentOwner,
  parameters: ArchiveParameter[],
  stackId?: string,
) {
  const tags = assertOwner(target, owner, stackId);
  const client = new SSMClient(awsClientConfig(target));
  try {
    for (const p of parameters) {
      if (owner.kind === 'recovery' && p.version !== 1)
        throw new Error('Recovery credential version changed');
      const provider = p.name !== getGatewayTokenParamName(owner.name);
      if (owner.kind === 'recovery' && provider && !stackId)
        throw new Error('Recovery parameter has no stack identity');
      const response = await client.send(
        new ListTagsForResourceCommand({ ResourceType: 'Parameter', ResourceId: p.name }),
        { abortSignal: AbortSignal.timeout(30000) },
      );
      verifyTags(
        response.TagList,
        owner.kind === 'recovery' && provider
          ? { ...tags, 'openclaw-aws:deployment-id': stackId! }
          : tags,
        stackId,
      );
    }
  } finally {
    client.destroy();
  }
}

export async function verifyStackOwner(target: AwsTarget, owner: DeploymentOwner, stackId: string) {
  const tags = assertOwner(target, owner, stackId);
  const stack = await lookupHostingStack(target, owner.name);
  if (!stack || stack.StackId !== stackId)
    throw new Error('Original hosting stack is absent or replaced');
  verifyTags(stack.Tags, tags, stackId);
  return stack.StackStatus;
}

export async function inspectOwnedHost(
  ctx: CommandContext,
  owner: DeploymentOwner,
  stackId: string,
  original?: ArchiveDeletionPlan,
) {
  if (ctx.name !== owner.name || ctx.config.stack.name !== 'OpenclawStack-' + owner.name)
    throw new Error('Deployment name changed');
  const status = await verifyStackOwner(ctx.target, owner, stackId);
  if (!['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'UPDATE_ROLLBACK_COMPLETE'].includes(status ?? ''))
    throw new Error('Hosting stack is changing');
  const source = await inspectRecoverySource(ctx, { allowStopped: true });
  if (source.stackId !== stackId) throw new Error('Hosting stack changed during inspection');
  const current = await planArchiveDeletion(ctx.target, ctx.name, source, { allowStopped: true });
  if (!isDeepStrictEqual(current.source, source) || current.deploymentName !== owner.name)
    throw new Error('Inspected resources differ from the hosting identity');
  if (original) assertOriginalInventory(original, current);
  else if (owner.kind === 'fresh')
    throw new Error('Fresh deployment requires verified creation evidence');
  await verifyParameterTags(ctx.target, owner, current.parameters, stackId);
  return current;
}

/** A dispatched write without a response may be adopted only if the matching
 * tagged parameter exists. An empty read cannot fence a delayed write. */
export async function inspectPreStack(
  target: AwsTarget,
  owner: DeploymentOwner,
  evidence: PreStackEvidence,
): Promise<CredentialPlan> {
  assertOwner(target, owner);
  if (await lookupHostingStack(target, owner.name)) throw new Error('A hosting stack exists');
  const parameters = await archiveParameters(target, owner.name);
  assertPreStack(owner, evidence, parameters);
  await verifyParameterTags(target, owner, parameters);
  return { owner, kind: 'pre-stack', parameters, evidence };
}

export function assertPreStack(
  owner: DeploymentOwner,
  evidence: PreStackEvidence,
  parameters: ArchiveParameter[],
) {
  const { names, writes, confirmed, dispatched } = evidence;
  if (
    dispatched !== false ||
    (owner.kind === 'recovery' && names.length !== 1) ||
    !Number.isSafeInteger(writes) ||
    writes < 1 ||
    writes > names.length ||
    ![writes, writes - 1].includes(confirmed) ||
    names[0] !== getGatewayTokenParamName(owner.name) ||
    new Set(names).size !== names.length
  )
    throw new Error('Pre-stack failure is unconfirmed');
  if (
    parameters.length !== writes ||
    parameters.some((p) => !names.slice(0, writes).includes(p.name) || p.version !== 1)
  )
    throw new Error('Unconfirmed parameter writes require inspection');
}

export function assertOriginalInventory(
  original: ArchiveDeletionPlan,
  current: ArchiveDeletionPlan,
) {
  const { source, deploymentName } = current;
  const stackId = source.stackId;

  const originalHost = original.source;
  if (
    original.deploymentName !== deploymentName ||
    originalHost.stackId !== stackId ||
    originalHost.instanceId !== source.instanceId ||
    !isDeepStrictEqual(originalHost.profile, source.profile) ||
    !isDeepStrictEqual(originalHost.role, source.role) ||
    original.volumeId !== current.volumeId ||
    original.templateDigest !== current.templateDigest ||
    !isDeepStrictEqual(original.parameters, current.parameters)
  )
    throw new Error('Deployment resources differ from the approved inventory');
}
