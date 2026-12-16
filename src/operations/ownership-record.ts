import { getApiKeyParamName, getGatewayTokenParamName } from '../cli/utils/api-keys.js';
import path from 'node:path';
import { open } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { getConfigRoot } from '../cli/utils/config.js';
import { validateProjectName } from '../cli/utils/validation.js';
import { assertDirectoryChain } from '../openclaw/restore-layout.js';
import { privateModelJson, createPrivateControlRecord } from '../openclaw/model-journal.js';
import { teamId } from '../openclaw/team-contract.js';
import { modelText } from '../openclaw/model-contract.js';
import type { ArchiveDeletionPlan } from '../aws/archive-deletion.js';
import type { DeploymentOwner, PreStackEvidence } from '../aws/deployment-ownership.js';
import { validAwsRegion } from '../aws/regions.js';

export function ownershipJournal(group: 'creations' | 'teardowns' | 'recovery-seeds', id: string) {
  const root = getConfigRoot();
  const dir = path.join(root, group, teamId(id));
  function file(key: string) {
    if (!/^[a-z0-9-]+$/.test(key)) throw new Error('Invalid operation record key');
    return path.join(dir, key + '.json');
  }
  return {
    async read(key: string) {
      try {
        await assertDirectoryChain(dir, root, false);
        return await privateModelJson(file(key));
      } catch (e) {
        if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return undefined;
        throw e;
      }
    },
    async create(key: string, value: object) {
      await assertDirectoryChain(dir, root, true);
      await createPrivateControlRecord(file(key), value);
      if (key === 'intent' || key === 'archive') {
        for (const parent of [path.dirname(dir), root]) {
          const handle = await open(parent, 'r');
          try {
            await handle.sync();
          } finally {
            await handle.close();
          }
        }
      }
    },
  };
}

export async function creationRecord(id: string) {
  const journal = ownershipJournal('creations', id);
  const row = await journal.read('intent');
  if (
    !row ||
    row.id !== id ||
    typeof row.name !== 'string' ||
    validateProjectName(row.name) !== true ||
    row.stackName !== 'OpenclawStack-' + row.name ||
    !Array.isArray(row.names) ||
    row.names.length < 1 ||
    row.names.length > 17 ||
    typeof row.region !== 'string' ||
    !validAwsRegion(row.region)
  )
    throw new Error('Original creation record is missing or invalid');
  const owner: DeploymentOwner = {
    kind: 'fresh',
    name: row.name,
    id,
    account: modelText(row.account),
    partition: modelText(row.partition),
    region: row.region,
  };
  const names = row.names.map((v) => modelText(v));
  const profile = row.profile === undefined ? undefined : modelText(row.profile, 128);
  const verified = (await journal.read('verified')) as unknown as ArchiveDeletionPlan | undefined;
  const stack = await journal.read('stack');
  const deploy = await journal.read('deploy');
  let writes = 0,
    confirmed = 0;
  for (const [index, name] of names.entries()) {
    const write = await journal.read('write-' + index);
    const done = await journal.read('created-' + index);
    if (!write && !done) continue;
    if (
      index !== confirmed ||
      !isDeepStrictEqual(write, { name }) ||
      (done && !isDeepStrictEqual(done, { name, version: 1 }))
    )
      throw new Error('Creation write history is inconsistent');
    writes++;
    if (done) confirmed++;
  }
  if (verified) {
    if (
      !deploy ||
      deploy.stackName !== row.stackName ||
      !stack ||
      stack.stackId !== verified.source.stackId ||
      verified.source.stackName !== row.stackName ||
      verified.deploymentName !== owner.name ||
      confirmed !== names.length ||
      !isDeepStrictEqual([...names].sort(), verified.parameters.map((p) => p.name).sort())
    )
      throw new Error('Verified installation differs from its original creation');
  } else if (stack || deploy)
    throw new Error(
      'Stack creation was dispatched but ownership is uncertain. Inspect the original AWS resources.',
    );
  const evidence: PreStackEvidence = { names, writes, confirmed, dispatched: !!deploy };
  return { owner, profile, verified, evidence };
}

export async function recoveryHost(
  owner: DeploymentOwner,
  target?: { stackId: string; instanceId: string },
) {
  const seed = ownershipJournal('recovery-seeds', owner.id);
  const intent = await seed.read('intent');
  const host = await seed.read('host');
  const deploy = await seed.read('deploy');
  const { kind, ...identity } = owner;
  if (
    kind !== 'recovery' ||
    ((intent || host || deploy) && !isDeepStrictEqual(intent, identity)) ||
    (deploy && !isDeepStrictEqual(deploy, { stackName: 'OpenclawStack-' + owner.name })) ||
    (host && (!deploy || (target && !isDeepStrictEqual(host, target))))
  )
    throw new Error('Recovery provisioning evidence conflicts with target identity');
  return target ?? host;
}

export function assertRecoveryPins(
  record: import('./restore-record.js').RestoreRecord | import('./clone-record.js').CloneRecord,
  owner: DeploymentOwner,
  deletion: ArchiveDeletionPlan,
) {
  const { source } = deletion;
  const gateway = getGatewayTokenParamName(owner.name);
  const providers = deletion.parameters.map((p) => p.name).filter((name) => name !== gateway);
  if (!record.delivery && providers.length)
    throw new Error('Recovery credential inventory precedes delivery');
  if ('credentials' in record) {
    const selected = new Set(
      record.credentials.providers.map((provider) => getApiKeyParamName(owner.name, provider)),
    );
    if (providers.some((name) => !selected.has(name)))
      throw new Error('Clone credential inventory differs from the original selection');
  }
  if (
    record.result &&
    !isDeepStrictEqual(
      [gateway, ...record.result.providerParameters].sort(),
      deletion.parameters.map((p) => p.name).sort(),
    )
  )
    throw new Error('Recovery credential inventory changed');
  if (
    record.operationId !== owner.id ||
    record.name !== owner.name ||
    record.account !== owner.account ||
    record.partition !== owner.partition ||
    record.config.aws.region !== owner.region ||
    record.config.stack.name !== source.stackName ||
    record.target?.stackId !== source.stackId ||
    record.target.instanceId !== source.instanceId ||
    (record.delivery && record.delivery.job.target.roleId !== source.role.id)
  )
    throw new Error('Original recovery target identity differs from the hosting deployment');
}
