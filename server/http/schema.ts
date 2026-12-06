/**
 * A small JSON-shape tool for the API contract (S-247), written here because no validator package is declared: it derives an OpenAPI 3.0
 * schema from real values, merges several samples of the same response, and checks a value against such a schema. It knows only the keywords it
 * writes (type, nullable, properties, required, additionalProperties, items, anyOf) and refuses any other, so a hand edit cannot pass unchecked.
 */
export interface Schema {
  type?: "object" | "array" | "string" | "integer" | "number" | "boolean";
  nullable?: boolean;
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: false | Schema;
  items?: Schema;
  anyOf?: Schema[];
}
const KEYWORDS = new Set(["type", "nullable", "properties", "required", "additionalProperties", "items", "anyOf"]);

/** Objects whose keys are data (codes, years, ids) are described once for all values, not key by key. */
export function looksLikeMap(keys: string[]): boolean {
  if (keys.length > 60) return true;
  if (!keys.length) return false;
  if (keys.every((k) => /^\d+(-\d+)?$/.test(k))) return true;
  if (keys.every((k) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(k))) return true;
  return keys.length >= 3 && keys.every((k) => /^[A-Z0-9][A-Z0-9()._ &-]*$/.test(k));
}

export function derive(value: unknown): Schema {
  if (value === null || value === undefined) return { nullable: true };
  if (Array.isArray(value)) return { type: "array", items: value.map(derive).reduce(merge, {}) };
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
    if (!entries.length) return { type: "object" }; // nothing seen inside yet
    if (looksLikeMap(entries.map(([k]) => k))) return { type: "object", additionalProperties: entries.map(([, v]) => derive(v)).reduce(merge, {}) };
    const keys = entries.map(([k]) => k).sort();
    return { type: "object", properties: Object.fromEntries(keys.map((k) => [k, derive((value as Record<string, unknown>)[k])])), required: keys, additionalProperties: false };
  }
  if (typeof value === "number") return { type: Number.isInteger(value) ? "integer" : "number" };
  if (typeof value === "string") return { type: "string" };
  if (typeof value === "boolean") return { type: "boolean" };
  throw new Error(`not a JSON value: ${typeof value}`);
}

const isEmpty = (s: Schema) => !s.type && !s.anyOf && !s.nullable;
const orNull = (s: Schema, nullable: boolean): Schema => (nullable ? { ...s, nullable: true } : s);

/** The smallest shape that accepts everything either input accepts. `{}` means "nothing seen yet". */
export function merge(a: Schema, b: Schema): Schema {
  if (isEmpty(a)) return b;
  if (isEmpty(b)) return a;
  const nullable = !!(a.nullable || b.nullable);
  if (!a.type && !a.anyOf) return orNull(b, true);
  if (!b.type && !b.anyOf) return orNull(a, true);
  if (a.anyOf || b.anyOf) {
    const all = [...(a.anyOf ?? [{ ...a, nullable: undefined }]), ...(b.anyOf ?? [{ ...b, nullable: undefined }])];
    const out: Schema[] = [];
    for (const s of all) {
      const i = out.findIndex((o) => sameKind(o, s));
      if (i < 0) out.push(clean(s)); else out[i] = merge(out[i], clean(s));
    }
    return orNull(out.length === 1 ? out[0] : { anyOf: out }, nullable);
  }
  if (!sameKind(a, b)) return orNull({ anyOf: [clean({ ...a, nullable: undefined }), clean({ ...b, nullable: undefined })] }, nullable);
  if (a.type === "integer" || a.type === "number") return orNull({ type: a.type === b.type ? a.type : "number" }, nullable);
  if (a.type === "array") return orNull({ type: "array", items: merge(a.items ?? {}, b.items ?? {}) }, nullable);
  if (a.type === "object") {
    const bare = (s: Schema) => !s.properties && s.additionalProperties === undefined;
    if (bare(a)) return orNull(b, nullable);
    if (bare(b)) return orNull(a, nullable);
    if (a.properties && b.properties) {
      const keys = [...new Set([...Object.keys(a.properties), ...Object.keys(b.properties)])].sort();
      return orNull({
        type: "object",
        properties: Object.fromEntries(keys.map((k) => [k, merge(a.properties![k] ?? {}, b.properties![k] ?? {})])),
        required: keys.filter((k) => a.required?.includes(k) && b.required?.includes(k)),
        additionalProperties: false,
      }, nullable);
    }
    const values = (s: Schema) => (s.properties ? Object.values(s.properties).reduce(merge, {}) : (s.additionalProperties || {}));
    return orNull({ type: "object", additionalProperties: merge(values(a), values(b)) }, nullable);
  }
  return orNull({ type: a.type }, nullable);
}
const kind = (s: Schema) => (s.type === "integer" ? "number" : s.type);
const sameKind = (a: Schema, b: Schema) => kind(a) === kind(b);
const clean = (s: Schema): Schema => { const o = { ...s }; if (o.nullable === undefined) delete o.nullable; return o; };

/** Problems found, at most `limit`; an empty list means the value fits. */
export function validate(schema: Schema, value: unknown, at = "$", limit = 10): string[] {
  const out: string[] = [];
  check(schema, value, at, out, limit);
  return out;
}
function check(s: Schema, v: unknown, at: string, out: string[], limit: number): void {
  if (out.length >= limit) return;
  const bad = (why: string) => { out.push(`${at}: ${why}`); };
  for (const k of Object.keys(s)) if (!KEYWORDS.has(k)) return bad(`the schema uses "${k}", which this validator does not check`);
  if (v === null) { if (!s.nullable && (s.type || s.anyOf)) bad("is null"); return; }
  if (s.anyOf) {
    if (!s.anyOf.some((o) => validate(o, v, at, 1).length === 0)) bad("matches none of the alternatives");
    return;
  }
  if (!s.type) return; // nothing was ever seen here, so nothing is claimed
  const t = Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v;
  if (t !== s.type && !(s.type === "number" && t === "integer")) return bad(`is ${t}, expected ${s.type}`);
  if (s.type === "array") { (v as unknown[]).forEach((x, i) => check(s.items ?? {}, x, `${at}[${i}]`, out, limit)); return; }
  if (s.type !== "object") return;
  const o = v as Record<string, unknown>;
  for (const k of s.required ?? []) if (o[k] === undefined) bad(`is missing "${k}"`);
  for (const [k, x] of Object.entries(o)) {
    if (x === undefined) continue;
    const p = s.properties && Object.prototype.hasOwnProperty.call(s.properties, k) ? s.properties[k] : undefined;
    if (p) check(p, x, `${at}.${k}`, out, limit);
    else if (s.additionalProperties === false) bad(`has a property "${k}" the contract does not list`);
    else if (s.additionalProperties) check(s.additionalProperties, x, `${at}.${k}`, out, limit);
  }
}

/** True when the shape has a part never observed (an array that was always empty, a value that was always null). */
export function hasUnknownPart(s: Schema): boolean {
  if (!s.type && !s.anyOf) return true;
  if (s.anyOf) return s.anyOf.some(hasUnknownPart);
  if (s.type === "array") return hasUnknownPart(s.items ?? {});
  if (s.type !== "object") return false;
  if (!s.properties && s.additionalProperties === undefined) return true;
  if (s.properties) return Object.values(s.properties).some(hasUnknownPart);
  return s.additionalProperties ? hasUnknownPart(s.additionalProperties) : false;
}
