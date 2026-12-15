import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { destroyCommand } from '../../src/cli/commands/destroy.js';
const m = vi.hoisted(() => ({ prepare: vi.fn(), apply: vi.fn(), prompt: vi.fn(), error: vi.fn() }));
vi.mock('../../src/operations/destroy.js', () => ({
  prepareDestroy: m.prepare,
  applyDestroy: m.apply,
}));
vi.mock('../../src/cli/utils/errors.js', () => ({ handleError: m.error }));
vi.mock('prompts', () => ({ default: m.prompt }));
const run = (args: object) => destroyCommand.handler({ _: [], $0: 'openclaw-aws', ...args });
beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  m.prepare.mockResolvedValue([{ review: { name: 'alpha', account: '123456789012' } }]);
  m.apply.mockResolvedValue(['alpha']);
});
afterEach(() => vi.restoreAllMocks());
it('reviews before single-host force and never skips failed verification', async () => {
  await run({ force: true });
  expect(console.log).toHaveBeenCalledBefore(m.apply);
  expect(m.prompt).not.toHaveBeenCalled();
  m.prepare.mockRejectedValueOnce(Error('unconfirmed'));
  await run({ force: true });
  expect(m.apply).toHaveBeenCalledOnce();
  expect(m.error).toHaveBeenCalledOnce();
});
it.each([{ all: true }, { orphan: 'uuid' }])(
  'requires explicit approval even with force for %o',
  async (args) => {
    m.prompt.mockResolvedValue({ confirmText: 'DELETE' });
    await run({ ...args, force: true });
    expect(console.log).toHaveBeenCalledBefore(m.prompt);
    expect(m.apply).not.toHaveBeenCalled();
  },
);
it('does not authorize an empty inventory', async () => {
  m.prepare.mockResolvedValue([]);
  await run({ all: true });
  expect(m.prompt).not.toHaveBeenCalled();
  expect(m.apply).not.toHaveBeenCalled();
});
it.each([
  [{}, 'DELETE'],
  [{ all: true }, 'DESTROY ALL'],
  [{ orphan: 'uuid' }, 'CLEAN UP'],
] as const)('applies exactly the reviewed request %o', async (args, confirmText) => {
  m.prompt.mockResolvedValue({ confirmText });
  await run(args);
  expect(m.apply).toHaveBeenCalledWith(await m.prepare.mock.results[0].value);
});
