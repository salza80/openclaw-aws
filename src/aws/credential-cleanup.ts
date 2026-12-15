import { isDeepStrictEqual } from 'node:util';
import { DeleteParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { awsClientConfig, type AwsTarget } from './target.js';
import { getGatewayTokenParamName } from '../cli/utils/api-keys.js';
import {
  archiveParameters,
  auditArchivedCompute,
  type ArchiveParameter,
} from './archive-deletion.js';
import {
  assertOwner,
  assertPreStack,
  lookupHostingStack,
  verifyParameterTags,
  type CredentialPlan,
} from './deployment-ownership.js';

export interface CleanupJournal {
  read(key: string): Promise<unknown>;
  /** Must be durable and exclusive. Two callers cannot both win an intent. */
  create(key: string, value: object): Promise<void>;
}

export function orderedParameters(plan: CredentialPlan) {
  if (plan.kind !== 'host' && plan.kind !== 'pre-stack')
    throw new Error('Invalid credential cleanup phase');
  if (plan.kind === 'pre-stack') assertPreStack(plan.owner, plan.evidence, plan.parameters);
  const gateway = getGatewayTokenParamName(plan.owner.name);
  const all = plan.kind === 'host' ? plan.deletion.parameters : plan.parameters;
  if (!all.some((p) => p.name === gateway) || new Set(all.map((p) => p.name)).size !== all.length)
    throw new Error('Missing or ambiguous Gateway reservation');
  return [...all.filter((p) => p.name !== gateway), ...all.filter((p) => p.name === gateway)];
}

async function remaining(target: AwsTarget, plan: CredentialPlan) {
  const { owner } = plan;
  const host = plan.kind === 'host' ? plan.deletion : undefined;
  assertOwner(target, owner, host?.source.stackId);
  if (host) {
    if (host.deploymentName !== owner.name || !host.source.stackId)
      throw new Error('Invalid teardown identity');
    await auditArchivedCompute(target, host);
  } else if (owner.kind !== 'fresh') throw new Error('Expected fresh creation evidence');
  if (await lookupHostingStack(target, owner.name)) throw new Error('Deployment name is in use');
  const current = await archiveParameters(target, owner.name);
  await verifyParameterTags(target, owner, current, host?.source.stackId);
  return current;
}

function matches(actual: ArchiveParameter[], expected: ArchiveParameter[]) {
  return (
    actual.length === expected.length &&
    actual.every((p) => expected.some((item) => isDeepStrictEqual(p, item)))
  );
}

/** Intent without completion is never replayed. A verified absent parameter
 * can settle a lost response only after the remaining namespace matches. */
export async function inspectCleanup(
  target: AwsTarget,
  plan: CredentialPlan,
  journal: CleanupJournal,
) {
  const ordered = orderedParameters(plan);
  let index = 0;
  let started = false;
  for (const [i, p] of ordered.entries()) {
    const intent = await journal.read('delete-' + i);
    const done = await journal.read('deleted-' + i);
    if (intent === undefined && done === undefined) continue;
    if (
      i !== index ||
      !isDeepStrictEqual(intent, p) ||
      (done !== undefined && !isDeepStrictEqual(done, p))
    )
      throw new Error('Credential cleanup history is inconsistent');
    if (done === undefined) started = true;
    else index++;
  }
  const current = await remaining(target, plan);
  if (!matches(current, ordered.slice(index + Number(started))))
    throw new Error(
      'Credential inventory changed or a deletion is uncertain. Inspect before continuing.',
    );
  return { index, started, ordered };
}

export async function cleanupCredentials(
  target: AwsTarget,
  plan: CredentialPlan,
  journal: CleanupJournal,
) {
  const client = new SSMClient({ ...awsClientConfig(target), maxAttempts: 1 });
  try {
    for (;;) {
      const { index, started, ordered } = await inspectCleanup(target, plan, journal);
      const item = ordered[index];
      if (!item) return;
      if (!started) {
        await journal.create('delete-' + index, item);
        if (!matches(await remaining(target, plan), ordered.slice(index)))
          throw new Error('Credential inventory changed before deletion');
        await client.send(new DeleteParameterCommand({ Name: item.name }), {
          abortSignal: AbortSignal.timeout(30000),
        });
        if (!matches(await remaining(target, plan), ordered.slice(index + 1)))
          throw new Error('Credential deletion is unconfirmed');
      }
      await journal.create('deleted-' + index, item);
    }
  } finally {
    client.destroy();
  }
}
