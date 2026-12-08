/**
 * Shared TypeScript type definitions for the Obsidian MCP server.
 */

/** A note's parsed frontmatter (YAML) as a plain key/value map. */
export type Frontmatter = Record<string, unknown>;

/** Lightweight metadata about a note, without its full body. */
export interface NoteSummary {
  /** Vault-relative path, e.g. "Projects/Second Brain.md". */
  path: string;
  /** Note title (basename without extension, or frontmatter `title`). */
  title: string;
  /** Size of the file in bytes. */
  size: number;
  /** Last modified time as ISO 8601 string. */
  modified: string;
  /** Created time as ISO 8601 string. */
  created: string;
  /** Tags found in frontmatter and inline (#tag), de-duplicated. */
  tags: string[];
}

/** A note including its body content and parsed frontmatter. */
export interface Note extends NoteSummary {
  /** Raw frontmatter block parsed into an object (empty if none). */
  frontmatter: Frontmatter;
  /** Note body with the frontmatter block stripped. */
  content: string;
  /** Wikilink targets referenced by this note (e.g. "Other Note"). */
  outgoingLinks: string[];
  /** Short content hash of the raw file; changes whenever the file changes. */
  version: string;
}

/** A single full-text search hit. */
export interface SearchHit {
  path: string;
  title: string;
  /** Number of times the query matched in this note. */
  matches: number;
  /** Text snippets around the first few matches. */
  snippets: string[];
}

/** A backlink: another note that links to the target note. */
export interface Backlink {
  /** Path of the note that contains the link. */
  path: string;
  title: string;
  /** The raw link text used, e.g. "[[Target|alias]]". */
  linkText: string;
  /** Snippet of surrounding context. */
  context: string;
}
