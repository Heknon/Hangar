const parse = (version: string) => version.replace(/^v/, "").split(/[-+]/)[0]!.split(".").map((part) => Number(part) || 0);

function compare(a: string, b: string): number {
  const [x, y] = [parse(a), parse(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const diff = (x[i] ?? 0) - (y[i] ?? 0);
    if (diff) return Math.sign(diff);
  }
  return 0;
}

function caretUpper(base: string): string {
  const [major = 0, minor = 0, patch = 0] = parse(base);
  if (major > 0) return `${major + 1}.0.0`;
  if (minor > 0) return `0.${minor + 1}.0`;
  return `0.0.${patch + 1}`;
}

/** Space-separated comparators (`>=1.2 <2`), `^x`, `~x`, `*`, or an exact version. `||` is not supported. */
export function satisfies(version: string, range: string | undefined): boolean {
  if (!range?.trim() || range.trim() === "*" || range.trim() === "latest") return true;
  return range
    .trim()
    .split(/\s+/)
    .every((comparator) => {
      const match = /^(>=|<=|>|<|=|\^|~)?(.+)$/.exec(comparator);
      if (!match) return false;
      const [, op = "=", target = ""] = match;
      const c = compare(version, target);
      if (op === ">=") return c >= 0;
      if (op === "<=") return c <= 0;
      if (op === ">") return c > 0;
      if (op === "<") return c < 0;
      if (op === "^") return c >= 0 && compare(version, caretUpper(target)) < 0;
      if (op === "~") {
        const [major = 0, minor = 0] = parse(target);
        return c >= 0 && compare(version, `${major}.${minor + 1}.0`) < 0;
      }
      return c === 0;
    });
}
