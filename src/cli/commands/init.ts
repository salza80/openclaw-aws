import type { CommandModule } from 'yargs';
import prompts from 'prompts';
import chalk from 'chalk';
import { logger } from '../utils/logger.js';
import { saveConfigByName, configExistsByName } from '../utils/config.js';
import { setCurrentName } from '../utils/config-store.js';
import { validateProvisioningConfig } from '../utils/config-validation.js';
import {
  validateProjectName,
  validateInstanceName,
  AWS_REGIONS,
  INSTANCE_TYPES,
} from '../utils/validation.js';
import { handleError, ValidationError } from '../utils/errors.js';
import type { OpenClawConfig, Provider } from '../types/index.js';
import { OPENCLAW_NODE_VERSION, OPENCLAW_VERSION } from '../constants.js';
import { PROVIDER_CONNECTIONS } from '../../openclaw/connections.js';
import { nativeModelReference } from '../../openclaw/model-control.js';

export interface InitArgs {
  profile?: string;
  model?: string;
  bedrockRegion?: string;
  name?: string;
  region?: string;
  instanceType?: string;
  yes?: boolean;
  apiProvider?: Provider;
  cloudflareAccountId?: string;
  cloudflareGatewayId?: string;
}

export const initCommand: CommandModule<{}, InitArgs> = {
  command: 'init',
  describe: 'Initialize OpenClaw AWS deployment configuration',

  builder: (yargs) => {
    return yargs
      .option('region', {
        type: 'string',
        describe: 'AWS region',
      })
      .option('name', {
        type: 'string',
        describe: 'Deployment name (unique)',
      })
      .option('profile', { type: 'string', describe: 'AWS credential profile' })
      .option('model', { type: 'string', describe: 'Initial native provider/model reference' })
      .option('instance-type', {
        type: 'string',
        describe: 'EC2 instance type',
      })
      .option('api-provider', {
        type: 'string',
        describe: 'API provider',
        choices: PROVIDER_CONNECTIONS.map((p) => p.value),
      })
      .option('bedrock-region', {
        type: 'string',
        describe: 'Bedrock inference region (defaults to the deployment region)',
      })
      .option('cloudflare-account-id', {
        type: 'string',
        describe: 'Cloudflare account ID (required for Cloudflare AI Gateway)',
      })
      .option('cloudflare-gateway-id', {
        type: 'string',
        describe: 'Cloudflare AI Gateway identifier',
      })
      .option('yes', {
        type: 'boolean',
        alias: 'y',
        describe: 'Use default values (non-interactive)',
        default: false,
      });
  },

  handler: async (argv) => {
    try {
      await configureDeployment(argv);
    } catch (error) {
      handleError(error);
    }
  },
};

export async function configureDeployment(
  argv: InitArgs,
  options: {
    rejectExisting?: boolean;
    deployPrompt?: boolean;
    hasProviderKey?: boolean;
    beforeSave?: (config: OpenClawConfig, name: string) => Promise<void>;
  } = {},
): Promise<{ config: OpenClawConfig; name: string } | undefined> {
  logger.title('OpenClaw AWS - Deployment Setup Wizard');
  const apiProviderValues = PROVIDER_CONNECTIONS.map((p) => p.value);

  if (argv.apiProvider && !apiProviderValues.includes(argv.apiProvider)) {
    throw new ValidationError(`Invalid API provider: ${argv.apiProvider}`, [
      `Valid providers: ${apiProviderValues.join(', ')}`,
    ]);
  }

  // Check if config already exists (by name)
  if (argv.name && configExistsByName(argv.name)) {
    if (options.rejectExisting)
      throw new ValidationError(`Deployment '${argv.name}' already exists; choose a new name`);
    const { overwrite } = await prompts({
      type: 'confirm',
      name: 'overwrite',
      message: `Deployment "${argv.name}" already exists. Overwrite?`,
      initial: false,
    });

    if (!overwrite) {
      logger.info('Configuration unchanged');
      return;
    }
  }

  let config: OpenClawConfig;
  let deploymentName = argv.name;

  if (argv.yes) {
    // Use defaults
    const apiProvider = (argv.apiProvider as Provider) || 'anthropic-api-key';
    deploymentName = deploymentName || 'my-openclaw-bot';

    config = {
      version: '1.0',
      // deployment name is the single source of truth; project name removed
      aws: {
        region: argv.region || 'us-east-1',
        profile: argv.profile,
      },
      network: {
        useDefaultVpc: true,
      },
      instance: {
        type: argv.instanceType || 't3.small',
        name: `openclaw-${deploymentName}`,
      },
      features: {
        cloudWatchLogs: true,
      },
      stack: {
        name: `OpenclawStack-${deploymentName}`,
      },
      openclaw: {
        apiProvider,
      },
    };
  } else {
    // Interactive prompts
    let cancelled = false;
    const answers = await prompts(
      [
        {
          type: 'text',
          name: 'deploymentName',
          message: 'Deployment name (unique):',
          initial: deploymentName,
          validate: (value) =>
            validateProjectName(value) === true
              ? true
              : `Name your bot. ${String(validateProjectName(value))}`,
        },
        {
          type: 'select',
          name: 'region',
          message: 'AWS Region:',
          choices: AWS_REGIONS,
          initial: 0,
        },
        {
          type: 'select',
          name: 'useDefaultVpc',
          message: 'VPC Configuration:',
          choices: [
            {
              title: 'Use default VPC (recommended)',
              value: true,
              description: 'Simpler, faster, uses existing VPC',
            },
            {
              title: 'Create new VPC',
              value: false,
              description: 'Dedicated isolated VPC for OpenClaw',
            },
          ],
          initial: 0,
        },
        {
          type: 'select',
          name: 'instanceType',
          message: 'EC2 Instance type:',
          choices: INSTANCE_TYPES,
          initial: 0,
        },
        {
          type: 'text',
          name: 'instanceName',
          message: 'Instance name:',
          initial: (_prev: string, values: { deploymentName: string }) =>
            `openclaw-${values.deploymentName}`,
          validate: (value: string) =>
            validateInstanceName(value) === true ? true : String(validateInstanceName(value)),
        },
        {
          type: 'select',
          name: 'apiProvider',
          message: 'Select AI API Provider:',
          choices: [...PROVIDER_CONNECTIONS],
          initial: 0,
        },
        {
          type: 'confirm',
          name: 'cloudWatchLogs',
          message: 'Enable CloudWatch Logs?',
          initial: true,
        },
      ],
      {
        onCancel: () => {
          cancelled = true;
          return false;
        },
      },
    );

    // Check if user cancelled
    if (cancelled || !answers.deploymentName) {
      logger.warn('Setup cancelled');
      return;
    }

    deploymentName = answers.deploymentName;

    config = {
      version: '1.0',
      aws: {
        region: argv.region || answers.region,
        profile: argv.profile,
      },
      network: {
        useDefaultVpc: answers.useDefaultVpc,
      },
      instance: {
        type: argv.instanceType || answers.instanceType,
        name: `openclaw-${deploymentName}`,
      },
      features: {
        cloudWatchLogs: answers.cloudWatchLogs,
      },
      stack: {
        name: `OpenclawStack-${deploymentName}`,
      },
      openclaw: {
        apiProvider: argv.apiProvider || answers.apiProvider,
      },
    };

    // Show warnings after config created
    if (!config.network.useDefaultVpc) {
      logger.info('ℹ️  Note: A new VPC will be created for this deployment');
    }
  }

  if (config.openclaw?.apiProvider === 'amazon-bedrock') {
    config.openclaw.authMode = 'instance-role';
    config.openclaw.bedrock = { region: argv.bedrockRegion ?? config.aws.region };
    let model = argv.model;
    if (!model && !argv.yes) {
      const selected = await prompts({
        type: 'text',
        name: 'model',
        message: 'Bedrock native model or inference-profile reference (amazon-bedrock/...):',
        validate: (value: string) => {
          try {
            return (
              nativeModelReference(value).startsWith('amazon-bedrock/') ||
              'Use an amazon-bedrock/model reference'
            );
          } catch {
            return 'Use an amazon-bedrock/model reference';
          }
        },
      });
      model = selected.model;
      if (!model) {
        logger.warn('Setup cancelled');
        return;
      }
    }
    if (model) config.openclaw.model = model;
  } else if (argv.bedrockRegion !== undefined)
    throw new ValidationError('--bedrock-region requires Amazon Bedrock as the initial provider');

  if (config.openclaw?.apiProvider === 'cloudflare-ai-gateway-api-key') {
    let accountId = argv.cloudflareAccountId;
    let gatewayId = argv.cloudflareGatewayId;
    if (!argv.yes && (!accountId || !gatewayId)) {
      const cloudflare = await prompts([
        {
          type: accountId ? null : 'text',
          name: 'accountId',
          message: 'Cloudflare account ID:',
        },
        {
          type: gatewayId ? null : 'text',
          name: 'gatewayId',
          message: 'Cloudflare AI Gateway ID:',
        },
      ]);
      accountId ??= cloudflare.accountId;
      gatewayId ??= cloudflare.gatewayId;
    }
    config.openclaw.cloudflare = { accountId: accountId ?? '', gatewayId: gatewayId ?? '' };
  }

  if (!deploymentName) {
    throw new Error('Deployment name is required');
  }

  if (configExistsByName(deploymentName) && !argv.name) {
    logger.warn(`Deployment "${deploymentName}" already exists`);
    console.log('Choose a different name or rerun with --name to overwrite.');
    return;
  }

  if (argv.model && config.openclaw) config.openclaw.model = argv.model;
  validateProvisioningConfig(config);
  await options.beforeSave?.(config, deploymentName);
  logger.info(`Creating deployment ${chalk.cyan(deploymentName)}`);

  // Save configuration
  if (options.rejectExisting) saveConfigByName(config, deploymentName, { overwrite: false });
  else saveConfigByName(config, deploymentName);
  logger.success(`Configuration saved for "${deploymentName}"`);
  setCurrentName(deploymentName);

  // Display summary
  console.log('\n' + chalk.bold('Configuration Summary:'));
  console.log(`  ${chalk.bold('Deployment:')} ${chalk.cyan(deploymentName)}`);
  console.log(`  ${chalk.bold('Region:')} ${chalk.cyan(config.aws.region)}`);
  console.log(`  ${chalk.bold('Instance:')} ${chalk.cyan(config.instance.type)}`);
  console.log(`  ${chalk.bold('Name:')} ${chalk.cyan(config.instance.name)}`);
  console.log(`  ${chalk.bold('AMI:')} ${chalk.cyan('Ubuntu 24.04 LTS')}`);
  console.log(`  ${chalk.bold('Node.js:')} ${chalk.cyan(OPENCLAW_NODE_VERSION)}`);
  console.log(`  ${chalk.bold('OpenClaw:')} ${chalk.cyan(OPENCLAW_VERSION)}`);
  console.log(`  ${chalk.bold('Stack:')} ${chalk.cyan(config.stack.name)}`);
  console.log(
    `  ${chalk.bold('API Provider:')} ${chalk.cyan(config.openclaw?.apiProvider || 'anthropic')}`,
  );
  if (config.openclaw?.apiProvider === 'amazon-bedrock') {
    console.log(`  ${chalk.bold('Model authentication:')} AWS instance role`);
    console.log(
      `  ${chalk.bold('Bedrock inference region:')} ${chalk.cyan(config.openclaw.bedrock!.region)}`,
    );
    console.log('  Model usage is billed through AWS. No model API key is required.');
  }

  // Show required environment variable
  const apiProvider = config.openclaw?.apiProvider || 'anthropic-api-key';
  const envVarName =
    apiProvider === 'amazon-bedrock' || options.hasProviderKey
      ? undefined
      : apiProvider.toUpperCase().replace(/-/g, '_');
  if (envVarName) {
    console.log(`\n${chalk.yellow('⚠ Required before deployment:')}`);
    console.log(`  Set your API key: export ${envVarName}=your-api-key`);
    console.log(`  Or add it to .env: ${envVarName}=your-api-key`);

    if (apiProvider === 'openrouter-api-key') {
      console.log(`  Get your key: https://openrouter.ai/keys`);
    } else if (apiProvider === 'anthropic-api-key') {
      console.log(`  Get your key: https://console.anthropic.com/settings/keys`);
    } else if (apiProvider === 'openai-api-key') {
      console.log(`  Get your key: https://platform.openai.com/api-keys`);
    }
  }
  // Ask to deploy now
  if (!argv.yes && options.deployPrompt !== false) {
    console.log('');
    const { deployNow } = await prompts({
      type: 'confirm',
      name: 'deployNow',
      message: 'Deploy now?',
      initial: false,
    });

    if (deployNow) {
      console.log('');
      const { deployConfigured } = await import('./deploy.js');
      await deployConfigured({ name: deploymentName });
    } else {
      console.log(`\n${chalk.bold('Next steps:')}`);
      if (envVarName) {
        console.log(`  Set your API key: ${chalk.cyan(`export ${envVarName}=your-api-key`)}`);
        console.log(`  Or add it to .env: ${chalk.cyan(`${envVarName}=your-api-key`)}`);
      }
      console.log(`  When you're ready, run: ${chalk.cyan('openclaw-aws deploy')}`);
    }
  }

  return { config, name: deploymentName };
}

export default initCommand;
