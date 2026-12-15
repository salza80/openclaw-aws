import { inspectSourceAccess } from '../aws/recovery-source.js';
import { loadCloneRecord } from './clone-record.js';
import { loadRestoreRecord } from './restore-record.js';
import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import {
  lookupHostingStack,
  inspectOwnedHost,
  inspectPreStack,
  assertOwner,
  assertOriginalInventory,
  type CredentialPlan,
  type DeploymentOwner,
} from '../aws/deployment-ownership.js';
import { deleteOwnedStack } from '../aws/archive-deletion.js';
import {
  cleanupCredentials,
  inspectCleanup,
  orderedParameters,
} from '../aws/credential-cleanup.js';
import { partition } from '../aws/vault-security.js';
import { resolveAwsTarget, type AwsTarget } from '../aws/target.js';
import { buildCommandContext, type CommandContext } from '../cli/utils/context.js';
import { getConfigPathByName, loadConfigByName } from '../cli/utils/config.js';
import { getCurrentName, clearCurrentName, listConfigNames } from '../cli/utils/config-store.js';
import { validateProjectName } from '../cli/utils/validation.js';
import { teamId } from '../openclaw/team-contract.js';
import { assertDeploymentTarget, loadDeploymentState } from './state.js';
import { assertRecoveryPins, creationRecord, ownershipJournal } from './ownership-record.js';
import { withDeploymentLock } from './lock.js';

export interface DestroyRequest {
  name?: string;
  all?: boolean;
  orphan?: string;
  deleteConfig?: boolean;
}
function requireSame(a: unknown, b: unknown) {
  if (!isDeepStrictEqual(a, b))
    throw new Error('Ownership or reviewed resources changed. Prepare a new review.');
}
function intent(plan: CredentialPlan, target: AwsTarget) {
  return { plan, ...(target.profile ? { profile: target.profile } : {}) };
}

function canonical<T extends { source: { resources: { type: string; id: string }[] } }>(
  deletion: T,
) {
  deletion.source.resources.sort(
    (a, b) => a.type.localeCompare(b.type) || a.id.localeCompare(b.id),
  );
  return deletion;
}
async function livePlan(ctx: CommandContext) {
  const { target, name } = ctx;
  const stack = await lookupHostingStack(target, name);
  if (!stack?.StackId)
    throw new Error(
      `No stack for ${name}. Nothing deleted. Inspect the original operation before using destroy --orphan <operation-id>.`,
    );
  assertDeploymentTarget(ctx, {
    stackName: ctx.config.stack.name,
    stackId: stack.StackId,
    stackStatus: stack.StackStatus!,
  });
  const saved = loadDeploymentState(ctx);
  const recovery = saved?.restoredFrom ?? saved?.clonedFrom;
  const id = teamId(
    recovery?.operationId ?? stack.Tags?.find((t) => t.Key === 'openclaw-aws:create-id')?.Value,
  );
  const fresh = recovery ? undefined : await creationRecord(id);
  const owner: DeploymentOwner = fresh?.owner ?? {
    kind: 'recovery',
    id,
    name,
    account: target.account,
    region: target.region,
    partition: partition(target),
  };
  const deletion = await inspectOwnedHost(ctx, owner, stack.StackId, fresh?.verified);
  if (recovery) {
    const record = saved?.clonedFrom ? loadCloneRecord(id) : loadRestoreRecord(id);
    assertRecoveryPins(record, owner, deletion);
  }
  canonical(deletion);
  const auxiliary = await inspectSourceAccess(target, deletion.source);
  const plan: CredentialPlan = { kind: 'host', owner, deletion };
  const prior = await ownershipJournal('teardowns', id).read('intent');
  if (prior) requireSame(prior, intent(plan, target));
  return { plan, auxiliary };
}

function view(plan: CredentialPlan) {
  const { owner } = plan;
  const host = plan.kind === 'host' ? plan.deletion : undefined;
  return {
    name: owner.name,
    account: owner.account,
    region: owner.region,
    operationId: owner.id,
    stack: host?.source.stackId,
    instance: host?.source.instanceId,
    disk: host?.volumeId,
    role: host?.source.role.arn,
    profile: host?.source.profile.arn,
    resources: host?.source.resources.map(({ type, id }) => ({ type, id })),
    parameters: orderedParameters(plan).map((p) => p.name),
  };
}

async function pin(plan: CredentialPlan, target: AwsTarget) {
  const journal = ownershipJournal('teardowns', plan.owner.id);
  const prior = await journal.read('intent');
  const expected = intent(plan, target);
  if (prior) requireSame(prior, expected);
  else await journal.create('intent', expected);
  return journal;
}

function removeConfig(ctx: CommandContext, stackId: string) {
  const file = getConfigPathByName(ctx.name);
  if (!fs.existsSync(file)) return;
  if (
    !fs.lstatSync(file).isFile() ||
    !isDeepStrictEqual(loadConfigByName(ctx.name), ctx.config) ||
    loadDeploymentState(ctx)?.identity.stackId !== stackId
  )
    throw new Error(
      'AWS cleanup completed. Local configuration or identity changed and was retained.',
    );
  fs.unlinkSync(file);
  if (getCurrentName() === ctx.name) clearCurrentName();
}

async function prepareHost(name: string | undefined, deleteConfig: boolean) {
  name ??= getCurrentName() ?? undefined;
  if (name !== undefined && validateProjectName(name) !== true)
    throw new Error('Invalid deployment name');
  const ctx = await buildCommandContext({ name });
  if (validateProjectName(ctx.name) !== true) throw new Error('Invalid deployment name');
  const { plan, auxiliary } = await withDeploymentLock(ctx, () => livePlan(ctx));
  if (plan.kind !== 'host') throw new Error('Expected hosting deployment');
  return {
    review: { ...view(plan), auxiliary: [...auxiliary], deleteConfig, orphan: false },
    apply: () =>
      withDeploymentLock(ctx, async () => {
        requireSame(await livePlan(ctx), { plan, auxiliary });
        const journal = await pin(plan, ctx.target);
        await deleteOwnedStack(ctx.target, plan.deletion, auxiliary);
        await cleanupCredentials(ctx.target, plan, journal);
        if (deleteConfig) removeConfig(ctx, plan.deletion.source.stackId);
      }),
  };
}

async function prepareOrphan(id: string) {
  const journal = ownershipJournal('teardowns', teamId(id));
  const prior = await journal.read('intent');
  const saved = prior?.plan as CredentialPlan | undefined;
  const fresh = saved?.owner.kind === 'recovery' ? undefined : await creationRecord(id);
  const owner = fresh?.owner ?? saved!.owner;
  if (owner.id !== id) throw new Error('Operation identity changed');
  const profile = prior ? (prior.profile as string | undefined) : fresh?.profile;
  if (typeof owner.region !== 'string' || (profile !== undefined && typeof profile !== 'string'))
    throw new Error('Invalid teardown target');
  const target = await resolveAwsTarget({ region: owner.region, profile });
  assertOwner(target, owner);
  const ctx = {
    target,
    name: owner.name,
    config: { stack: { name: 'OpenclawStack-' + owner.name } },
  };
  async function inspect() {
    const current = await journal.read('intent');
    const plan = current?.plan as CredentialPlan | undefined;
    let approved: CredentialPlan;
    if (fresh) {
      requireSame(await creationRecord(id), fresh);
      if (fresh.verified) {
        if (plan?.kind === 'host') {
          assertOriginalInventory(fresh.verified, plan.deletion);
          approved = plan;
        } else
          approved = { kind: 'host', owner, deletion: canonical(structuredClone(fresh.verified)) };
      } else if (plan?.kind === 'pre-stack') {
        requireSame(plan.evidence, fresh.evidence);
        approved = plan;
      } else approved = await inspectPreStack(target, owner, fresh.evidence);
    } else {
      if (plan?.kind !== 'host' || !saved)
        throw new Error('Expected original recovery teardown record');
      requireSame(plan, saved);
      approved = plan;
    }
    requireSame(approved.owner, owner);
    if (current) requireSame(current, intent(approved, target));
    await inspectCleanup(target, approved, journal);
    return approved;
  }
  const plan = await withDeploymentLock(ctx, inspect);
  return {
    review: { ...view(plan), deleteConfig: false, orphan: true },
    apply: () =>
      withDeploymentLock(ctx, async () => {
        requireSame(await inspect(), plan);
        await pin(plan, target);
        await cleanupCredentials(target, plan, journal);
      }),
  };
}

/** Only explicit review data and private closures leave this module. */
export async function prepareDestroy(request: DestroyRequest) {
  if (request.orphan !== undefined) {
    if (request.all || request.name !== undefined || request.deleteConfig)
      throw new Error('Use --orphan alone with the original operation UUID');
    return [await prepareOrphan(request.orphan)];
  }
  if (request.all && request.name !== undefined) throw new Error('Choose --all or --name');
  const plans = [];
  for (const name of request.all ? listConfigNames() : [request.name])
    plans.push(await prepareHost(name, !!request.deleteConfig));
  return plans;
}
export async function applyDestroy(plans: Awaited<ReturnType<typeof prepareDestroy>>) {
  const complete: string[] = [];
  for (const plan of plans) {
    try {
      await plan.apply();
      complete.push(plan.review.name);
    } catch (error) {
      throw new Error(
        `Completed deployments [${complete.join(', ')}]. Stopped at ${plan.review.name} (operation ${plan.review.operationId}). Later targets untouched. ${error instanceof Error ? error.message : 'Cleanup unconfirmed'}`,
        { cause: error },
      );
    }
  }
  return complete;
}
