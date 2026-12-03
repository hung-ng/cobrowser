import fs from 'node:fs/promises';
import path from 'node:path';
import { physicalPath } from './install-transaction.js';
import { acquireDirectoryLock, DirectoryLockTimeout } from './shared/directory-lock.js';

const WAIT_MS = 30_000;
export const SETUP_LOCK_NAME = '.cb-setup-lock';

export async function withSetupLock<T>(
  root: string,
  action: (physicalRoot: string) => Promise<T>,
): Promise<T> {
  let physicalRoot: string;
  let release: () => Promise<void>;
  try {
    physicalRoot = await physicalPath(root);
    await fs.mkdir(physicalRoot, { recursive: true, mode: 0o700 });
    release = await acquireDirectoryLock(
      path.join(physicalRoot, SETUP_LOCK_NAME),
      path.join(physicalRoot, '.cb-setup-waiter-'),
      WAIT_MS,
    );
  } catch (error) {
    if (error instanceof DirectoryLockTimeout) {
      throw new Error(
        `Another cobrowser setup is still running or its lock at ${error.directory} could not be verified; wait for it to finish, then check the lock directory and try setup again.`,
      );
    }
    throw new Error(
      `Could not acquire the setup lock at ${root}; check the home path and directory permissions, then run setup again.`,
    );
  }
  let completed = false;
  try {
    const result = await action(physicalRoot);
    completed = true;
    return result;
  } finally {
    try {
      await release();
    } catch {
      if (completed)
        throw new Error(
          `Could not release the setup lock at ${root}; check directory permissions and run setup again.`,
        );
    }
  }
}
