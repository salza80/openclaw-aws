import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from 'aws-cdk-lib';
import { MachineImage } from 'aws-cdk-lib/aws-ec2';
import { Template } from 'aws-cdk-lib/assertions';
import { spawnSync } from 'node:child_process';
import { OpenClawStack } from '../../src/cdk/stack.js';
import type { RestoreBootstrap } from '../../src/aws/restore-bootstrap.js';
import { API_PROVIDERS, OPENCLAW_VERSION, OPENCLAW_NODE_VERSION } from '../../src/cli/constants.js';
import type { Provider } from '../../src/cli/types/index.js';
import type { TeamBootstrap } from '../../src/aws/team-bootstrap.js';

afterEach(() => vi.restoreAllMocks());

const stackArn = 'arn:aws:cloudformation:us-east-1:123456789012:stack/TestStack/test-id';

// Bootstrap metadata and UserData contain the deployment's StackId token; resolve only the intrinsics
// used by this stack, without relying on CDK's serialized Fn::Join shape.
function resolveString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') throw new Error('Expected a string intrinsic');
  const expression = value as Record<string, unknown>;
  if ('Ref' in expression) {
    const refs: Record<string, string> = {
      'AWS::Partition': 'aws',
      'AWS::Region': 'us-east-1',
      'AWS::AccountId': '123456789012',
      'AWS::StackId': stackArn,
      OpenClawEc2Role03F62F3B:
        'OpenclawStack-maximum-length-role-name-for-cfn-init-123456789012345',
    };
    const resolved = refs[expression.Ref as string];
    if (!resolved) throw new Error(`Unexpected reference: ${expression.Ref}`);
    return resolved;
  }
  if ('Fn::Join' in expression) {
    const [separator, parts] = expression['Fn::Join'] as [string, unknown[]];
    return parts.map(resolveString).join(separator);
  }
  throw new Error(`Unexpected string intrinsic: ${JSON.stringify(value)}`);
}

function bootstrap(
  enableCloudWatchLogs = false,
  instanceType = 't3.small',
  restore?: RestoreBootstrap,
  provider: Provider = 'anthropic-api-key',
  team?: TeamBootstrap,
  deployment?: { name: string; model: string },
) {
  vi.spyOn(MachineImage, 'lookup').mockReturnValue(
    MachineImage.genericLinux({ 'us-east-1': 'ami-0123456789abcdef0' }),
  );
  const name = deployment?.name ?? 'test';
  const stack = new OpenClawStack(new App(), deployment ? `OpenclawStack-${name}` : 'TestStack', {
    restore,
    team,
    createId: team?.operationId,
    env: { account: '123456789012', region: 'us-east-1' },
    apiProvider: provider,
    model: deployment?.model,
    ...(provider === 'amazon-bedrock'
      ? {}
      : { apiKeyParamName: deployment ? `/openclaw/${name}/api-key` : '/openclaw/test/key' }),
    gatewayTokenParamName: deployment ? `/openclaw/${name}/gateway-token` : '/openclaw/test/token',
    useDefaultVpc: false,
    config: {
      projectName: name,
      instanceName: name,
      instanceType,
      enableCloudWatchLogs,
      useDefaultVpc: false,
    },
  });
  const template = Template.fromStack(stack);
  const [[instanceId, instance]] = Object.entries(template.findResources('AWS::EC2::Instance'));
  const userData = instance.Properties.UserData['Fn::Base64'];
  const launcher = resolveString(userData);
  const init = instance.Metadata['AWS::CloudFormation::Init'];
  const script = resolveString(init.install.files['/opt/openclaw-aws/bootstrap.sh'].content);
  const policies = template.findResources('AWS::IAM::Policy');
  const statements = Object.values(policies).flatMap(
    (policy) => policy.Properties.PolicyDocument.Statement,
  );
  return {
    stack,
    template,
    instanceId,
    instance,
    userData,
    script,
    launcher,
    init,
    policies,
    statements,
  };
}

function actions(statement: { Action: string | string[] }): string[] {
  return Array.isArray(statement.Action) ? statement.Action : [statement.Action];
}

describe('EC2 bootstrap', () => {
  it('enforces IMDSv2 directly for two named hosts without a shared launch-template name', () => {
    for (const [name, provider, model] of [
      ['parallel-source', 'openrouter-api-key', 'openrouter/openai/gpt-4.1-nano'],
      ['parallel-bedrock', 'amazon-bedrock', 'amazon-bedrock/eu.amazon.nova-micro-v1:0'],
    ] as const) {
      const { template, instanceId, instance } = bootstrap(
        true,
        't3a.small',
        undefined,
        provider,
        undefined,
        { name, model },
      );
      expect(instanceId).toBe('OpenClawEc242967934');
      expect(instance.Properties.MetadataOptions).toEqual({ HttpTokens: 'required' });
      expect(instance.Properties.LaunchTemplate).toBeUndefined();
      template.resourceCountIs('AWS::EC2::LaunchTemplate', 0);
    }
  });
  it('synthesizes the real OpenRouter deployment with logging without exceeding EC2 user data', () => {
    const { script, launcher, init } = bootstrap(
      true,
      't3a.small',
      undefined,
      'openrouter-api-key',
      undefined,
      {
        name: 'final2-source-20261107',
        model: 'openrouter/openai/gpt-4.1-nano',
      },
    );
    expect(script).toContain("models set 'openrouter/openai/gpt-4.1-nano'");
    expect(script).toContain('/openclaw/final2-source-20261107/api-key');
    expect(init.install.files['/opt/openclaw-aws/bootstrap.sh']).toMatchObject({
      mode: '000700',
      owner: 'root',
      group: 'root',
    });
    expect(launcher).not.toContain('onboard --non-interactive');
    expect(launcher).not.toContain('OPENROUTER_API_KEY');
    expect(Buffer.byteLength(launcher)).toBeLessThanOrEqual(16 * 1024);
  });
  it.each([false, true])(
    'keeps maximum-name fresh/restore=%s payloads outside EC2 user data',
    (restore) => {
      const providers = API_PROVIDERS.map(({ value }) => value)
        .filter((provider) => provider !== 'amazon-bedrock' && provider !== 'openrouter-api-key')
        .slice(0, 15);
      const { script, launcher } = bootstrap(
        true,
        't3a.small',
        restore
          ? {
              operationId: '11111111-1111-1111-1111-111111111111',
              volumeGiB: 32,
              runtime: { openclaw: OPENCLAW_VERSION, node: OPENCLAW_NODE_VERSION },
            }
          : undefined,
        'openrouter-api-key',
        restore
          ? undefined
          : {
              teamId: '11111111-1111-1111-1111-111111111111',
              operationId: '22222222-2222-2222-2222-222222222222',
              providers,
            },
        { name: 'x'.repeat(50), model: 'openrouter/openai/gpt-4.1-nano' },
      );
      expect(Buffer.byteLength(launcher)).toBeLessThan(8 * 1024);
      expect(spawnSync('bash', ['-n'], { input: script, encoding: 'utf8' }).status).toBe(0);
      if (!restore) {
        expect(Buffer.byteLength(script)).toBeGreaterThan(16 * 1024);
        expect(script).toContain('models auth paste-api-key');
      } else expect(script).toContain('phase restore-inactive');
    },
  );
  it('scopes extra team keys exactly and binds fresh team/create ownership without multiplying EC2', () => {
    const team = {
      teamId: '11111111-1111-1111-1111-111111111111',
      operationId: '22222222-2222-2222-2222-222222222222',
      providers: ['openrouter-api-key'] as const,
    };
    const { stack, template, script, statements } = bootstrap(
      false,
      't3a.small',
      undefined,
      'anthropic-api-key',
      { ...team, providers: [...team.providers] },
    );
    template.resourceCountIs('AWS::EC2::Instance', 1);
    const read = statements.find(
      (statement) =>
        statement.Effect === 'Allow' && actions(statement).includes('ssm:GetParameter'),
    );
    const resources = (Array.isArray(read.Resource) ? read.Resource : [read.Resource]).map(
      resolveString,
    );
    expect(resources).toEqual([
      'arn:aws:ssm:us-east-1:123456789012:parameter/openclaw/test/key',
      'arn:aws:ssm:us-east-1:123456789012:parameter/openclaw/test/token',
      'arn:aws:ssm:us-east-1:123456789012:parameter/openclaw/test/providers/openrouter-api-key/api-key',
    ]);
    const deny = statements.find(
      (statement) => statement.Effect === 'Deny' && actions(statement).includes('ssm:GetParameter'),
    );
    expect(deny.NotResource).toEqual(read.Resource);
    expect(
      statements.some(
        (s) =>
          s.Effect === 'Deny' &&
          actions(s).includes('ssm:AddTagsToResource') &&
          actions(s).includes('ssm:RemoveTagsFromResource'),
      ),
    ).toBe(true);
    expect(script).toContain('models auth paste-api-key');
    expect(script).not.toContain('/providers/*');
    expect(stack.tags.tagValues()).toMatchObject({
      'openclaw-aws:create-id': team.operationId,
      'openclaw-aws:deployment-name': 'test',
      'openclaw-aws:team-id': team.teamId,
      'openclaw-aws:team-create-id': team.operationId,
    });
  });
  it('gives a keyless runtime only its actual Gateway parameter read, with no invented model-key ARN', () => {
    const { script, statements } = bootstrap(false, 't3.small', undefined, 'amazon-bedrock');
    const read = statements.find(
      (statement) =>
        statement.Effect === 'Allow' && actions(statement).includes('ssm:GetParameter'),
    );
    const resources = Array.isArray(read.Resource) ? read.Resource : [read.Resource];
    expect(resources.map(resolveString)).toEqual([
      'arn:aws:ssm:us-east-1:123456789012:parameter/openclaw/test/token',
    ]);
    const deny = statements.find(
      (statement) => statement.Effect === 'Deny' && actions(statement).includes('ssm:GetParameter'),
    );
    expect(deny.NotResource).toEqual(read.Resource);
    expect(script).toContain("auth_args=('--auth-choice' 'skip')");
    expect(script).not.toContain("fetch_parameter '/openclaw/test/key'");
  });
  it('provisions recorded restore capacity with an inactive compatible runtime', () => {
    const { stack, instance, script, statements } = bootstrap(true, 't3a.small', {
      operationId: '11111111-1111-1111-1111-111111111111',
      volumeGiB: 60,
      runtime: { openclaw: OPENCLAW_VERSION, node: OPENCLAW_NODE_VERSION },
    });
    expect(
      statements.some((s) => s.Effect === 'Deny' && actions(s).includes('ssm:AddTagsToResource')),
    ).toBe(false);
    expect(instance.Properties.BlockDeviceMappings[0].Ebs.VolumeSize).toBe(60);
    expect(instance.Properties.BlockDeviceMappings[0].Ebs.Encrypted).toBe(true);
    expect(script).toContain('phase restore-inactive');
    expect(script).not.toContain('onboard --non-interactive');
    expect(stack.tags.tagValues()).toMatchObject({
      'openclaw-aws:restore-id': '11111111-1111-1111-1111-111111111111',
    });
    const read = statements.find(
      (statement) =>
        statement.Effect === 'Allow' && actions(statement).includes('ssm:GetParameter'),
    );
    const deny = statements.find(
      (statement) => statement.Effect === 'Deny' && actions(statement).includes('ssm:GetParameter'),
    );
    expect(read.Resource.map(resolveString)).toEqual([
      'arn:aws:ssm:us-east-1:123456789012:parameter/openclaw/test/providers/*/api-key',
      'arn:aws:ssm:us-east-1:123456789012:parameter/openclaw/test/token',
    ]);
    expect(deny.NotResource).toEqual(read.Resource);
  });
  it('preserves valid AWS type names beyond the bundled CDK instance-class enum', () => {
    const { instance } = bootstrap(false, 't8i.small');
    expect(instance.Properties.InstanceType).toBe('t8i.small');
  });

  it('waits for a signal from this instance without changing existing resource identities', () => {
    const { template, instanceId, instance, userData, script, launcher, init } = bootstrap();
    expect(instanceId).toBe('OpenClawEc242967934');
    expect(instance.CreationPolicy).toEqual({ ResourceSignal: { Count: 1, Timeout: 'PT20M' } });
    expect(JSON.stringify(userData)).toContain('AWS::StackId');
    expect(JSON.stringify(userData)).not.toContain(`"Ref":"${instanceId}"`);
    expect(script).toContain(stackArn);
    expect(launcher).toContain(stackArn);
    expect(launcher).toContain(instanceId);
    expect(init.configSets).toEqual({ default: ['install'] });
    expect(init.install.commands).toEqual({
      install: { command: '/bin/bash /opt/openclaw-aws/bootstrap.sh' },
    });
    expect(spawnSync('bash', ['-n'], { input: launcher, encoding: 'utf8' }).status).toBe(0);
    expect(script).toContain(instanceId);
    expect(spawnSync('bash', ['-n'], { input: script, encoding: 'utf8' }).status).toBe(0);
    expect(Buffer.byteLength(launcher)).toBeLessThanOrEqual(16 * 1024);

    const resources = template.toJSON().Resources;
    expect(resources.OpenClawVpc819234F9.Type).toBe('AWS::EC2::VPC');
    expect(resources.OpenClawEc2Sg737AD324.Type).toBe('AWS::EC2::SecurityGroup');
    expect(resources.OpenClawEc2Role03F62F3B.Type).toBe('AWS::IAM::Role');
    expect(resources.OpenClawEc2InstanceProfile0ACC5015.Type).toBe('AWS::IAM::InstanceProfile');
    expect(instance.Properties.Tags).toEqual([
      { Key: 'Name', Value: 'test' },
      { Key: 'Project', Value: 'test' },
      { Key: 'ManagedBy', Value: 'openclaw-aws' },
    ]);
  });

  it('preserves IMDSv2, encrypted disposable gp3 storage and SSM-only inbound access', () => {
    const { template } = bootstrap();
    template.hasResourceProperties('AWS::EC2::Instance', {
      BlockDeviceMappings: [
        {
          DeviceName: '/dev/sda1',
          Ebs: { DeleteOnTermination: true, Encrypted: true, VolumeSize: 30, VolumeType: 'gp3' },
        },
      ],
    });
    template.hasResourceProperties('AWS::EC2::Instance', {
      MetadataOptions: { HttpTokens: 'required' },
    });
    template.resourceCountIs('AWS::EC2::NatGateway', 0);
    template.resourceCountIs('AWS::EC2::SecurityGroupIngress', 0);
    for (const group of Object.values(template.findResources('AWS::EC2::SecurityGroup'))) {
      expect(group.Properties.SecurityGroupIngress ?? []).toEqual([]);
    }
  });

  it('limits secret retrieval despite the SSM managed policy and scopes signalling to this stack', () => {
    const { statements } = bootstrap();
    const parameterArns = [
      'arn:aws:ssm:us-east-1:123456789012:parameter/openclaw/test/key',
      'arn:aws:ssm:us-east-1:123456789012:parameter/openclaw/test/token',
    ];
    const secretAllows = statements.filter(
      (statement) =>
        statement.Effect === 'Allow' && actions(statement).includes('ssm:GetParameter'),
    );
    expect(secretAllows).toHaveLength(1);
    expect(actions(secretAllows[0])).toEqual(['ssm:GetParameter']);
    expect(secretAllows[0].Resource.map(resolveString)).toEqual(parameterArns);

    const secretDenies = statements.filter(
      (statement) => statement.Effect === 'Deny' && actions(statement).includes('ssm:GetParameter'),
    );
    expect(secretDenies).toHaveLength(1);
    expect(actions(secretDenies[0])).toEqual(
      expect.arrayContaining(['ssm:GetParameter', 'ssm:GetParameters', 'ssm:GetParameterHistory']),
    );
    expect(secretDenies[0].NotResource.map(resolveString)).toEqual(parameterArns);
    expect(secretDenies[0].Resource).toBeUndefined();

    const signalStatements = statements.filter((statement) =>
      actions(statement).includes('cloudformation:SignalResource'),
    );
    expect(signalStatements).toHaveLength(1);
    expect(signalStatements[0].Effect).toBe('Allow');
    expect(actions(signalStatements[0])).toEqual([
      'cloudformation:DescribeStackResource',
      'cloudformation:SignalResource',
    ]);
    expect(resolveString(signalStatements[0].Resource)).toBe(stackArn);
  });

  it('ships bootstrap and gateway logs with scoped permissions and bounded retention', () => {
    const { template, instance, script, launcher, policies, statements } = bootstrap(true);
    template.hasResourceProperties('AWS::Logs::LogGroup', {
      LogGroupName: '/openclaw/TestStack',
      RetentionInDays: 30,
    });
    const [[groupId, group]] = Object.entries(template.findResources('AWS::Logs::LogGroup'));
    expect(groupId).toBe('OpenClawLogsCE2A867F');
    expect(group.DeletionPolicy).toBe('Delete');

    const agentConfig = JSON.parse(
      script.split("<< 'CLOUDWATCH_CONFIG'\n")[1].split('\nCLOUDWATCH_CONFIG')[0],
    );
    expect(agentConfig.agent.region).toBe('us-east-1');
    expect(agentConfig.logs.logs_collected.files.collect_list).toEqual([
      {
        file_path: '/var/log/cloud-init-output.log',
        log_group_name: '/openclaw/TestStack',
        log_stream_name: '{instance_id}/bootstrap',
      },
      {
        file_path: '/var/log/cloud-init.log',
        log_group_name: '/openclaw/TestStack',
        log_stream_name: '{instance_id}/cloud-init',
      },
      {
        file_path: '/home/ubuntu/.openclaw/logs/gateway.log',
        log_group_name: '/openclaw/TestStack',
        log_stream_name: '{instance_id}/gateway',
      },
    ]);
    expect(script).toContain('dpkg -i "$WORK_DIR/cloudwatch.deb"');
    expect(script).toContain('systemctl enable amazon-cloudwatch-agent');
    expect(script).toContain('amazon-cloudwatch-agent-ctl -a fetch-config -m ec2 -s');
    expect(script).toContain('/home/ubuntu/.openclaw/logs/gateway.log');
    expect(spawnSync('bash', ['-n'], { input: script, encoding: 'utf8' }).status).toBe(0);
    expect(Buffer.byteLength(launcher)).toBeLessThanOrEqual(16 * 1024);

    const logStatements = statements.filter((statement) =>
      actions(statement).includes('logs:PutLogEvents'),
    );
    expect(logStatements).not.toHaveLength(0);
    for (const statement of logStatements) {
      expect(statement.Resource).not.toBe('*');
      expect(JSON.stringify(statement.Resource)).toContain(groupId);
    }
    const logPolicyIds = Object.entries(policies)
      .filter(([, policy]) =>
        policy.Properties.PolicyDocument.Statement.some(
          (statement: { Action: string | string[] }) =>
            actions(statement).includes('logs:PutLogEvents'),
        ),
      )
      .map(([id]) => id);
    expect(instance.DependsOn).toEqual(expect.arrayContaining(logPolicyIds));
    expect(JSON.stringify(template.toJSON())).not.toContain('CloudWatchAgentServerPolicy');
    template.hasOutput('LogGroupName', { Value: { Ref: groupId } });
  });

  it('omits logging resources and agent installation when logging is disabled', () => {
    const { template, script, statements } = bootstrap();
    template.resourceCountIs('AWS::Logs::LogGroup', 0);
    expect(script).not.toContain('amazon-cloudwatch-agent');
    expect(script).not.toContain('logging.file');
    expect(statements.some((statement) => actions(statement).includes('logs:PutLogEvents'))).toBe(
      false,
    );
  });
});
