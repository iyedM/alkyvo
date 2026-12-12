import type { OpfsFileEntry } from '../types/alkyvo';

interface MemoryFileRecord {
  bytes: Uint8Array;
  lastModified: number;
}

const memoryFallbackStore = new Map<string, MemoryFileRecord>();
let cachedRootPromise: Promise<FileSystemDirectoryHandle | null> | null = null;

function normalizePath(rawPath: string): string[] {
  const cleaned = rawPath.replace(/\\/g, '/').trim();
  const parts = cleaned
    .split('/')
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0 && segment !== '.');

  for (const part of parts) {
    if (part === '..') {
      throw new Error(`Invalid OPFS path traversal segment in "${rawPath}"`);
    }
  }
  return parts;
}

function toArrayBufferCopy(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

async function normalizeInputBytes(data: Uint8Array | ArrayBuffer | Blob): Promise<Uint8Array> {
  if (data instanceof Uint8Array) {
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    return copy;
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data.slice(0));
  }
  if (typeof Blob !== 'undefined' && data instanceof Blob) {
    const buf = await data.arrayBuffer();
    return new Uint8Array(buf);
  }
  throw new Error('Unsupported OPFS payload type; expected Uint8Array, ArrayBuffer, or Blob');
}

async function resolveOpfsRoot(): Promise<FileSystemDirectoryHandle | null> {
  if (cachedRootPromise) {
    return cachedRootPromise;
  }

  cachedRootPromise = (async () => {
    if (
      typeof navigator === 'undefined' ||
      !navigator.storage ||
      typeof navigator.storage.getDirectory !== 'function'
    ) {
      return null;
    }
    try {
      const root = await navigator.storage.getDirectory();
      return root;
    } catch {
      return null;
    }
  })();

  return cachedRootPromise;
}

async function resolveParentDirectory(
  root: FileSystemDirectoryHandle,
  segments: string[],
  create: boolean,
): Promise<{ dir: FileSystemDirectoryHandle; fileName: string }> {
  if (segments.length === 0) {
    throw new Error('OPFS file path must not be empty');
  }
  let current = root;
  for (let i = 0; i < segments.length - 1; i++) {
    current = await current.getDirectoryHandle(segments[i], { create });
  }
  return { dir: current, fileName: segments[segments.length - 1] };
}

export async function opfsIsAvailable(): Promise<boolean> {
  const root = await resolveOpfsRoot();
  return root !== null;
}

export async function opfsWriteFile(
  path: string,
  data: Uint8Array | ArrayBuffer | Blob,
): Promise<void> {
  const segments = normalizePath(path);
  if (segments.length === 0) {
    throw new Error('OPFS write path cannot be empty');
  }

  const normalizedKey = segments.join('/');
  const bytes = await normalizeInputBytes(data);
  const root = await resolveOpfsRoot();

  if (!root) {
    memoryFallbackStore.set(normalizedKey, {
      bytes,
      lastModified: Date.now(),
    });
    return;
  }

  try {
    const { dir, fileName } = await resolveParentDirectory(root, segments, true);
    const fileHandle = await dir.getFileHandle(fileName, { create: true });

    if (typeof fileHandle.createWritable === 'function') {
      const writable = await fileHandle.createWritable();
      await writable.write(toArrayBufferCopy(bytes));
      await writable.close();
      return;
    }

    const handleWithSync = fileHandle as unknown as {
      createSyncAccessHandle?: () => Promise<{
        truncate: (size: number) => void;
        write: (buffer: ArrayBuffer, options?: { at?: number }) => number;
        flush: () => void;
        close: () => void;
      }>;
    };

    if (typeof handleWithSync.createSyncAccessHandle === 'function') {
      const syncHandle = await handleWithSync.createSyncAccessHandle();
      try {
        syncHandle.truncate(0);
        syncHandle.write(toArrayBufferCopy(bytes), { at: 0 });
        syncHandle.flush();
      } finally {
        syncHandle.close();
      }
      return;
    }

    memoryFallbackStore.set(normalizedKey, {
      bytes,
      lastModified: Date.now(),
    });
  } catch {
    memoryFallbackStore.set(normalizedKey, {
      bytes,
      lastModified: Date.now(),
    });
  }
}

export async function opfsReadFile(path: string): Promise<Uint8Array> {
  const segments = normalizePath(path);
  if (segments.length === 0) {
    throw new Error('OPFS read path cannot be empty');
  }

  const normalizedKey = segments.join('/');
  const root = await resolveOpfsRoot();

  if (!root) {
    const entry = memoryFallbackStore.get(normalizedKey);
    if (!entry) {
      throw new Error(`OPFS file not found in fallback store: "${normalizedKey}"`);
    }
    return entry.bytes.slice();
  }

  try {
    const { dir, fileName } = await resolveParentDirectory(root, segments, false);
    const fileHandle = await dir.getFileHandle(fileName, { create: false });
    const file = await fileHandle.getFile();
    const arrayBuf = await file.arrayBuffer();
    return new Uint8Array(arrayBuf);
  } catch (err) {
    const fallbackEntry = memoryFallbackStore.get(normalizedKey);
    if (fallbackEntry) {
      return fallbackEntry.bytes.slice();
    }
    throw err instanceof Error
      ? err
      : new Error(`Failed to read OPFS file "${normalizedKey}"`);
  }
}

async function collectDirectoryEntries(
  dirHandle: FileSystemDirectoryHandle,
  prefix: string,
  results: OpfsFileEntry[],
): Promise<void> {
  const iterableDir = dirHandle as unknown as {
    entries: () => AsyncIterableIterator<[string, FileSystemHandle]>;
  };

  for await (const [entryName, handle] of iterableDir.entries()) {
    const entryPath = prefix ? `${prefix}/${entryName}` : entryName;
    if (handle.kind === 'file') {
      const file = await (handle as FileSystemFileHandle).getFile();
      results.push({
        name: entryName,
        path: entryPath,
        size_bytes: file.size,
        last_modified: file.lastModified,
      });
    } else if (handle.kind === 'directory') {
      await collectDirectoryEntries(
        handle as FileSystemDirectoryHandle,
        entryPath,
        results,
      );
    }
  }
}

export async function opfsListFiles(dir?: string): Promise<OpfsFileEntry[]> {
  const dirSegments = dir ? normalizePath(dir) : [];
  const dirPrefix = dirSegments.join('/');
  const root = await resolveOpfsRoot();
  const entries: OpfsFileEntry[] = [];
  const seenPaths = new Set<string>();

  if (root) {
    try {
      let targetDir = root;
      for (const seg of dirSegments) {
        targetDir = await targetDir.getDirectoryHandle(seg, { create: false });
      }
      await collectDirectoryEntries(targetDir, dirPrefix, entries);
      for (const item of entries) {
        seenPaths.add(item.path);
      }
    } catch {
      // Subdirectory does not exist yet — return empty or any fallback entries
    }
  }

  for (const [storedPath, record] of memoryFallbackStore.entries()) {
    if (seenPaths.has(storedPath)) {
      continue;
    }
    if (!dirPrefix || storedPath === dirPrefix || storedPath.startsWith(`${dirPrefix}/`)) {
      const parts = storedPath.split('/');
      entries.push({
        name: parts[parts.length - 1],
        path: storedPath,
        size_bytes: record.bytes.byteLength,
        last_modified: record.lastModified,
      });
    }
  }

  entries.sort((a, b) => b.last_modified - a.last_modified || a.path.localeCompare(b.path));
  return entries;
}

export async function opfsDeleteFile(path: string): Promise<void> {
  const segments = normalizePath(path);
  if (segments.length === 0) {
    return;
  }

  const normalizedKey = segments.join('/');
  memoryFallbackStore.delete(normalizedKey);

  const root = await resolveOpfsRoot();
  if (!root) {
    return;
  }

  try {
    const { dir, fileName } = await resolveParentDirectory(root, segments, false);
    await dir.removeEntry(fileName, { recursive: true });
  } catch {
    // Ignore NotFoundError for idempotent deletion
  }
}

export async function opfsClearAll(): Promise<void> {
  memoryFallbackStore.clear();

  const root = await resolveOpfsRoot();
  if (!root) {
    return;
  }

  const iterableRoot = root as unknown as {
    entries: () => AsyncIterableIterator<[string, FileSystemHandle]>;
  };

  const topLevelNames: string[] = [];
  try {
    for await (const [name] of iterableRoot.entries()) {
      topLevelNames.push(name);
    }
  } catch {
    return;
  }

  await Promise.all(
    topLevelNames.map(async (name) => {
      try {
        await root.removeEntry(name, { recursive: true });
      } catch {
        // Ignore individual locked handles
      }
    }),
  );
}
