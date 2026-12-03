import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

export class DirectoryLockTimeout extends Error {
  constructor(readonly directory: string) {
    super(`Timed out waiting for ${directory}`);
  }
}

const OWNER = /^owner-([1-9][0-9]*)-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const WAITER = /^([1-9][0-9]*)-[a-z0-9]{6,}$/i;

function hasCode(error: unknown, ...codes: string[]): boolean {
  return Boolean(
    error && typeof error === 'object' && 'code' in error && codes.includes(String(error.code)),
  );
}

async function removeEmpty(directory: string): Promise<void> {
  try {
    await fs.rmdir(directory);
  } catch (error) {
    if (!hasCode(error, 'ENOENT', 'ENOTEMPTY', 'EEXIST')) throw error;
  }
}

async function removeOwner(
  directory: string,
  owner: string,
  identity: { dev: number; ino: number },
): Promise<void> {
  try {
    const directoryStat = await fs.lstat(directory);
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) return;
    const file = path.join(directory, owner);
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.dev !== identity.dev || stat.ino !== identity.ino) return;
    await fs.unlink(file);
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return;
    throw error;
  }
  // A replacement owner publishes a nonempty directory, which rmdir cannot remove.
  await removeEmpty(directory);
}

function processIsGone(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 2_147_483_647) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return hasCode(error, 'ESRCH');
  }
}

async function recoverDeadOwner(directory: string, expectedPid?: number): Promise<void> {
  try {
    const stat = await fs.lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return;
    const entries = await fs.readdir(directory, { withFileTypes: true });
    if (!entries.length) {
      await removeEmpty(directory);
      return;
    }
    if (entries.length !== 1 || !entries[0].isFile()) return;
    const owner = entries[0].name;
    const match = OWNER.exec(owner);
    const pid = Number(match?.[1]);
    if ((expectedPid !== undefined && pid !== expectedPid) || !processIsGone(pid)) return;
    const identity = await fs.lstat(path.join(directory, owner));
    if (identity.isFile() && identity.size === 0) await removeOwner(directory, owner, identity);
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
  }
}

export async function recoverDirectoryLockWaiters(waiterPrefix: string): Promise<void> {
  const directory = path.dirname(waiterPrefix);
  const prefix = path.basename(waiterPrefix);
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
    const match = WAITER.exec(entry.name.slice(prefix.length));
    const pid = Number(match?.[1]);
    if (processIsGone(pid)) await recoverDeadOwner(path.join(directory, entry.name), pid);
  }
}

export async function acquireDirectoryLock(
  directory: string,
  waiterPrefix: string,
  waitMs: number,
): Promise<() => Promise<void>> {
  let candidate: string | undefined;
  let acquired = false;
  try {
    candidate = await fs.mkdtemp(waiterPrefix);
    const owner = `owner-${process.pid}-${randomUUID()}`;
    const marker = path.join(candidate, owner);
    await fs.writeFile(marker, '', { mode: 0o600, flag: 'wx' });
    const identity = await fs.lstat(marker);
    const deadline = performance.now() + waitMs;
    while (true) {
      try {
        // Publishing the marker with the directory leaves no ownerless acquisition window.
        await fs.rename(candidate, directory);
        acquired = true;
        return () => removeOwner(directory, owner, identity);
      } catch (error) {
        if (!hasCode(error, 'EEXIST', 'ENOTEMPTY')) throw error;
      }
      await recoverDeadOwner(directory);
      if (performance.now() >= deadline) throw new DirectoryLockTimeout(directory);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  } finally {
    if (candidate && !acquired)
      await fs.rm(candidate, { recursive: true, force: true }).catch(() => undefined);
  }
}
