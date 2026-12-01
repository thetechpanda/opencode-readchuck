import { existsSync } from 'node:fs';
import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createAbortError, throwIfAborted } from '../../utils/abort';
import { probeExecutable } from './cli-probe';

// G5: redirect origin allowlist. After `fetch(url, { redirect: 'follow' })`,
// the FINAL `response.url` host must be one of these GitHub release hosts.
// A malicious CDN or MITM that redirects to an arbitrary host is rejected
// before the body is read.
const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'codeload.github.com',
]);

export function isAllowedDownloadHost(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') return false;
    return ALLOWED_DOWNLOAD_HOSTS.has(parsed.hostname);
  } catch {
    return false;
  }
}

interface RipgrepReleaseAsset {
  name?: string;
  browser_download_url?: string;
  digest?: string;
}

interface RipgrepReleaseResponse {
  tag_name?: string;
  assets?: RipgrepReleaseAsset[];
}

export type ArchiveExtension = 'tar.gz' | 'zip';

interface PlatformCandidate {
  target: string;
  extension: ArchiveExtension;
}

function parseSha256Digest(value: string | undefined): string {
  const normalized = value
    ?.trim()
    .replace(/^sha256:/i, '')
    .toLowerCase();

  if (!normalized || !/^[0-9a-f]{64}$/.test(normalized)) {
    throw new Error(
      'Latest ripgrep release metadata is missing a valid SHA-256 digest.',
    );
  }

  return normalized;
}

async function detectLinuxLibc(signal?: AbortSignal): Promise<'gnu' | 'musl'> {
  const muslLoaders = [
    '/lib/ld-musl-x86_64.so.1',
    '/lib/ld-musl-aarch64.so.1',
    '/usr/glibc-compat/lib/ld-musl-x86_64.so.1',
    '/usr/glibc-compat/lib/ld-musl-aarch64.so.1',
  ];

  if (muslLoaders.some((candidate) => existsSync(candidate))) return 'musl';

  try {
    const result = await probeExecutable(
      'ldd',
      ['--version'],
      signal,
      undefined,
      undefined,
      createAbortError,
    );
    const output = `${result.stdout}\n${result.stderr}`.toLowerCase();

    if (output.includes('musl')) return 'musl';
  } catch (error) {
    if (signal?.aborted) throw error;
  }

  return 'gnu';
}

async function getPlatformCandidates(
  signal?: AbortSignal,
): Promise<PlatformCandidate[]> {
  if (process.platform === 'darwin') {
    if (process.arch === 'arm64') {
      return [{ target: 'aarch64-apple-darwin', extension: 'tar.gz' }];
    }

    if (process.arch === 'x64') {
      return [{ target: 'x86_64-apple-darwin', extension: 'tar.gz' }];
    }

    return [];
  }

  if (process.platform === 'win32') {
    if (process.arch === 'arm64') {
      return [{ target: 'aarch64-pc-windows-msvc', extension: 'zip' }];
    }

    if (process.arch === 'x64') {
      return [{ target: 'x86_64-pc-windows-msvc', extension: 'zip' }];
    }

    return [];
  }

  if (process.platform === 'linux') {
    const libc = await detectLinuxLibc(signal);
    const arch =
      process.arch === 'arm64'
        ? 'aarch64'
        : process.arch === 'x64'
          ? 'x86_64'
          : null;
    if (!arch) return [];
    return (libc === 'musl' ? ['musl', 'gnu'] : ['gnu', 'musl']).map(
      (variant) => ({
        target: `${arch}-unknown-linux-${variant}`,
        extension: 'tar.gz' as const,
      }),
    );
  }

  return [];
}

export async function fetchLatestRelease(
  signal?: AbortSignal,
): Promise<RipgrepReleaseResponse> {
  const response = await fetch(
    'https://api.github.com/repos/BurntSushi/ripgrep/releases/latest',
    {
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': 'opencode-bettergrep',
      },
      redirect: 'follow',
      signal,
    },
  );

  if (!response.ok) {
    throw new Error(
      `Failed to resolve latest ripgrep release: HTTP ${response.status} ${response.statusText}`,
    );
  }

  const payload = (await response.json()) as RipgrepReleaseResponse;
  if (!payload.tag_name || !Array.isArray(payload.assets)) {
    throw new Error('Latest ripgrep release metadata is incomplete.');
  }

  return payload;
}

export async function selectReleaseAsset(
  release: RipgrepReleaseResponse,
  signal?: AbortSignal,
): Promise<{
  asset: RipgrepReleaseAsset;
  version: string;
  archiveSha256: string;
}> {
  const version = release.tag_name?.replace(/^v/i, '');
  if (!version) {
    throw new Error('Latest ripgrep release is missing a version tag.');
  }

  const assets = release.assets ?? [];
  const candidates = await getPlatformCandidates(signal);

  if (candidates.length === 0) {
    throw new Error(
      `Unsupported platform for ripgrep auto-install: ${process.platform}-${process.arch}`,
    );
  }

  for (const candidate of candidates) {
    const expectedName = `ripgrep-${version}-${candidate.target}.${candidate.extension}`;
    const asset = assets.find((item) => item.name === expectedName);

    if (asset?.browser_download_url) {
      return {
        asset,
        version,
        archiveSha256: parseSha256Digest(asset.digest),
      };
    }
  }

  throw new Error(
    `No ripgrep asset is available for ${process.platform}-${process.arch}.`,
  );
}

// G1: streaming download guard — cap the archive at MAX_ARCHIVE_BYTES so a
// malicious or corrupted release cannot exhaust disk. The glob fork's
// downloader is the reference implementation.
const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;

export async function downloadArchive(
  url: string,
  destinationPath: string,
  signal?: AbortSignal,
  maxBytes: number = MAX_ARCHIVE_BYTES,
): Promise<void> {
  const response = await fetch(url, { redirect: 'follow', signal });

  // G5: verify the FINAL URL host after redirects is an allowed GitHub
  // release host. A redirect to an arbitrary host is rejected before the
  // body is read.
  if (!isAllowedDownloadHost(response.url)) {
    throw new Error(
      `Download redirected to a disallowed host: ${response.url}`,
    );
  }

  if (!response.ok) {
    throw new Error(
      `Failed to download ripgrep archive: HTTP ${response.status} ${response.statusText}`,
    );
  }

  let received = 0;
  try {
    const source = response.body
      ? Readable.fromWeb(
          response.body as unknown as import('node:stream/web').ReadableStream<Uint8Array>,
        )
      : Readable.from([]);
    await pipeline(
      source,
      new Transform({
        transform(chunk: Buffer, _encoding, done) {
          received += chunk.length;
          if (received > maxBytes) {
            done(
              new Error(
                `Downloaded archive exceeds size limit of ${maxBytes} bytes: ${destinationPath}`,
              ),
            );
          } else {
            done(null, chunk);
          }
        },
      }),
      createWriteStream(destinationPath),
      { signal },
    );
  } catch (error) {
    await rm(destinationPath, { force: true }).catch(() => undefined);
    throwIfAborted(signal);
    throw error;
  }
}
