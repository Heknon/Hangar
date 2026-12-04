/**
 * Just enough XML for AWS's query APIs (EC2, STS, IAM) and S3: elements, attributes, text, entities and CDATA.
 * No DTDs, no namespaces beyond keeping the prefix in the name: AWS's answers need neither.
 */
export interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = (text: string) =>
  text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-z]+);/g, (whole, entity: string) =>
    entity.startsWith("#x") ? String.fromCodePoint(parseInt(entity.slice(2), 16)) : entity.startsWith("#") ? String.fromCodePoint(Number(entity.slice(1))) : (ENTITIES[entity] ?? whole),
  );

export function parseXml(source: string): XmlNode {
  const root: XmlNode = { name: "#document", attrs: {}, children: [], text: "" };
  const stack: XmlNode[] = [root];
  let at = 0;
  while (at < source.length) {
    const open = source.indexOf("<", at);
    const textEnd = open === -1 ? source.length : open;
    if (textEnd > at) stack.at(-1)!.text += decode(source.slice(at, textEnd));
    if (open === -1) break;
    if (source.startsWith("<![CDATA[", open)) {
      const end = source.indexOf("]]>", open);
      if (end === -1) throw new Error("unterminated CDATA");
      stack.at(-1)!.text += source.slice(open + 9, end);
      at = end + 3;
      continue;
    }
    if (source.startsWith("<!--", open)) {
      const end = source.indexOf("-->", open);
      at = end === -1 ? source.length : end + 3;
      continue;
    }
    const close = source.indexOf(">", open);
    if (close === -1) throw new Error("unterminated tag");
    const tag = source.slice(open + 1, close);
    at = close + 1;
    if (tag.startsWith("?") || tag.startsWith("!")) continue;
    if (tag.startsWith("/")) {
      const name = tag.slice(1).trim();
      const node = stack.pop();
      if (!node || node.name !== name) throw new Error(`mismatched </${name}>`);
      continue;
    }
    const selfClosing = tag.endsWith("/");
    const body = selfClosing ? tag.slice(0, -1) : tag;
    const name = /^[^\s/>]+/.exec(body)?.[0] ?? "";
    const attrs: Record<string, string> = {};
    for (const match of body.slice(name.length).matchAll(/([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) attrs[match[1]!] = decode(match[3] ?? match[4] ?? "");
    const node: XmlNode = { name, attrs, children: [], text: "" };
    stack.at(-1)!.children.push(node);
    if (!selfClosing) stack.push(node);
  }
  if (stack.length !== 1) throw new Error(`unclosed <${stack.at(-1)!.name}>`);
  const [top] = root.children;
  if (!top) throw new Error("no element");
  return top;
}

/** The first child named `name` (a path of names separated by `.` walks down). */
export function child(node: XmlNode | undefined, path: string): XmlNode | undefined {
  let at = node;
  for (const name of path.split(".")) at = at?.children.find((c) => c.name === name);
  return at;
}

/** The text of the child at `path`, trimmed; undefined when there is none. */
export function text(node: XmlNode | undefined, path: string): string | undefined {
  const found = child(node, path);
  return found ? found.text.trim() : undefined;
}

/** A list in AWS's shapes: EC2's `<set><item>…`, and the query APIs' `<list><member>…`. */
export function items(node: XmlNode | undefined, path: string): XmlNode[] {
  const list = child(node, path);
  return list ? list.children.filter((c) => c.name === "item" || c.name === "member") : [];
}

/** EC2's `<tagSet>` as a record. */
export function tags(node: XmlNode | undefined): Record<string, string> {
  return Object.fromEntries(items(node, "tagSet").map((tag) => [text(tag, "key") ?? "", text(tag, "value") ?? ""]));
}

const escapes: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };
/** Text made safe inside an element or an attribute. */
export const escapeXml = (value: string) => value.replace(/[&<>"']/g, (c) => escapes[c]!);
