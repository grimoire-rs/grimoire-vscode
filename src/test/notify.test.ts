import * as assert from 'assert';
import * as vscode from 'vscode';
import type { GrimResult } from '../grim';
import {
  _statusState,
  guardHandler,
  notifyError,
  onBusyChange,
  reportGrimFailure,
  runWithStatusProgress,
} from '../notify';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

suite('notify', () => {
  test('notifyError without dedupe always shows, even for identical repeats', () => {
    // Unique per run so prior tests' lastMessage can't interfere.
    const msg = `err-${Date.now()}-plain`;
    assert.strictEqual(notifyError(msg), true, 'first shows');
    assert.strictEqual(notifyError(msg), true, 'identical repeat still shows (user action)');
  });

  test('notifyError with dedupe swallows an identical message within the window', () => {
    const msg = `err-${Date.now()}-dedupe`;
    assert.strictEqual(notifyError(msg, { dedupe: true }), true, 'first shows');
    assert.strictEqual(notifyError(msg, { dedupe: true }), false, 'repeat swallowed');
    assert.strictEqual(
      notifyError(`${msg}-different`, { dedupe: true }),
      true,
      'different always shows',
    );
    assert.strictEqual(
      notifyError(msg, { dedupe: true }),
      true,
      'a different intervening message resets dedupe',
    );
  });

  test('a plain notifyError arms the dedupe for a background echo of the same failure', () => {
    const msg = `err-${Date.now()}-echo`;
    assert.strictEqual(notifyError(msg), true, 'user action shows');
    assert.strictEqual(notifyError(msg, { dedupe: true }), false, 'background echo swallowed');
  });

  test('notifyError dedupe window expires: the same message shows again after it', async () => {
    const msg = `err-${Date.now()}-window`;
    assert.strictEqual(notifyError(msg, { dedupe: true, windowMs: 50 }), true);
    assert.strictEqual(notifyError(msg, { dedupe: true, windowMs: 50 }), false, 'inside window');
    await sleep(60);
    assert.strictEqual(
      notifyError(msg, { dedupe: true, windowMs: 50 }),
      true,
      'shows again once the window has passed',
    );
  });

  test('runWithStatusProgress refcounts: latest title wins, hides on the last settle', async () => {
    let releaseA: () => void = () => {};
    let releaseB: () => void = () => {};
    const a = runWithStatusProgress('First', () => new Promise<void>((r) => (releaseA = r)));
    assert.deepStrictEqual(_statusState().visible, true);
    assert.ok(_statusState().text.includes('First'));
    assert.strictEqual(_statusState().refs, 1);

    const b = runWithStatusProgress('Second', () => new Promise<void>((r) => (releaseB = r)));
    assert.strictEqual(_statusState().refs, 2);
    assert.ok(_statusState().text.includes('Second'), 'most recent title shown');

    releaseA();
    await a;
    assert.strictEqual(_statusState().refs, 1, 'still visible while one runs');
    assert.strictEqual(_statusState().visible, true);

    releaseB();
    await b;
    assert.strictEqual(_statusState().refs, 0);
    assert.strictEqual(_statusState().visible, false, 'hides when the last settles');
  });

  test('onBusyChange locks on the first run and unlocks only after the last settles', async () => {
    const seen: (string | null)[] = [];
    const sub = onBusyChange((busy) => seen.push(busy));
    try {
      let releaseA: () => void = () => {};
      let releaseB: () => void = () => {};
      const a = runWithStatusProgress('Installing', () => new Promise<void>((r) => (releaseA = r)));
      // A nested run (a forced retry inside an install) must NOT re-announce —
      // the views would unlock as soon as the inner one settles.
      const b = runWithStatusProgress(
        'Overwriting',
        () => new Promise<void>((r) => (releaseB = r)),
      );
      assert.deepStrictEqual(seen, ['Installing'], 'one lock for the whole burst');

      releaseB();
      await b;
      assert.deepStrictEqual(seen, ['Installing'], 'still locked while the outer run holds grim');

      releaseA();
      await a;
      assert.deepStrictEqual(seen, ['Installing', null], 'unlocks once nothing is in flight');
    } finally {
      sub.dispose();
    }
  });

  test('onBusyChange stops firing once disposed', async () => {
    const seen: (string | null)[] = [];
    onBusyChange((busy) => seen.push(busy)).dispose();
    await runWithStatusProgress('Updating', () => Promise.resolve());
    assert.deepStrictEqual(seen, []);
  });

  suite('actions', () => {
    type Failure = Extract<GrimResult<unknown>, { ok: false }>;
    let n = 0;
    const uniq = (tag: string): string => `act-${Date.now()}-${n++}-${tag}`;
    const err = (over: Partial<Extract<Failure, { kind: 'error' }>>, message: string): Failure => ({
      ok: false,
      kind: 'error',
      code: 'internal',
      exitCode: 1,
      message,
      ...over,
    });

    /** Stubs the toast (resolving `pick`) and executeCommand; restores both. */
    async function withStubs(
      pick: (items: string[]) => string | undefined,
      body: (seen: { messages: string[]; items: string[][]; commands: string[] }) => Promise<void>,
    ): Promise<void> {
      const win = vscode.window as unknown as { showErrorMessage: unknown };
      const cmds = vscode.commands as unknown as { executeCommand: unknown };
      const origWin = win.showErrorMessage;
      const origCmd = cmds.executeCommand;
      const seen = { messages: [] as string[], items: [] as string[][], commands: [] as string[] };
      win.showErrorMessage = async (message: string, ...items: string[]) => {
        seen.messages.push(message);
        seen.items.push(items);
        return pick(items);
      };
      cmds.executeCommand = async (command: string) => {
        seen.commands.push(command);
      };
      try {
        await body(seen);
      } finally {
        win.showErrorMessage = origWin;
        cmds.executeCommand = origCmd;
      }
    }

    const fakeOutput = (lines: string[]): vscode.OutputChannel =>
      ({ appendLine: (s: string) => lines.push(s) }) as unknown as vscode.OutputChannel;

    test('no actions: showErrorMessage gets the message and no items', async () => {
      await withStubs(
        () => undefined,
        async (seen) => {
          const msg = uniq('plain');
          notifyError(msg);
          notifyError(uniq('empty'), { actions: [] });
          assert.strictEqual(seen.messages[0], msg);
          assert.deepStrictEqual(seen.items, [[], []]);
        },
      );
    });

    test('two actions: labels in order, the picked one runs once', async () => {
      const ran: string[] = [];
      await withStubs(
        (items) => items[1],
        async (seen) => {
          notifyError(uniq('two'), {
            actions: [
              { label: 'A', run: () => ran.push('A') },
              { label: 'B', run: () => ran.push('B') },
            ],
          });
          await sleep(10);
          assert.deepStrictEqual(seen.items, [['A', 'B']]);
          assert.deepStrictEqual(ran, ['B']);
        },
      );
    });

    test('a dismissed toast runs nothing', async () => {
      const ran: string[] = [];
      await withStubs(
        () => undefined,
        async () => {
          notifyError(uniq('dismiss'), { actions: [{ label: 'A', run: () => ran.push('A') }] });
          await sleep(10);
          assert.deepStrictEqual(ran, []);
        },
      );
    });

    test('a throwing or rejecting run leaves no unhandled rejection', async () => {
      const fired: unknown[] = [];
      const listener = (reason: unknown): void => {
        fired.push(reason);
      };
      process.on('unhandledRejection', listener);
      try {
        for (const run of [
          () => {
            throw new Error('sync boom');
          },
          () => Promise.reject(new Error('async boom')),
        ]) {
          await withStubs(
            (items) => items[0],
            async () => {
              notifyError(uniq('boom'), { actions: [{ label: 'A', run }] });
              await sleep(20);
            },
          );
        }
        await sleep(20);
        assert.deepStrictEqual(fired, []);
      } finally {
        process.off('unhandledRejection', listener);
      }
    });

    test('dedupe still swallows an identical repeat when actions are given', async () => {
      await withStubs(
        () => undefined,
        async (seen) => {
          const msg = uniq('dd');
          const actions = [{ label: 'A', run: () => undefined }];
          assert.strictEqual(notifyError(msg, { dedupe: true, actions }), true);
          assert.strictEqual(notifyError(msg, { dedupe: true, actions }), false);
          assert.strictEqual(seen.messages.length, 1);
        },
      );
    });

    test('reportGrimFailure picks buttons from the failure', async () => {
      const retry = (): void => {};
      const cases: [string, Failure, boolean, string[], string?][] = [
        ['not-found', { ok: false, kind: 'not-found' }, false, ['Install grim', 'Show Output']],
        [
          'no-config',
          err({ reason: 'no-config' }, 'x'),
          false,
          ['Initialize Project', 'Show Output'],
        ],
        ['75 + retry', err({ exitCode: 75 }, 'x'), true, ['Retry', 'Show Output']],
        ['75 no retry', err({ exitCode: 75 }, 'x'), false, ['Show Output']],
        [
          'auth',
          err({ code: 'auth' }, 'denied'),
          true,
          ['Retry', 'Show Output'],
          'Run `grim login <registry>` in a terminal, then retry.',
        ],
        [
          'offline',
          err({ code: 'offline-blocked' }, 'blocked'),
          false,
          ['Show Output'],
          'grim is in offline mode.',
        ],
        [
          'anchor-escape',
          err({ reason: 'anchor-escape', exitCode: 75 }, 'x'),
          true,
          ['Show Output'],
        ],
        ['forceable', err({ forceable: true }, 'x'), true, ['Show Output']],
      ];
      for (const [name, failure, withRetry, labels, tail] of cases) {
        await withStubs(
          () => undefined,
          async (seen) => {
            reportGrimFailure(
              failure,
              fakeOutput([]),
              undefined,
              withRetry ? { retry } : undefined,
            );
            assert.deepStrictEqual(seen.items, [labels], name);
            if (tail !== undefined) {
              assert.ok((seen.messages[0] ?? '').endsWith(tail), `${name}: ${seen.messages[0]}`);
            }
          },
        );
      }
    });

    test('clicking a label runs the matching command or the retry closure once', async () => {
      const cases: [string, Failure, string][] = [
        ['Install grim', { ok: false, kind: 'not-found' }, 'grimoire.installGrim'],
        ['Initialize Project', err({ reason: 'no-config' }, 'x'), 'grimoire.initProject'],
        ['Show Output', err({}, 'x'), 'grimoire.showOutput'],
      ];
      for (const [label, failure, command] of cases) {
        await withStubs(
          (items) => items.find((i) => i === label),
          async (seen) => {
            reportGrimFailure(failure, fakeOutput([]));
            await sleep(10);
            assert.deepStrictEqual(seen.commands, [command], label);
          },
        );
      }
      let retried = 0;
      await withStubs(
        (items) => items.find((i) => i === 'Retry'),
        async (seen) => {
          reportGrimFailure(err({ exitCode: 75 }, 'x'), fakeOutput([]), undefined, {
            retry: () => retried++,
          });
          await sleep(10);
          assert.strictEqual(retried, 1);
          assert.deepStrictEqual(seen.commands, []);
        },
      );
    });

    test('a Retry that rejects is logged and toasted once, with no unhandled rejection', async () => {
      const fired: unknown[] = [];
      const listener = (reason: unknown): void => {
        fired.push(reason);
      };
      process.on('unhandledRejection', listener);
      const lines: string[] = [];
      try {
        await withStubs(
          (items) => items.find((i) => i === 'Retry'),
          async (seen) => {
            reportGrimFailure(err({ exitCode: 75 }, uniq('rt')), fakeOutput(lines), undefined, {
              retry: () => Promise.reject(new Error('retry boom')),
            });
            await sleep(30);
            assert.strictEqual(lines.filter((l) => l.startsWith('error: retry:')).length, 1);
            assert.strictEqual(
              seen.messages.filter((m) => m.includes('retry failed')).length,
              1,
              JSON.stringify(seen.messages),
            );
          },
        );
        await sleep(20);
        assert.deepStrictEqual(fired, []);
      } finally {
        process.off('unhandledRejection', listener);
      }
    });

    test('reportGrimFailure logs the message and arms the dedupe', async () => {
      await withStubs(
        () => undefined,
        async (seen) => {
          const lines: string[] = [];
          const message = uniq('log');
          reportGrimFailure(err({}, message), fakeOutput(lines), 'grim add');
          assert.deepStrictEqual(lines, [`error: ${message}`]);
          assert.strictEqual(seen.messages[0], `Grimoire: grim add: ${message}`);
          assert.strictEqual(notifyError(seen.messages[0], { dedupe: true }), false);
        },
      );
    });

    suite('guardHandler', () => {
      const failures: [string, () => unknown][] = [
        [
          'sync throw',
          () => {
            throw new Error('boom');
          },
        ],
        ['rejected promise', () => Promise.reject(new Error('boom'))],
      ];

      for (const [name, run] of failures) {
        test(`${name}: one toast with Show Output, one output line, no unhandled rejection`, async () => {
          const fired: unknown[] = [];
          const listener = (reason: unknown): void => {
            fired.push(reason);
          };
          process.on('unhandledRejection', listener);
          try {
            await withStubs(
              () => undefined,
              async (seen) => {
                const lines: string[] = [];
                guardHandler(fakeOutput(lines), 'sidebar action', run);
                await sleep(20);
                assert.deepStrictEqual(seen.items, [['Show Output']]);
                assert.strictEqual(lines.length, 1);
                assert.ok(lines[0]?.startsWith('error: sidebar action: '), lines[0]);
                assert.deepStrictEqual(fired, []);
              },
            );
          } finally {
            process.off('unhandledRejection', listener);
          }
        });
      }

      test('a handler that succeeds shows nothing and logs nothing', async () => {
        await withStubs(
          () => undefined,
          async (seen) => {
            const lines: string[] = [];
            guardHandler(fakeOutput(lines), 'details action', () => Promise.resolve());
            guardHandler(fakeOutput(lines), 'details action', () => 1);
            await sleep(20);
            assert.deepStrictEqual(seen.messages, []);
            assert.deepStrictEqual(lines, []);
          },
        );
      });

      test('the toast never carries the exception text, the output does', async () => {
        await withStubs(
          () => undefined,
          async (seen) => {
            const lines: string[] = [];
            guardHandler(fakeOutput(lines), 'settings action', () => {
              throw new Error('[x](command:evil)');
            });
            assert.strictEqual(seen.messages.length, 1);
            assert.ok(!(seen.messages[0] ?? '').includes('evil'), seen.messages[0]);
            assert.ok(!(seen.messages[0] ?? '').includes(']('), seen.messages[0]);
            assert.strictEqual(
              seen.messages[0],
              'Grimoire: settings action failed. See the output for details.',
            );
            assert.ok((lines[0] ?? '').includes('[x](command:evil)'), lines[0]);
          },
        );
      });

      test('Show Output runs grimoire.showOutput', async () => {
        await withStubs(
          (items) => items[0],
          async (seen) => {
            guardHandler(fakeOutput([]), 'sidebar action', () => {
              throw new Error('x');
            });
            await sleep(20);
            assert.deepStrictEqual(seen.commands, ['grimoire.showOutput']);
          },
        );
      });
    });

    test('a message with a command link is neutralised in the toast', async () => {
      await withStubs(
        () => undefined,
        async (seen) => {
          reportGrimFailure(err({}, uniq('[x](command:evil)')), fakeOutput([]));
          assert.ok(!(seen.messages[0] ?? '').includes(']('), seen.messages[0]);
        },
      );
    });
  });
});
