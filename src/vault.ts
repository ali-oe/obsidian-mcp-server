/**
 * Core vault utilities: path safety, note reading/parsing, frontmatter and tag
 * extraction, wikilink parsing, and search. All filesystem access to the
 * Obsidian vault is centralized here so tools stay thin and consistent.
 */

import { promises as fs } from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { lockKey, transferSessionLockHeld, withWriteLock } from "./lock.js";
import { IGNORED_DIRS, NOTE_EXTENSION, SEARCH_SNIPPET_RADIUS } from "./constants.js";
import type { Backlink, Frontmatter, Note, NoteSummary, SearchHit } from "./types.js";

import { VaultError } from "./errors.js";
export { VaultError };

/** Absolute, resolved path to the vault root. Set once at startup. */
let VAULT_ROOT = "";

/** Initialize the vault root from an absolute directory path. */
export function setVaultRoot(root: string): void {
  VAULT_ROOT = path.resolve(root);
}

export function getVaultRoot(): string {
  return VAULT_ROOT;
}

/**
 * Resolve a vault-relative path to an absolute path, guarding against path
 * traversal outside the vault. Accepts paths with or without the `.md`
 * extension for convenience.
 */
export function resolveNotePath(relPath: string, addExtension = true): string {
  if (!VAULT_ROOT) throw new VaultError("Vault root is not configured.");
  let rel = relPath.trim().replace(/^[/\\]+/, "");
  if (addExtension && !rel.toLowerCase().endsWith(NOTE_EXTENSION)) {
    rel += NOTE_EXTENSION;
  }
  const abs = path.resolve(VAULT_ROOT, rel);
  const relCheck = path.relative(VAULT_ROOT, abs);
  if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
    throw new VaultError(
      `Path '${relPath}' resolves outside the vault. Use a vault-relative path.`,
    );
  }
  return abs;
}

/** Short, stable content hash used for optimistic concurrency checks. */
export function computeVersion(raw: string): string {
  return crypto.createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 12);
}

/** Canonical vault-relative path (with .md) for any user-supplied note path. */
export function canonicalPath(relPath: string): string {
  return toRelative(resolveNotePath(relPath));
}

/** Convert an absolute path back to a vault-relative POSIX-style path. */
export function toRelative(abs: string): string {
  return path.relative(VAULT_ROOT, abs).split(path.sep).join("/");
}

/** Recursively list all markdown note paths (vault-relative), sorted. */
export async function listNoteFiles(subfolder?: string): Promise<string[]> {
  const start = subfolder ? resolveNotePath(subfolder, false) : VAULT_ROOT;
  const out: string[] = [];

  async function walk(dir: string): Promise<void> {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        await walk(path.join(dir, entry.name));
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(NOTE_EXTENSION)) {
        out.push(toRelative(path.join(dir, entry.name)));
      }
    }
  }

  await walk(start);
  return out.sort((a, b) => a.localeCompare(b));
}

/**
 * Parse a YAML-ish frontmatter block. Supports the common Obsidian subset:
 * scalars, quoted strings, inline `[a, b]` lists, and multi-line `- item`
 * lists. Not a full YAML parser, but covers typical vault usage without a
 * dependency.
 */
export function parseFrontmatter(raw: string): { frontmatter: Frontmatter; body: string } {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!match) return { frontmatter: {}, body: raw };

  const block = match[1];
  const body = raw.slice(match[0].length);
  const fm: Frontmatter = {};
  const lines = block.split(/\r?\n/);
  let currentKey: string | null = null;
  let listAccum: string[] | null = null;

  const coerce = (v: string): unknown => {
    const t = v.trim().replace(/^["']|["']$/g, "");
    if (t === "true") return true;
    if (t === "false") return false;
    if (t !== "" && !Number.isNaN(Number(t)) && /^-?\d+(\.\d+)?$/.test(t)) return Number(t);
    return t;
  };

  const flush = () => {
    if (currentKey !== null && listAccum !== null) {
      fm[currentKey] = listAccum;
    }
    listAccum = null;
  };

  for (const line of lines) {
    if (/^\s*-\s+/.test(line) && currentKey !== null) {
      if (listAccum === null) listAccum = [];
      listAccum.push(String(coerce(line.replace(/^\s*-\s+/, ""))));
      continue;
    }
    const kv = line.match(/^([A-Za-z0-9_][\w\- ]*?):\s*(.*)$/);
    if (kv) {
      flush();
      currentKey = kv[1].trim();
      const value = kv[2].trim();
      if (value === "") {
        // Could be the start of a multi-line list; wait for following lines.
        fm[currentKey] = "";
      } else if (value.startsWith("[") && value.endsWith("]")) {
        fm[currentKey] = value
          .slice(1, -1)
          .split(",")
          .map((s) => String(coerce(s)))
          .filter((s) => s !== "");
      } else {
        fm[currentKey] = coerce(value);
      }
    }
  }
  flush();
  return { frontmatter: fm, body };
}

/** Extract tags from frontmatter (`tags:`) and inline `#tags` in the body. */
export function extractTags(frontmatter: Frontmatter, body: string): string[] {
  const tags = new Set<string>();

  const fmTags = frontmatter["tags"] ?? frontmatter["tag"];
  if (Array.isArray(fmTags)) {
    for (const t of fmTags) if (t) tags.add(String(t).replace(/^#/, ""));
  } else if (typeof fmTags === "string" && fmTags.trim()) {
    for (const t of fmTags.split(/[,\s]+/)) if (t) tags.add(t.replace(/^#/, ""));
  }

  // Inline tags: #word, #nested/tag. Avoid matching inside code blocks crudely
  // by skipping fenced code regions.
  const withoutCode = body.replace(/```[\s\S]*?```/g, "").replace(/`[^`]*`/g, "");
  const inline = withoutCode.matchAll(/(?:^|\s)#([A-Za-z][\w\-/]*)/g);
  for (const m of inline) tags.add(m[1]);

  return [...tags].sort((a, b) => a.localeCompare(b));
}

/** Extract wikilink targets `[[Target]]` / `[[Target|alias]]` from body text. */
export function extractWikilinks(body: string): string[] {
  const links = new Set<string>();
  for (const m of body.matchAll(/\[\[([^\]|#]+)(?:[#|][^\]]*)?\]\]/g)) {
    links.add(m[1].trim());
  }
  return [...links];
}

/** Read and fully parse a single note by vault-relative path. */
export async function readNote(relPath: string): Promise<Note> {
  const abs = resolveNotePath(relPath);
  let raw: string;
  let stat: import("node:fs").Stats;
  try {
    raw = await fs.readFile(abs, "utf8");
    stat = await fs.stat(abs);
  } catch {
    throw new VaultError(
      `Note not found: '${relPath}'. Use obsidian_list_notes or obsidian_search_notes to find the correct path.`,
    );
  }
  const { frontmatter, body } = parseFrontmatter(raw);
  const rel = toRelative(abs);
  const title =
    (typeof frontmatter["title"] === "string" && (frontmatter["title"] as string)) ||
    path.basename(rel, NOTE_EXTENSION);

  return {
    path: rel,
    title,
    size: stat.size,
    modified: stat.mtime.toISOString(),
    created: stat.birthtime.toISOString(),
    tags: extractTags(frontmatter, body),
    frontmatter,
    content: body,
    outgoingLinks: extractWikilinks(body),
    version: computeVersion(raw),
  };
}

/** Read only lightweight metadata for a note (no full body retained). */
export async function readNoteSummary(relPath: string): Promise<NoteSummary> {
  const note = await readNote(relPath);
  return {
    path: note.path,
    title: note.title,
    size: note.size,
    modified: note.modified,
    created: note.created,
    tags: note.tags,
  };
}

/** Build a short context snippet around a match index. */
function snippet(text: string, index: number, radius = SEARCH_SNIPPET_RADIUS): string {
  const start = Math.max(0, index - radius);
  const end = Math.min(text.length, index + radius);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  return (prefix + text.slice(start, end) + suffix).replace(/\s+/g, " ").trim();
}

/**
 * Full-text search across the vault (case-insensitive substring or regex).
 * Returns hits ordered by match count (desc).
 */
export async function searchNotes(options: {
  query: string;
  regex?: boolean;
  caseSensitive?: boolean;
  subfolder?: string;
  maxSnippetsPerNote?: number;
}): Promise<SearchHit[]> {
  const { query, regex = false, caseSensitive = false, subfolder } = options;
  const maxSnippets = options.maxSnippetsPerNote ?? 3;

  let matcher: RegExp;
  if (regex) {
    matcher = new RegExp(query, caseSensitive ? "g" : "gi");
  } else {
    const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    matcher = new RegExp(escaped, caseSensitive ? "g" : "gi");
  }

  const files = await listNoteFiles(subfolder);
  const hits: SearchHit[] = [];

  for (const rel of files) {
    let raw: string;
    try {
      raw = await fs.readFile(resolveNotePath(rel), "utf8");
    } catch {
      continue;
    }
    matcher.lastIndex = 0;
    const matches = [...raw.matchAll(matcher)];
    if (matches.length === 0) continue;

    const snippets = matches
      .slice(0, maxSnippets)
      .map((m) => snippet(raw, m.index ?? 0));

    hits.push({
      path: rel,
      title: path.basename(rel, NOTE_EXTENSION),
      matches: matches.length,
      snippets,
    });
  }

  return hits.sort((a, b) => b.matches - a.matches);
}

/** Normalize a link target to a comparable basename (no path, no extension). */
function linkKey(target: string): string {
  const base = target.split("/").pop() ?? target;
  return base.replace(new RegExp(`\\${NOTE_EXTENSION}$`, "i"), "").trim().toLowerCase();
}

/**
 * Find all notes that link to the given target note via `[[wikilinks]]`.
 * Matches on basename, mirroring Obsidian's default link resolution.
 */
export async function findBacklinks(targetPath: string): Promise<Backlink[]> {
  const targetKey = linkKey(targetPath);
  const files = await listNoteFiles();
  const backlinks: Backlink[] = [];

  for (const rel of files) {
    if (linkKey(rel) === targetKey) continue; // skip self
    let raw: string;
    try {
      raw = await fs.readFile(resolveNotePath(rel), "utf8");
    } catch {
      continue;
    }
    for (const m of raw.matchAll(/\[\[([^\]]+)\]\]/g)) {
      const rawTarget = m[1].split(/[#|]/)[0];
      if (linkKey(rawTarget) === targetKey) {
        backlinks.push({
          path: rel,
          title: path.basename(rel, NOTE_EXTENSION),
          linkText: m[0],
          context: snippet(raw, m.index ?? 0),
        });
      }
    }
  }
  return backlinks;
}

/** Aggregate all tags across the vault with their occurrence counts. */
export async function collectTags(): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  const files = await listNoteFiles();
  for (const rel of files) {
    try {
      const note = await readNote(rel);
      for (const tag of note.tags) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    } catch {
      continue;
    }
  }
  return counts;
}

/** Find notes carrying a specific tag (exact or nested-prefix match). */
export async function findNotesByTag(tag: string): Promise<NoteSummary[]> {
  const needle = tag.replace(/^#/, "").toLowerCase();
  const files = await listNoteFiles();
  const results: NoteSummary[] = [];
  for (const rel of files) {
    try {
      const note = await readNote(rel);
      const has = note.tags.some(
        (t) => t.toLowerCase() === needle || t.toLowerCase().startsWith(needle + "/"),
      );
      if (has) {
        results.push({
          path: note.path,
          title: note.title,
          size: note.size,
          modified: note.modified,
          created: note.created,
          tags: note.tags,
        });
      }
    } catch {
      continue;
    }
  }
  return results;
}

/** Ensure the parent directory of an absolute file path exists. */
export async function ensureParentDir(abs: string): Promise<void> {
  await fs.mkdir(path.dirname(abs), { recursive: true });
}

/**
 * Rename/move a note and rewrite every `[[wikilink]]` that referenced its old
 * basename to the new basename (preserving aliases and heading/block anchors).
 * Source, destination and every note whose links get rewritten are locked for
 * the duration of the operation; if any of them is session-locked by another
 * chat, nothing is changed.
 * Returns the destination path plus a per-note count of updated links.
 */
export async function renameNote(
  fromPath: string,
  toPath: string,
  updateLinks = true,
  lockToken?: string,
): Promise<{ from: string; to: string; updatedNotes: { path: string; count: number }[] }> {
  const fromAbs = resolveNotePath(fromPath);
  const toAbs = resolveNotePath(toPath);
  const fromRel = toRelative(fromAbs);
  const toRel = toRelative(toAbs);

  if (fromAbs === toAbs) {
    throw new VaultError("Source and destination are the same path.");
  }

  const oldBase = path.basename(fromRel, NOTE_EXTENSION);
  const newBase = path.basename(toRel, NOTE_EXTENSION);
  const oldKey = oldBase.toLowerCase();
  const rewriteLinks = updateLinks && oldBase !== newBase;

  /** Rewrite links to the old basename in `raw`; returns the new text and count. */
  const rewrite = (raw: string): { text: string; count: number } => {
    let count = 0;
    const text = raw.replace(/\[\[([^\]]+)\]\]/g, (whole, inner: string) => {
      const parts = inner.split(/([#|])/); // [target, sep, rest...]
      const targetRaw = parts[0];
      const targetName = targetRaw.split("/").pop() ?? targetRaw;
      if (targetName.trim().toLowerCase() === oldKey) {
        count++;
        const prefix = targetRaw.includes("/")
          ? targetRaw.slice(0, targetRaw.lastIndexOf("/") + 1)
          : "";
        return `[[${prefix}${newBase}${parts.slice(1).join("")}]]`;
      }
      return whole;
    });
    return { text, count };
  };

  // Pre-scan (unlocked) to learn which notes will need link rewrites, so they
  // can be locked together with source and destination.
  const candidates: string[] = [];
  if (rewriteLinks) {
    for (const rel of await listNoteFiles()) {
      if (lockKey(rel) === lockKey(fromRel)) continue;
      try {
        const raw = await fs.readFile(resolveNotePath(rel), "utf8");
        if (rewrite(raw).count > 0) candidates.push(rel);
      } catch {
        continue;
      }
    }
  }

  return withWriteLock([fromRel, toRel, ...candidates], lockToken, async () => {
    try {
      await fs.access(fromAbs);
    } catch {
      throw new VaultError(`Note not found: '${fromPath}'.`);
    }
    // Case-only renames on case-insensitive filesystems point at the same file.
    if (lockKey(fromRel) !== lockKey(toRel)) {
      try {
        await fs.access(toAbs);
        throw new VaultError(`A note already exists at '${toPath}'. Choose a different destination.`);
      } catch (e) {
        if (e instanceof VaultError) throw e;
        // Destination free — good.
      }
    }

    await ensureParentDir(toAbs);
    await fs.rename(fromAbs, toAbs);
    await transferSessionLockHeld(fromRel, toRel, lockToken);

    const updatedNotes: { path: string; count: number }[] = [];
    for (const rel of candidates) {
      const abs = resolveNotePath(rel);
      let raw: string;
      try {
        raw = await fs.readFile(abs, "utf8");
      } catch {
        continue;
      }
      const { text, count } = rewrite(raw);
      if (count > 0) {
        await fs.writeFile(abs, text, "utf8");
        updatedNotes.push({ path: rel, count });
      }
    }
    return { from: fromRel, to: toRel, updatedNotes };
  });
}

/**
 * Find-and-replace across notes (plain text or regex). When dryRun is true, no
 * files are written; the returned per-note counts act as a preview. When
 * writing, all affected notes are locked together; if any is session-locked by
 * another chat, nothing is changed.
 */
export async function replaceInNotes(options: {
  find: string;
  replace: string;
  regex?: boolean;
  caseSensitive?: boolean;
  subfolder?: string;
  dryRun?: boolean;
  lockToken?: string;
}): Promise<{ path: string; replacements: number }[]> {
  const { find, replace, regex = false, caseSensitive = false, subfolder, dryRun = false } = options;
  const flags = "g" + (caseSensitive ? "" : "i");
  const pattern = regex ? find : find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const matcher = new RegExp(pattern, flags);
  const countIn = (raw: string) => (raw.match(new RegExp(pattern, flags)) ?? []).length;

  const files = await listNoteFiles(subfolder);
  const preview: { path: string; replacements: number }[] = [];
  for (const rel of files) {
    let raw: string;
    try {
      raw = await fs.readFile(resolveNotePath(rel), "utf8");
    } catch {
      continue;
    }
    const count = countIn(raw);
    if (count > 0) preview.push({ path: rel, replacements: count });
  }
  if (dryRun || preview.length === 0) return preview;

  const affected = preview.map((p) => p.path);
  return withWriteLock(affected, options.lockToken, async () => {
    const changed: { path: string; replacements: number }[] = [];
    for (const rel of affected) {
      const abs = resolveNotePath(rel);
      let raw: string;
      try {
        raw = await fs.readFile(abs, "utf8"); // re-read under lock
      } catch {
        continue;
      }
      const count = countIn(raw);
      if (count === 0) continue;
      matcher.lastIndex = 0;
      await fs.writeFile(abs, raw.replace(matcher, replace), "utf8");
      changed.push({ path: rel, replacements: count });
    }
    return changed;
  });
}

/** Check whether a note exists (by vault-relative path). */
export async function noteExists(relPath: string): Promise<boolean> {
  try {
    await fs.access(resolveNotePath(relPath));
    return true;
  } catch {
    return false;
  }
}

export { fs };
