# Obsidian MCP Server

Turn your Obsidian vault into a **second brain** that Claude can read, search, and update.

This server talks to your vault directly on the filesystem — it reads and writes the
`.md` files themselves. That means **no running Obsidian instance and no community
plugins are required**. Just point it at your vault folder.

## What Claude can do with it

| Tool | Purpose |
|------|---------|
| `obsidian_list_notes` | List notes (optionally within a folder), with metadata |
| `obsidian_read_note` | Read a note's content, frontmatter, tags, and outgoing links |
| `obsidian_search_notes` | Full-text / regex search across the whole vault |
| `obsidian_create_note` | Create a new note, with optional frontmatter |
| `obsidian_update_note` | Append, prepend, or replace a note's body |
| `obsidian_delete_note` | Delete a note (guarded by a `confirm` flag) |
| `obsidian_rename_note` | Rename/move a note and auto-update all wikilinks to it |
| `obsidian_replace_in_notes` | Find & replace text/regex across many notes (dry-run by default) |
| `obsidian_get_backlinks` | Find every note that links **to** a note |
| `obsidian_get_outgoing_links` | List the notes a note links **out** to (with existence check) |
| `obsidian_list_tags` | All tags across the vault, with counts |
| `obsidian_get_notes_by_tag` | Find notes carrying a tag (incl. nested tags) |
| `obsidian_daily_note` | Get / create / append to a dated daily note |
| `obsidian_vault_info` | Vault statistics (note count, tags, folders) |
| `obsidian_lock_note` | Lock notes for editing: others can read, but not write them |
| `obsidian_unlock_note` | Release edit locks (`force` only on explicit request) |
| `obsidian_list_locks` | Show currently locked notes, by whom and until when |

Frontmatter and inline `#tags` are parsed automatically. Wikilinks (`[[Note]]`,
`[[Note|alias]]`, `[[Note#heading]]`) are resolved by basename, matching Obsidian's
default behavior.

## Requirements

- Node.js 18 or newer
- An Obsidian vault (any folder of markdown files)

## Setup

```bash
cd obsidian-mcp-server
npm install
npm run build
```

That produces the runnable server at `dist/index.js`.

The vault location is provided via the `OBSIDIAN_VAULT_PATH` environment variable
(an absolute path to your vault folder).

### Connect it to Claude Desktop

Edit your Claude Desktop config file:

- **macOS**: `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Windows**: `%APPDATA%\Claude\claude_desktop_config.json`

Add this server (adjust both paths to your machine):

```json
{
  "mcpServers": {
    "obsidian": {
      "command": "node",
      "args": ["/absolute/path/to/obsidian-mcp-server/dist/index.js"],
      "env": {
        "OBSIDIAN_VAULT_PATH": "/absolute/path/to/your/Vault"
      }
    }
  }
}
```

Restart Claude Desktop. You should see the Obsidian tools available. Try:

> "What's in my vault? List my tags and summarize my Second Brain note."

### Test it manually

You can smoke-test over the MCP protocol with the Inspector:

```bash
OBSIDIAN_VAULT_PATH="/path/to/vault" npx @modelcontextprotocol/inspector node dist/index.js
```

## Multiple chats at the same time (v1.1)

Several chats can work on the vault simultaneously, even when each runs its own server
process (Claude Desktop, Claude Code, Cowork, …). Coordination happens through lock files
in `<vault>/.mcp-locks/` (override with `OBSIDIAN_LOCK_DIR`), so it works across processes.

- **Reads are never blocked.** `read_note`, `search_notes`, `list_notes`, etc. ignore locks.
- **Every write is serialized per note.** Simultaneous appends from different chats all land;
  nothing gets overwritten. Writes to *different* notes run in parallel.
- **Edit locks.** A chat can lock a note (`obsidian_lock_note`, or `obsidian_read_note` with
  `lock_for_edit=true`). It gets a `lock_token`; while the lock is valid, only writes that
  pass this token are accepted on that note. Every other chat can still read it, and all
  other notes stay fully writable. After a write with the token the lock is released
  (unless `keep_lock=true`).
- **Expiry.** Locks expire automatically (default 10 min, max 120), so a closed chat never
  blocks a note forever. Operation locks of crashed processes are cleaned up immediately.
- **Optimistic check.** `read_note` returns a `version`; passing it as `expected_version` to
  `update_note` rejects the write if the note changed in between.
- **Multi-note tools** (`rename_note`, `replace_in_notes`) lock every note they touch and
  change nothing if any of them is locked by another chat. A lock moves along on rename.

Tunables: `OBSIDIAN_LOCK_DIR` (lock folder), `OBSIDIAN_LOCK_WAIT_MS` (how long a write
waits for another in-flight write, default 15000).

## Design notes

- **Safety.** All paths are resolved and checked to stay inside the vault; path
  traversal (`../`) is rejected. Deletion requires an explicit `confirm=true`.
- **Context efficiency.** Listing and searching return lightweight summaries and
  snippets; responses are paginated (`limit` / `offset`) and truncated past ~25k
  characters with guidance to narrow the query.
- **Formats.** Read tools accept `response_format: "markdown"` (default, human-readable)
  or `"json"` (structured, for programmatic use). Every tool also returns
  `structuredContent`.
- **Ignored folders.** `.obsidian`, `.trash`, `.git`, `node_modules` and `.mcp-locks` are skipped.
- **No dependency on Obsidian.** Because it works on the raw files, it keeps working
  whether Obsidian is open or closed.

## Project layout

```
obsidian-mcp-server/
├── package.json
├── tsconfig.json
├── README.md
└── src/
    ├── index.ts       # Server + all tool registrations
    ├── vault.ts       # Filesystem access, parsing, search, links, tags
    ├── lock.ts        # Cross-process note locks (multi-chat safety)
    ├── errors.ts      # Shared error types
    ├── schemas.ts     # Zod input schemas
    ├── format.ts      # Response formatting, pagination, truncation
    ├── constants.ts   # Shared constants
    └── types.ts       # Shared type definitions
```

## License

MIT
