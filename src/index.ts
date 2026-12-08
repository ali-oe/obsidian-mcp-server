#!/usr/bin/env node
/**
 * Obsidian MCP Server — a "second brain" bridge between Claude and an Obsidian
 * vault on the local filesystem.
 *
 * It reads and writes the vault's markdown files directly, so it needs no
 * running Obsidian instance and no community plugins. Point it at your vault
 * with the OBSIDIAN_VAULT_PATH environment variable.
 *
 * Tools:
 *   obsidian_list_notes        List notes (optionally within a folder)
 *   obsidian_read_note         Read a note's content, frontmatter, tags, links
 *   obsidian_search_notes      Full-text / regex search across the vault
 *   obsidian_create_note       Create a new note (with frontmatter)
 *   obsidian_update_note       Append / prepend / replace a note's body
 *   obsidian_delete_note       Delete a note (guarded by confirm flag)
 *   obsidian_get_backlinks     Notes that link TO a given note
 *   obsidian_get_outgoing_links Notes that a given note links to
 *   obsidian_list_tags         All tags with counts
 *   obsidian_get_notes_by_tag  Notes carrying a given tag
 *   obsidian_daily_note        Get/create/append today's (or a date's) daily note
 *   obsidian_vault_info        Vault statistics
 *   obsidian_lock_note         Lock notes for editing (other chats can only read them)
 *   obsidian_unlock_note       Release edit locks
 *   obsidian_list_locks        Show which notes are currently locked
 *
 * Concurrency: several chats can use the vault at the same time (each may run
 * its own server process). Reads are never blocked. Every write is serialized
 * per note via cross-process locks (see lock.ts), and a chat can hold an edit
 * lock on a note so that other chats can read but not modify it.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import path from "node:path";

import { ResponseFormat } from "./constants.js";
import { fail, ok, paginate, serializeFrontmatter } from "./format.js";
import {
  getLockInfo,
  initLocks,
  listLocks,
  lockNotes,
  pathsHeldBy,
  releaseOwnSessionLocksHeld,
  unlockNotes,
  withWriteLock,
} from "./lock.js";
import {
  BacklinksSchema,
  CreateNoteSchema,
  DailyNoteSchema,
  DeleteNoteSchema,
  ListLocksSchema,
  ListNotesSchema,
  ListTagsSchema,
  LockNoteSchema,
  NotesByTagSchema,
  OutgoingLinksSchema,
  ReadNoteSchema,
  RenameNoteSchema,
  ReplaceInNotesSchema,
  SearchNotesSchema,
  UnlockNoteSchema,
  UpdateNoteSchema,
  VaultInfoSchema,
} from "./schemas.js";
import {
  canonicalPath,
  collectTags,
  computeVersion,
  ensureParentDir,
  findBacklinks,
  findNotesByTag,
  fs,
  getVaultRoot,
  listNoteFiles,
  noteExists,
  readNote,
  readNoteSummary,
  renameNote,
  replaceInNotes,
  resolveNotePath,
  searchNotes,
  setVaultRoot,
  toRelative,
  VaultError,
} from "./vault.js";

// ---------------------------------------------------------------------------
// Server setup
// ---------------------------------------------------------------------------

const server = new McpServer(
  {
    name: "obsidian-mcp-server",
    version: "1.1.0",
  },
  {
    instructions: `Several chats may use this vault at the same time. Reading is always allowed.
To edit a note safely:
- Single quick write (append a line, create a note): just call the write tool.
- Edit based on what you read (rewrite, restructure, replace): call obsidian_read_note with
  lock_for_edit=true, then write with the returned lock_token (the lock is released after the
  write unless keep_lock=true). Alternatively pass expected_version from the read.
- If a write fails because another chat holds the lock, do not force it: read the note, wait,
  or work on something else. Only use force unlock when the user explicitly asks.
- Release locks you no longer need with obsidian_unlock_note.`,
  },
);

/** Wrap a handler so VaultError becomes a clean tool error and other errors surface safely. */
function guard<T>(fn: (args: T) => Promise<ReturnType<typeof ok>>) {
  return async (args: T) => {
    try {
      return await fn(args);
    } catch (err) {
      if (err instanceof VaultError) return fail(`Error: ${err.message}`);
      if (err instanceof z.ZodError) {
        return fail(`Error: invalid input — ${err.errors.map((e) => e.message).join("; ")}`);
      }
      return fail(`Error: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
}

const READONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
const WRITE = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

// ---------------------------------------------------------------------------
// Read tools
// ---------------------------------------------------------------------------

server.registerTool(
  "obsidian_list_notes",
  {
    title: "List Notes",
    description: `List markdown notes in the Obsidian vault, optionally scoped to a subfolder.

Use this to discover what exists before reading or searching. Returns lightweight
metadata (path, title, size, modified date, tags) — not full content.

Args:
  - subfolder (string, optional): vault-relative folder to scope to, e.g. 'Projects'
  - limit (number): max notes to return, 1-500 (default 100)
  - offset (number): notes to skip for pagination (default 0)
  - response_format ('markdown' | 'json'): output format (default markdown)

Returns: paginated list with { total, count, offset, has_more, next_offset, notes[] }
where each note has { path, title, size, modified, tags }.`,
    inputSchema: ListNotesSchema,
    annotations: READONLY,
  },
  guard(async (args: z.infer<typeof ListNotesSchema>) => {
    const files = await listNoteFiles(args.subfolder);
    const { page, total, count, hasMore, nextOffset } = paginate(files, args.limit, args.offset);
    const summaries = await Promise.all(page.map((p) => readNoteSummary(p)));

    const structured = {
      total,
      count,
      offset: args.offset,
      has_more: hasMore,
      ...(nextOffset !== undefined ? { next_offset: nextOffset } : {}),
      notes: summaries,
    };

    if (args.response_format === ResponseFormat.JSON) {
      return ok(JSON.stringify(structured, null, 2), structured);
    }
    const lines = [`# Notes (${count} of ${total})`, ""];
    for (const n of summaries) {
      lines.push(`- **${n.title}** — \`${n.path}\``);
      if (n.tags.length) lines.push(`  - tags: ${n.tags.map((t) => `#${t}`).join(" ")}`);
      lines.push(`  - modified: ${n.modified.slice(0, 10)}`);
    }
    if (hasMore) lines.push("", `_More available — use offset=${nextOffset}._`);
    return ok(lines.join("\n"), structured);
  }),
);

server.registerTool(
  "obsidian_read_note",
  {
    title: "Read Note",
    description: `Read a single note's full content plus parsed metadata.

This is the primary way to pull context from the vault. Returns the body with the
frontmatter block stripped, the parsed frontmatter object, all tags (frontmatter +
inline #tags), and outgoing wikilink targets.

Reading always works, even while another chat holds an edit lock on the note. The
result shows the note's current 'version' and whether it is locked.

Args:
  - path (string): vault-relative path, e.g. 'Projects/Second Brain.md' ('.md' optional)
  - lock_for_edit (boolean): also lock the note so no other chat can change it until you
    write (default false). Use this when you plan to edit the note based on its content.
  - lock_token (string, optional): reuse/extend a token you already hold
  - lock_minutes (number): lock duration, 1-120 (default 10)
  - lock_label (string, optional): who/why, shown to other chats
  - response_format ('markdown' | 'json'): output format (default markdown)

Returns: { path, title, size, modified, created, tags[], frontmatter{}, content, outgoing_links[],
version, lock (null or { label, acquired_at, expires_at, held_by_you }), lock_token? }

Errors: "Note not found" if the path does not exist — list or search first to get the path.
"locked by another chat" if lock_for_edit=true and someone else holds the lock (content is
then still returned via a plain read without lock_for_edit).`,
    inputSchema: ReadNoteSchema,
    annotations: READONLY,
  },
  guard(async (args: z.infer<typeof ReadNoteSchema>) => {
    let token: string | undefined = args.lock_token;
    if (args.lock_for_edit) {
      const rel = canonicalPath(args.path);
      if (!(await noteExists(rel))) {
        throw new VaultError(
          `Note not found: '${args.path}'. Use obsidian_list_notes or obsidian_search_notes to find the correct path.`,
        );
      }
      const res = await lockNotes([rel], {
        token: args.lock_token,
        minutes: args.lock_minutes,
        label: args.lock_label,
      });
      token = res.token;
    }
    const note = await readNote(args.path);
    const lock = await getLockInfo(note.path, token);
    const structured = {
      path: note.path,
      title: note.title,
      size: note.size,
      modified: note.modified,
      created: note.created,
      tags: note.tags,
      frontmatter: note.frontmatter,
      content: note.content,
      outgoing_links: note.outgoingLinks,
      version: note.version,
      lock,
      ...(args.lock_for_edit && token ? { lock_token: token } : {}),
    };
    if (args.response_format === ResponseFormat.JSON) {
      return ok(JSON.stringify(structured, null, 2), structured);
    }
    let lockLine = "";
    if (lock?.held_by_you && args.lock_for_edit) {
      lockLine =
        `🔒 Locked for you until ${lock.expires_at} · lock_token: ${token} ` +
        `(pass it to the write tool; released after the write unless keep_lock=true)`;
    } else if (lock?.held_by_you) {
      lockLine = `🔒 Locked by you until ${lock.expires_at}`;
    } else if (lock) {
      lockLine =
        `🔒 Locked for editing by another chat${lock.label ? ` ("${lock.label}")` : ""} until ` +
        `${lock.expires_at}: you can read it, but writes will be rejected until the lock is released.`;
    }
    const lines = [
      `# ${note.title}`,
      `\`${note.path}\` · modified ${note.modified.slice(0, 10)} · version ${note.version}`,
      lockLine,
      note.tags.length ? `Tags: ${note.tags.map((t) => `#${t}`).join(" ")}` : "",
      note.outgoingLinks.length ? `Links to: ${note.outgoingLinks.join(", ")}` : "",
      "",
      "---",
      "",
      note.content.trim(),
    ].filter((l) => l !== "");
    return ok(lines.join("\n"), structured);
  }),
);

server.registerTool(
  "obsidian_search_notes",
  {
    title: "Search Notes",
    description: `Full-text search across the whole vault (or a subfolder). Supports plain
substring or regular-expression matching, case-insensitive by default. Returns
matching notes ranked by number of matches, each with context snippets.

Use this to find where a topic, name, or phrase appears before deciding which notes
to read in full.

Args:
  - query (string): text or regex to find
  - regex (boolean): treat query as a regular expression (default false)
  - case_sensitive (boolean): case-sensitive matching (default false)
  - subfolder (string, optional): scope search to a folder
  - limit (number): max matching notes, 1-100 (default 20)
  - offset (number): matching notes to skip (default 0)
  - response_format ('markdown' | 'json')

Returns: { total, count, offset, has_more, next_offset, hits[] } where each hit has
{ path, title, matches, snippets[] }.`,
    inputSchema: SearchNotesSchema,
    annotations: READONLY,
  },
  guard(async (args: z.infer<typeof SearchNotesSchema>) => {
    const hits = await searchNotes({
      query: args.query,
      regex: args.regex,
      caseSensitive: args.case_sensitive,
      subfolder: args.subfolder,
    });
    const { page, total, count, hasMore, nextOffset } = paginate(hits, args.limit, args.offset);
    const structured = {
      query: args.query,
      total,
      count,
      offset: args.offset,
      has_more: hasMore,
      ...(nextOffset !== undefined ? { next_offset: nextOffset } : {}),
      hits: page.map((h) => ({
        path: h.path,
        title: h.title,
        matches: h.matches,
        snippets: h.snippets,
      })),
    };
    if (total === 0) return ok(`No notes match '${args.query}'.`, structured);
    if (args.response_format === ResponseFormat.JSON) {
      return ok(JSON.stringify(structured, null, 2), structured);
    }
    const lines = [`# Search: '${args.query}' — ${total} notes matched`, ""];
    for (const h of page) {
      lines.push(`## ${h.title} (${h.matches} match${h.matches === 1 ? "" : "es"})`);
      lines.push(`\`${h.path}\``);
      for (const s of h.snippets) lines.push(`> ${s}`);
      lines.push("");
    }
    if (hasMore) lines.push(`_More available — use offset=${nextOffset}._`);
    return ok(lines.join("\n"), structured);
  }),
);

server.registerTool(
  "obsidian_get_backlinks",
  {
    title: "Get Backlinks",
    description: `Find every note that links TO the given note via [[wikilinks]]. Link
resolution matches on note basename, mirroring Obsidian's default behavior, so
aliases and folder differences still resolve.

Use this to understand how a concept is connected across your second brain — what
references it, what depends on it.

Args:
  - path (string): vault-relative path or note name whose backlinks to find
  - response_format ('markdown' | 'json')

Returns: { target, total, backlinks[] } where each backlink has
{ path, title, link_text, context }.`,
    inputSchema: BacklinksSchema,
    annotations: READONLY,
  },
  guard(async (args: z.infer<typeof BacklinksSchema>) => {
    const backlinks = await findBacklinks(args.path);
    const structured = {
      target: args.path,
      total: backlinks.length,
      backlinks: backlinks.map((b) => ({
        path: b.path,
        title: b.title,
        link_text: b.linkText,
        context: b.context,
      })),
    };
    if (backlinks.length === 0) return ok(`No notes link to '${args.path}'.`, structured);
    if (args.response_format === ResponseFormat.JSON) {
      return ok(JSON.stringify(structured, null, 2), structured);
    }
    const lines = [`# Backlinks to '${args.path}' (${backlinks.length})`, ""];
    for (const b of backlinks) {
      lines.push(`- **${b.title}** \`${b.path}\``);
      lines.push(`  > ${b.context}`);
    }
    return ok(lines.join("\n"), structured);
  }),
);

server.registerTool(
  "obsidian_get_outgoing_links",
  {
    title: "Get Outgoing Links",
    description: `List the notes that a given note links to (its [[wikilink]] targets),
indicating for each whether the target note currently exists in the vault.

Args:
  - path (string): vault-relative path of the source note
  - response_format ('markdown' | 'json')

Returns: { path, total, links[] } where each link has { target, exists, resolved_path }.`,
    inputSchema: OutgoingLinksSchema,
    annotations: READONLY,
  },
  guard(async (args: z.infer<typeof OutgoingLinksSchema>) => {
    const note = await readNote(args.path);
    const allFiles = await listNoteFiles();
    const byBase = new Map<string, string>();
    for (const f of allFiles) {
      byBase.set(path.basename(f, ".md").toLowerCase(), f);
    }
    const links = note.outgoingLinks.map((target) => {
      const key = (target.split("/").pop() ?? target).toLowerCase();
      const resolved = byBase.get(key);
      return { target, exists: Boolean(resolved), resolved_path: resolved ?? null };
    });
    const structured = { path: note.path, total: links.length, links };
    if (links.length === 0) return ok(`'${note.path}' has no outgoing links.`, structured);
    if (args.response_format === ResponseFormat.JSON) {
      return ok(JSON.stringify(structured, null, 2), structured);
    }
    const lines = [`# Outgoing links from '${note.path}' (${links.length})`, ""];
    for (const l of links) {
      lines.push(`- ${l.target} ${l.exists ? `→ \`${l.resolved_path}\`` : "_(unresolved)_"}`);
    }
    return ok(lines.join("\n"), structured);
  }),
);

server.registerTool(
  "obsidian_list_tags",
  {
    title: "List Tags",
    description: `List all tags used across the vault (from frontmatter and inline #tags)
with a count of how many notes use each. Great for discovering the structure of your
second brain.

Args:
  - sort_by ('count' | 'name'): ordering (default 'count')
  - response_format ('markdown' | 'json')

Returns: { total_tags, tags[] } where each tag has { tag, count }.`,
    inputSchema: ListTagsSchema,
    annotations: READONLY,
  },
  guard(async (args: z.infer<typeof ListTagsSchema>) => {
    const counts = await collectTags();
    let entries = [...counts.entries()].map(([tag, count]) => ({ tag, count }));
    entries =
      args.sort_by === "name"
        ? entries.sort((a, b) => a.tag.localeCompare(b.tag))
        : entries.sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
    const structured = { total_tags: entries.length, tags: entries };
    if (entries.length === 0) return ok("No tags found in the vault.", structured);
    if (args.response_format === ResponseFormat.JSON) {
      return ok(JSON.stringify(structured, null, 2), structured);
    }
    const lines = [`# Tags (${entries.length})`, ""];
    for (const e of entries) lines.push(`- #${e.tag} — ${e.count}`);
    return ok(lines.join("\n"), structured);
  }),
);

server.registerTool(
  "obsidian_get_notes_by_tag",
  {
    title: "Get Notes by Tag",
    description: `Find all notes carrying a given tag. Matches the exact tag and nested
child tags (e.g. tag 'project' also matches 'project/active').

Args:
  - tag (string): tag with or without leading '#'
  - limit (number): max notes, 1-200 (default 50)
  - offset (number): notes to skip (default 0)
  - response_format ('markdown' | 'json')

Returns: { tag, total, count, offset, has_more, next_offset, notes[] }.`,
    inputSchema: NotesByTagSchema,
    annotations: READONLY,
  },
  guard(async (args: z.infer<typeof NotesByTagSchema>) => {
    const notes = await findNotesByTag(args.tag);
    const { page, total, count, hasMore, nextOffset } = paginate(notes, args.limit, args.offset);
    const structured = {
      tag: args.tag.replace(/^#/, ""),
      total,
      count,
      offset: args.offset,
      has_more: hasMore,
      ...(nextOffset !== undefined ? { next_offset: nextOffset } : {}),
      notes: page,
    };
    if (total === 0) return ok(`No notes tagged '#${args.tag.replace(/^#/, "")}'.`, structured);
    if (args.response_format === ResponseFormat.JSON) {
      return ok(JSON.stringify(structured, null, 2), structured);
    }
    const lines = [`# Notes tagged #${args.tag.replace(/^#/, "")} (${total})`, ""];
    for (const n of page) lines.push(`- **${n.title}** \`${n.path}\``);
    if (hasMore) lines.push("", `_More available — use offset=${nextOffset}._`);
    return ok(lines.join("\n"), structured);
  }),
);

// ---------------------------------------------------------------------------
// Write tools
// ---------------------------------------------------------------------------

server.registerTool(
  "obsidian_create_note",
  {
    title: "Create Note",
    description: `Create a new note in the vault, with optional frontmatter. Parent folders
are created automatically. By default fails if a note already exists at the path
(set overwrite=true to replace).

Args:
  - path (string): vault-relative path, e.g. 'Inbox/New Idea.md'
  - content (string): markdown body (default empty)
  - frontmatter (object, optional): key/value pairs, e.g. { tags: ['idea'], status: 'draft' }
  - overwrite (boolean): replace if it already exists (default false)
  - lock_token (string, optional): needed only if you hold a lock on this path
  - keep_lock (boolean): keep your lock after writing (default false)

Returns: { path, created, bytes_written, version }.

Errors: "locked by another chat" if another chat holds an edit lock on this path.

Errors: "Note already exists" if the path is taken and overwrite is false.`,
    inputSchema: CreateNoteSchema,
    annotations: WRITE,
  },
  guard(async (args: z.infer<typeof CreateNoteSchema>) => {
    const abs = resolveNotePath(args.path);
    const rel = toRelative(abs);
    return withWriteLock([rel], args.lock_token, async () => {
      if (!args.overwrite && (await noteExists(rel))) {
        return fail(
          `Error: Note already exists at '${args.path}'. Set overwrite=true to replace it, or use obsidian_update_note to add content.`,
        );
      }
      await ensureParentDir(abs);
      const fmBlock = args.frontmatter ? serializeFrontmatter(args.frontmatter) : "";
      const body = args.content ?? "";
      const full = fmBlock + (fmBlock && body ? "\n" : "") + body;
      await fs.writeFile(abs, full, "utf8");
      if (args.lock_token && !args.keep_lock) await releaseOwnSessionLocksHeld([rel], args.lock_token);
      const structured = {
        path: rel,
        created: true,
        bytes_written: Buffer.byteLength(full),
        version: computeVersion(full),
      };
      return ok(`Created note '${structured.path}' (${structured.bytes_written} bytes).`, structured);
    });
  }),
);

server.registerTool(
  "obsidian_update_note",
  {
    title: "Update Note",
    description: `Modify an existing note's body by appending, prepending, or replacing.
Frontmatter is preserved for append/prepend; 'replace' overwrites the entire body but
keeps any existing frontmatter block.

Use append to log into a running note, prepend to add newest-first entries, or replace
to rewrite content.

Args:
  - path (string): vault-relative path of the note
  - mode ('append' | 'prepend' | 'replace'): how to apply content (default 'append')
  - content (string): markdown to write
  - create_if_missing (boolean): create the note if absent, for append/prepend (default false)
  - expected_version (string, optional): version from obsidian_read_note; rejects the update if
    the note changed in the meantime (protects other chats' edits). Recommended for 'replace'.
  - lock_token (string, optional): needed only if you hold an edit lock on this note
  - keep_lock (boolean): keep your lock after writing (default false = released)

Concurrent appends from several chats are serialized, so none of them gets lost.

Returns: { path, mode, bytes_written, version }.

Errors: "Note not found" if it does not exist and create_if_missing is false.
"locked by another chat" if someone else holds an edit lock (reading still works).
"changed since you read it" if expected_version no longer matches.`,
    inputSchema: UpdateNoteSchema,
    annotations: WRITE,
  },
  guard(async (args: z.infer<typeof UpdateNoteSchema>) => {
    const abs = resolveNotePath(args.path);
    const rel = toRelative(abs);
    return withWriteLock([rel], args.lock_token, async () => {
      const releaseIfDone = async () => {
        if (args.lock_token && !args.keep_lock) await releaseOwnSessionLocksHeld([rel], args.lock_token);
      };
      const exists = await noteExists(rel);
      if (!exists) {
        if (args.expected_version) {
          return fail(
            `Error: '${args.path}' no longer exists (it was deleted or moved since you read it). Nothing was changed.`,
          );
        }
        if (args.mode === "replace" || !args.create_if_missing) {
          return fail(
            `Error: Note not found: '${args.path}'. Set create_if_missing=true (append/prepend) or use obsidian_create_note.`,
          );
        }
        await ensureParentDir(abs);
        await fs.writeFile(abs, args.content, "utf8");
        await releaseIfDone();
        const s = {
          path: rel,
          mode: args.mode,
          bytes_written: Buffer.byteLength(args.content),
          version: computeVersion(args.content),
        };
        return ok(`Created '${s.path}' and wrote ${s.bytes_written} bytes.`, s);
      }

      const raw = await fs.readFile(abs, "utf8");
      if (args.expected_version && computeVersion(raw) !== args.expected_version) {
        return fail(
          `Error: '${rel}' changed since you read it (expected version ${args.expected_version}, ` +
            `current ${computeVersion(raw)}); probably another chat edited it. Nothing was changed. ` +
            `Re-read the note and apply your edit to the current content.`,
        );
      }
      const fmMatch = raw.match(/^(---\r?\n[\s\S]*?\r?\n---\r?\n?)/);
      const fmBlock = fmMatch ? fmMatch[1] : "";
      const body = fmMatch ? raw.slice(fmBlock.length) : raw;

      let newBody: string;
      if (args.mode === "append") {
        newBody = body.replace(/\s*$/, "") + "\n\n" + args.content + "\n";
      } else if (args.mode === "prepend") {
        newBody = args.content + "\n\n" + body.replace(/^\s*/, "");
      } else {
        newBody = args.content.endsWith("\n") ? args.content : args.content + "\n";
      }
      const full = fmBlock + newBody;
      await fs.writeFile(abs, full, "utf8");
      await releaseIfDone();
      const structured = {
        path: rel,
        mode: args.mode,
        bytes_written: Buffer.byteLength(full),
        version: computeVersion(full),
      };
      return ok(`Updated '${structured.path}' (${args.mode}) · new version ${structured.version}.`, structured);
    });
  }),
);

server.registerTool(
  "obsidian_delete_note",
  {
    title: "Delete Note",
    description: `Delete a note from the vault. Guarded: you must pass confirm=true, which
forces a deliberate two-part decision. This permanently removes the file from disk.

Args:
  - path (string): vault-relative path of the note to delete
  - confirm (boolean): must be true to proceed
  - lock_token (string, optional): needed only if you hold an edit lock on this note

Returns: { path, deleted }.

Errors: "locked by another chat" if someone else holds an edit lock on the note.

Errors: "Confirmation required" if confirm is not true; "Note not found" if absent.`,
    inputSchema: DeleteNoteSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  guard(async (args: z.infer<typeof DeleteNoteSchema>) => {
    if (!args.confirm) {
      return fail(
        `Error: Confirmation required. Re-issue with confirm=true to permanently delete '${args.path}'.`,
      );
    }
    const abs = resolveNotePath(args.path);
    const rel = toRelative(abs);
    return withWriteLock([rel], args.lock_token, async () => {
      if (!(await noteExists(rel))) {
        return fail(`Error: Note not found: '${args.path}'.`);
      }
      await fs.unlink(abs);
      if (args.lock_token) await releaseOwnSessionLocksHeld([rel], args.lock_token);
      const structured = { path: rel, deleted: true };
      return ok(`Deleted '${structured.path}'.`, structured);
    });
  }),
);

server.registerTool(
  "obsidian_rename_note",
  {
    title: "Rename / Move Note",
    description: `Rename a note and/or move it to another folder, and (by default) rewrite
every [[wikilink]] in the vault that referenced its old name so links don't break.
Aliases ([[Old|alias]]) and anchors ([[Old#heading]]) are preserved. Parent folders of
the destination are created automatically.

Args:
  - from (string): current vault-relative path
  - to (string): new vault-relative path (rename and/or move)
  - update_links (boolean): rewrite referencing wikilinks (default true)
  - lock_token (string, optional): needed only if you hold edit locks on involved notes
    (your lock on the source moves to the new path)
  - response_format ('markdown' | 'json')

The source, the destination and every note whose links get rewritten are locked during the
operation. If any of them is locked by another chat, nothing is changed.

Returns: { from, to, links_updated_total, updated_notes[] } where each updated note has
{ path, count }.

Errors: "Note not found" if source is missing; "already exists" if destination is taken.`,
    inputSchema: RenameNoteSchema,
    annotations: WRITE,
  },
  guard(async (args: z.infer<typeof RenameNoteSchema>) => {
    const result = await renameNote(args.from, args.to, args.update_links, args.lock_token);
    const total = result.updatedNotes.reduce((s, n) => s + n.count, 0);
    const structured = {
      from: result.from,
      to: result.to,
      links_updated_total: total,
      updated_notes: result.updatedNotes,
    };
    if (args.response_format === ResponseFormat.JSON) {
      return ok(JSON.stringify(structured, null, 2), structured);
    }
    const lines = [
      `Moved \`${result.from}\` → \`${result.to}\`.`,
      total > 0
        ? `Updated ${total} link${total === 1 ? "" : "s"} across ${result.updatedNotes.length} note(s):`
        : "No wikilinks needed updating.",
    ];
    for (const n of result.updatedNotes) lines.push(`- ${n.path} (${n.count})`);
    return ok(lines.join("\n"), structured);
  }),
);

server.registerTool(
  "obsidian_replace_in_notes",
  {
    title: "Find and Replace Across Notes",
    description: `Search-and-replace text (or a regex) across many notes at once, optionally
scoped to a subfolder. Defaults to a DRY RUN that only reports where and how many matches
exist — set dry_run=false to actually write the changes. For regex, use $1, $2… in the
replacement to reference capture groups.

Use this for vault-wide edits: renaming a term, fixing a recurring typo, updating a URL,
reformatting tags, etc. Run a dry run first to preview the blast radius.

Args:
  - find (string): text or regex to find
  - replace (string): replacement (supports $1… for regex groups)
  - regex (boolean): treat 'find' as regex (default false)
  - case_sensitive (boolean): case-sensitive (default false)
  - subfolder (string, optional): scope to a folder
  - dry_run (boolean): preview only, no writes (default TRUE)
  - lock_token (string, optional): needed only if you hold edit locks on affected notes
  - response_format ('markdown' | 'json')

When applying, all affected notes are locked together. If any of them is locked by another
chat, nothing is changed and the locked notes are listed.

Returns: { find, replace, dry_run, notes_affected, total_replacements, notes[] } where
each note has { path, replacements }.`,
    inputSchema: ReplaceInNotesSchema,
    annotations: WRITE,
  },
  guard(async (args: z.infer<typeof ReplaceInNotesSchema>) => {
    const changed = await replaceInNotes({
      find: args.find,
      replace: args.replace,
      regex: args.regex,
      caseSensitive: args.case_sensitive,
      subfolder: args.subfolder,
      dryRun: args.dry_run,
      lockToken: args.lock_token,
    });
    const total = changed.reduce((s, n) => s + n.replacements, 0);
    const structured = {
      find: args.find,
      replace: args.replace,
      dry_run: args.dry_run,
      notes_affected: changed.length,
      total_replacements: total,
      notes: changed,
    };
    if (changed.length === 0) return ok(`No matches for '${args.find}'.`, structured);
    if (args.response_format === ResponseFormat.JSON) {
      return ok(JSON.stringify(structured, null, 2), structured);
    }
    const header = args.dry_run
      ? `# Dry run — ${total} match(es) in ${changed.length} note(s)`
      : `# Applied — replaced ${total} occurrence(s) in ${changed.length} note(s)`;
    const lines = [header, ""];
    for (const n of changed) lines.push(`- ${n.path} (${n.replacements})`);
    if (args.dry_run) lines.push("", "_Re-run with dry_run=false to apply these changes._");
    return ok(lines.join("\n"), structured);
  }),
);

// ---------------------------------------------------------------------------
// Daily note + vault info
// ---------------------------------------------------------------------------

server.registerTool(
  "obsidian_daily_note",
  {
    title: "Daily Note",
    description: `Get, create, or append to a daily note for a given date (defaults to
today). Daily notes are stored as YYYY-MM-DD.md inside the configured folder. This is
the natural capture surface for a second brain — journaling, logging, quick capture.

Args:
  - date (string, optional): YYYY-MM-DD; defaults to today
  - folder (string): folder for daily notes (default 'Daily Notes')
  - create_if_missing (boolean): create the note if absent (default true)
  - append (string, optional): content to append (e.g. a timestamped log line)
  - lock_token (string, optional): needed only if you hold an edit lock on the daily note
  - response_format ('markdown' | 'json')

Returns: { path, date, existed, content } (content included when reading/after write).`,
    inputSchema: DailyNoteSchema,
    annotations: WRITE,
  },
  guard(async (args: z.infer<typeof DailyNoteSchema>) => {
    const date = args.date ?? new Date().toISOString().slice(0, 10);
    const rel = `${args.folder}/${date}.md`;
    const abs = resolveNotePath(rel);
    let existedBefore = await noteExists(rel);

    if (!existedBefore || args.append) {
      if (!existedBefore && !args.create_if_missing && !args.append) {
        return fail(
          `Error: Daily note for ${date} does not exist. Set create_if_missing=true to create it.`,
        );
      }
      await withWriteLock([toRelative(abs)], args.lock_token, async () => {
        existedBefore = await noteExists(rel); // re-check under lock
        if (!existedBefore) {
          await ensureParentDir(abs);
          const header = serializeFrontmatter({ date, tags: ["daily"] }) + `\n# ${date}\n`;
          await fs.writeFile(abs, header, "utf8");
        }
        if (args.append) {
          const raw = await fs.readFile(abs, "utf8");
          const newRaw = raw.replace(/\s*$/, "") + "\n\n" + args.append + "\n";
          await fs.writeFile(abs, newRaw, "utf8");
        }
      });
    }

    const note = await readNote(rel);
    const structured = {
      path: note.path,
      date,
      existed: existedBefore,
      content: note.content,
    };
    if (args.response_format === ResponseFormat.JSON) {
      return ok(JSON.stringify(structured, null, 2), structured);
    }
    const verb = existedBefore ? (args.append ? "Appended to" : "Opened") : "Created";
    return ok(`${verb} daily note ${date} (\`${note.path}\`)\n\n---\n\n${note.content.trim()}`, structured);
  }),
);

server.registerTool(
  "obsidian_vault_info",
  {
    title: "Vault Info",
    description: `Report high-level statistics about the vault: total notes, total tags,
number of folders, and the vault root path. Useful as a quick orientation before
deeper work.

Args: none.

Returns: { vault_path, note_count, tag_count, folder_count }.`,
    inputSchema: VaultInfoSchema,
    annotations: READONLY,
  },
  guard(async () => {
    const files = await listNoteFiles();
    const tags = await collectTags();
    const folders = new Set<string>();
    for (const f of files) {
      const dir = path.dirname(f);
      if (dir && dir !== ".") folders.add(dir);
    }
    const structured = {
      vault_path: getVaultRoot(),
      note_count: files.length,
      tag_count: tags.size,
      folder_count: folders.size,
    };
    const text = [
      `# Vault: ${path.basename(getVaultRoot())}`,
      `- Path: \`${structured.vault_path}\``,
      `- Notes: ${structured.note_count}`,
      `- Tags: ${structured.tag_count}`,
      `- Folders: ${structured.folder_count}`,
    ].join("\n");
    return ok(text, structured);
  }),
);

// ---------------------------------------------------------------------------
// Locking tools
// ---------------------------------------------------------------------------

function formatLockList(locks: { path: string; label: string | null; expires_at: string; expires_in_seconds: number; held_by_you: boolean }[]): string[] {
  return locks.map(
    (l) =>
      `- \`${l.path}\`${l.held_by_you ? " (yours)" : ""}${l.label ? ` · ${l.label}` : ""} · ` +
      `expires ${l.expires_at} (in ${Math.round(l.expires_in_seconds / 60)} min)`,
  );
}

server.registerTool(
  "obsidian_lock_note",
  {
    title: "Lock Notes for Editing",
    description: `Take an edit lock on one or more notes. While you hold it, other chats can still
READ these notes, but every write to them (update, replace, delete, rename, find & replace)
is rejected. All other notes stay fully usable for everyone.

Use this before a multi-step edit (read → think → rewrite), or before touching several notes
that must stay consistent. For a single note you can also use obsidian_read_note with
lock_for_edit=true. Locks expire automatically (default 10 min); calling again with the same
lock_token extends them or adds notes. All-or-nothing: if any note is locked by another
chat, nothing is locked.

Args:
  - paths (string[]): vault-relative note paths (notes may not exist yet, e.g. a note you
    are about to create)
  - minutes (number): lock duration 1-120 (default 10)
  - label (string, optional): who/why, shown to other chats
  - lock_token (string, optional): existing token to extend / add to
  - response_format ('markdown' | 'json')

Returns: { lock_token, expires_at, locks[] }. Pass lock_token to the write tools.`,
    inputSchema: LockNoteSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  guard(async (args: z.infer<typeof LockNoteSchema>) => {
    const rels = args.paths.map((p) => canonicalPath(p));
    const res = await lockNotes(rels, { token: args.lock_token, minutes: args.minutes, label: args.label });
    const structured = { lock_token: res.token, expires_at: res.expires_at, locks: res.locks };
    if (args.response_format === ResponseFormat.JSON) {
      return ok(JSON.stringify(structured, null, 2), structured);
    }
    const lines = [
      `🔒 Locked ${res.locks.length} note(s) until ${res.expires_at}.`,
      `lock_token: ${res.token}`,
      "",
      ...formatLockList(res.locks),
      "",
      "Pass lock_token to the write tools. Release with obsidian_unlock_note when done.",
    ];
    return ok(lines.join("\n"), structured);
  }),
);

server.registerTool(
  "obsidian_unlock_note",
  {
    title: "Unlock Notes",
    description: `Release edit locks so other chats can write to the notes again.

Args:
  - paths (string[], optional): notes to unlock; omit to release ALL notes held by lock_token
  - lock_token (string): the token you got when locking
  - force (boolean): also release locks held by other chats. Only when the user explicitly
    asks for it (e.g. a stale lock from a closed chat). Requires paths.
  - response_format ('markdown' | 'json')

Returns: { released[], not_locked[] }.`,
    inputSchema: UnlockNoteSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  guard(async (args: z.infer<typeof UnlockNoteSchema>) => {
    let rels: string[];
    if (args.paths && args.paths.length) {
      rels = args.paths.map((p) => canonicalPath(p));
    } else {
      if (args.force) return fail("Error: force=true requires an explicit 'paths' list.");
      if (!args.lock_token) return fail("Error: pass lock_token (to release your locks) or paths with force=true.");
      rels = await pathsHeldBy(args.lock_token);
    }
    if (!args.lock_token && !args.force) {
      return fail("Error: pass the lock_token you locked the notes with (or force=true if the user asked for it).");
    }
    const res = rels.length ? await unlockNotes(rels, args.lock_token, args.force) : { released: [], not_locked: [] };
    const structured = { released: res.released, not_locked: res.not_locked };
    if (args.response_format === ResponseFormat.JSON) {
      return ok(JSON.stringify(structured, null, 2), structured);
    }
    const lines = [
      res.released.length ? `🔓 Released ${res.released.length} lock(s):` : "No locks released.",
      ...res.released.map((p) => `- ${p}`),
      ...(res.not_locked.length ? ["", "Not locked (nothing to do):", ...res.not_locked.map((p) => `- ${p}`)] : []),
    ];
    return ok(lines.join("\n"), structured);
  }),
);

server.registerTool(
  "obsidian_list_locks",
  {
    title: "List Locks",
    description: `Show all notes that are currently locked for editing, by whom (label) and until when.
Expired locks are cleaned up automatically and not shown.

Args:
  - lock_token (string, optional): your token, so your own locks are marked as yours
  - response_format ('markdown' | 'json')

Returns: { total, locks[] } where each lock has { path, label, acquired_at, expires_at,
expires_in_seconds, held_by_you }.`,
    inputSchema: ListLocksSchema,
    annotations: READONLY,
  },
  guard(async (args: z.infer<typeof ListLocksSchema>) => {
    const locks = await listLocks(args.lock_token);
    const structured = { total: locks.length, locks };
    if (locks.length === 0) return ok("No notes are locked right now.", structured);
    if (args.response_format === ResponseFormat.JSON) {
      return ok(JSON.stringify(structured, null, 2), structured);
    }
    return ok([`# Locked notes (${locks.length})`, "", ...formatLockList(locks)].join("\n"), structured);
  }),
);

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const vaultPath = process.env.OBSIDIAN_VAULT_PATH;
  if (!vaultPath) {
    console.error(
      "ERROR: OBSIDIAN_VAULT_PATH environment variable is required (absolute path to your Obsidian vault).",
    );
    process.exit(1);
  }
  const resolved = path.resolve(vaultPath);
  try {
    const stat = await fs.stat(resolved);
    if (!stat.isDirectory()) throw new Error("not a directory");
  } catch {
    console.error(`ERROR: OBSIDIAN_VAULT_PATH is not a valid directory: ${resolved}`);
    process.exit(1);
  }
  setVaultRoot(resolved);
  const lockDir = process.env.OBSIDIAN_LOCK_DIR
    ? path.resolve(process.env.OBSIDIAN_LOCK_DIR)
    : path.join(resolved, ".mcp-locks");
  await initLocks(lockDir);

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`obsidian-mcp-server 1.1.0 running (vault: ${resolved}, locks: ${lockDir})`);
}

main().catch((err) => {
  console.error("Fatal server error:", err);
  process.exit(1);
});
