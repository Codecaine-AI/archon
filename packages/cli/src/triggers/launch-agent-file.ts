import { constants } from 'node:fs';
import {
  link,
  lstat,
  mkdtemp,
  open,
  readlink,
  rename,
  rmdir,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** The file and exact contents that passed ownership checks, or that we just installed. */
export interface PlistSnapshot {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly plist: string;
}

/** Rollback must account for this job too, even though removal did not finish. */
export class UnloadedJobError extends Error {
  constructor(path: string, cause: unknown) {
    const message = cause instanceof Error ? cause.message : String(cause);
    super(`Unloaded the job for ${path}. ${message}`, { cause });
  }
}

/** Read identity and bytes from one regular file. A symlink must never confer ownership. */
export async function readPlistSnapshot(path: string): Promise<PlistSnapshot> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat({ bigint: true });
    if (!info.isFile()) throw new Error('Expected a regular file');
    const bytes = await file.readFile();
    const plist = bytes.toString('utf8');
    if (!bytes.equals(Buffer.from(plist))) throw new Error('Invalid UTF-8');
    return { path, dev: info.dev, ino: info.ino, plist };
  } finally {
    await file.close();
  }
}

export async function assertSamePlist(
  expected: PlistSnapshot,
  path = expected.path
): Promise<void> {
  let actual: PlistSnapshot;
  try {
    actual = await readPlistSnapshot(path);
  } catch (cause) {
    throw new Error(`Cannot verify LaunchAgent ${expected.path} again.`, { cause });
  }
  if (actual.dev !== expected.dev || actual.ino !== expected.ino || actual.plist !== expected.plist)
    throw new Error(`LaunchAgent ${expected.path} changed after it was checked.`);
}

export async function assertPlistAbsent(path: string): Promise<void> {
  try {
    await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  throw new Error(`Another file now occupies ${path}. Left it in place.`);
}

/** Both operations fail if the public name is occupied. macOS link follows symlinks. */
async function restoreDisplacedFile(held: string, path: string): Promise<void> {
  if ((await lstat(held)).isSymbolicLink()) {
    await symlink(await readlink(held, { encoding: 'buffer' }), path);
  } else {
    await link(held, path);
  }
}

/**
 * Never unlink the public name. Move it into a private directory on the same volume,
 * then check what the rename actually captured. A writer can still have an open handle
 * during bootout. On failure, link back exclusively, never rename over a new occupant.
 */
export async function removeMatchingPlist(
  expected: PlistSnapshot,
  bootout?: () => Promise<void>
): Promise<void> {
  await assertSamePlist(expected);
  const { path } = expected;
  const directory = await mkdtemp(join(dirname(path), '.archon-'));
  const held = join(directory, 'saved.plist');
  // Rename onto a regular file so a late directory swap cannot move a whole tree.
  try {
    await writeFile(held, '', { flag: 'wx', mode: 0o600 });
  } catch (cause) {
    await rmdir(directory);
    throw cause;
  }
  let retain = false;
  try {
    await rename(path, held);
    try {
      await assertSamePlist(expected, held);
      if (bootout) {
        await assertPlistAbsent(path);
        await bootout();
        await assertSamePlist(expected, held);
      }
    } catch (cause) {
      try {
        await restoreDisplacedFile(held, path);
      } catch (restoreError) {
        retain = true;
        throw new Error(
          `${cause instanceof Error ? cause.message : String(cause)} Could not restore ${path}. Saved the displaced file at ${held}.`,
          { cause: restoreError }
        );
      }
      throw cause;
    }
  } finally {
    if (!retain) {
      await unlink(held);
      await rmdir(directory);
    }
  }
  await assertPlistAbsent(path);
}
