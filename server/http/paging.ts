/**
 * Cursor paging for list routes (S-265). It is opt-in: a request with neither `limit` nor `cursor` is not paged, so a client written before this
 * gets the answer it always got. A paged answer adds `next_cursor` (null on the last page).
 *
 * The cursor is opaque to clients (base64url of the sort key of the last row sent, tagged with the list it belongs to). It is NOT a secret and
 * not signed: the route's own authorisation decides what a person may see, and a made-up cursor can only move the starting point inside that.
 * Lists page by sort key ("keyset"), not by offset, so rows added or removed between two pages do not shift the others.
 */
export const PAGE_DEFAULT = 50;
export const PAGE_MAX = 200;
const CURSOR_MAX_CHARS = 600;

export type CursorPart = "string" | "number";
export type CursorKey = (string | number)[];
export interface Page { limit: number; after: CursorKey | null }

export class PageError extends Error {
  constructor(public code: "bad_limit" | "bad_cursor", message: string) { super(message); this.name = "PageError"; }
}

export const encodeCursor = (list: string, key: CursorKey): string => Buffer.from(JSON.stringify([list, ...key]), "utf8").toString("base64url");

function decodeCursor(list: string, shape: CursorPart[], raw: string): CursorKey {
  const bad = () => new PageError("bad_cursor", "this cursor is not one this list gave out: start again without it");
  if (!raw || raw.length > CURSOR_MAX_CHARS || !/^[A-Za-z0-9_-]+$/.test(raw)) throw bad();
  let value: unknown;
  try { value = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")); } catch { throw bad(); }
  if (!Array.isArray(value) || value.length !== shape.length + 1 || value[0] !== list) throw bad();
  const key = value.slice(1) as unknown[];
  if (!key.every((v, i) => typeof v === shape[i] && (typeof v !== "number" || Number.isSafeInteger(v)))) throw bad();
  return key as CursorKey;
}

/** null: the request did not ask for pages. `list` names the list and `shape` the types of its sort key. */
export function parsePage(query: Record<string, unknown>, list: string, shape: CursorPart[]): Page | null {
  const { limit, cursor } = query;
  if (limit === undefined && cursor === undefined) return null;
  let n = PAGE_DEFAULT;
  if (limit !== undefined) {
    if (typeof limit !== "string" || !/^[1-9]\d{0,5}$/.test(limit) || Number(limit) > PAGE_MAX) throw new PageError("bad_limit", `limit must be a whole number from 1 to ${PAGE_MAX}`);
    n = Number(limit);
  }
  if (cursor === undefined) return { limit: n, after: null };
  if (typeof cursor !== "string") throw new PageError("bad_cursor", "give one cursor");
  return { limit: n, after: decodeCursor(list, shape, cursor) };
}

/** Order two sort keys of one list: strings and numbers compare by value, key part by key part. */
export function cmpKey(a: CursorKey, b: CursorKey): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return a.length - b.length;
}

/** Page a list that is already in memory and already sorted (`order` says how): the rows after the cursor, `limit` of them, and the next cursor. */
export function pageFrom<T>(sorted: T[], page: Page, list: string, keyOf: (row: T) => CursorKey, order: "asc" | "desc" = "asc"): { rows: T[]; next_cursor: string | null } {
  const after = page.after;
  const rest = after ? sorted.filter((r) => (order === "asc" ? cmpKey(keyOf(r), after) > 0 : cmpKey(keyOf(r), after) < 0)) : sorted;
  return pageOf(rest.slice(0, page.limit + 1), page, list, keyOf);
}

/** `rows` is what the store returned when asked for `page.limit + 1` rows after `page.after`. */
export function pageOf<T>(rows: T[], page: Page, list: string, keyOf: (row: T) => CursorKey): { rows: T[]; next_cursor: string | null } {
  const shown = rows.slice(0, page.limit);
  return { rows: shown, next_cursor: rows.length > page.limit ? encodeCursor(list, keyOf(shown[shown.length - 1])) : null };
}
