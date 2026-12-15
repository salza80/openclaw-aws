import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { SSMClient } from '@aws-sdk/client-ssm';
import { createWorkspace } from '../helpers/workspace.js';
import { backupSource, backupId } from '../helpers/fixtures/backup.js';
import { makeCommandContext, testTarget } from '../helpers/fixtures/command-context.js';
import { cleanupRestore, cleanupInactiveRecovery } from '../../src/operations/restore-cleanup.js';
import { ownershipJournal } from '../../src/operations/ownership-record.js';
import type { CloneRecord } from '../../src/operations/clone-record.js';

const mocks = vi.hoisted(() => ({
  load: vi.fn(),
  stack: vi.fn(),
  audit: vi.fn(),
  forget: vi.fn(),
}));
let workspace: ReturnType<typeof createWorkspace>;
const target = { ...testTarget, region: 'eu-central-1' };
const config = { ...makeCommandContext().config, aws: { region: target.region } };
const { stackId, instanceId } = backupSource;
const identity = {
  name: 'alpha',
  id: backupId,
  partition: 'aws',
  account: target.account,
  region: target.region,
};
const names = [
  '/openclaw/alpha/gateway-token',
  '/openclaw/alpha/providers/openrouter-api-key/api-key',
  '/openclaw/alpha/providers/anthropic-api-key/api-key',
];
const record = {
  operationId: backupId,
  name: 'alpha',
  account: target.account,
  partition: 'aws',
  config,
  target: { stackId, instanceId },
  delivery: { job: { target: { roleId: backupSource.role.id } } },
  result: { providerParameters: names.slice(1) },
};
const row = (name: string) => ({
  name,
  arn: 'arn:aws:ssm:eu-central-1:123456789012:parameter' + name,
  version: 1,
  modifiedAt: new Date(1000).toISOString(),
});
let current = names.map(row);
let live = true;
const deleted: string[] = [];
let foreign = false;
vi.mock('../../src/cli/utils/config.js', () => ({
  getConfigRoot: () => workspace.cwd,
  getConfigPathByName: () => workspace.cwd + '/config.json',
  getOutputsPathByName: () => workspace.cwd + '/output.json',
  configExistsByName: () => false,
}));
vi.mock('../../src/cli/utils/config-store.js', () => ({ getCurrentName: () => null }));
vi.mock('../../src/aws/target.js', async (original) => ({
  ...(await original<object>()),
  resolveAwsTarget: async () => target,
}));
vi.mock('../../src/operations/state.js', () => ({
  loadDeploymentState: () => undefined,
  assertDeploymentTarget: vi.fn(),
  forgetRestoredDeployment: mocks.forget,
}));
vi.mock('../../src/operations/restore-record.js', () => ({ loadRestoreRecord: mocks.load }));
vi.mock('../../src/aws/recovery-source.js', async (original) => ({
  ...(await original<object>()),
  inspectRecoverySource: async () => structuredClone(backupSource),
  inspectSourceAccess: async () => [],
}));
vi.mock('../../src/aws/archive-deletion.js', async (original) => ({
  ...(await original<object>()),
  deleteOwnedStack: mocks.stack,
  auditArchivedCompute: mocks.audit,
  planArchiveDeletion: async () => ({
    deploymentName: 'alpha',
    source: structuredClone(backupSource),
    parameters: structuredClone(current),
    volumeId: 'vol-001',
    templateDigest: 'a'.repeat(64),
  }),
}));
beforeEach(() => {
  vi.resetAllMocks();
  workspace = createWorkspace();
  deleted.length = 0;
  live = true;
  foreign = false;
  current = names.map(row);
  mocks.load.mockReturnValue(record);
  mocks.stack.mockImplementation(async () => {
    live = false;
  });
  vi.spyOn(CloudFormationClient.prototype, 'send').mockImplementation(async () => {
    if (!live)
      throw Object.assign(Error('Stack with id OpenclawStack-alpha does not exist'), {
        name: 'ValidationError',
      });
    return {
      Stacks: [
        {
          StackName: config.stack.name,
          StackId: stackId,
          StackStatus: 'CREATE_COMPLETE',
          Tags: [{ Key: 'openclaw-aws:restore-id', Value: backupId }],
        },
      ],
    } as never;
  });
  vi.spyOn(SSMClient.prototype, 'send').mockImplementation(async (cmd) => {
    const input = cmd.input as { ResourceId: string; Name: string };
    if (cmd.constructor.name === 'DescribeParametersCommand')
      return {
        Parameters: current.map((p) => ({
          Name: p.name,
          Version: p.version,
          ARN: p.arn,
          Type: 'SecureString',
          LastModifiedDate: new Date(p.modifiedAt),
        })),
      } as never;
    if (cmd.constructor.name === 'ListTagsForResourceCommand')
      return {
        TagList: [
          {
            Key: 'openclaw-aws:restore-id',
            Value: foreign && input.ResourceId === names[2] ? 'foreign' : backupId,
          },
          ...(input.ResourceId !== names[0]
            ? [{ Key: 'openclaw-aws:deployment-id', Value: stackId }]
            : []),
        ],
      } as never;
    if (cmd.constructor.name !== 'DeleteParameterCommand') throw Error('unexpected value read');
    deleted.push(input.Name);
    current = current.filter((p) => p.name !== input.Name);
    return {} as never;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  workspace.cleanup();
});
it.each(['restore', 'clone'])(
  'removes %s only after verifying the complete owned inventory',
  async (kind) => {
    if (kind === 'clone')
      await cleanupInactiveRecovery({
        ...record,
        kind: 'clone',
        credentials: { providers: ['openrouter-api-key', 'anthropic-api-key'] },
      } as unknown as CloneRecord);
    else await cleanupRestore(backupId);
    expect(mocks.stack).toHaveBeenCalledWith(
      target,
      expect.objectContaining({ source: backupSource }),
      [],
    );
    expect(mocks.audit).toHaveBeenCalled();
    expect(deleted).toEqual([names[1], names[2], names[0]]);
    expect(mocks.forget).toHaveBeenCalledOnce();
  },
);
it('refuses a foreign key before deleting a recovery stack', async () => {
  foreign = true;
  await expect(cleanupRestore(backupId)).rejects.toThrow(/ownership/);
  expect(mocks.stack).not.toHaveBeenCalled();
  expect(deleted).toEqual([]);
});
it('refuses same-name replacements', async () => {
  mocks.load.mockReturnValue({ ...record, target: { stackId: stackId + '-other', instanceId } });
  await expect(cleanupRestore(backupId)).rejects.toThrow(/not owned/);
  expect(mocks.stack).not.toHaveBeenCalled();
});
it('resumes a deleted stack only with original pinned evidence and disk confirmation', async () => {
  live = false;
  await expect(cleanupRestore(backupId)).rejects.toThrow(/teardown evidence/);
  live = true;
  mocks.audit.mockRejectedValueOnce(Error('disk remains'));
  await expect(cleanupRestore(backupId)).rejects.toThrow(/disk remains/);
  expect(deleted).toEqual([]);
  await cleanupRestore(backupId);
  expect(mocks.stack).toHaveBeenCalledOnce();
  expect(deleted).toHaveLength(3);
});
it('retains credentials if deletion fails', async () => {
  mocks.stack.mockRejectedValue(Error('DELETE_FAILED'));
  await expect(cleanupRestore(backupId)).rejects.toThrow(/DELETE_FAILED/);
  expect(deleted).toEqual([]);
});
it.each([false, true])(
  'requires evidence of no dispatch before removing a failed seed (dispatched %s)',
  async (dispatched) => {
    live = false;
    current = [row(names[0])];
    mocks.load.mockReturnValue({ ...record, target: undefined, result: undefined });
    const seed = ownershipJournal('recovery-seeds', backupId);
    await seed.create('intent', identity);
    if (dispatched) {
      await seed.create('deploy', { stackName: config.stack.name });
      await expect(cleanupRestore(backupId)).rejects.toThrow(/dispatched/);
      expect(deleted).toEqual([]);
    } else {
      await cleanupRestore(backupId);
      expect(deleted).toEqual([names[0]]);
    }
    expect(mocks.stack).not.toHaveBeenCalled();
  },
);
it('refuses overwritten recovery credentials even with matching tags', async () => {
  current[1].version = 2;
  await expect(cleanupRestore(backupId)).rejects.toThrow(/version changed/);
  expect(mocks.stack).not.toHaveBeenCalled();
  expect(deleted).toEqual([]);
});
it('refuses conflicting provisioning evidence before teardown', async () => {
  const seed = ownershipJournal('recovery-seeds', backupId);
  await seed.create('intent', identity);
  await seed.create('deploy', { stackName: config.stack.name });
  await seed.create('host', { stackId, instanceId: 'i-other' });
  await expect(cleanupRestore(backupId)).rejects.toThrow(/conflicts/);
  expect(mocks.stack).not.toHaveBeenCalled();
  expect(deleted).toEqual([]);
});

it.each([[], ['openrouter-api-key']])(
  'rejects unselected keys for an interrupted clone %j',
  async (...providers) => {
    await expect(
      cleanupInactiveRecovery({
        ...record,
        kind: 'clone',
        credentials: { providers },
        result: undefined,
      } as unknown as CloneRecord),
    ).rejects.toThrow(/original selection/);
    expect(mocks.stack).not.toHaveBeenCalled();
    expect(deleted).toEqual([]);
  },
);
it('accepts a partially imported subset of selected clone keys', async () => {
  current = current.slice(0, 2);
  await cleanupInactiveRecovery({
    ...record,
    kind: 'clone',
    credentials: { providers: ['openrouter-api-key', 'anthropic-api-key'] },
    result: undefined,
  } as unknown as CloneRecord);
  expect(deleted).toEqual([names[1], names[0]]);
});
it('rejects imported keys before recovery delivery', async () => {
  mocks.load.mockReturnValue({ ...record, result: undefined, delivery: undefined });
  await expect(cleanupRestore(backupId)).rejects.toThrow(/precedes delivery/);
  expect(mocks.stack).not.toHaveBeenCalled();
  expect(deleted).toEqual([]);
});
