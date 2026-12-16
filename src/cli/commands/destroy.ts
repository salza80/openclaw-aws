import type { CommandModule } from 'yargs';
import prompts from 'prompts';
import { logger } from '../utils/logger.js';
import { handleError } from '../utils/errors.js';
import { prepareDestroy, applyDestroy, type DestroyRequest } from '../../operations/destroy.js';

export const destroyCommand: CommandModule<{}, DestroyRequest & { force?: boolean }> = {
  command: 'destroy',
  describe:
    'Delete verified hosting resources without backup. Independent recovery storage and shared costs remain.',
  builder: (yargs) =>
    yargs
      .option('name', { type: 'string', describe: 'Deployment name' })
      .option('all', { type: 'boolean', describe: 'Review every configured deployment together' })
      .option('force', {
        type: 'boolean',
        describe: 'Skip the single-host prompt only. Ownership checks always apply.',
      })
      .option('delete-config', {
        type: 'boolean',
        describe: 'Remove unchanged local configuration after verified cleanup',
      })
      .option('orphan', {
        type: 'string',
        requiresArg: true,
        describe:
          'Review leftover credentials by original operation UUID after proven host absence',
      }),
  handler: async (argv) => {
    try {
      const plans = await prepareDestroy(argv);
      if (!plans.length) {
        logger.info('No configs found');
        return;
      }
      for (const plan of plans) console.log(JSON.stringify(plan.review, null, 2));
      logger.warn(
        argv.orphan
          ? 'Remove only verified remaining credentials. No host deletion.'
          : 'All instance data on these hosts will be lost. No backup will be created.',
      );
      logger.info(
        'Independent vaults, recovery keys and shared infrastructure remain and may incur charges.',
      );
      if (!argv.force || argv.all || argv.orphan) {
        const phrase = argv.all ? 'DESTROY ALL' : argv.orphan ? 'CLEAN UP' : 'DELETE';
        const answer = await prompts({
          type: 'text',
          name: 'confirmText',
          message: `Type "${phrase}" to confirm`,
        });
        if (answer.confirmText !== phrase) {
          logger.warn('Destruction cancelled');
          return;
        }
      }
      const complete = await applyDestroy(plans);
      logger.success('Cleanup confirmed for ' + complete.join(', '));
    } catch (error) {
      handleError(error);
    }
  },
};
export default destroyCommand;
