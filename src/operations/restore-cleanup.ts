import { inspectInstallation, pin, requireSame } from './hosting-ownership.js';
import { recoveryHost, assertRecoveryPins, ownershipJournal } from './ownership-record.js';
import { cleanupCredentials } from '../aws/credential-cleanup.js';
import {
  lookupHostingStack,
  inspectPreStack,
  verifyStackOwner,
  type CredentialPlan,
  type DeploymentOwner,
} from '../aws/deployment-ownership.js';
import { deleteOwnedStack } from '../aws/archive-deletion.js';
import type { CloneRecord } from './clone-record.js';
import type { CommandContext } from '../cli/utils/context.js';
import { resolveAwsTarget } from '../aws/target.js';
import { loadDeploymentState, assertDeploymentTarget, forgetRestoredDeployment } from './state.js';
import { loadRestoreRecord, type RestoreRecord } from './restore-record.js';
import {
  getConfigPathByName,
  getOutputsPathByName,
  loadConfigByName,
  configExistsByName,
} from '../cli/utils/config.js';
import {
  getCurrentName,
  listConfigNames,
  setCurrentName,
  clearCurrentName,
} from '../cli/utils/config-store.js';
import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { withDeploymentLock } from './lock.js';

/** Explicit cleanup also works after provisioning failed before local config existed. */
export async function cleanupRestore(operationId: string): Promise<void> {
  const record = loadRestoreRecord(operationId);
  return cleanupInactiveRecovery(record);
}

/** Clone and restore share immutable target/operation cleanup authority. */
export async function cleanupInactiveRecovery(record: RestoreRecord | CloneRecord): Promise<void> {
  const operationId = record.operationId;
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(operationId))
    throw new Error('Recovery cleanup requires a verified operation UUID');
  const target = await resolveAwsTarget(record.config.aws);
  if (target.account !== record.account || target.arn.split(':')[1] !== record.partition)
    throw new Error('Current AWS profile differs from the pinned recovery account/partition');
  const ctx: CommandContext = {
    name: record.name,
    config: record.config,
    target,
    configPath: getConfigPathByName(record.name),
    awsEnv: {},
  };
  await withDeploymentLock(ctx, async () => {
    assertDeploymentTarget(ctx);
    const owner: DeploymentOwner = {
      kind: 'recovery',
      id: operationId,
      name: record.name,
      account: target.account,
      region: target.region,
      partition: target.arn.split(':')[1],
    };
    const seed = ownershipJournal('recovery-seeds', operationId);
    const journal = ownershipJournal('teardowns', operationId);
    const saved = (await journal.read('intent'))?.plan as CredentialPlan | undefined;
    const stack = await lookupHostingStack(target, record.name);
    const host = await recoveryHost(owner, record.target);
    let plan: CredentialPlan;
    if (host) {
      if (typeof host.stackId !== 'string' || typeof host.instanceId !== 'string')
        throw new Error('Invalid recovery host receipt');
      const pinned = { ...record, target: { stackId: host.stackId, instanceId: host.instanceId } };
      if (stack && stack.StackId !== host.stackId)
        throw new Error('Existing stack is not owned by this recovery');
      if (stack && stack.StackStatus !== 'DELETE_IN_PROGRESS') {
        const review = await inspectInstallation(ctx, pinned);
        plan = review.plan;
        await pin(plan, target);
        await deleteOwnedStack(target, review.plan.deletion, review.auxiliary);
      } else {
        if (saved?.kind !== 'host')
          throw new Error(
            'Original teardown evidence required for an absent or deleting recovery stack',
          );
        requireSame(saved.owner, owner);
        assertRecoveryPins(pinned, owner, saved.deletion);
        plan = saved;
        if (stack) {
          if ((await verifyStackOwner(target, owner, host.stackId)) !== 'DELETE_IN_PROGRESS')
            throw new Error('Recovery deletion status changed');
          await deleteOwnedStack(target, saved.deletion, []);
        }
      }
    } else {
      if (stack || (await seed.read('deploy')))
        throw new Error(
          'Recovery stack creation was dispatched. Inspect the original target before cleanup.',
        );
      const { kind, ...identity } = owner;
      if (kind !== 'recovery') throw new Error('Unexpected seed ownership');
      requireSame(await seed.read('intent'), identity);
      const name = `/openclaw/${owner.name}/gateway-token`;
      const reserved = await seed.read('reserved');
      if (reserved) requireSame(reserved, { name });
      const evidence = { names: [name], writes: 1, confirmed: reserved ? 1 : 0, dispatched: false };
      if (saved) {
        if (saved.kind !== 'pre-stack') throw new Error('Unexpected teardown phase');
        requireSame(saved.owner, owner);
        requireSame(saved.evidence, evidence);
        plan = saved;
      } else plan = await inspectPreStack(target, owner, evidence);
    }
    await pin(plan, target);
    await cleanupCredentials(target, plan, journal);
    if (plan.kind !== 'host') return;
    const stackId = plan.deletion.source.stackId;
    const state = loadDeploymentState(ctx);
    if (
      state &&
      (state.identity.stackId !== stackId ||
        (state.restoredFrom?.operationId ?? state.clonedFrom?.operationId) !== operationId)
    )
      throw new Error('Local recovery identity changed. Local files retained.');
    const outputsFile = getOutputsPathByName(record.name);
    if (fs.existsSync(outputsFile)) {
      const info = fs.lstatSync(outputsFile);
      if (
        !info.isFile() ||
        info.isSymbolicLink() ||
        !stackId ||
        JSON.parse(fs.readFileSync(outputsFile, 'utf8'))[record.config.stack.name]?.DeploymentId !==
          stackId
      )
        throw new Error('AWS cleanup completed, but local outputs differ and were retained');
      fs.unlinkSync(outputsFile);
    }
    if (configExistsByName(record.name)) {
      if (
        !state ||
        !fs.lstatSync(ctx.configPath).isFile() ||
        !isDeepStrictEqual(loadConfigByName(record.name), record.config)
      )
        throw new Error('AWS cleanup completed, but local configuration changed and was retained');
      fs.unlinkSync(ctx.configPath);
    }
    forgetRestoredDeployment(ctx, operationId);
    if (getCurrentName() === record.name) {
      const next = listConfigNames()[0];
      if (next) setCurrentName(next);
      else clearCurrentName();
    }
  });
}
