import * as assert from 'assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  MINIMUM_GRIM_VERSION,
  PAGING_GRIM_VERSION,
  REGISTRY_EDIT_GRIM_VERSION,
  CONSENT_GRIM_VERSION,
  RELEASE_PAGE,
  SKIP_VERSION,
  UPDATE_GRIM,
  VIEW_RELEASE,
  extract,
  findBinary,
  grimTooOld,
  isNewerVersion,
  latestVersion,
  parseSha256,
  selectAsset,
  sha256Hex,
  supportsConsentCommand,
  supportsPaging,
  supportsRegistryEditing,
  targetTriple,
  tooOldMessage,
  updateDecision,
  type DistManifest,
} from '../installer';

// Mirrors the real cargo-dist manifest layout (grimoire-<triple>.tar.xz today,
// tar.gz planned — selection must not depend on the extension).
function manifest(extension: string): DistManifest {
  const triples = [
    'x86_64-unknown-linux-gnu',
    'aarch64-unknown-linux-gnu',
    'x86_64-apple-darwin',
    'aarch64-apple-darwin',
  ];
  const artifacts: DistManifest['artifacts'] = {};
  for (const triple of triples) {
    artifacts[`grimoire-${triple}.${extension}`] = {
      kind: 'executable-zip',
      target_triples: [triple],
    };
    artifacts[`grimoire-${triple}.${extension}.sha256`] = { kind: 'checksum' };
  }
  artifacts['grimoire-x86_64-pc-windows-msvc.zip'] = {
    kind: 'executable-zip',
    target_triples: ['x86_64-pc-windows-msvc'],
  };
  artifacts['grimoire-installer.sh'] = { kind: 'installer' };
  artifacts['dist-manifest.json'] = { kind: 'unknown' };
  return { artifacts };
}

suite('installer asset selection', () => {
  test('targetTriple map covers supported platforms', () => {
    assert.strictEqual(targetTriple('linux', 'x64'), 'x86_64-unknown-linux-gnu');
    assert.strictEqual(targetTriple('linux', 'arm64'), 'aarch64-unknown-linux-gnu');
    assert.strictEqual(targetTriple('darwin', 'x64'), 'x86_64-apple-darwin');
    assert.strictEqual(targetTriple('darwin', 'arm64'), 'aarch64-apple-darwin');
    assert.strictEqual(targetTriple('win32', 'x64'), 'x86_64-pc-windows-msvc');
    assert.strictEqual(targetTriple('freebsd', 'x64'), undefined);
  });

  test('selects tar.xz assets (today)', () => {
    const asset = selectAsset(manifest('tar.xz'), 'linux', 'x64');
    assert.deepStrictEqual(asset, {
      name: 'grimoire-x86_64-unknown-linux-gnu.tar.xz',
      checksumName: 'grimoire-x86_64-unknown-linux-gnu.tar.xz.sha256',
    });
  });

  test('selects tar.gz assets (future switch)', () => {
    const asset = selectAsset(manifest('tar.gz'), 'darwin', 'arm64');
    assert.deepStrictEqual(asset, {
      name: 'grimoire-aarch64-apple-darwin.tar.gz',
      checksumName: 'grimoire-aarch64-apple-darwin.tar.gz.sha256',
    });
  });

  test('selects windows zip', () => {
    const asset = selectAsset(manifest('tar.xz'), 'win32', 'x64');
    assert.strictEqual(asset?.name, 'grimoire-x86_64-pc-windows-msvc.zip');
  });

  test('unknown platform yields undefined', () => {
    assert.strictEqual(selectAsset(manifest('tar.xz'), 'sunos', 'x64'), undefined);
  });

  test('an artifact key with a path separator is never selected', () => {
    // The key is remote data that installGrim joins onto the staging dir and
    // interpolates into the download URL — one carrying `..` or `/` would write
    // outside the extension's storage. Skipped, so selection falls through to
    // the honest "no asset for this platform" error.
    for (const key of [
      '../../../../tmp/evil.tar.xz',
      'nested/grimoire-x86_64-unknown-linux-gnu.tar.xz',
      '..grimoire.tar.xz',
    ]) {
      const hostile: DistManifest = {
        artifacts: {
          [key]: { kind: 'executable-zip', target_triples: ['x86_64-unknown-linux-gnu'] },
        },
      };
      assert.strictEqual(selectAsset(hostile, 'linux', 'x64'), undefined, key);
    }
  });

  test('installer scripts and checksums are never selected', () => {
    const asset = selectAsset(manifest('tar.xz'), 'linux', 'arm64');
    assert.ok(asset && !asset.name.endsWith('.sh') && !asset.name.endsWith('.sha256'));
  });
});

suite('installer update check', () => {
  test('latestVersion prefers releases[].app_version', () => {
    const doc: DistManifest = {
      announcement_tag: 'v9.9.9',
      releases: [{ app_name: 'grimoire', app_version: '0.9.1' }],
      artifacts: {},
    };
    assert.strictEqual(latestVersion(doc), '0.9.1');
  });

  test('latestVersion falls back to the announcement tag (both cargo-dist styles)', () => {
    assert.strictEqual(latestVersion({ announcement_tag: 'v0.9.1', artifacts: {} }), '0.9.1');
    assert.strictEqual(latestVersion({ announcement_tag: 'grim-v0.9.1', artifacts: {} }), '0.9.1');
  });

  test('latestVersion picks the grim entry in a multi-app manifest', () => {
    const doc: DistManifest = {
      releases: [
        { app_name: 'other-tool', app_version: '9.9.9' },
        { app_name: 'grimoire', app_version: '0.9.1' },
      ],
      artifacts: {},
    };
    assert.strictEqual(latestVersion(doc), '0.9.1');
  });

  test('latestVersion bounds a pathological announcement tag (no ReDoS hang)', () => {
    // A long digits-only tag would backtrack O(n²) against the unanchored
    // regex; the slice bound keeps it linear. Assert it returns fast + safe.
    const doc: DistManifest = { announcement_tag: '9'.repeat(100000), artifacts: {} };
    const started = Date.now();
    assert.strictEqual(latestVersion(doc), undefined);
    assert.ok(Date.now() - started < 100, 'latestVersion must not hang on a long tag');
  });

  test('latestVersion is undefined without version fields (today’s selection manifest)', () => {
    assert.strictEqual(latestVersion(manifest('tar.gz')), undefined);
    assert.strictEqual(latestVersion({ announcement_tag: 'nightly', artifacts: {} }), undefined);
  });

  test('isNewerVersion compares three numeric components', () => {
    assert.strictEqual(isNewerVersion('0.10.0', '0.9.0'), true);
    assert.strictEqual(isNewerVersion('1.0.0', '0.9.9'), true);
    assert.strictEqual(isNewerVersion('0.9.1', '0.9.0'), true);
    assert.strictEqual(isNewerVersion('0.9.0', '0.9.0'), false);
    assert.strictEqual(isNewerVersion('0.9.0', '0.10.0'), false);
  });

  test('isNewerVersion tolerates garbage and pre-release suffixes', () => {
    assert.strictEqual(isNewerVersion('garbage', 'also-garbage'), false);
    assert.strictEqual(isNewerVersion('', '0.9.0'), false);
    // Suffixes don't crash; the numeric core decides.
    assert.strictEqual(isNewerVersion('0.10.0-rc.1', '0.9.0'), true);
    assert.strictEqual(isNewerVersion('0.9.0-rc.1', '0.9.0'), false);
  });

  test('grimTooOld gates on MINIMUM_GRIM_VERSION and treats an unparseable version as too old', () => {
    assert.strictEqual(grimTooOld(MINIMUM_GRIM_VERSION), false, 'the floor itself is supported');
    assert.strictEqual(grimTooOld('0.9.0'), true);
    assert.strictEqual(grimTooOld('0.9.1'), true);
    assert.strictEqual(grimTooOld('99.0.0'), false);
    // A grim that can't state a version can't be trusted to speak the contract.
    assert.strictEqual(grimTooOld(''), true);
    assert.strictEqual(grimTooOld('garbage'), true);
  });

  // B6: the `forceable`/`anchor-escape` contract ships in the release that
  // moves MINIMUM_GRIM_VERSION past 0.10.0 — pinned as a literal (not the
  // symbolic constant) because the whole point is that this specific,
  // previously-supported floor must stop being supported.
  test('grimTooOld: the prior 0.10.0 floor now reads as too old (B6 version bump)', () => {
    assert.strictEqual(
      grimTooOld('0.10.0'),
      true,
      'MINIMUM_GRIM_VERSION must move past 0.10.0 for the forceable/anchor-escape contract',
    );
  });

  test('supportsConsentCommand gates on the release that renames hook allow', () => {
    assert.strictEqual(supportsConsentCommand('0.17.1'), false);
    assert.strictEqual(supportsConsentCommand(CONSENT_GRIM_VERSION), true);
    assert.strictEqual(supportsConsentCommand('0.17.2'), true);
    assert.strictEqual(supportsConsentCommand('0.18.0'), true);
    assert.strictEqual(supportsConsentCommand('1.0.0'), true);
    assert.strictEqual(supportsConsentCommand(''), false);
    assert.strictEqual(supportsConsentCommand('garbage'), false);
  });

  test('supportsPaging gates on the release that adds search --limit/--offset', () => {
    assert.strictEqual(supportsPaging(PAGING_GRIM_VERSION), true);
    assert.strictEqual(supportsPaging('0.14.3'), false);
    assert.strictEqual(supportsPaging('garbage'), false);
    assert.strictEqual(supportsPaging(''), false);
    assert.strictEqual(supportsPaging('0.15.1'), true);
    assert.strictEqual(supportsPaging('1.0.0'), true);
  });

  test('supportsRegistryEditing gates on the release that adds the two flags', () => {
    assert.strictEqual(supportsRegistryEditing(REGISTRY_EDIT_GRIM_VERSION), true);
    assert.strictEqual(supportsRegistryEditing('0.12.1'), false, 'the release before it');
    assert.strictEqual(supportsRegistryEditing('0.13.1'), true);
    assert.strictEqual(supportsRegistryEditing('1.0.0'), true);
    assert.strictEqual(supportsRegistryEditing(''), false);
    assert.strictEqual(supportsRegistryEditing('garbage'), false);
  });

  test('supportsRegistryEditing sits ABOVE the floor, so both answers are reachable', () => {
    // If the floor ever reaches it, the gate is dead code and every marker
    // naming this version is due for deletion — which compatMarkers.test.ts
    // turns into a failing test rather than a thing someone remembers.
    assert.strictEqual(
      isNewerVersion(REGISTRY_EDIT_GRIM_VERSION, MINIMUM_GRIM_VERSION),
      true,
      'a gate at or below MINIMUM_GRIM_VERSION can never answer false',
    );
  });

  test('tooOldMessage names the binary that ran, both versions, and a way out', () => {
    const message = tooOldMessage('/usr/local/bin/grim', '0.9.1');
    assert.ok(message.includes('/usr/local/bin/grim'), `names the resolved binary: ${message}`);
    assert.ok(message.includes('0.9.1'), 'names the version that ran');
    assert.ok(message.includes(MINIMUM_GRIM_VERSION), 'names the required version');
    assert.ok(message.includes(RELEASE_PAGE), 'links the releases page');
    assert.ok(message.includes('grimoire.path.executable'), 'names the override setting');
  });

  test('updateDecision offers an in-place update for a managed binary', () => {
    const p = updateDecision({
      latest: '0.10.0',
      current: '0.9.0',
      skipped: undefined,
      managed: true,
    });
    assert.ok(p);
    assert.deepStrictEqual(p.buttons, [UPDATE_GRIM, SKIP_VERSION]);
    assert.ok(p.message.includes('0.10.0') && p.message.includes('0.9.0'));
  });

  test('updateDecision links the release page for a user-managed binary', () => {
    const p = updateDecision({
      latest: '0.10.0',
      current: '0.9.0',
      skipped: undefined,
      managed: false,
    });
    assert.ok(p);
    // Never "Update grim" — the extension must not overwrite a binary it doesn't own.
    assert.deepStrictEqual(p.buttons, [VIEW_RELEASE, SKIP_VERSION]);
  });

  test('updateDecision returns null when not newer, skipped, or missing', () => {
    assert.strictEqual(
      updateDecision({ latest: '0.9.0', current: '0.9.0', skipped: undefined, managed: true }),
      null,
    );
    assert.strictEqual(
      updateDecision({ latest: '0.9.0', current: '0.10.0', skipped: undefined, managed: true }),
      null,
    );
    assert.strictEqual(
      updateDecision({ latest: '0.10.0', current: '0.9.0', skipped: '0.10.0', managed: true }),
      null,
    );
    assert.strictEqual(
      updateDecision({ latest: undefined, current: '0.9.0', skipped: undefined, managed: true }),
      null,
    );
  });
});

suite('installer checksums', () => {
  test('parses bare hex', () => {
    const hex = 'a'.repeat(64);
    assert.strictEqual(parseSha256(`${hex}\n`), hex);
  });

  test('parses "hex  filename" format', () => {
    const hex = 'AB'.repeat(32);
    assert.strictEqual(
      parseSha256(`${hex}  grimoire-x86_64-unknown-linux-gnu.tar.xz`),
      hex.toLowerCase(),
    );
  });

  test('rejects garbage', () => {
    assert.strictEqual(parseSha256('not-a-checksum'), undefined);
    assert.strictEqual(parseSha256(''), undefined);
  });

  test('sha256Hex matches known vector', () => {
    // sha256("abc")
    assert.strictEqual(
      sha256Hex(Buffer.from('abc')),
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  test('mismatch detection', () => {
    const data = Buffer.from('payload');
    assert.notStrictEqual(sha256Hex(data), sha256Hex(Buffer.from('other')));
  });
});

suite('installer extraction', () => {
  test('extracts a tar.gz with the system tar and finds the nested binary', async function () {
    this.timeout(10000);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grim-extract-'));
    try {
      // Build grimoire-x/grim inside an archive, like the release layout.
      const src = path.join(dir, 'src', 'grimoire-x86_64-unknown-linux-gnu');
      fs.mkdirSync(src, { recursive: true });
      fs.writeFileSync(path.join(src, 'grim'), '#!/bin/sh\necho stub\n', { mode: 0o755 });
      const archive = path.join(dir, 'grimoire.tar.gz');
      execFileSync('tar', ['-czf', archive, '-C', path.join(dir, 'src'), '.']);

      const dest = path.join(dir, 'out');
      fs.mkdirSync(dest);
      await extract(archive, dest);
      const found = findBinary(dest, 'grim');
      assert.ok(found, 'grim not found after extraction');
      assert.match(fs.readFileSync(found, 'utf8'), /echo stub/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('extract rejects a missing archive', async () => {
    await assert.rejects(
      () => extract('/nonexistent/archive.tar.gz', os.tmpdir()),
      /tar extraction failed/,
    );
  });

  test('findBinary returns undefined when absent', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grim-empty-'));
    try {
      assert.strictEqual(findBinary(dir, 'grim'), undefined);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
