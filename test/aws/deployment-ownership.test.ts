import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { SSMClient } from '@aws-sdk/client-ssm';
import { backupId, backupSource } from '../helpers/fixtures/backup.js';
import { makeCommandContext, testTarget } from '../helpers/fixtures/command-context.js';
import { creationTags } from '../../src/aws/creation-tags.js';
import {
  inspectPreStack,
  inspectOwnedHost,
  verifyParameterTags,
  lookupHostingStack,
  type DeploymentOwner,
} from '../../src/aws/deployment-ownership.js';
import { archiveParameters } from '../../src/aws/archive-deletion.js';
import { cleanupCredentials } from '../../src/aws/credential-cleanup.js';

const mocks = vi.hoisted(() => ({ plan: vi.fn(), source: vi.fn(), audit: vi.fn() }));
vi.mock('../../src/aws/recovery-source.js', async (original) => ({
  ...(await original<object>()),
  inspectRecoverySource: mocks.source,
}));
vi.mock('../../src/aws/archive-deletion.js', async (original) => ({
  ...(await original<object>()),
  planArchiveDeletion: mocks.plan,
  auditArchivedCompute: mocks.audit,
}));
const target = { ...testTarget, region: 'eu-central-1' };
const owner: DeploymentOwner = {
  kind: 'fresh',
  id: backupId,
  name: 'alpha',
  region: target.region,
  account: target.account,
  partition: 'aws',
};
const names = [
  'gateway-token',
  'providers/anthropic-api-key/api-key',
  'providers/openrouter-api-key/api-key',
].map((n) => '/openclaw/alpha/' + n);
const evidence = { names, writes: 3, confirmed: 3, dispatched: false };
const tags = Object.entries(creationTags('alpha', backupId)).map(([Key, Value]) => ({
  Key,
  Value,
}));
const absent = Object.assign(new Error('Stack with id OpenclawStack-alpha does not exist'), {
  name: 'ValidationError',
});
const stack = {
  StackId: backupSource.stackId,
  StackName: backupSource.stackName,
  StackStatus: 'CREATE_COMPLETE',
  Tags: tags,
};
const records = new Map<string, object>();
const journal = {
  read: async (k: string) => records.get(k),
  create: async (k: string, v: object) => {
    if (records.has(k)) throw Error('duplicate');
    records.set(k, v);
  },
};
const row = (Name: string) => ({
  Name,
  ARN: 'arn:aws:ssm:eu-central-1:123456789012:parameter' + Name,
  Version: 1,
  Type: 'SecureString',
  LastModifiedDate: new Date(1000),
});
let rows = names.map(row);
const deletes: string[] = [];
let loseReply = false;
let deny = false;
const cf = vi.fn();
const ssm = vi.fn();
beforeEach(() => {
  vi.resetAllMocks();
  records.clear();
  rows = names.map(row);
  deletes.length = 0;
  loseReply = deny = false;
  cf.mockRejectedValue(absent);
  vi.spyOn(CloudFormationClient.prototype, 'send').mockImplementation(cf);
  ssm.mockImplementation(async (command) => {
    switch (command.constructor.name) {
      case 'DescribeParametersCommand':
        return command.input.NextToken
          ? { Parameters: rows.slice(1) }
          : { Parameters: rows.slice(0, 1), NextToken: 'next' };
      case 'ListTagsForResourceCommand':
        return { TagList: tags };
      case 'DeleteParameterCommand':
        deletes.push(command.input.Name);
        if (deny) throw Error('denied');
        rows = rows.filter((p) => p.Name !== command.input.Name);
        if (loseReply) throw Error('lost');
        return {};
      default:
        throw Error('Unexpected SSM action');
    }
  });
  vi.spyOn(SSMClient.prototype, 'send').mockImplementation(ssm);
});
afterEach(() => vi.restoreAllMocks());
const prepare = () => inspectPreStack(target, owner, evidence);
it('adopts a matching lost creation reply, excludes never-started keys and stops on ambiguous absence', async () => {
  rows.pop();
  await expect(
    inspectPreStack(target, owner, { ...evidence, writes: 2, confirmed: 1 }),
  ).resolves.toMatchObject({ kind: 'pre-stack' });
  await expect(inspectPreStack(target, owner, { ...evidence, confirmed: 2 })).rejects.toThrow(
    /Unconfirmed/,
  );
  await expect(inspectPreStack(target, owner, { ...evidence, dispatched: true })).rejects.toThrow(
    /Pre-stack/,
  );
});
it('requires a positive absence response and complete, finite inventory', async () => {
  cf.mockRejectedValueOnce(Error('denied')).mockResolvedValueOnce({});
  await expect(prepare()).rejects.toThrow('denied');
  await expect(prepare()).rejects.toThrow(/Incomplete/);
  await expect(lookupHostingStack(target, 'alpha')).resolves.toBeUndefined();
  ssm.mockResolvedValue({ Parameters: [], NextToken: 'repeated' });
  await expect(prepare()).rejects.toThrow(/repeated/);
});
it.each([
  'version',
  'date',
  'extra',
  'missing',
  'gateway',
  'foreign',
  'duplicate',
  'replacement',
  'tags',
  'account',
])('rejects %s drift without deletion', async (change) => {
  const plan = await prepare();
  if (change === 'version') rows[2].Version++;
  if (change === 'date') rows[1].LastModifiedDate = new Date(5000);
  if (change === 'extra') rows.push(row('/openclaw/alpha/other'));
  if (change === 'missing') rows.pop();
  if (change === 'gateway') rows.shift();
  if (change === 'foreign') rows[1].ARN += '-other';
  if (change === 'duplicate') rows.push(rows[1]);
  if (change === 'replacement') cf.mockResolvedValue({ Stacks: [stack] });
  if (change === 'tags')
    ssm
      .mockResolvedValueOnce({ Parameters: rows })
      .mockResolvedValueOnce({ TagList: tags.slice(1) });
  await expect(
    cleanupCredentials(
      change === 'account' ? { ...target, account: '000000000000' } : target,
      plan,
      journal,
    ),
  ).rejects.toThrow();
  expect(deletes).toEqual([]);
});
it('does not repeat an unresolved delete and keeps the Gateway reservation', async () => {
  const plan = await prepare();
  deny = true;
  await expect(cleanupCredentials(target, plan, journal)).rejects.toThrow('denied');
  deny = false;
  await expect(cleanupCredentials(target, plan, journal)).rejects.toThrow(/uncertain/);
  expect(deletes).toEqual([names[1]]);
});
it('settles an absent key after lost reply and finishes once, Gateway last', async () => {
  const plan = await prepare();
  loseReply = true;
  await expect(cleanupCredentials(target, plan, journal)).rejects.toThrow('lost');
  loseReply = false;
  await cleanupCredentials(target, plan, journal);
  await cleanupCredentials(target, plan, journal);
  expect(deletes).toEqual([names[1], names[2], names[0]]);
  expect(records.size).toBe(6);
});
it('rechecks after persisting intent and refuses a changed namespace', async () => {
  await expect(
    cleanupCredentials(target, await prepare(), {
      ...journal,
      create: async (k, v) => {
        await journal.create(k, v);
        rows[2].Version++;
      },
    }),
  ).rejects.toThrow(/changed/);
  expect(deletes).toEqual([]);
});
it('compares host identities before cleanup and audits compute removal', async () => {
  const ctx = makeCommandContext({ target });
  cf.mockResolvedValue({ Stacks: [stack] });
  const original = {
    deploymentName: 'alpha',
    source: backupSource,
    templateDigest: 'a'.repeat(64),
    volumeId: 'vol-001',
    parameters: await archiveParameters(target, 'alpha'),
  };
  mocks.source.mockResolvedValue(backupSource);
  mocks.plan.mockResolvedValue(original);
  const inspect = () => inspectOwnedHost(ctx, owner, stack.StackId, original);
  await expect(inspect()).resolves.toEqual(original);
  for (const key of ['role', 'profile']) {
    mocks.source.mockResolvedValueOnce({ ...backupSource, [key]: { id: 'other' } });
    await expect(inspect()).rejects.toThrow(/differ/);
  }
  mocks.plan.mockResolvedValueOnce({ ...original, volumeId: 'other' });
  await expect(inspect()).rejects.toThrow(/differ/);
  cf.mockResolvedValueOnce({ Stacks: [{ ...stack, StackId: stack.StackId + '-other' }] });
  await expect(inspect()).rejects.toThrow(/replaced/);
  mocks.audit.mockRejectedValueOnce(Error('disk remains'));
  await expect(
    cleanupCredentials(target, { kind: 'host', owner, deletion: original }, journal),
  ).rejects.toThrow(/disk remains/);
  expect(deletes).toEqual([]);
});
it('requires recovery operation and deployment tags on provider keys', async () => {
  const parameters = await archiveParameters(target, 'alpha');
  const recovery = { ...owner, kind: 'recovery' as const };
  const TagList = [{ Key: 'openclaw-aws:restore-id', Value: owner.id }];
  ssm.mockResolvedValue({ TagList });
  await expect(verifyParameterTags(target, recovery, parameters, stack.StackId)).rejects.toThrow(
    /tags/,
  );
  ssm.mockResolvedValue({
    TagList: [...TagList, { Key: 'openclaw-aws:deployment-id', Value: stack.StackId }],
  });
  await verifyParameterTags(target, recovery, parameters, stack.StackId);
});
it('rejects a malformed cleanup phase before accessing AWS', async () => {
  const plan = await prepare();
  ssm.mockClear();
  await expect(
    cleanupCredentials(target, { ...plan, kind: 'unknown' } as never, journal),
  ).rejects.toThrow(/phase/);
  expect(ssm).not.toHaveBeenCalled();
});
it('refuses simultaneous recovery and creation identities', async () => {
  const plan = await prepare();
  const TagList = [...tags, { Key: 'openclaw-aws:restore-id', Value: backupId }];
  ssm.mockResolvedValueOnce({ Parameters: rows }).mockResolvedValueOnce({ TagList });
  await expect(cleanupCredentials(target, plan, journal)).rejects.toThrow(/tags/);
  expect(deletes).toEqual([]);
  const parameters = await archiveParameters(target, 'alpha');
  ssm.mockResolvedValue({
    TagList: [
      { Key: 'openclaw-aws:restore-id', Value: backupId },
      { Key: 'openclaw-aws:deployment-id', Value: 'foreign' },
    ],
  });
  await expect(
    verifyParameterTags(target, { ...owner, kind: 'recovery' }, parameters, stack.StackId),
  ).rejects.toThrow(/tags/);
});
