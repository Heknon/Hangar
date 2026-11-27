export const BEGIN = "<!-- hangar:begin -->";
export const END = "<!-- hangar:end -->";

/**
 * The agent's user-scope instructions file with Hangar's region replaced (or removed when `block` is
 * undefined). Everything outside the markers is the user's and is kept byte for byte; a new region goes first.
 */
export function withInstructions(existing: string | undefined, block: string | undefined): string | undefined {
  const text = existing ?? "";
  const start = text.indexOf(BEGIN);
  const end = start === -1 ? -1 : text.indexOf(END, start);
  const region = block === undefined ? "" : `${BEGIN}\n<!-- Written by Hangar at every start; edit outside these markers. -->\n${block.trim()}\n${END}\n`;
  if (start !== -1 && end !== -1) {
    const before = text.slice(0, start);
    const after = text.slice(end + END.length).replace(/^\n/, "");
    return region ? `${before}${region}${after}` : `${before}${after.replace(/^\n/, "")}`;
  }
  if (!region) return existing;
  return text ? `${region}\n${text}` : region;
}
