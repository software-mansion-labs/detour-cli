/** A value from an XML property list. `data` becomes a Buffer and a `CF$UID` dict a `{ uid }`. */
export type PlistValue = string | number | boolean | Date | Buffer | { uid: number } | PlistValue[] | { [key: string]: PlistValue };

type Token = { tag: string; close: boolean; selfClosing: boolean; text: string };

function* tokens(xml: string): Generator<Token> {
  const pattern = /<(\/?)([a-zA-Z]+)[^>]*?(\/?)>([^<]*)/g;
  for (const match of xml.replace(/<\?xml[^>]*>|<!DOCTYPE[^>]*>/g, "").matchAll(pattern)) {
    yield { close: match[1] === "/", tag: match[2] ?? "", selfClosing: match[3] === "/", text: match[4] ?? "" };
  }
}

function unescape(text: string): string {
  return text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}

/** Parses `plutil -convert xml1` output. Only the element types plists use are understood. */
export function parsePlistXml(xml: string): PlistValue {
  const stream = tokens(xml);
  const next = (): Token => {
    const item = stream.next();
    if (item.done) throw new Error("Unexpected end of plist");
    return item.value;
  };
  const value = (token: Token): PlistValue => {
    switch (token.tag) {
      case "string":
        return token.selfClosing ? "" : (next(), unescape(token.text));
      case "key":
        return (next(), unescape(token.text));
      case "integer":
      case "real":
        return (next(), Number(token.text.trim()));
      case "true":
        return true;
      case "false":
        return false;
      case "date":
        return (next(), new Date(token.text.trim()));
      case "data":
        return (next(), Buffer.from(token.text.replace(/\s+/g, ""), "base64"));
      case "array": {
        const items: PlistValue[] = [];
        if (token.selfClosing) return items;
        for (let item = next(); !(item.close && item.tag === "array"); item = next()) items.push(value(item));
        return items;
      }
      case "dict": {
        const dict: Record<string, PlistValue> = {};
        if (token.selfClosing) return dict;
        for (let item = next(); !(item.close && item.tag === "dict"); item = next()) {
          const key = value(item) as string;
          dict[key] = value(next());
        }
        const uid = dict["CF$UID"];
        return Object.keys(dict).length === 1 && typeof uid === "number" ? { uid } : dict;
      }
      default:
        throw new Error(`Unexpected <${token.tag}> in plist`);
    }
  };
  for (let token = next(); ; token = next()) {
    if (token.tag === "plist" && !token.close) return value(next());
  }
}

function isUid(value: unknown): value is { uid: number } {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date) && !Buffer.isBuffer(value) && "uid" in (value as object);
}

/**
 * Resolves an `NSKeyedArchiver` archive into plain values: collections become arrays and objects,
 * `NSString`/`NSDate` their value, and any other class an object with a `$class` name.
 */
export function unarchive(archive: PlistValue): unknown {
  const root = archive as { $objects?: PlistValue[]; $top?: Record<string, PlistValue> };
  const objects = root.$objects ?? [];
  const seen = new Map<number, unknown>();
  const resolve = (value: PlistValue, depth = 0): unknown => {
    if (depth > 40) return null;
    if (isUid(value)) {
      if (seen.has(value.uid)) return seen.get(value.uid);
      const resolved = resolve(objects[value.uid] ?? null!, depth + 1);
      seen.set(value.uid, resolved);
      return resolved;
    }
    if (value === "$null") return null;
    if (Array.isArray(value)) return value.map((item) => resolve(item, depth + 1));
    if (!value || typeof value !== "object" || value instanceof Date || Buffer.isBuffer(value)) return value;
    const dict = value as Record<string, PlistValue>;
    const classRef = dict["$class"];
    const className = isUid(classRef) ? ((objects[classRef.uid] as Record<string, PlistValue> | undefined)?.["$classname"] as string | undefined) : undefined;
    const keys = dict["NS.keys"];
    const values = dict["NS.objects"];
    if (Array.isArray(keys) && Array.isArray(values)) {
      return Object.fromEntries(keys.map((key, index) => [String(resolve(key, depth + 1)), resolve(values[index]!, depth + 1)]));
    }
    if (Array.isArray(values)) return values.map((item) => resolve(item, depth + 1));
    const numbered = Object.keys(dict).filter((key) => key.startsWith("NS.object.")).sort((a, b) => Number(a.slice(10)) - Number(b.slice(10)));
    if (numbered.length > 0) return numbered.map((key) => resolve(dict[key]!, depth + 1));
    if (typeof dict["NS.string"] === "string") return dict["NS.string"];
    if (typeof dict["NS.time"] === "number") return new Date(Date.UTC(2001, 0, 1) + dict["NS.time"] * 1000);
    const out: Record<string, unknown> = className ? { $class: className } : {};
    for (const [key, item] of Object.entries(dict)) if (key !== "$class") out[key] = resolve(item, depth + 1);
    return out;
  };
  const top = root.$top?.["root"];
  return top === undefined ? null : resolve(top);
}
