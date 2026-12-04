/** One entry of docs/search.json, as the build writes it (apps/site/src/build.ts). */
interface Entry {
  t: string;
  h: string;
  u: string;
  x: string;
}

const words = (text: string) => text.toLowerCase().split(/[^\p{L}\p{N}_.-]+/u).filter(Boolean);

/** Each query word must appear; a hit in the title or heading counts most, and a whole word more than a prefix. */
export function rank(entries: Entry[], query: string, limit = 12): Entry[] {
  const terms = words(query);
  if (!terms.length) return [];
  const scored: [number, Entry][] = [];
  for (const entry of entries) {
    const title = entry.t.toLowerCase();
    const heading = entry.h.toLowerCase();
    const text = entry.x.toLowerCase();
    let score = 0;
    let all = true;
    for (const term of terms) {
      let s = 0;
      if (heading.includes(term)) s += 8;
      if (title.includes(term)) s += 6;
      if (text.includes(term)) s += 1 + Math.min(3, text.split(term).length - 2);
      if (s && new RegExp(`(^|[^\\p{L}\\p{N}])${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\p{L}\\p{N}])`, "u").test(`${heading} ${title}`)) s += 4;
      if (!s) {
        all = false;
        break;
      }
      score += s;
    }
    if (all) scored.push([score - entry.u.length / 1000, entry]);
  }
  return scored.sort((a, b) => b[0] - a[0]).slice(0, limit).map(([, e]) => e);
}

function snippet(text: string, query: string): string {
  const term = words(query)[0] ?? "";
  const at = text.toLowerCase().indexOf(term);
  const start = Math.max(0, at - 40);
  return `${start > 0 ? "…" : ""}${text.slice(start, start + 160)}`;
}

function highlightInto(element: HTMLElement, text: string, query: string): void {
  const terms = words(query).filter((t) => t.length > 1);
  if (!terms.length) {
    element.textContent = text;
    return;
  }
  const pattern = new RegExp(`(${terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "gi");
  for (const part of text.split(pattern)) {
    if (!part) continue;
    if (pattern.test(part)) {
      const mark = document.createElement("mark");
      mark.textContent = part;
      element.append(mark);
    } else element.append(document.createTextNode(part));
    pattern.lastIndex = 0;
  }
}

export function startSearch(): void {
  const dialog = document.querySelector<HTMLElement>("[data-search]");
  if (!dialog) return;
  const input = dialog.querySelector<HTMLInputElement>("input")!;
  const list = dialog.querySelector<HTMLUListElement>(".search-results")!;
  // Said aloud as it changes: no results, or an index that did not load. The listbox holds only options.
  const status = dialog.querySelector<HTMLElement>("[data-search-status]")!;
  const say = (text: string) => {
    status.textContent = text;
    status.hidden = !text;
  };
  /** The combobox's state: whether its listbox shows options, and which one is active. */
  const expanded = (open: boolean) => {
    input.setAttribute("aria-expanded", String(open));
    if (!open) input.removeAttribute("aria-activedescendant");
  };
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  for (const key of document.querySelectorAll<HTMLElement>("[data-search-key]")) key.textContent = mac ? "⌘ K" : "Ctrl K";
  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-search-open]")) {
    button.hidden = false;
    button.addEventListener("click", () => open());
  }

  let entries: Entry[] | undefined;
  let loading: Promise<void> | undefined;
  let selected = 0;
  let opener: Element | null = null;
  const load = () =>
    (loading ??= fetch("/docs/search.json")
      .then((r) => (r.ok ? (r.json() as Promise<Entry[]>) : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((data) => {
        entries = data;
      })
      .catch(() => {
        entries = [];
        loading = undefined;
        list.innerHTML = "";
        expanded(false);
        say("The search index did not load. Reload the page to try again, or use the pages list.");
      }));

  const results = () => [...list.querySelectorAll<HTMLAnchorElement>("a")];
  const select = (i: number) => {
    const all = results();
    if (!all.length) return;
    selected = (i + all.length) % all.length;
    for (const [j, a] of all.entries()) a.setAttribute("aria-selected", String(j === selected));
    all[selected]!.scrollIntoView({ block: "nearest" });
    input.setAttribute("aria-activedescendant", all[selected]!.id);
  };
  const render = () => {
    if (!entries) return;
    const query = input.value.trim();
    list.innerHTML = "";
    expanded(false);
    say("");
    if (!query) return;
    const found = rank(entries, query);
    if (!found.length) {
      say(`Nothing in the docs matches "${query}".`);
      return;
    }
    for (const [i, entry] of found.entries()) {
      const li = document.createElement("li");
      li.setAttribute("role", "presentation");
      const a = document.createElement("a");
      a.href = entry.u;
      a.id = `search-result-${i}`;
      a.setAttribute("role", "option");
      const title = document.createElement("span");
      title.className = "r-title";
      highlightInto(title, entry.h || entry.t, query);
      const path = document.createElement("span");
      path.className = "r-path";
      path.textContent = entry.h ? entry.t : "Page";
      const text = document.createElement("span");
      text.className = "r-text";
      highlightInto(text, snippet(entry.x, query), query);
      a.append(title, path, text);
      a.addEventListener("click", () => close());
      li.append(a);
      list.append(li);
    }
    expanded(true);
    select(0);
  };
  const open = () => {
    opener = document.activeElement;
    dialog.hidden = false;
    input.focus();
    input.select();
    void load().then(render);
  };
  const close = () => {
    dialog.hidden = true;
    expanded(false);
    if (opener instanceof HTMLElement) opener.focus();
  };

  input.addEventListener("input", () => void load().then(render));
  input.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown") (event.preventDefault(), select(selected + 1));
    else if (event.key === "ArrowUp") (event.preventDefault(), select(selected - 1));
    else if (event.key === "Enter") {
      const target = results()[selected];
      if (target) {
        event.preventDefault();
        close();
        location.href = target.href;
      }
    }
  });
  dialog.addEventListener("keydown", (event) => {
    if (event.key === "Escape") close();
    // Focus stays in the dialog: Tab moves between the field and the results only.
    if (event.key === "Tab") {
      const focusable = [input, ...results()];
      const at = focusable.indexOf(document.activeElement as HTMLInputElement);
      const next = focusable[(at + (event.shiftKey ? -1 : 1) + focusable.length) % focusable.length]!;
      event.preventDefault();
      next.focus();
    }
  });
  dialog.addEventListener("mousedown", (event) => {
    if (event.target === dialog) close();
  });
  document.addEventListener("keydown", (event) => {
    const typing = event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement;
    if ((event.key === "k" && (event.metaKey || event.ctrlKey)) || (event.key === "/" && !typing && dialog.hidden)) {
      event.preventDefault();
      if (dialog.hidden) open();
      else close();
    }
  });
}
