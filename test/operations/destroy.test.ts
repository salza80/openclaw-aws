import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createWorkspace } from '../helpers/workspace.js';
import { makeCommandContext, testTarget } from '../helpers/fixtures/command-context.js';
import { backupId, backupSource } from '../helpers/fixtures/backup.js';
import { ownershipJournal } from '../../src/operations/ownership-record.js';
import { prepareDestroy, applyDestroy } from '../../src/operations/destroy.js';
import { createHash } from 'node:crypto';
import { SSMClient } from '@aws-sdk/client-ssm';

const mocks = vi.hoisted(() => ({
  lookup: vi.fn(),
  aux: vi.fn(),
  restore: vi.fn(),
  inspect: vi.fn(),
  deleteStack: vi.fn(),
  audit: vi.fn(),
  parameters: vi.fn(),
  resolve: vi.fn(),
  context: vi.fn(),
  state: vi.fn(),
}));
vi.mock('../../src/aws/recovery-source.js', async (original) => ({
  ...(await original<object>()),
  inspectSourceAccess: mocks.aux,
}));
vi.mock('../../src/operations/restore-record.js', () => ({ loadRestoreRecord: mocks.restore }));
let workspace: ReturnType<typeof createWorkspace>;
vi.mock('../../src/cli/utils/config.js', async (original) => ({
  ...(await original<object>()),
  getConfigRoot: () => workspace.cwd,
  getConfigPathByName: (name: string) => join(workspace.cwd, 'configs', name + '.json'),
  getConfigsDir: () => join(workspace.cwd, 'configs'),
  getOutputsDir: () => join(workspace.cwd, 'outputs'),
  getCurrentPath: () => join(workspace.cwd, 'current.json'),
  loadConfigByName: (name: string) =>
    JSON.parse(readFileSync(join(workspace.cwd, 'configs', name + '.json'), 'utf8')),
}));
vi.mock('../../src/cli/utils/context.js', () => ({ buildCommandContext: mocks.context }));
vi.mock('../../src/operations/state.js', () => ({
  assertDeploymentTarget: vi.fn(),
  loadDeploymentState: mocks.state,
}));
vi.mock('../../src/aws/target.js', async (original) => ({
  ...(await original<object>()),
  resolveAwsTarget: mocks.resolve,
}));
vi.mock('../../src/aws/deployment-ownership.js', async (original) => ({
  ...(await original<object>()),
  lookupHostingStack: mocks.lookup,
  inspectOwnedHost: mocks.inspect,
  verifyParameterTags: vi.fn(),
  inspectPreStack: async (_target: unknown, owner: unknown, evidence: unknown) => ({
    kind: 'pre-stack',
    owner,
    evidence,
    parameters: plan.parameters,
  }),
}));
vi.mock('../../src/aws/archive-deletion.js', async (original) => ({
  ...(await original<object>()),
  deleteOwnedStack: mocks.deleteStack,
  auditArchivedCompute: mocks.audit,
  archiveParameters: mocks.parameters,
}));
const target = { ...testTarget, region: 'eu-central-1' };
const ctx = makeCommandContext({ target });
const names = [
  '/openclaw/alpha/gateway-token',
  '/openclaw/alpha/providers/openrouter-api-key/api-key',
];
const plan = {
  source: {
    ...backupSource,
    resources: [
      ...backupSource.resources,
      { type: 'AWS::EC2::Instance', id: backupSource.instanceId },
    ],
  },
  volumeId: 'vol-001',
  deploymentName: 'alpha',
  templateDigest: 'a'.repeat(64),
  parameters: names.map((name) => ({
    name,
    version: 1,
    modifiedAt: new Date(0).toISOString(),
    arn: 'arn:aws:ssm:eu-central-1:123456789012:parameter' + name,
  })),
};
const stack = {
  StackId: backupSource.stackId,
  StackStatus: 'CREATE_COMPLETE',
  Tags: [{ Key: 'openclaw-aws:create-id', Value: backupId }],
};
const deleted: string[] = [];
let current = plan.parameters;
let lost = false;
async function createEvidence(full = true) {
  const j = ownershipJournal('creations', backupId);
  await j.create('intent', {
    name: 'alpha',
    id: backupId,
    region: target.region,
    account: target.account,
    partition: 'aws',
    profile: 'original-operator',
    stackName: backupSource.stackName,
    names,
  });
  for (const [i, name] of names.entries()) {
    await j.create('write-' + i, { name });
    await j.create('created-' + i, { name, version: 1 });
  }
  if (full) {
    await j.create('deploy', { stackName: backupSource.stackName });
    await j.create('stack', { stackId: backupSource.stackId });
    await j.create('verified', plan);
  }
}
function config(name = 'alpha') {
  return join(workspace.cwd, 'configs', name + '.json');
}
beforeEach(() => {
  vi.resetAllMocks();
  workspace = createWorkspace();
  mkdirSync(join(workspace.cwd, 'configs'));
  deleted.length = 0;
  lost = false;
  current = [...plan.parameters];
  mocks.parameters.mockImplementation(async () => current);
  mocks.state.mockReturnValue({ identity: { stackId: stack.StackId } });
  mocks.aux.mockResolvedValue(['owned-auxiliary-stack']);
  mocks.resolve.mockResolvedValue(target);
  mocks.context.mockResolvedValue(ctx);
  mocks.lookup.mockResolvedValue(stack);
  mocks.inspect.mockImplementation(async (_ctx, owner, id, original) => {
    if (owner.kind === 'fresh' && (!original || id !== original.source.stackId))
      throw Error('replaced');
    const result = structuredClone(plan);
    if (lost) result.source.instance.minimumDiskGiB += 10;
    result.parameters = result.parameters.map((p) => ({
      ...p,
      name: p.name.replace('/alpha/', '/' + owner.name + '/'),
    }));
    return result;
  });
  mocks.deleteStack.mockImplementation(async () => {
    mocks.lookup.mockResolvedValue(undefined);
  });
  vi.spyOn(SSMClient.prototype, 'send').mockImplementation(async (command) => {
    const name = (command.input as { Name: string }).Name;
    deleted.push(name);
    current = current.filter((p) => p.name !== name);
    if (lost) throw Error('lost response');
    return {} as never;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  workspace.cleanup();
});
it('does no inspection during a conflicting operation', async () => {
  const key = createHash('sha256')
    .update([target.account, target.region, ctx.config.stack.name].join(':'))
    .digest('hex');
  mkdirSync(join(workspace.cwd, 'locks', key), { recursive: true });
  await expect(prepareDestroy({})).rejects.toThrow(/lock/);
  expect(mocks.lookup).not.toHaveBeenCalled();
});
it('reviews pre-stack cleanup by operation ID without a local configuration', async () => {
  await createEvidence(false);
  mocks.lookup.mockResolvedValue(undefined);
  const batch = await prepareDestroy({ orphan: backupId });
  expect(mocks.context).not.toHaveBeenCalled();
  expect(deleted).toEqual([]);
  await applyDestroy(batch);
  expect(mocks.deleteStack).not.toHaveBeenCalled();
  expect(deleted).toEqual([...names].reverse());
});
it('requires original creation proof even if a stack has a plausible tag', async () => {
  await expect(prepareDestroy({})).rejects.toThrow(/record/);
  expect(mocks.deleteStack).not.toHaveBeenCalled();
});
it.each(['absent', 'denied', 'incomplete'])(
  'refuses %s stack inspection before side effects',
  async (scenario) => {
    if (scenario === 'denied') mocks.lookup.mockRejectedValue(Error('denied'));
    else mocks.lookup.mockResolvedValue(scenario === 'absent' ? undefined : {});
    await expect(prepareDestroy({ name: 'alpha' })).rejects.toThrow();
    expect(deleted).toEqual([]);
    expect(mocks.deleteStack).not.toHaveBeenCalled();
  },
);
it('binds immutable deletion and removes only an unchanged local file', async () => {
  await createEvidence();
  writeFileSync(config(), JSON.stringify(ctx.config));
  const plans = await prepareDestroy({ deleteConfig: true });
  expect(plans[0].review).toMatchObject({
    name: 'alpha',
    account: target.account,
    region: target.region,
    stack: stack.StackId,
    disk: plan.volumeId,
    parameters: [...names].reverse(),
  });
  expect(JSON.stringify(plans)).not.toContain('AWS_SECRET_ACCESS_KEY');
  expect(mocks.deleteStack).not.toHaveBeenCalled();
  await applyDestroy(plans);
  expect(mocks.deleteStack).toHaveBeenCalledWith(
    target,
    expect.objectContaining({ volumeId: plan.volumeId }),
    ['owned-auxiliary-stack'],
  );
  expect(mocks.audit).toHaveBeenCalled();
  expect(deleted).toEqual([...names].reverse());
  expect(existsSync(config())).toBe(false);
});
it('retains edited config after AWS deletion', async () => {
  await createEvidence();
  writeFileSync(config(), JSON.stringify(ctx.config));
  const plans = await prepareDestroy({ deleteConfig: true });
  writeFileSync(config(), '{}');
  await expect(applyDestroy(plans)).rejects.toThrow(/retained/);
  expect(existsSync(config())).toBe(true);
});
it('refuses a replacement at apply', async () => {
  await createEvidence();
  const plans = await prepareDestroy({});
  mocks.lookup.mockResolvedValue({ ...stack, StackId: stack.StackId + '-foreign' });
  await expect(applyDestroy(plans)).rejects.toThrow(/replaced/);
  expect(mocks.deleteStack).not.toHaveBeenCalled();
});
it('preserves local and credential records on auxiliary cleanup failure', async () => {
  await createEvidence();
  mocks.deleteStack.mockRejectedValue(Error('auxiliary ownership unknown'));
  await expect(applyDestroy(await prepareDestroy({}))).rejects.toThrow(/auxiliary/);
  expect(deleted).toEqual([]);
});
it('settles an interrupted provider deletion only through explicit orphan review', async () => {
  await createEvidence();
  lost = true;
  await expect(applyDestroy(await prepareDestroy({}))).rejects.toThrow(/lost response/);
  expect(deleted).toEqual([names[1]]);
  await expect(prepareDestroy({})).rejects.toThrow(/orphan/);
  lost = false;
  await applyDestroy(await prepareDestroy({ orphan: backupId }));
  expect(deleted).toEqual([...names].reverse());
  expect(mocks.deleteStack).toHaveBeenCalledOnce();
  expect(mocks.resolve).toHaveBeenCalledWith({ region: target.region, profile: target.profile });
});
it('refuses orphan cleanup when CDK dispatch is uncertain', async () => {
  await createEvidence(false);
  await ownershipJournal('creations', backupId).create('deploy', {
    stackName: backupSource.stackName,
  });
  await expect(prepareDestroy({ orphan: backupId })).rejects.toThrow(/uncertain/);
  expect(deleted).toEqual([]);
});
it('previews all accounts before the first deletion and reports partial completion', async () => {
  await createEvidence();
  for (const name of ['alpha', 'beta', 'gamma']) writeFileSync(config(name), '{}');
  const beta = { ...ctx, name: 'beta', target: { ...target, account: '111111111111' } };
  mocks.context.mockImplementation(async ({ name }) =>
    name === 'alpha' ? ctx : { ...beta, name },
  );
  mocks.state.mockImplementation((c) =>
    c === ctx
      ? { identity: { stackId: stack.StackId } }
      : { restoredFrom: { operationId: '22222222-2222-2222-2222-222222222222' } },
  );
  mocks.restore.mockImplementation((operationId) => ({
    operationId,
    name: 'beta',
    account: beta.target.account,
    partition: 'aws',
    config: { ...ctx.config, aws: { region: target.region } },
    target: backupSource,
    delivery: { job: { target: { roleId: backupSource.role.id } } },
  }));
  mocks.aux.mockResolvedValueOnce([]).mockRejectedValueOnce(Error('denied auxiliary'));
  await expect(prepareDestroy({ all: true })).rejects.toThrow(/denied auxiliary/);
  expect(mocks.deleteStack).not.toHaveBeenCalled();
  mocks.restore
    .mockImplementationOnce((operationId) => ({
      operationId,
      name: 'beta',
      account: beta.target.account,
      partition: 'aws',
      config: { ...ctx.config, aws: { region: target.region } },
      target: backupSource,
      delivery: { job: { target: { roleId: backupSource.role.id } } },
    }))
    .mockImplementationOnce((operationId) => ({
      operationId,
      name: 'gamma',
      account: beta.target.account,
      partition: 'aws',
      config: { ...ctx.config, aws: { region: target.region } },
      target: backupSource,
      delivery: { job: { target: { roleId: backupSource.role.id } } },
    }));
  const batch = await prepareDestroy({ all: true });
  expect(batch.map((p) => p.review.account)).toEqual([
    target.account,
    beta.target.account,
    beta.target.account,
  ]);
  await expect(applyDestroy(batch)).rejects.toThrow(
    /Completed deployments \[alpha\]. Stopped at beta/,
  );
  expect(mocks.deleteStack).toHaveBeenCalledOnce();
});
it('refuses a restored host with a replaced role', async () => {
  mocks.state.mockReturnValue({ restoredFrom: { operationId: backupId } });
  mocks.restore.mockReturnValue({
    operationId: backupId,
    name: ctx.name,
    account: target.account,
    partition: 'aws',
    config: { ...ctx.config, aws: { region: target.region } },
    target: backupSource,
    delivery: { job: { target: { roleId: 'different' } } },
  });
  await expect(prepareDestroy({})).rejects.toThrow(/recovery target/);
  expect(mocks.deleteStack).not.toHaveBeenCalled();
});
it.each([[], [names[1], '/openclaw/alpha/providers/anthropic-api-key/api-key']])(
  'rejects changed provider inventory for completed recovery %j',
  async (...providerParameters) => {
    mocks.state.mockReturnValue({ restoredFrom: { operationId: backupId } });
    mocks.restore.mockReturnValue({
      operationId: backupId,
      name: ctx.name,
      account: target.account,
      partition: 'aws',
      config: { ...ctx.config, aws: { region: target.region } },
      target: backupSource,
      result: { providerParameters },
    });
    await expect(prepareDestroy({})).rejects.toThrow(/credential inventory/);
    expect(mocks.deleteStack).not.toHaveBeenCalled();
  },
);
it('does not use a creation receipt to replay independent archive cleanup', async () => {
  await createEvidence();
  await ownershipJournal('teardowns', backupId).create('archive', { ownerId: backupId });
  await expect(prepareDestroy({ orphan: backupId })).rejects.toThrow(/archive resume/);
  expect(deleted).toEqual([]);
});
