import { promises as fs } from 'node:fs';

import type { DirectoryEntry, FileStat, WickerFileSystem } from './fileSystem.js';

/**
 * Real-disk implementation.
 *
 * Node accepts forward slashes on Windows, so the engine's posix-normalized
 * paths are passed straight through with no per-platform branching.
 */
/** Hard ceiling on files read into UTF-16 memory by the engine. */
const MAX_READ_BYTES = 16 * 1024 * 1024;

export class NodeFileSystem implements WickerFileSystem {
  async readFile(absolutePath: string): Promise<string | undefined> {
    if (absolutePath.includes('\0')) {
      return undefined;
    }
    let handle: fs.FileHandle | undefined;
    try {
      handle = await fs.open(absolutePath, 'r');
      const stats = await handle.stat();
      if (!stats.isFile() || stats.size > MAX_READ_BYTES) {
        return undefined;
      }
      const bytes = await handle.readFile();
      if (bytes.byteLength > MAX_READ_BYTES) {
        return undefined;
      }
      return bytes.toString('utf8');
    } catch (error) {
      if (isMissingOrUnreadable(error)) {
        return undefined;
      }
      throw error;
    } finally {
      await handle?.close();
    }
  }

  async stat(absolutePath: string): Promise<FileStat | undefined> {
    if (absolutePath.includes('\0')) {
      return undefined;
    }
    try {
      const stats = await fs.stat(absolutePath);
      if (stats.isDirectory()) {
        return { type: 'directory' };
      }
      if (stats.isFile()) {
        return { type: 'file' };
      }
      // Sockets, FIFOs and the like are not things Wicker indexes.
      return undefined;
    } catch (error) {
      if (isMissingOrUnreadable(error)) {
        return undefined;
      }
      throw error;
    }
  }

  async readDirectory(absolutePath: string): Promise<readonly DirectoryEntry[]> {
    if (absolutePath.includes('\0')) {
      return [];
    }
    let entries;
    try {
      entries = await fs.readdir(absolutePath, { withFileTypes: true });
    } catch (error) {
      if (isMissingOrUnreadable(error)) {
        return [];
      }
      throw error;
    }

    const result: DirectoryEntry[] = [];
    for (const entry of entries) {
      if (entry.isDirectory()) {
        result.push({ name: entry.name, type: 'directory' });
      } else if (entry.isFile()) {
        result.push({ name: entry.name, type: 'file' });
      }
      // Symlinks report as neither; they are resolved by a follow-up stat only
      // when something actually asks for the entry, so a broken link in
      // vendor/ cannot abort an index build.
    }
    return result;
  }
}

/**
 * Errors that mean "there is nothing usable here", as opposed to a real fault.
 *
 * ENOTDIR appears when a path component is a file, which happens routinely
 * while probing candidate template paths. EPERM and EACCES appear on Windows
 * for locked or protected entries and should not abort an index build.
 */
function isMissingOrUnreadable(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  return (
    code === 'ENOENT' ||
    code === 'ENOTDIR' ||
    code === 'EISDIR' ||
    code === 'EACCES' ||
    code === 'EPERM' ||
    code === 'EBUSY' ||
    code === 'EMFILE' ||
    code === 'ENFILE' ||
    code === 'ELOOP' ||
    code === 'ENAMETOOLONG' ||
    code === 'EINVAL' ||
    code === 'ERR_INVALID_ARG_VALUE' ||
    code === 'ERR_FS_FILE_TOO_LARGE' ||
    code === 'ERR_STRING_TOO_LONG'
  );
}
