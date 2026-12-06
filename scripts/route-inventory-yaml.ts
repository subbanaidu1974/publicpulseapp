/**
 * Reads the part of YAML the API contract files use (S-247). No YAML package is declared by this project, so this reads block maps and lists, one-line
 * flow maps and lists, quoted and plain scalars and `|` text blocks, and throws on anything else (anchors, tags, folded text, tabs), never guesses.
 */
export type Yaml = null | boolean | number | string | Yaml[] | { [key: string]: Yaml };

interface Line { indent: number; text: string; no: number; raw: string }

export function parseYaml(source: string): Yaml {
  const lines: Line[] = source.replace(/\r\n/g, "\n").split("\n").map((raw, i) => ({ raw, no: i + 1, indent: raw.length - raw.trimStart().length, text: raw.trim() }));
  let at = 0;
  const fail = (l: Line, why: string): never => { throw new Error(`contract YAML line ${l.no}: ${why}: ${l.text}`); };
  const blank = (l: Line) => l.text === "" || l.text.startsWith("#");
  const peek = (): Line | undefined => { while (at < lines.length && blank(lines[at])) at++; return lines[at]; };

  const isItem = (t: string) => t === "-" || t.startsWith("- ");
  const splitKey = (t: string): [string, string] | null => {
    const m = /^("(?:[^"\\]|\\.)*"|'[^']*'|[^\s"'{[][^:]*?):(?:\s+(.*))?$/.exec(t);
    return m ? [unquote(m[1]), (m[2] ?? "").trim()] : null;
  };

  function block(indent: number): Yaml {
    const first = peek()!;
    if (first.raw.includes("\t")) fail(first, "tabs are not read");
    if (isItem(first.text)) {
      const out: Yaml[] = [];
      for (let l = peek(); l && l.indent === indent && isItem(l.text); l = peek()) {
        const rest = l.text.slice(1).trim();
        if (!rest) { at++; out.push(child(indent)); continue; }
        if (splitKey(rest)) { lines[at] = { ...l, indent: indent + 2, text: rest }; out.push(block(indent + 2)); continue; }
        at++; out.push(inline(rest, l));
      }
      return out;
    }
    const out: Record<string, Yaml> = {};
    for (let l = peek(); l && l.indent === indent && !isItem(l.text); l = peek()) {
      const kv = splitKey(l.text) ?? fail(l, "expected key: value");
      const [key, rest] = kv;
      if (Object.prototype.hasOwnProperty.call(out, key)) fail(l, "the key is repeated");
      at++;
      if (rest === "") out[key] = child(indent);
      else if (rest === "|") out[key] = textBlock(indent);
      else out[key] = inline(rest, l);
    }
    const next = peek();
    if (next && next.indent > indent) fail(next, "unexpected indentation");
    return out;
  }
  function child(parent: number): Yaml {
    const n = peek();
    if (n && (n.indent > parent || (n.indent === parent && isItem(n.text)))) return block(n.indent);
    return null;
  }
  function textBlock(parent: number): string {
    const out: string[] = [];
    let base = -1;
    for (; at < lines.length; at++) {
      const l = lines[at];
      if (l.text !== "" && l.indent <= parent) break;
      if (base < 0 && l.text !== "") base = l.indent;
      out.push(l.raw.slice(Math.max(0, base)));
    }
    return out.join("\n").replace(/\n+$/, "") + "\n";
  }
  function inline(text: string, l: Line): Yaml {
    if (/^[&*!>%@`]/.test(text)) fail(l, "this YAML feature is not read");
    if (!/^[{["']/.test(text)) return scalar(text);
    let i = 0;
    const ws = () => { while (text[i] === " ") i++; };
    const quoted = (): string => {
      const m = (text[i] === '"' ? /^"(?:[^"\\]|\\.)*"/ : /^'(?:[^']|'')*'/).exec(text.slice(i)) ?? fail(l, "unterminated quote");
      i += m[0].length;
      return unquote(m[0]);
    };
    const value = (stop: string): Yaml => {
      ws();
      if (text[i] === "{") {
        i++; const o: Record<string, Yaml> = {};
        for (ws(); text[i] !== "}"; ws()) {
          let key: string;
          if (text[i] === '"' || text[i] === "'") key = quoted();
          else { const c = text.indexOf(":", i); if (c < 0) fail(l, "expected key: value"); key = text.slice(i, c).trim(); i = c; }
          ws(); if (text[i] !== ":") fail(l, "expected ':'"); i++;
          o[key] = value(",}");
          ws(); if (text[i] === ",") i++; else if (text[i] !== "}") fail(l, "expected ',' or '}'");
        }
        i++; return o;
      }
      if (text[i] === "[") {
        i++; const a: Yaml[] = [];
        for (ws(); text[i] !== "]"; ws()) {
          a.push(value(",]"));
          ws(); if (text[i] === ",") i++; else if (text[i] !== "]") fail(l, "expected ',' or ']'");
        }
        i++; return a;
      }
      if (text[i] === '"' || text[i] === "'") return quoted();
      let j = i;
      while (j < text.length && !stop.includes(text[j])) j++;
      const plain = text.slice(i, j).trim();
      if (!plain) fail(l, "empty value");
      i = j; return scalar(plain);
    };
    const v = value("");
    ws();
    if (i < text.length) fail(l, "text after the value");
    return v;
  }

  if (!peek()) return null;
  const doc = block(peek()!.indent);
  const left = peek();
  if (left) fail(left, "unexpected line");
  return doc;
}

function unquote(s: string): string {
  if (s.startsWith('"')) return JSON.parse(s) as string;
  if (s.startsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
  return s;
}
function scalar(s: string): Yaml {
  if (s === "true") return true;
  if (s === "false") return false;
  if (s === "null" || s === "~") return null;
  if (/^-?(0|[1-9]\d*)(\.\d+)?$/.test(s)) return Number(s);
  return s;
}
