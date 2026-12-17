import { PendingCalls } from './pending-calls';

describe('PendingCalls', () => {
  it('resolves a call on its reply and forwards progress', async () => {
    const calls = new PendingCalls();
    const progress: number[] = [];
    const { id, promise } = calls.open((f) => progress.push(f));
    calls.handle({ id, type: 'progress', fraction: 0.25 });
    calls.handle({ id, type: 'done', value: 7 });
    await expect(promise).resolves.toEqual({ id, type: 'done', value: 7 });
    expect(progress).toEqual([0.25]);
  });

  it('rejects a call on an error reply', async () => {
    const calls = new PendingCalls();
    const { id, promise } = calls.open();
    calls.handle({ id, type: 'error', error: 'boom' });
    await expect(promise).rejects.toThrow('boom');
  });

  it('rejectAll settles every pending call, so awaiting callers reach their finally (RT-8)', async () => {
    const calls = new PendingCalls();
    const a = calls.open().promise;
    const b = calls.open().promise;
    calls.rejectAll(new Error('SAM session disposed'));
    await expect(a).rejects.toThrow('disposed');
    await expect(b).rejects.toThrow('disposed');
    expect(calls.size).toBe(0);
  });

  it('ignores replies for unknown ids', () => {
    const calls = new PendingCalls();
    expect(() => calls.handle({ id: 99, type: 'done' })).not.toThrow();
  });

  it('an aborted call rejects at once with an AbortError, tells the worker, and drops a late reply', async () => {
    const calls = new PendingCalls();
    const abort = new AbortController();
    const told: number[] = [];
    const { id, promise } = calls.open(undefined, abort.signal, (target) => told.push(target));
    abort.abort();
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(told).toEqual([id]);
    expect(calls.size).toBe(0);
    calls.handle({ id, type: 'done' }); // ignored
  });

  it('a call opened on an aborted signal rejects without being registered', async () => {
    const calls = new PendingCalls();
    const abort = new AbortController();
    abort.abort();
    const onAbort = jest.fn();
    await expect(calls.open(undefined, abort.signal, onAbort).promise).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(calls.size).toBe(0);
    expect(onAbort).not.toHaveBeenCalled();
  });

  it("a worker's AbortError reply rejects as an AbortError; a finished call ignores a later abort", async () => {
    const calls = new PendingCalls();
    const a = calls.open();
    calls.handle({ id: a.id, type: 'error', name: 'AbortError', error: 'Cancelled' });
    await expect(a.promise).rejects.toMatchObject({ name: 'AbortError' });
    const abort = new AbortController();
    const onAbort = jest.fn();
    const b = calls.open(undefined, abort.signal, onAbort);
    calls.handle({ id: b.id, type: 'done' });
    await expect(b.promise).resolves.toMatchObject({ type: 'done' });
    abort.abort();
    expect(onAbort).not.toHaveBeenCalled();
  });
});
