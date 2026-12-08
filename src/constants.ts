/**
 * Shared constants for the Obsidian MCP server.
 */

/** Maximum size (in characters) of any single tool response before truncation. */
export const CHARACTER_LIMIT = 25000;

/** File extension used for Obsidian notes. */
export const NOTE_EXTENSION = ".md";

/** Directories that should never be treated as notes / traversed. */
export const IGNORED_DIRS = new Set([".obsidian", ".trash", ".git", "node_modules", ".mcp-locks"]);

/** Default number of context characters to show around a search match. */
export const SEARCH_SNIPPET_RADIUS = 120;

/** Response output formats. */
export enum ResponseFormat {
  MARKDOWN = "markdown",
  JSON = "json",
}
