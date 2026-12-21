import { hasDirectoryEntries } from './directoryDrop';
import { importableMediaKind, kindOfDescriptor } from './mediaProbe';

export type Transfer = { files: FileList | File[]; items?: DataTransferItemList };
export const yieldUI = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

export function hasImportableDrop(transfer: DataTransfer): boolean {
  if (hasDirectoryEntries(transfer)) return true;
  const files = transfer.files ?? [];
  return Array.prototype.some.call(files, importableMediaKind)
    || (!files.length && Array.from(transfer.items ?? []).some((item) => item.kind === 'file'));
}

export function createFolderResolver(create: (name: string, parent?: string) => string, root?: string) {
  const folders = new Map<string, string>();
  return (path: readonly string[], exists?: (id: string) => boolean) => {
    let parent = root;
    for (const name of path) {
      const key = JSON.stringify([parent ?? null, name]);
      const cached = folders.get(key);
      const id = cached && (!exists || exists(cached)) ? cached : create(name, parent);
      folders.set(key, id);
      parent = id;
    }
    return parent;
  };
}

interface ScanHost {
  concurrency(): number;
  onSkip(): void;
  enabled(): boolean;
  distinctRoot(name: string, directory?: File): string;
  anchor?(file: File, path: string[]): void;
  add(file: File, path: string[]): void;
  problems: string[];
  status(count: number): void;
  onScanning(value: boolean): void;
}

// Capture drops immediately, then scan one batch at a time. Closing the
// dialog invalidates outstanding file-system reads as well as queued work.
export function createDirectoryScanner({ concurrency, onSkip, enabled, distinctRoot, anchor, add, problems, status, onScanning }: ScanHost) {
  let scanning = false;
  let closed = false;
  type Entry = FileSystemEntry | FileSystemDirectoryHandle | FileSystemFileHandle;
  const directories = new WeakMap<Entry, File>();
  const batches: { files: ArrayLike<File>; entries: Entry[] }[] = [];
  async function scan(files: ArrayLike<File>, entries: Entry[] = []) {
    if (closed || !enabled()) return;
    batches.push({ files: scanning && !Array.isArray(files) ? Array.from(files) : files, entries });
    if (scanning) return;
    scanning = true;
    onScanning(true);
    let count = 0;
    let lastPaint = performance.now();
    let lastStatus = lastPaint;
    function tick() {
      count++;
      if (count % 64) return;
      const now = performance.now();
      if (now - lastStatus >= 100) {
        status(count);
        lastStatus = now;
      }
      if (now - lastPaint >= 12) {
        lastPaint = now;
        return yieldUI();
      }
    }
    // Refill each completed read immediately. Bound out-of-order results if
    // an early entry stalls, and preserve enumeration order for name allocation.
    const ready = new Map<number, { file: File; path: string[] } | null>();
    let issued = 0, committed = 0, active = 0;
    let wake: (() => void) | undefined;
    function complete(index: number, result: { file: File; path: string[] } | null) {
      active--;
      if (!closed) ready.set(index, result);
      while (ready.has(committed) && !closed) {
        const item = ready.get(committed);
        ready.delete(committed++);
        if (!item) continue;
        try { add(item.file, item.path); }
        catch { problems.push([...item.path, item.file.name].join('/')); }
      }
      wake?.();
      wake = undefined;
    }
    const wait = () => new Promise<void>(resolve => { wake = resolve; });
    function skip(name: string) {
      if (!name.includes('.') || kindOfDescriptor(name)) return false;
      onSkip();
      return true;
    }
    async function visit(entry: Entry, path: string[]): Promise<void> {
      if (closed) return;
      const pause = tick();
      if (pause) await pause;
      if (closed) return;
      try {
        if ('kind' in entry ? entry.kind === 'file' : entry.isFile) {
          if (skip(entry.name)) return;
          while (!closed && (active >= concurrency() || issued - committed >= concurrency() * 2)) await wait();
          if (closed) return;
          const read = 'kind' in entry
            ? (entry as FileSystemFileHandle).getFile()
            : new Promise<File>((ok, fail) => (entry as FileSystemFileEntry).file(ok, fail));
          const index = issued++;
          active++;
          void read.then(file => complete(index, { file, path }), () => {
            if (!closed) problems.push([...path, entry.name].join('/'));
            complete(index, null);
          });
          return;
        }
        const childPath = [...path, path.length ? entry.name : distinctRoot(entry.name, directories.get(entry))];
        if ('kind' in entry) {
          for await (const [, child] of (entry as FileSystemDirectoryHandle).entries()) {
            if (closed) return;
            await visit(child, childPath);
          }
        } else if (entry.isDirectory) {
          const reader = (entry as FileSystemDirectoryEntry).createReader();
          while (!closed) {
            const batch = await new Promise<FileSystemEntry[]>((ok, fail) => reader.readEntries(ok, fail));
            if (!batch.length) break;
            for (const child of batch) {
              if (closed) return;
              await visit(child, childPath);
            }
          }
        }
      } catch {
        if (!closed) problems.push([...path, entry.name].join('/'));
      }
    }
    try {
      // Let the dialog paint before touching a large FileList or reading metadata.
      await yieldUI();
      while (batches.length && !closed) {
        const batch = batches.shift()!;
        const picked = new Map<string, string>();
        let previous = '', path: string[] = [];
        for (let i = 0; i < batch.files.length; i++) {
          const pause = tick();
          if (pause) await pause;
          if (closed) return;
          const file = batch.files[i];
          const relative = file.webkitRelativePath || '';
          const parent = relative.slice(0, relative.lastIndexOf('/') + 1);
          if (parent !== previous) {
            previous = parent;
            path = parent ? parent.slice(0, -1).split('/') : [];
            if (path.length) {
              if (!picked.has(path[0])) picked.set(path[0], distinctRoot(path[0]));
              path[0] = picked.get(path[0])!;
            }
          }
          if (path.length) anchor?.(file, path);
          if (skip(file.name)) continue;
          try { add(file, path); } catch { problems.push(relative || file.name); }
        }
        for (const entry of batch.entries) {
          if (closed) return;
          await visit(entry, []);
        }
        while (active && !closed) await wait();
      }
    } finally {
      scanning = false;
      if (!closed) onScanning(false);
    }
  }
  // Capture all entries synchronously before the browser clears the drag data store.
  function collect(transfer: Transfer) {
    const entries: FileSystemEntry[] = [],
      files: File[] = [],
      fallback = transfer.files ?? [];
    const items = Array.from(transfer.items || []).filter((item) => !item.kind || item.kind === 'file');
    if (!items.length) return scan(Array.isArray(fallback) ? fallback : Array.from(fallback));
    for (const [index, item] of items.entries()) {
      let entry, file;
      try {
        entry = item.webkitGetAsEntry?.();
      } catch {}
      if (entry) {
        if (entry.isDirectory) {
          try {
            const directory = item.getAsFile?.() ?? (fallback.length === items.length ? fallback[index] : undefined);
            if (directory) directories.set(entry, directory);
          } catch { /* Some browsers expose only the directory entry. */ }
        }
        entries.push(entry);
        continue;
      }
      try {
        file = item.getAsFile?.();
      } catch {}
      // Only use positional fallback if every item has a corresponding File.
      if (!file && fallback.length === items.length) file = fallback[index];
      if (file) files.push(file);
      else problems.push('拖放项 ' + (index + 1));
    }
    return scan(files, entries);
  }

  return {
    collect,
    scan,
    close() {
      closed = true;
      batches.length = 0;
    },
  };
}
