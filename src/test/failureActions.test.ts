import * as assert from 'assert';
import { failureActions, type FailureActionKind } from '../failureActions';
import type { GrimResult } from '../grim';

type Failure = Extract<GrimResult<unknown>, { ok: false }>;

const err = (code: string, extra: Record<string, unknown> = {}): Failure =>
  ({ ok: false, kind: 'error', code, exitCode: 1, message: 'm', ...extra }) as Failure;
const notFoundBinary = { ok: false, kind: 'not-found' } as Failure;
const yes = { canRetry: true };
const no = { canRetry: false };

suite('failureActions', () => {
  test('row 1: missing binary offers install-grim', () => {
    assert.deepStrictEqual(failureActions(notFoundBinary, yes), {
      actions: ['install-grim', 'show-output'],
    });
  });
  test('row 2: anchor-escape gets only show-output', () => {
    assert.deepStrictEqual(failureActions(err('usage', { reason: 'anchor-escape' }), yes), {
      actions: ['show-output'],
      remedy:
        'A recorded path resolves outside its install root, so grim will not read or write through it. Uninstall the artifact and install it again. Files may remain on disk.',
    });
  });
  test('row 3: forceable gets only show-output', () => {
    assert.deepStrictEqual(failureActions(err('conflict', { forceable: true }), yes), {
      actions: ['show-output'],
    });
  });
  test('row 4: no-config offers init-project', () => {
    assert.deepStrictEqual(failureActions(err('not-found', { reason: 'no-config' }), yes), {
      actions: ['init-project', 'show-output'],
    });
  });
  test('row 5: retryable offers retry', () => {
    assert.deepStrictEqual(failureActions(err('x', { retryable: true }), yes), {
      actions: ['retry', 'show-output'],
    });
    assert.deepStrictEqual(failureActions(err('x', { exitCode: 75 }), yes).actions, [
      'retry',
      'show-output',
    ]);
  });
  test('row 6: unavailable offers retry', () => {
    assert.deepStrictEqual(failureActions(err('unavailable'), yes), {
      actions: ['retry', 'show-output'],
    });
  });
  test('row 7: auth offers retry and a login remedy', () => {
    assert.deepStrictEqual(failureActions(err('auth'), yes), {
      actions: ['retry', 'show-output'],
      remedy: 'Run `grim login <registry>` in a terminal, then retry.',
    });
  });
  test('row 8: offline-blocked has a remedy and no extra action', () => {
    assert.deepStrictEqual(failureActions(err('offline-blocked'), yes), {
      actions: ['show-output'],
      remedy: 'grim is in offline mode.',
    });
  });
  test('row 9: anything else gets only show-output', () => {
    assert.deepStrictEqual(failureActions(err('io'), yes), {
      actions: ['show-output'],
    });
  });

  test('canRetry false drops retry on rows 5, 6, 7; auth keeps its remedy', () => {
    assert.deepStrictEqual(failureActions(err('x', { retryable: true }), no).actions, [
      'show-output',
    ]);
    assert.deepStrictEqual(failureActions(err('unavailable'), no).actions, ['show-output']);
    assert.deepStrictEqual(failureActions(err('auth'), no), {
      actions: ['show-output'],
      remedy: 'Run `grim login <registry>` in a terminal, then retry.',
    });
  });

  test('error code not-found (exit 79) is not a missing binary', () => {
    assert.deepStrictEqual(failureActions(err('not-found', { exitCode: 79 }), yes).actions, [
      'show-output',
    ]);
  });

  test('anchor-escape never retries, even with exit 75 and retryable', () => {
    const f = err('x', { reason: ' Anchor-Escape ', exitCode: 75, retryable: true });
    assert.deepStrictEqual(failureActions(f, yes).actions, ['show-output']);
  });

  test('forceable never retries, even when retryable', () => {
    const f = err('x', { forceable: true, retryable: true });
    assert.deepStrictEqual(failureActions(f, yes).actions, ['show-output']);
  });

  test('unknown reason and unknown code fall through', () => {
    assert.deepStrictEqual(failureActions(err('x', { reason: 'something-new' }), yes).actions, [
      'show-output',
    ]);
    assert.deepStrictEqual(failureActions(err('brand-new'), yes).actions, ['show-output']);
  });

  test('safety sweep: only known kinds, show-output last, at most three', () => {
    const allowed: FailureActionKind[] = ['install-grim', 'init-project', 'retry', 'show-output'];
    const failures = [
      notFoundBinary,
      err('x', { reason: 'anchor-escape', exitCode: 75 }),
      err('x', { forceable: true, retryable: true }),
      err('x', { reason: 'no-config' }),
      err('x', { retryable: true }),
      err('unavailable'),
      err('auth'),
      err('offline-blocked'),
      err('brand-new'),
    ];
    for (const f of failures) {
      for (const opts of [yes, no]) {
        const { actions } = failureActions(f, opts);
        assert.ok(actions.length <= 3);
        assert.strictEqual(actions[actions.length - 1], 'show-output');
        assert.ok(actions.every((a) => allowed.includes(a)));
      }
    }
  });
});
