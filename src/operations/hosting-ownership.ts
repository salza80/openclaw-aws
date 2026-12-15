import { isDeepStrictEqual } from 'node:util';
import { inspectSourceAccess } from '../aws/recovery-source.js';
import { loadCloneRecord, type CloneRecord } from './clone-record.js';
import { loadRestoreRecord, type RestoreRecord } from './restore-record.js';
import {
  lookupHostingStack,
  inspectOwnedHost,
  type CredentialPlan,
  type DeploymentOwner,
} from '../aws/deployment-ownership.js';
import type { AwsTarget } from '../aws/target.js';
import { partition } from '../aws/vault-security.js';
import type { CommandContext } from '../cli/utils/context.js';
import { teamId } from '../openclaw/team-contract.js';
import { assertDeploymentTarget, loadDeploymentState } from './state.js';
import {
  recoveryHost,
  assertRecoveryPins,
  creationRecord,
  ownershipJournal,
} from './ownership-record.js';
export function requireSame(a: unknown, b: unknown) {
  if (!isDeepStrictEqual(a, b))
    throw new Error('Ownership or reviewed resources changed. Prepare a new review.');
}
export function intent(plan: CredentialPlan, target: AwsTarget) {
  return { plan, ...(target.profile ? { profile: target.profile } : {}) };
}

export function canonical<T extends { source: { resources: { type: string; id: string }[] } }>(
  deletion: T,
) {
  deletion.source.resources.sort(
    (a, b) => a.type.localeCompare(b.type) || a.id.localeCompare(b.id),
  );
  return deletion;
}
export async function inspectInstallation(
  ctx: CommandContext,
  direct?: RestoreRecord | CloneRecord,
) {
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
  const recovery = direct ?? saved?.restoredFrom ?? saved?.clonedFrom;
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
    const record = direct ?? (saved?.clonedFrom ? loadCloneRecord(id) : loadRestoreRecord(id));
    await recoveryHost(owner, record.target);
    assertRecoveryPins(record, owner, deletion);
  }
  canonical(deletion);
  const auxiliary = await inspectSourceAccess(target, deletion.source);
  const plan: CredentialPlan = { kind: 'host', owner, deletion };
  const prior = await ownershipJournal('teardowns', id).read('intent');
  if (prior) requireSame(prior, intent(plan, target));
  return { plan, auxiliary };
}

export async function pin(plan: CredentialPlan, target: AwsTarget) {
  const journal = ownershipJournal('teardowns', plan.owner.id);
  const prior = await journal.read('intent');
  const expected = intent(plan, target);
  if (prior) requireSame(prior, expected);
  else await journal.create('intent', expected);
  return journal;
}
