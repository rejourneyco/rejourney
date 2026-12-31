import { afterEach, expect, it, vi } from 'vitest';
import { removeQueuedChunk } from '../sdk/storage.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

it('reopens a closing upload database before issuing the queued request', async () => {
  const remove = vi.fn();
  const stale = {
    transaction() {
      throw new DOMException('Closing', 'InvalidStateError');
    },
  };
  const fresh = { transaction: () => ({ objectStore: () => ({ delete: remove }) }) };
  const connections = [stale, fresh];
  const open = vi.fn(() => {
    const request = { result: connections.shift(), onsuccess: () => {} };
    queueMicrotask(() => request.onsuccess());
    return request;
  });
  vi.stubGlobal('window', {});
  vi.stubGlobal('document', {});
  vi.stubGlobal('indexedDB', { open });
  vi.stubGlobal('IDBRequest', class {});

  await removeQueuedChunk('chunk');
  expect(open).toHaveBeenCalledTimes(2);
  expect(remove).toHaveBeenCalledExactlyOnceWith('chunk');
});
