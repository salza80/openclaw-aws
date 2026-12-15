import { expect, it } from 'vitest';
import { archiveCleanupJournal } from '../../src/operations/archive.js';
import type { recoveryStore } from '../../src/aws/recovery-store.js';
import { backupId } from '../helpers/fixtures/backup.js';
it('uses exclusive claims even when identical vault writes are idempotent', async () => {
  const rows = new Map<string, unknown>();
  const store = {
    async read(key: string) {
      return rows.has(key) ? { value: rows.get(key) } : undefined;
    },
    async putImmutable(key: string, value: unknown) {
      if (rows.has(key) && JSON.stringify(rows.get(key)) !== JSON.stringify(value))
        throw Error('immutable collision');
      rows.set(key, value);
    },
  } as unknown as ReturnType<typeof recoveryStore>;
  const first = archiveCleanupJournal(store, backupId);
  const second = archiveCleanupJournal(store, backupId);
  const item = { name: '/openclaw/alpha/gateway-token', version: 1 };
  await first.create('delete-0', item);
  await expect(second.create('delete-0', item)).rejects.toThrow(/collision/);
  expect(await second.read('delete-0')).toEqual(item);
  expect(await second.read('deleted-0')).toBeUndefined();
});
