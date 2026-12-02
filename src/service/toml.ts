// Minimal TOML subset: `[section]`, `[a.b]`, `key = "string"`, integers, floats, booleans,
// multi-line basic strings ("""..."""), `#` comments. Enough for config.toml, and
// dependency-free on purpose: the service has no runtime dependencies.

export type TomlValue = string | number | boolean;
export type TomlTable = { [key: string]: TomlValue | TomlTable };

export class TomlError extends Error {
  readonly line: number;
  constructor(line: number, message: string) {
    super(`line ${line}: ${message}`);
    this.line = line;
  }
}

const KEY = /^[A-Za-z0-9_-]+$/u;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function assertSafeKey(key: string, line: number, kind: string): void {
  if (!KEY.test(key) || FORBIDDEN_KEYS.has(key)) throw new TomlError(line, `bad ${kind}`);
}

function closingBasicQuote(text: string): number {
  for (let i = 1; i < text.length; i += 1) {
    if (text[i] === "\\") {
      i += 1;
      continue;
    }
    if (text[i] === '"') return i;
  }
  return -1;
}

function unescape(raw: string, line: number): string {
  return raw.replace(/\\(["\\nrt]|u[0-9a-fA-F]{4})/gu, (_match, code: string) => {
    switch (code[0]) {
      case '"':
        return '"';
      case "\\":
        return "\\";
      case "n":
        return "\n";
      case "r":
        return "\r";
      case "t":
        return "\t";
      case "u":
        return String.fromCharCode(Number.parseInt(code.slice(1), 16));
      default:
        throw new TomlError(line, "bad escape");
    }
  });
}

function scalar(raw: string, line: number): TomlValue {
  const text = raw.trim();
  if (text.startsWith('"')) {
    const end = closingBasicQuote(text);
    if (end === -1 || text.slice(end + 1).replace(/#.*$/u, "").trim() !== "") {
      throw new TomlError(line, "unterminated string");
    }
    return unescape(text.slice(1, end), line);
  }
  if (text.startsWith("'")) {
    const end = text.indexOf("'", 1);
    if (end === -1 || text.slice(end + 1).replace(/#.*$/u, "").trim() !== "") {
      throw new TomlError(line, "unterminated string");
    }
    return text.slice(1, end);
  }
  const bare = text.replace(/#.*$/u, "").trim();
  if (bare === "true") return true;
  if (bare === "false") return false;
  if (/^[+-]?\d+$/u.test(bare)) return Number.parseInt(bare, 10);
  if (/^[+-]?\d+\.\d+$/u.test(bare)) return Number.parseFloat(bare);
  throw new TomlError(line, "unsupported value");
}

function tableFor(root: TomlTable, path: string[], line: number): TomlTable {
  let current = root;
  for (const part of path) {
    assertSafeKey(part, line, "table name");
    const existing = Object.hasOwn(current, part) ? current[part] : undefined;
    if (existing === undefined) {
      const created: TomlTable = {};
      current[part] = created;
      current = created;
    } else if (typeof existing === "object") {
      current = existing;
    } else {
      throw new TomlError(line, `${part} is not a table`);
    }
  }
  return current;
}

export function parseToml(source: string): TomlTable {
  const root: TomlTable = {};
  let table = root;
  const lines = source.split(/\r?\n/u);
  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    const line = lines[index]!.trim();
    if (line === "" || line.startsWith("#")) continue;
    const header = /^\[([^\]]+)\]\s*(#.*)?$/u.exec(line);
    if (header) {
      table = tableFor(
        root,
        header[1]!.split(".").map((part) => part.trim()),
        lineNumber,
      );
      continue;
    }
    const equals = line.indexOf("=");
    if (equals === -1) throw new TomlError(lineNumber, "expected key = value");
    const key = line.slice(0, equals).trim();
    assertSafeKey(key, lineNumber, "key");
    if (Object.hasOwn(table, key)) throw new TomlError(lineNumber, `duplicate key ${key}`);
    let rawValue = line.slice(equals + 1).trim();
    if (rawValue.startsWith('"""')) {
      const parts = [rawValue.slice(3)];
      let closed = parts[0]!.includes('"""');
      while (!closed) {
        index += 1;
        if (index >= lines.length) throw new TomlError(lineNumber, "unterminated multi-line string");
        parts.push(lines[index]!);
        closed = lines[index]!.includes('"""');
      }
      const joined = parts.join("\n");
      const body = joined.slice(0, joined.indexOf('"""'));
      table[key] = unescape(body.replace(/^\n/u, ""), lineNumber);
      continue;
    }
    table[key] = scalar(rawValue, lineNumber);
  }
  return root;
}
