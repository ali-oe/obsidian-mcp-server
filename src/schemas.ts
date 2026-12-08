/**
 * Zod input schemas for all Obsidian MCP tools.
 */

import { z } from "zod";
import { ResponseFormat } from "./constants.js";

const lockToken = z
  .string()
  .regex(/^lk_[0-9a-f]{24}$/, "lock_token must look like 'lk_' followed by 24 hex characters")
  .optional()
  .describe(
    "Token from obsidian_lock_note / obsidian_read_note(lock_for_edit=true). Required to write a note " +
      "that YOU have locked; omit it for notes you have not locked.",
  );

const keepLock = z
  .boolean()
  .default(false)
  .describe(
    "Only with lock_token: keep your lock on this note after the write (for further edits). " +
      "Default false = your lock on this note is released once the write succeeds.",
  );

const lockMinutes = z
  .number()
  .int()
  .min(1)
  .max(120)
  .default(10)
  .describe("How long the lock lasts before it expires automatically, in minutes (1-120, default 10)");

const lockLabel = z
  .string()
  .max(120)
  .optional()
  .describe("Short description of who holds the lock and why, shown to other chats, e.g. 'Chat: Thesis Kapitel 3'");

const responseFormat = z
  .nativeEnum(ResponseFormat)
  .default(ResponseFormat.MARKDOWN)
  .describe("Output format: 'markdown' for human-readable or 'json' for machine-readable");

export const ListNotesSchema = z
  .object({
    subfolder: z
      .string()
      .optional()
      .describe("Restrict listing to this vault-relative folder, e.g. 'Projects'"),
    limit: z.number().int().min(1).max(500).default(100).describe("Max notes to return"),
    offset: z.number().int().min(0).default(0).describe("Notes to skip (pagination)"),
    response_format: responseFormat,
  })
  .strict();

export const ReadNoteSchema = z
  .object({
    path: z
      .string()
      .min(1)
      .describe("Vault-relative path to the note, e.g. 'Projects/Second Brain.md' ('.md' optional)"),
    lock_for_edit: z
      .boolean()
      .default(false)
      .describe(
        "Also take an edit lock on this note (returns lock_token). Use when you intend to modify the note " +
          "based on what you read, so no other chat can change it in between.",
      ),
    lock_token: lockToken,
    lock_minutes: lockMinutes,
    lock_label: lockLabel,
    response_format: responseFormat,
  })
  .strict();

export const SearchNotesSchema = z
  .object({
    query: z.string().min(1).describe("Text (or regex) to search for across all notes"),
    regex: z.boolean().default(false).describe("Treat query as a regular expression"),
    case_sensitive: z.boolean().default(false).describe("Case-sensitive matching"),
    subfolder: z.string().optional().describe("Restrict search to this vault-relative folder"),
    limit: z.number().int().min(1).max(100).default(20).describe("Max matching notes to return"),
    offset: z.number().int().min(0).default(0).describe("Matching notes to skip (pagination)"),
    response_format: responseFormat,
  })
  .strict();

export const CreateNoteSchema = z
  .object({
    path: z
      .string()
      .min(1)
      .describe("Vault-relative path for the new note, e.g. 'Inbox/Idea.md'"),
    content: z.string().default("").describe("Markdown body of the note"),
    frontmatter: z
      .record(z.any())
      .optional()
      .describe("Optional key/value frontmatter, e.g. { tags: ['idea'], status: 'draft' }"),
    overwrite: z
      .boolean()
      .default(false)
      .describe("If true, replace an existing note at this path; otherwise fail if it exists"),
    lock_token: lockToken,
    keep_lock: keepLock,
  })
  .strict();

export const UpdateNoteSchema = z
  .object({
    path: z.string().min(1).describe("Vault-relative path of the note to modify"),
    mode: z
      .enum(["append", "prepend", "replace"])
      .default("append")
      .describe("How to apply content: append/prepend to body, or replace entire body"),
    content: z.string().describe("Markdown content to write"),
    create_if_missing: z
      .boolean()
      .default(false)
      .describe("Create the note if it does not exist (for append/prepend)"),
    expected_version: z
      .string()
      .optional()
      .describe(
        "The 'version' you got from obsidian_read_note. If the note changed since then (e.g. another chat " +
          "edited it), the update is rejected instead of overwriting their change. Strongly recommended for mode='replace'.",
      ),
    lock_token: lockToken,
    keep_lock: keepLock,
  })
  .strict();

export const DeleteNoteSchema = z
  .object({
    path: z.string().min(1).describe("Vault-relative path of the note to delete"),
    confirm: z
      .boolean()
      .describe("Must be true to actually delete. A safety guard against accidental deletion."),
    lock_token: lockToken,
  })
  .strict();

export const BacklinksSchema = z
  .object({
    path: z.string().min(1).describe("Vault-relative path (or note name) whose backlinks to find"),
    response_format: responseFormat,
  })
  .strict();

export const OutgoingLinksSchema = z
  .object({
    path: z.string().min(1).describe("Vault-relative path of the note to read links from"),
    response_format: responseFormat,
  })
  .strict();

export const ListTagsSchema = z
  .object({
    sort_by: z
      .enum(["count", "name"])
      .default("count")
      .describe("Sort tags by occurrence count or alphabetically"),
    response_format: responseFormat,
  })
  .strict();

export const NotesByTagSchema = z
  .object({
    tag: z.string().min(1).describe("Tag to filter by, with or without '#'. Matches nested tags."),
    limit: z.number().int().min(1).max(200).default(50).describe("Max notes to return"),
    offset: z.number().int().min(0).default(0).describe("Notes to skip (pagination)"),
    response_format: responseFormat,
  })
  .strict();

export const DailyNoteSchema = z
  .object({
    date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be YYYY-MM-DD")
      .optional()
      .describe("Target date (YYYY-MM-DD). Defaults to today."),
    folder: z
      .string()
      .default("Daily Notes")
      .describe("Vault-relative folder where daily notes live"),
    create_if_missing: z
      .boolean()
      .default(true)
      .describe("Create the daily note (with an optional template) if it does not exist"),
    append: z
      .string()
      .optional()
      .describe("Optional content to append to the daily note (e.g. a log entry)"),
    lock_token: lockToken,
    response_format: responseFormat,
  })
  .strict();

export const RenameNoteSchema = z
  .object({
    from: z.string().min(1).describe("Current vault-relative path of the note"),
    to: z
      .string()
      .min(1)
      .describe("New vault-relative path (rename and/or move). Parent folders are created."),
    update_links: z
      .boolean()
      .default(true)
      .describe("Rewrite [[wikilinks]] in other notes to point at the new name"),
    lock_token: lockToken,
    response_format: responseFormat,
  })
  .strict();

export const ReplaceInNotesSchema = z
  .object({
    find: z.string().min(1).describe("Text (or regex) to find"),
    replace: z.string().describe("Replacement text (use $1, $2… for regex capture groups)"),
    regex: z.boolean().default(false).describe("Treat 'find' as a regular expression"),
    case_sensitive: z.boolean().default(false).describe("Case-sensitive matching"),
    subfolder: z.string().optional().describe("Restrict to this vault-relative folder"),
    dry_run: z
      .boolean()
      .default(true)
      .describe("Preview only — count matches without writing. Set false to apply changes."),
    lock_token: lockToken,
    response_format: responseFormat,
  })
  .strict();

export const LockNoteSchema = z
  .object({
    paths: z
      .array(z.string().min(1))
      .min(1)
      .max(50)
      .describe("Vault-relative paths of the notes to lock, e.g. ['Projects/Plan.md']"),
    minutes: lockMinutes,
    label: lockLabel,
    lock_token: lockToken.describe(
      "Pass a token you already hold to extend its locks or add more notes to it. Omit to get a new token.",
    ),
    response_format: responseFormat,
  })
  .strict();

export const UnlockNoteSchema = z
  .object({
    paths: z
      .array(z.string().min(1))
      .max(50)
      .optional()
      .describe("Notes to unlock. Omit to release every note held by lock_token."),
    lock_token: lockToken.describe("The token returned when you locked the note(s)."),
    force: z
      .boolean()
      .default(false)
      .describe(
        "Release locks held by OTHER chats too. Only use this when the user explicitly asks for it " +
          "(e.g. a lock left behind by a closed chat). Requires 'paths'.",
      ),
    response_format: responseFormat,
  })
  .strict();

export const ListLocksSchema = z
  .object({
    lock_token: lockToken.describe("Optional: your token, so your own locks are marked held_by_you."),
    response_format: responseFormat,
  })
  .strict();

export const VaultInfoSchema = z.object({}).strict();
