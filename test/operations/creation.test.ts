import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { readFileSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { SSMClient } from '@aws-sdk/client-ssm';
import { createWorkspace } from '../helpers/workspace.js';
import { makeCommandContext } from '../helpers/fixtures/command-context.js';
import { beginCreation } from '../../src/operations/creation.js';
import { creationTags } from '../../src/aws/creation-tags.js';
const ctx = makeCommandContext();
const id = '22222222-2222-2222-2222-222222222222';
const stackId = 'arn:aws:cloudformation:us-east-1:123456789012:stack/OpenclawStack-alpha/new';
const names = ['/openclaw/alpha/gateway-token'];
const tags = Object.entries(creationTags(ctx.name, id)).map(([Key, Value]) => ({ Key, Value }));
let workspace: ReturnType<typeof createWorkspace>;
const file = (name: string) => join(workspace.cwd, 'creations', id, name + '.json');
vi.mock('../../src/cli/utils/config.js', () => ({ getConfigRoot: () => workspace.cwd }));
vi.mock('../../src/aws/archive-deletion.js', () => ({
  archiveParameters: async () => [],
  planArchiveDeletion: async () => ({
    source: { stackId },
    volumeId: 'vol-a',
    parameters: [{ name: names[0], version: 1 }],
  }),
}));
vi.mock('../../src/aws/recovery-source.js', () => ({
  inspectCreatedSource: async () => ({ stackId }),
}));
beforeEach(() => {
  workspace = createWorkspace();
  vi.spyOn(CloudFormationClient.prototype, 'send').mockResolvedValue({
    Stacks: [
      {
        StackName: ctx.config.stack.name,
        StackId: stackId,
        StackStatus: 'CREATE_COMPLETE',
        Tags: tags,
      },
    ],
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  workspace.cleanup();
});
it('persists private intent once, then binds the verified stack and disk', async () => {
  const op = await beginCreation(ctx, names, id);
  expect(statSync(file('intent')).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(file('intent'), 'utf8'))).toEqual({
    id,
    names,
    name: 'alpha',
    stackName: ctx.config.stack.name,
    partition: 'aws',
    profile: 'test',
    region: ctx.target.region,
    account: ctx.target.account,
  });
  await expect(beginCreation(ctx, names, id)).rejects.toThrow(/EEXIST/);
  vi.spyOn(SSMClient.prototype, 'send').mockResolvedValue({ TagList: tags });
  await op.confirm();
  expect(JSON.parse(readFileSync(file('verified'), 'utf8'))).toMatchObject({
    volumeId: 'vol-a',
    source: { stackId },
  });
});
it('refuses a replacement parameter even at version one', async () => {
  const op = await beginCreation(ctx, names, id);
  vi.spyOn(SSMClient.prototype, 'send').mockResolvedValue({ TagList: tags.slice(0, 2) });
  await expect(op.confirm()).rejects.toThrow(/ownership tags/);
  expect(existsSync(file('verified'))).toBe(false);
});
it('rejects mismatched deployment names before reservation', async () => {
  await expect(beginCreation({ ...ctx, name: 'other' }, names, id)).rejects.toThrow(/do not match/);
});
