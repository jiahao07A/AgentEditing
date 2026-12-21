import { basename, relative, sep } from 'node:path';
import type { DirectoryWatchPolicy } from '../shared/directory-import.ts';
import type { ScanCandidate } from './directory-scan.ts';
import { directoryMediaKind, type DirectoryFileFingerprint } from './directory-watch-import.ts';

interface Identity {
  path: string;
  hash: string;
  fingerprint: DirectoryFileFingerprint;
  replaced?: boolean;
}

interface Failure {
  attempts: number;
  due: number;
  reason: string;
}

function nextFailure(previous: Failure | undefined, reason: string): Failure {
  const attempts = (previous?.attempts ?? 0) + 1;
  const delay = [1000, 3000][attempts - 1] ?? Infinity;
  return { attempts, reason, due: Date.now() + delay };
}

// The editor owns the final decision. An in-flight publication only reserves a
// path/hash for the next scan. Never use it as a permanent duplicate marker.
export class WatchInventory {
  private readonly policy?: DirectoryWatchPolicy;
  private readonly root: string;
  private readonly baseline: Set<string>;
  private readonly committedHashes: Set<string>;
  private readonly consumed = new Set<string>();
  private instances = new Map<string, string>();
  private readonly known = new Map<string, DirectoryFileFingerprint>();
  private readonly pending = new Map<string, Identity>();
  private readonly awaitingHash = new Map<string, string>();
  private readonly failures = new Map<string, Failure>();
  private identityFailures = new Map<string, Failure>();
  private timer?: ReturnType<typeof setTimeout>;

  constructor(root: string, hashes: readonly string[], policy?: DirectoryWatchPolicy) {
    this.root = root;
    this.policy = policy;
    this.baseline = new Set(policy?.baseline);
    this.committedHashes = new Set(hashes);
  }

  // Native events may coalesce delete + create. A stable file ID distinguishes
  // an in-place write from a replacement even without an intervening empty scan.
  async observe(
    scanned: readonly ScanCandidate[], readIdentity: (path: string) => Promise<string>, signal: AbortSignal,
  ) {
    const next = new Map<string, string>();
    const failures = new Map<string, Failure>();
    for (let offset = 0; offset < scanned.length && !signal.aborted; offset += 32) {
      await Promise.all(scanned.slice(offset, offset + 32).map(async ({ path }) => {
        const previous = this.instances.get(path);
        const failure = this.identityFailures.get(path);
        if (failure && failure.due > Date.now()) {
          failures.set(path, failure);
        } else {
          try {
            next.set(path, await readIdentity(path));
            return;
          } catch {
            failures.set(path, nextFailure(failure, '无法读取文件标识，请检查访问权限'));
          }
        }
        // Keep the last reliable identity for comparison after recovery, but
        // never treat a failed read as evidence that this is the same file.
        if (previous !== undefined) next.set(path, previous);
      }));
    }
    if (signal.aborted) return;
    const replaced = new Set<string>();
    for (const [path, previous] of this.instances) {
      if (next.get(path) === previous) continue;
      this.baseline.delete(relative(this.root, path).split(sep).join('/'));
      this.consumed.delete(path);
      this.known.delete(path);
      this.failures.delete(path);
      this.awaitingHash.delete(path);
      replaced.add(path);
    }
    for (const identity of this.pending.values()) if (replaced.has(identity.path)) identity.replaced = true;
    this.instances = next;
    this.identityFailures = failures;
  }

  plan(scanned: readonly ScanCandidate[], starting: boolean) {
    const present = new Set(scanned.map(item => item.path));
    const keys = new Set<string>();
    const hashes = new Set(this.committedHashes);
    const reserved = new Set<string>();
    const inFlight = new Set<string>();
    for (const identity of this.pending.values()) {
      const { path, hash } = identity;
      if (!present.has(path)) identity.replaced = true;
      if (!identity.replaced) reserved.add(path);
      if (hash) inFlight.add(hash);
      if (hash) hashes.add(hash);
    }
    for (const [path, hash] of this.awaitingHash) {
      if (!present.has(path) || !inFlight.has(hash)) this.awaitingHash.delete(path);
      else reserved.add(path);
    }
    for (const path of this.known.keys()) if (!present.has(path)) this.known.delete(path);
    for (const path of this.consumed) if (!present.has(path)) this.consumed.delete(path);
    for (const path of this.failures.keys()) if (!present.has(path)) this.failures.delete(path);
    const policy = this.policy;
    const candidates = scanned.filter(({ path, name }) => {
      if (policy) {
        const key = relative(this.root, path).split(sep).join('/');
        keys.add(key);
        if (policy.captureOnStart && starting) this.baseline.add(key);
        if (this.baseline.has(key) || this.consumed.has(path)) return false;
        const kind = directoryMediaKind(name);
        if (!kind || !policy.kinds.includes(kind)
          || !(policy.label + '/' + key).toLowerCase().includes(policy.query)) return false;
      }
      return !this.identityFailures.has(path) && !reserved.has(path) && (this.failures.get(path)?.due ?? 0) <= Date.now();
    });
    for (const key of this.baseline) if (!keys.has(key)) this.baseline.delete(key);
    return { candidates, hashes };
  }

  fingerprint(path: string) { return this.known.get(path); }

  remember(path: string, fingerprint: DirectoryFileFingerprint, duplicateHash?: string) {
    // A duplicate of a staged or rejected file must be eligible again if the
    // original never reaches the project.
    if (duplicateHash && !this.committedHashes.has(duplicateHash)) {
      this.awaitingHash.set(path, duplicateHash);
      return;
    }
    this.known.set(path, fingerprint);
    if (duplicateHash && this.policy) this.consumed.add(path);
    this.failures.delete(path);
  }

  reserve(id: string, identity: Identity) {
    this.pending.set(id, identity);
    const failure = this.failures.get(identity.path);
    if (failure) failure.due = Infinity;
  }

  settle(id: string, accepted: boolean) {
    const identity = this.pending.get(id);
    if (!identity) return;
    this.pending.delete(id);
    const { path, hash, fingerprint } = identity;
    if (identity.replaced) {
      if (accepted && hash) this.committedHashes.add(hash);
      return;
    }
    if (!accepted) {
      this.known.delete(path);
      this.fail(path, '编辑器未接收，请检查目标文件夹');
      return;
    }
    if (hash) this.committedHashes.add(hash);
    if (this.policy) this.consumed.add(path);
    this.known.set(path, fingerprint);
    this.failures.delete(path);
  }

  fail(path: string, reason: string) {
    this.failures.set(path, nextFailure(this.failures.get(path), reason));
  }

  get status() {
    const first = this.identityFailures.entries().next().value ?? this.failures.entries().next().value;
    const error = first ? (basename(first[0]) + ' · ' + first[1].reason).slice(0, 500) : undefined;
    const failedFiles = this.identityFailures.size
      ? new Set([...this.identityFailures.keys(), ...this.failures.keys()]).size : this.failures.size;
    return { failedFiles, error };
  }

  retryNow() {
    this.clearTimer();
    this.failures.clear();
    this.identityFailures.clear();
  }

  clearTimer() {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  schedule(rescan: () => void) {
    this.clearTimer();
    let earliest = Infinity;
    // Do not spin on overdue retries that matched an unconfirmed publication.
    // Once it settles (or staging is interrupted), recheck the file on disk.
    if (this.awaitingHash.size) {
      const inFlight = new Set([...this.pending.values()].map(item => item.hash));
      for (const hash of this.awaitingHash.values()) if (!inFlight.has(hash)) earliest = 0;
    }
    for (const failure of this.identityFailures.values()) earliest = Math.min(earliest, failure.due);
    for (const [path, { due }] of this.failures) {
      if (!this.awaitingHash.has(path) && !this.identityFailures.has(path)) earliest = Math.min(earliest, due);
    }
    if (Number.isFinite(earliest)) this.timer = setTimeout(rescan, Math.max(0, earliest - Date.now()));
  }
}
