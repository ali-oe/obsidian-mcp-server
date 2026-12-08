/**
 * Shared response-formatting helpers: consistent tool results, truncation
 * against CHARACTER_LIMIT, and frontmatter serialization.
 */

import { CHARACTER_LIMIT } from "./constants.js";
import type { Frontmatter } from "./types.js";

/** A standard MCP tool result shape (index signature keeps it assignable to the SDK's CallToolResult). */
export interface ToolResult {
  [key: string]: unknown;
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

/** Build a successful tool result with both text and structured payloads. */
export function ok(text: string, structured?: Record<string, unknown>): ToolResult {
  return {
    content: [{ type: "text", text: truncate(text) }],
    ...(structured ? { structuredContent: structured } : {}),
  };
}

/** Build an error tool result (text only, flagged as error). */
export function fail(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

/** Truncate overly long text with an explanatory suffix. */
export function truncate(text: string): string {
  if (text.length <= CHARACTER_LIMIT) return text;
  return (
    text.slice(0, CHARACTER_LIMIT) +
    `\n\n… [truncated ${text.length - CHARACTER_LIMIT} characters. ` +
    `Narrow your query, use a subfolder filter, or paginate with 'offset'.]`
  );
}

/** Serialize a plain object to a minimal YAML frontmatter block. */
export function serializeFrontmatter(fm: Frontmatter): string {
  const keys = Object.keys(fm);
  if (keys.length === 0) return "";
  const lines: string[] = ["---"];
  for (const key of keys) {
    const value = fm[key];
    if (Array.isArray(value)) {
      if (value.length === 0) {
        lines.push(`${key}: []`);
      } else {
        lines.push(`${key}:`);
        for (const item of value) lines.push(`  - ${formatScalar(item)}`);
      }
    } else {
      lines.push(`${key}: ${formatScalar(value)}`);
    }
  }
  lines.push("---");
  return lines.join("\n") + "\n";
}

function formatScalar(value: unknown): string {
  if (typeof value === "string") {
    // Quote strings that could be misparsed.
    return /[:#\[\]{}',]/.test(value) ? JSON.stringify(value) : value;
  }
  return String(value);
}

/** Paginate an array, returning the page plus pagination metadata. */
export function paginate<T>(
  items: T[],
  limit: number,
  offset: number,
): { page: T[]; total: number; count: number; hasMore: boolean; nextOffset?: number } {
  const page = items.slice(offset, offset + limit);
  const hasMore = offset + page.length < items.length;
  return {
    page,
    total: items.length,
    count: page.length,
    hasMore,
    ...(hasMore ? { nextOffset: offset + page.length } : {}),
  };
}
