import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { open } from 'node:fs/promises';
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { ListTagsForResourceCommand, SSMClient } from '@aws-sdk/client-ssm';
import { awsClientConfig } from '../aws/target.js';
import { archiveParameters, planArchiveDeletion } from '../aws/archive-deletion.js';
import { inspectCreatedSource } from '../aws/recovery-source.js';
import { partition } from '../aws/vault-security.js';
import { creationTags } from '../aws/creation-tags.js';
import { getConfigRoot } from '../cli/utils/config.js';
import type { CommandContext } from '../cli/utils/context.js';
import { assertDirectoryChain } from '../openclaw/restore-layout.js';
import { createPrivateControlRecord } from '../openclaw/model-journal.js';

export async function beginCreation(
  ctx: CommandContext,
  names: string[],
  id: string = randomUUID(),
) {
  if (ctx.config.stack.name !== `OpenclawStack-${ctx.name}`)
    throw new Error('Deployment name and stack name do not match');
  const tags = creationTags(ctx.name, id);
  const root = getConfigRoot();
  const directory = path.join(root, 'creations', id);
  await assertDirectoryChain(directory, root, true);
  const record = (key: string, value: object) =>
    createPrivateControlRecord(path.join(directory, key + '.json'), value);
  const intent = {
    id,
    name: ctx.name,
    stackName: ctx.config.stack.name,
    account: ctx.target.account,
    region: ctx.target.region,
    partition: partition(ctx.target),
    profile: ctx.target.profile,
    names,
  };
  await record('intent', intent);
  for (const parent of [path.dirname(directory), root]) {
    const handle = await open(parent, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
  if ((await archiveParameters(ctx.target, ctx.name)).length)
    throw new Error('Target deployment SSM parameters already exist');
  return {
    id,
    tags,
    record,
    async confirm() {
      let stackId: string;
      const client = new CloudFormationClient(awsClientConfig(ctx.target));
      try {
        const result = await client.send(
          new DescribeStacksCommand({ StackName: intent.stackName }),
          {
            abortSignal: AbortSignal.timeout(30000),
          },
        );
        const stack = result.Stacks?.[0];
        if (
          !stack?.StackId?.startsWith(
            `arn:${intent.partition}:cloudformation:${intent.region}:${intent.account}:stack/${intent.stackName}/`,
          ) ||
          stack.StackStatus !== 'CREATE_COMPLETE' ||
          Object.entries(tags).some(
            ([Key, Value]) => !stack.Tags?.some((t) => t.Key === Key && t.Value === Value),
          )
        )
          throw new Error('Fresh stack ownership is unconfirmed');
        stackId = stack.StackId;
      } finally {
        client.destroy();
      }
      await record('stack', { stackId });
      const source = await inspectCreatedSource(ctx, stackId);
      const plan = await planArchiveDeletion(ctx.target, ctx.name, source);
      if (
        plan.parameters.length !== names.length ||
        plan.parameters.some((p) => !names.includes(p.name) || p.version !== 1)
      )
        throw new Error('Fresh credential inventory changed');
      const ssm = new SSMClient(awsClientConfig(ctx.target));
      try {
        for (const name of names) {
          const result = await ssm.send(
            new ListTagsForResourceCommand({ ResourceType: 'Parameter', ResourceId: name }),
            { abortSignal: AbortSignal.timeout(30000) },
          );
          if (
            Object.entries(tags).some(
              ([Key, Value]) => !result.TagList?.some((t) => t.Key === Key && t.Value === Value),
            )
          )
            throw new Error('Fresh parameter ownership is unconfirmed');
        }
      } finally {
        ssm.destroy();
      }
      await record('verified', plan);
      return source;
    },
  };
}
