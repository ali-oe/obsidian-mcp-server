/**
 * Cross-process note locking.
 *
 * Several chats (Claude Desktop, Claude Code, Cowork, other MCP clients) may run
 * their own copy of this server against the same vault at the same time. To keep
 * them from overwriting each other, every write goes through file-based locks
 * stored in a lock directory (default: `<vault>/.mcp-locks`).
 *
 * Two kinds of locks exist per note:
 *
 *  - Operation lock (`<hash>.op`): held for the few milliseconds a single write
 *    takes (read-modify-write). Other writers wait for it; readers ignore it.
 *    Guarantees that two simultaneous appends never lose each other's content.
 *
 *  - Session lock (`<hash>.session`): taken explicitly by a chat that wants to
 *    edit a note over several steps (read → think → write). It carries a token;
 *    while it is valid, only writes presenting that token are allowed on the
 *    note. Everyone can still READ the note. Session locks expire after a TTL so
 *    a crashed or forgotten chat never blocks a note forever.
 *
 * Reads never touch any lock. Locks only cover the notes they name, so all other
 * notes stay readable and writable for everybody.
 *
 * Lock files are created atomically (write temp file → hard-link into place,
 * which fails if the target exists), so two processes can never both believe
 * they acquired the same lock. Session-lock files are only created, changed or
 * removed while holding the note's operation lock.
 */

import { promises as fs } from "node:fs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { VaultError } from "./errors.js";

export type LockKind = "operation" | "session";

export interface LockRecord {
  /** Vault-relative note path the lock protects. */
  path: string;
  kind: LockKind;
  /** Owner token. For session locks this is what the owning chat passes back. */
  token: string;
  /** Free-text owner label, e.g. "Chat: Thesis Kapitel 3". */
  label?: string;
  pid: number;
  host: string;
  acquired_at: string;
  expires_at: string;
}

/** Public view of a session lock (never exposes the token). */
export interface LockInfo {
  path: string;
  label: string | null;
  acquired_at: string;
  expires_at: string;
  expires_in_seconds: number;
  held_by_you: boolean;
}

/** Raised when a note is session-locked by another chat. */
export class NoteLockedError extends VaultError {
  constructor(public readonly locks: LockInfo[]) {
    super(
      locks
        .map(
          (l) =>
            `Note '${l.path}' is locked for editing by another chat` +
            (l.label ? ` ("${l.label}")` : "") +
            ` since ${l.acquired_at}, lock expires in ${formatDuration(l.expires_in_seconds)}.`,
        )
        .join("\n") +
        "\nNothing was changed. Reading the note still works. Wait and retry later, edit a different note, " +
        "or (only if the user explicitly says so) release it with obsidian_unlock_note force=true.",
    );
    this.name = "NoteLockedError";
  }
}

/** Raised when an operation lock could not be obtained in time. */
export class LockBusyError extends VaultError {
  constructor(paths: string[], waitedMs: number) {
    super(
      `Timed out after ${Math.round(waitedMs / 1000)}s waiting for another write on: ${paths.join(", ")}. ` +
        "Nothing was changed; retry in a moment.",
    );
    this.name = "LockBusyError";
  }
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

let LOCK_DIR = "";
const HOST = os.hostname();

/** How long an operation lock is considered valid before it counts as stale. */
export const OP_LOCK_TTL_MS = 60_000;
/** How long a writer waits for other writers' operation locks before giving up. */
export const OP_WAIT_MS = Number(process.env.OBSIDIAN_LOCK_WAIT_MS ?? 15_000);
export const SESSION_DEFAULT_MINUTES = 10;
export const SESSION_MAX_MINUTES = 120;

export async function initLocks(dir: string): Promise<void> {
  LOCK_DIR = path.resolve(dir);
  await fs.mkdir(LOCK_DIR, { recursive: true });
}

export function getLockDir(): string {
  return LOCK_DIR;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Normalize a vault-relative path to a lock key (macOS: case-insensitive, NFD-safe). */
export function lockKey(relPath: string): string {
  return relPath.normalize("NFC").toLowerCase();
}

function baseName(relPath: string): string {
  return crypto.createHash("sha1").update(lockKey(relPath)).digest("hex").slice(0, 32);
}

function opFile(relPath: string): string {
  return path.join(LOCK_DIR, `${baseName(relPath)}.op`);
}

function sessionFile(relPath: string): string {
  return path.join(LOCK_DIR, `${baseName(relPath)}.session`);
}

export function newToken(): string {
  return "lk_" + crypto.randomBytes(12).toString("hex");
}

function rand(): string {
  return crypto.randomBytes(6).toString("hex");
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${Math.max(0, Math.round(seconds))}s`;
  return `${Math.round(seconds / 60)} min`;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function readRecord(file: string): Promise<LockRecord | null> {
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch {
    return null;
  }
  try {
    return JSON.parse(raw) as LockRecord;
  } catch {
    // Unparseable lock file (should not happen thanks to atomic creation):
    // treat it as an already-expired lock so it gets cleaned up.
    return {
      path: "?",
      kind: "operation",
      token: `corrupt:${raw.length}`,
      pid: -1,
      host: "?",
      acquired_at: new Date(0).toISOString(),
      expires_at: new Date(0).toISOString(),
    };
  }
}

function isExpired(rec: LockRecord, now = Date.now()): boolean {
  return Date.parse(rec.expires_at) <= now;
}

function isStale(rec: LockRecord): boolean {
  if (isExpired(rec)) return true;
  // An operation lock whose process died (same machine) is stale immediately.
  if (rec.kind === "operation" && rec.host === HOST && rec.pid !== process.pid) {
    return !processAlive(rec.pid);
  }
  return false;
}

/** Atomically create `file` with the record's content. Returns false if it already exists. */
async function tryCreate(file: string, rec: LockRecord): Promise<boolean> {
  const tmp = `${file}.${rand()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(rec), "utf8");
  try {
    await fs.link(tmp, file);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return false;
    if (code === "EPERM" || code === "ENOTSUP" || code === "EXDEV" || code === "ENOSYS") {
      // Filesystem without hard links: fall back to exclusive create.
      try {
        await fs.writeFile(file, JSON.stringify(rec), { encoding: "utf8", flag: "wx" });
        return true;
      } catch (e2) {
        if ((e2 as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw e2;
      }
    }
    throw e;
  } finally {
    await fs.unlink(tmp).catch(() => undefined);
  }
}

/**
 * Remove a stale lock file without clobbering a fresh lock that another process
 * may have created in the meantime: move it aside, verify it is the stale one we
 * inspected, and restore it (without overwriting) if it was not.
 */
async function breakStale(file: string, stale: LockRecord): Promise<void> {
  const tomb = `${file}.${rand()}.stale`;
  try {
    await fs.rename(file, tomb);
  } catch {
    return; // already gone
  }
  const moved = await readRecord(tomb);
  if (moved && (moved.token !== stale.token || moved.expires_at !== stale.expires_at)) {
    await fs.link(tomb, file).catch(() => undefined);
  }
  await fs.unlink(tomb).catch(() => undefined);
}

/** Overwrite a file atomically (temp file + rename). Caller must hold the op lock. */
async function writeAtomic(file: string, content: string): Promise<void> {
  const tmp = `${file}.${rand()}.tmp`;
  await fs.writeFile(tmp, content, "utf8");
  await fs.rename(tmp, file);
}

function toInfo(rec: LockRecord, token?: string): LockInfo {
  return {
    path: rec.path,
    label: rec.label ?? null,
    acquired_at: rec.acquired_at,
    expires_at: rec.expires_at,
    expires_in_seconds: Math.max(0, Math.round((Date.parse(rec.expires_at) - Date.now()) / 1000)),
    held_by_you: token !== undefined && rec.token === token,
  };
}

function dedupe(relPaths: string[]): string[] {
  const byKey = new Map<string, string>();
  for (const p of relPaths) if (!byKey.has(lockKey(p))) byKey.set(lockKey(p), p);
  // Sorted acquisition order prevents deadlocks between multi-note writers.
  return [...byKey.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([, p]) => p);
}

// ---------------------------------------------------------------------------
// Operation locks
// ---------------------------------------------------------------------------

interface OpHandle {
  release(): Promise<void>;
}

async function acquireOp(relPaths: string[], timeoutMs = OP_WAIT_MS): Promise<OpHandle> {
  const paths = dedupe(relPaths);
  const token = newToken();
  const held: string[] = [];
  const start = Date.now();

  const release = async () => {
    for (const file of held.reverse()) {
      const rec = await readRecord(file);
      if (rec && rec.token === token) await fs.unlink(file).catch(() => undefined);
    }
  };

  try {
    for (const rel of paths) {
      const file = opFile(rel);
      for (;;) {
        const now = new Date();
        const rec: LockRecord = {
          path: rel,
          kind: "operation",
          token,
          pid: process.pid,
          host: HOST,
          acquired_at: now.toISOString(),
          expires_at: new Date(now.getTime() + OP_LOCK_TTL_MS).toISOString(),
        };
        if (await tryCreate(file, rec)) {
          held.push(file);
          break;
        }
        const existing = await readRecord(file);
        if (existing && isStale(existing)) {
          await breakStale(file, existing);
          continue;
        }
        const waited = Date.now() - start;
        if (waited >= timeoutMs) throw new LockBusyError([rel], waited);
        await sleep(15 + Math.random() * 35);
      }
    }
  } catch (e) {
    await release();
    throw e;
  }
  return { release };
}

// ---------------------------------------------------------------------------
// Session locks
// ---------------------------------------------------------------------------

/** Current valid session lock on a note, or null. Expired locks count as absent. */
export async function getSessionLock(relPath: string): Promise<LockRecord | null> {
  const rec = await readRecord(sessionFile(relPath));
  if (!rec || isExpired(rec)) return null;
  return rec;
}

export async function getLockInfo(relPath: string, token?: string): Promise<LockInfo | null> {
  const rec = await getSessionLock(relPath);
  return rec ? toInfo(rec, token) : null;
}

async function foreignLocks(paths: string[], token?: string): Promise<LockInfo[]> {
  const conflicts: LockInfo[] = [];
  for (const rel of paths) {
    const rec = await getSessionLock(rel);
    if (rec && rec.token !== token) conflicts.push(toInfo(rec, token));
  }
  return conflicts;
}

/**
 * Check (without blocking) which of the given notes are session-locked by
 * someone other than the token holder.
 */
export async function findForeignLocks(relPaths: string[], token?: string): Promise<LockInfo[]> {
  return foreignLocks(dedupe(relPaths), token);
}

/**
 * Run `fn` while holding operation locks on all given notes, after verifying
 * none of them is session-locked by another chat. This is the single entry
 * point every write goes through.
 */
export async function withWriteLock<T>(
  relPaths: string[],
  token: string | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const paths = dedupe(relPaths);
  const op = await acquireOp(paths);
  try {
    const conflicts = await foreignLocks(paths, token);
    if (conflicts.length) throw new NoteLockedError(conflicts);
    return await fn();
  } finally {
    await op.release();
  }
}

/**
 * Take (or extend) session locks on one or more notes. All-or-nothing: if any
 * note is held by another chat, nothing is locked.
 */
export async function lockNotes(
  relPaths: string[],
  options: { token?: string; minutes?: number; label?: string },
): Promise<{ token: string; expires_at: string; locks: LockInfo[] }> {
  const paths = dedupe(relPaths);
  const token = options.token ?? newToken();
  const minutes = Math.min(
    SESSION_MAX_MINUTES,
    Math.max(1, options.minutes ?? SESSION_DEFAULT_MINUTES),
  );
  const op = await acquireOp(paths);
  try {
    const conflicts = await foreignLocks(paths, token);
    if (conflicts.length) throw new NoteLockedError(conflicts);
    const now = new Date();
    const expires = new Date(now.getTime() + minutes * 60_000).toISOString();
    const locks: LockInfo[] = [];
    for (const rel of paths) {
      const existing = await getSessionLock(rel);
      const rec: LockRecord = {
        path: rel,
        kind: "session",
        token,
        label: options.label ?? existing?.label,
        pid: process.pid,
        host: HOST,
        acquired_at: existing?.acquired_at ?? now.toISOString(),
        expires_at: expires,
      };
      await writeAtomic(sessionFile(rel), JSON.stringify(rec));
      locks.push(toInfo(rec, token));
    }
    return { token, expires_at: expires, locks };
  } finally {
    await op.release();
  }
}

/**
 * Release session locks. With `force`, locks held by other chats are released
 * too. Returns which notes were released and which were not locked at all.
 */
export async function unlockNotes(
  relPaths: string[],
  token: string | undefined,
  force = false,
): Promise<{ released: string[]; not_locked: string[] }> {
  const paths = dedupe(relPaths);
  const op = await acquireOp(paths);
  try {
    const released: string[] = [];
    const notLocked: string[] = [];
    const conflicts: LockInfo[] = [];
    const toRemove: string[] = [];
    for (const rel of paths) {
      const rec = await getSessionLock(rel);
      if (!rec) {
        notLocked.push(rel);
        await fs.unlink(sessionFile(rel)).catch(() => undefined); // clean expired leftovers
      } else if (rec.token === token || force) {
        toRemove.push(rel);
      } else {
        conflicts.push(toInfo(rec, token));
      }
    }
    if (conflicts.length) throw new NoteLockedError(conflicts);
    for (const rel of toRemove) {
      await fs.unlink(sessionFile(rel)).catch(() => undefined);
      released.push(rel);
    }
    return { released, not_locked: notLocked };
  } finally {
    await op.release();
  }
}

/**
 * Release this token's session lock on the given notes, if it holds one.
 * Caller must already hold the notes' operation locks (used right after a write).
 */
export async function releaseOwnSessionLocksHeld(relPaths: string[], token: string): Promise<string[]> {
  const released: string[] = [];
  for (const rel of relPaths) {
    const rec = await getSessionLock(rel);
    if (rec && rec.token === token) {
      await fs.unlink(sessionFile(rel)).catch(() => undefined);
      released.push(rel);
    }
  }
  return released;
}

/**
 * Move a session lock from one path to another (after a rename), if `token`
 * holds it. Caller must hold the op locks for both paths.
 */
export async function transferSessionLockHeld(fromRel: string, toRel: string, token: string | undefined): Promise<void> {
  if (!token) return;
  const rec = await getSessionLock(fromRel);
  if (!rec || rec.token !== token) return;
  await writeAtomic(sessionFile(toRel), JSON.stringify({ ...rec, path: toRel }));
  await fs.unlink(sessionFile(fromRel)).catch(() => undefined);
}

/** All currently valid session locks (expired ones are cleaned up on the way). */
export async function listLocks(token?: string): Promise<LockInfo[]> {
  let entries: string[];
  try {
    entries = await fs.readdir(LOCK_DIR);
  } catch {
    return [];
  }
  const out: LockInfo[] = [];
  for (const name of entries) {
    const file = path.join(LOCK_DIR, name);
    if (name.endsWith(".session")) {
      const rec = await readRecord(file);
      if (!rec) continue;
      if (isExpired(rec)) {
        // Remove only if still the same expired record (guarded by breakStale).
        await breakStale(file, rec);
        continue;
      }
      out.push(toInfo(rec, token));
    } else if (/\.(tmp|stale)$/.test(name)) {
      // Leftovers from a crashed process; remove if older than a minute.
      try {
        const st = await fs.stat(file);
        if (Date.now() - st.mtimeMs > 60_000) await fs.unlink(file);
      } catch {
        /* ignore */
      }
    }
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/** All session locks owned by a token (used for "release everything I hold"). */
export async function pathsHeldBy(token: string): Promise<string[]> {
  return (await listLocks(token)).filter((l) => l.held_by_you).map((l) => l.path);
}
