import { teamId } from '../openclaw/team-contract.js';
import { validateProjectName } from '../cli/utils/validation.js';

export function creationTags(name: string, id: string) {
  if (validateProjectName(name) !== true) throw new Error('Invalid deployment owner');
  return {
    'openclaw-aws:managed-by': 'openclaw-aws',
    'openclaw-aws:deployment-name': name,
    'openclaw-aws:create-id': teamId(id),
  };
}
