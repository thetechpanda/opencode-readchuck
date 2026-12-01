import { describe, expect, test } from 'bun:test';

import { normalizeGrepInput } from './grep/tools/grep/normalize';
import { normalizeGlobInputAsync } from './glob/tools/glob/normalize';
import { isAllowedDownloadHost } from './grep/tools/grep/rg-release';

// --- G3: smart_case + case_sensitive:false precedence ------------------------

describe('G3: smart_case with case_sensitive:false is rejected', () => {
  const baseArgs = { pattern: 'test' };
  const baseContext = { directory: '/tmp', worktree: '/tmp' };

  test('throws when smart_case:true and case_sensitive:false', () => {
    expect(() =>
      normalizeGrepInput(
        { ...baseArgs, smart_case: true, case_sensitive: false } as never,
        baseContext as never,
      ),
    ).toThrow('smart_case cannot be combined with case_sensitive: false');
  });

  test('allows smart_case:true with case_sensitive defaulting to true', () => {
    const result = normalizeGrepInput(
      { ...baseArgs, smart_case: true } as never,
      baseContext as never,
    );
    expect(result.smartCase).toBe(true);
    expect(result.caseSensitive).toBe(true);
  });

  test('allows case_sensitive:false without smart_case', () => {
    const result = normalizeGrepInput(
      { ...baseArgs, case_sensitive: false } as never,
      baseContext as never,
    );
    expect(result.caseSensitive).toBe(false);
    expect(result.smartCase).toBe(false);
  });
});

// --- G4: sort_by enum validation ---------------------------------------------

describe('G4: grep sort_by validation', () => {
  const baseArgs = { pattern: 'test' };
  const baseContext = { directory: '/tmp', worktree: '/tmp' };

  test('accepts valid sort_by values', () => {
    for (const sortBy of ['none', 'path', 'mtime'] as const) {
      const result = normalizeGrepInput(
        { ...baseArgs, sort_by: sortBy } as never,
        baseContext as never,
      );
      expect(result.sortBy).toBe(sortBy);
    }
  });

  test('rejects invalid sort_by values', () => {
    expect(() =>
      normalizeGrepInput(
        { ...baseArgs, sort_by: 'invalid' } as never,
        baseContext as never,
      ),
    ).toThrow('sort_by must be one of: none, path, mtime');
  });

  test('defaults to none when sort_by is omitted', () => {
    const result = normalizeGrepInput(
      baseArgs as never,
      baseContext as never,
    );
    expect(result.sortBy).toBe('none');
  });
});

describe('G4: glob sort_by validation', () => {
  const baseArgs = { pattern: '*.ts' };
  const baseContext = { directory: '/tmp', worktree: '/tmp' };

  test('accepts valid sort_by values', async () => {
    for (const sortBy of ['mtime', 'path', 'none'] as const) {
      const result = await normalizeGlobInputAsync(
        { ...baseArgs, sort_by: sortBy } as never,
        baseContext as never,
      );
      expect(result.sortBy).toBe(sortBy);
    }
  });

  test('rejects invalid sort_by values', async () => {
    await expect(
      normalizeGlobInputAsync(
        { ...baseArgs, sort_by: 'invalid' } as never,
        baseContext as never,
      ),
    ).rejects.toThrow('sort_by must be one of: mtime, path, none');
  });

  test('defaults to mtime when sort_by is omitted', async () => {
    const result = await normalizeGlobInputAsync(
      baseArgs as never,
      baseContext as never,
    );
    expect(result.sortBy).toBe('mtime');
  });
});

// --- G5: redirect origin allowlist -------------------------------------------

describe('G5: isAllowedDownloadHost', () => {
  test('allowed GitHub hosts pass', () => {
    expect(isAllowedDownloadHost('https://github.com/ripgrep/ripgrep/archive/v13.0.0.tar.gz')).toBe(true);
    expect(isAllowedDownloadHost('https://api.github.com/repos/BurntSushi/ripgrep/releases/latest')).toBe(true);
    expect(isAllowedDownloadHost('https://objects.githubusercontent.com/github-production-release-asset/132917824')).toBe(true);
    expect(isAllowedDownloadHost('https://release-assets.githubusercontent.com/github-production-release-asset/132917824')).toBe(true);
    expect(isAllowedDownloadHost('https://codeload.github.com/BurntSushi/ripgrep/tar.gz/refs/tags/13.0.0')).toBe(true);
  });

  test('disallowed hosts fail', () => {
    expect(isAllowedDownloadHost('https://evil.example.com/malicious.tar.gz')).toBe(false);
    expect(isAllowedDownloadHost('https://github.evil.com/malicious.tar.gz')).toBe(false);
    expect(isAllowedDownloadHost('https://notgithub.com/release.tar.gz')).toBe(false);
  });

  test('non-https scheme fails', () => {
    expect(isAllowedDownloadHost('http://github.com/ripgrep/ripgrep/archive/v13.0.0.tar.gz')).toBe(false);
    expect(isAllowedDownloadHost('ftp://github.com/ripgrep/ripgrep/archive/v13.0.0.tar.gz')).toBe(false);
  });

  test('relative or invalid URL fails', () => {
    expect(isAllowedDownloadHost('/relative/path.tar.gz')).toBe(false);
    expect(isAllowedDownloadHost('not-a-url')).toBe(false);
    expect(isAllowedDownloadHost('')).toBe(false);
  });
});
