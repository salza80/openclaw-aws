import { ownershipJournal } from './ownership-record.js';
import { randomUUID } from 'node:crypto';
import {
  lookupHostingStack,
  verifyParameterTags,
  verifyStackOwner,
} from '../aws/deployment-ownership.js';
import { archiveParameters, planArchiveDeletion } from '../aws/archive-deletion.js';
import { inspectCreatedSource } from '../aws/recovery-source.js';
import { partition } from '../aws/vault-security.js';
import { creationTags } from '../aws/creation-tags.js';
import type { CommandContext } from '../cli/utils/context.js';

export async function beginCreation(
  ctx: CommandContext,
  names: string[],
  id: string = randomUUID(),
) {
  if (ctx.config.stack.name !== `OpenclawStack-${ctx.name}`)
    throw new Error('Deployment name and stack name do not match');
  const tags = creationTags(ctx.name, id);
  const record = ownershipJournal('creations', id).create;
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
  if ((await archiveParameters(ctx.target, ctx.name)).length)
    throw new Error('Target deployment SSM parameters already exist');
  return {
    id,
    tags,
    record,
    async confirm() {
      const owner = { ...intent, kind: 'fresh' as const };
      const stackId = (await lookupHostingStack(ctx.target, ctx.name))?.StackId;
      if (!stackId || (await verifyStackOwner(ctx.target, owner, stackId)) !== 'CREATE_COMPLETE')
        throw new Error('Fresh stack ownership is unconfirmed');
      await record('stack', { stackId });
      const source = await inspectCreatedSource(ctx, stackId);
      const plan = await planArchiveDeletion(ctx.target, ctx.name, source);
      if (
        plan.parameters.length !== names.length ||
        plan.parameters.some((p) => !names.includes(p.name) || p.version !== 1)
      )
        throw new Error('Fresh credential inventory changed');
      await verifyParameterTags(ctx.target, owner, plan.parameters, stackId);
      await record('verified', plan);
      return source;
    },
  };
}
