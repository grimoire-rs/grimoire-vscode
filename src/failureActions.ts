// One place decides which remedies a failed grim call may offer, so every
// notification shows the same buttons for the same failure. The anchor-escape
// and forceable rows come before the retry rows on purpose: those failures can
// carry exit 75 or `retryable`, but retrying cannot fix them and must never be
// offered.
import { isRetryable, type GrimResult } from './grim';

export type FailureActionKind = 'install-grim' | 'init-project' | 'retry' | 'show-output';

export function failureActions(
  failure: Extract<GrimResult<unknown>, { ok: false }>,
  opts: { canRetry: boolean },
): { actions: FailureActionKind[]; remedy?: string } {
  const out = (
    before: FailureActionKind[],
    remedy?: string,
  ): { actions: FailureActionKind[]; remedy?: string } => ({
    actions: [...before.filter((k) => k !== 'retry' || opts.canRetry), 'show-output'],
    ...(remedy === undefined ? {} : { remedy }),
  });

  if (failure.kind === 'not-found') {
    return out(['install-grim']);
  }
  if ((failure.reason ?? '').trim().toLowerCase() === 'anchor-escape') {
    return out(
      [],
      'A recorded path resolves outside its install root, so grim will not read or write through it. Uninstall the artifact and install it again. Files may remain on disk.',
    );
  }
  if (failure.forceable === true) {
    return out([]);
  }
  if (failure.reason === 'no-config') {
    return out(['init-project']);
  }
  if (isRetryable(failure) || failure.code === 'unavailable') {
    return out(['retry']);
  }
  if (failure.code === 'auth') {
    return out(['retry'], 'Run `grim login <registry>` in a terminal, then retry.');
  }
  if (failure.code === 'offline-blocked') {
    return out([], 'grim is in offline mode.');
  }
  return out([]);
}
