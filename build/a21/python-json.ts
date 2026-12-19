/**
 * json.dumps with python's formatting: separators (', ', ': ') without indent, two-space
 * indentation with, ensure_ascii escaping, and optional recursive key sorting.
 */
export function pyJson(value: unknown, indent: number | null = null, sortKeys = false): string {
  const str = (s: string): string => {
    let out = '"';
    for (const ch of s) {
      const cp = ch.codePointAt(0)!;
      if (ch === '"') out += '\\"';
      else if (ch === "\\") out += "\\\\";
      else if (ch === "\b") out += "\\b";
      else if (ch === "\f") out += "\\f";
      else if (ch === "\n") out += "\\n";
      else if (ch === "\r") out += "\\r";
      else if (ch === "\t") out += "\\t";
      else if (cp < 0x20) out += "\\u" + cp.toString(16).padStart(4, "0");
      else if (cp < 0x7f) out += ch;
      else if (cp < 0x10000) out += "\\u" + cp.toString(16).padStart(4, "0");
      else {
        const v = cp - 0x10000;
        out += "\\u" + (0xd800 + (v >> 10)).toString(16) + "\\u" + (0xdc00 + (v & 0x3ff)).toString(16);
      }
    }
    return out + '"';
  };
  const dumps = (val: any, level: number): string => {
    if (val === null) return "null";
    if (val === true) return "true";
    if (val === false) return "false";
    if (typeof val === "number") {
      if (!Number.isFinite(val)) throw new Error("json: non-finite number");
      if (Number.isInteger(val)) return String(val);
      return String(val);
    }
    if (typeof val === "string") return str(val);
    const pad = indent === null ? "" : " ".repeat(indent * (level + 1));
    const padEnd = indent === null ? "" : " ".repeat(indent * level);
    const sep = indent === null ? ", " : ",\n" + pad;
    if (Array.isArray(val)) {
      if (val.length === 0) return "[]";
      return "[" + (indent === null ? "" : "\n" + pad) + val.map((x: unknown) => dumps(x, level + 1)).join(sep) + (indent === null ? "" : "\n" + padEnd) + "]";
    }
    let keys = Object.keys(val);
    if (sortKeys) keys = keys.sort();
    if (keys.length === 0) return "{}";
    return "{" + (indent === null ? "" : "\n" + pad) + keys.map((k) => str(k) + ": " + dumps(val[k], level + 1)).join(sep) + (indent === null ? "" : "\n" + padEnd) + "}";
  };
  return dumps(value, 0);
}
