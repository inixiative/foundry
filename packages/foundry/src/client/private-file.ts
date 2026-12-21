/**
 * @atlas
 * @kind helper
 * @partOf primitive:secrets
 */
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { dirname } from 'node:path';

const MAX_PRIVATE_BYTES = 65_536;

/**
 * Read a private JSON object without following symlinks: a regular file with one link, owned by
 * this user, mode 0600 or tighter, at most 64 KiB. Errors name `label` and never include the file's contents.
 */
export function readPrivateJson(path: string, label: string): Record<string, unknown> {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP') throw new Error(`${label} is a symlink; refusing to follow it`);
    throw new Error(`${label} cannot be opened (${code ?? 'unknown error'})`);
  }
  let text: string;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`${label} is not a regular file`);
    // The same contract as @inixiative/signet's readPrivateJson: one link, owned by this user.
    if (stat.nlink !== 1) throw new Error(`${label} has other hard links; refusing to read it`);
    if (process.getuid && stat.uid !== process.getuid())
      throw new Error(`${label} is not owned by this user`);
    if ((stat.mode & 0o077) !== 0)
      throw new Error(`${label} mode must be 0600; group/other bits are set`);
    if (stat.size > MAX_PRIVATE_BYTES) throw new Error(`${label} is too large`);
    const buffer = Buffer.alloc(stat.size);
    readSync(fd, buffer, 0, stat.size, 0);
    text = buffer.toString('utf8');
  } finally {
    closeSync(fd);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${label} is not valid JSON`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new Error(`${label} must be a JSON object`);
  return parsed as Record<string, unknown>;
}

/**
 * Replace a file atomically: a fresh file beside it (unique name, created exclusively, never through
 * a symlink, with `mode`), renamed over the old one; the temporary file never outlives a failure.
 * Readers see the old content or the new, never a partial write.
 */
export function writeFileAtomic(path: string, content: string | Uint8Array, mode: number): void {
  const temporary = `${path}.${process.pid}.${Bun.randomUUIDv7()}.tmp`;
  const fd = openSync(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    mode,
  );
  try {
    try {
      if (typeof content === 'string') writeSync(fd, content);
      else writeSync(fd, content);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/** Replace a file atomically with private (0600) content. */
export function writePrivateFile(path: string, content: string): void {
  writeFileAtomic(path, content, 0o600);
}

/** A private JSON file, its directory created 0700 when missing. */
export function writePrivateJson(path: string, value: Record<string, unknown>): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writePrivateFile(path, JSON.stringify(value));
}

/** A private (0700) directory, created when missing. */
export function privateDirectory(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}
