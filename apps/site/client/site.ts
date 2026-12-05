/**
 * The site's one script. Every page reads fully without it: it adds copy buttons, code tabs, search
 * (Ctrl K or Cmd K), the table of contents' current section and, on the landing page, the cost
 * calculator and the recorded terminals' playback.
 */
import { startLanding } from "./landing.ts";
import { startSearch } from "./search.ts";

document.documentElement.classList.add("js");

function copyButtons(): void {
  for (const block of document.querySelectorAll<HTMLElement>(".code, [data-copy]")) {
    const text = block.dataset.copy ?? block.querySelector("pre")?.innerText ?? "";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "copy";
    button.textContent = "Copy";
    button.setAttribute("aria-label", "Copy to the clipboard");
    button.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(text.replace(/\n$/, ""));
        button.textContent = "Copied";
      } catch {
        button.textContent = "Select and copy";
      }
      button.dataset.copied = "";
      setTimeout(() => {
        button.textContent = "Copy";
        delete button.dataset.copied;
      }, 1600);
    });
    block.append(button);
  }
}

const TAB_KEY = "islet-docs-tab";

function tabs(): void {
  const groups = [...document.querySelectorAll<HTMLElement>("[data-tabs]")];
  if (!groups.length) return;
  const select = (label: string, remember: boolean) => {
    for (const group of groups) {
      const buttons = [...group.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
      if (!buttons.some((b) => b.dataset.tab === label)) continue;
      for (const button of buttons) {
        const on = button.dataset.tab === label;
        button.setAttribute("aria-selected", String(on));
        button.tabIndex = on ? 0 : -1;
      }
      for (const panel of group.querySelectorAll<HTMLElement>('[role="tabpanel"]')) {
        if (panel.dataset.tab === label) delete panel.dataset.hidden;
        else panel.dataset.hidden = "";
      }
    }
    if (remember) {
      try {
        localStorage.setItem(TAB_KEY, label);
      } catch {
        // Private windows may refuse storage; the choice then lasts for this page.
      }
    }
  };
  for (const group of groups) {
    const list = group.querySelector<HTMLElement>('[role="tablist"]');
    if (!list) continue;
    list.hidden = false;
    const buttons = [...list.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    for (const [i, button] of buttons.entries()) {
      button.addEventListener("click", () => {
        const top = button.getBoundingClientRect().top;
        select(button.dataset.tab!, true);
        // Keep the clicked tab where it was: other groups above it change height.
        window.scrollBy(0, button.getBoundingClientRect().top - top);
      });
      button.addEventListener("keydown", (event) => {
        const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
        if (!step) return;
        const next = buttons[(i + step + buttons.length) % buttons.length]!;
        select(next.dataset.tab!, true);
        next.focus();
      });
    }
  }
  let saved: string | null = null;
  try {
    saved = localStorage.getItem(TAB_KEY);
  } catch {
    saved = null;
  }
  const first = groups[0]!.querySelector<HTMLButtonElement>('[role="tab"]')?.dataset.tab;
  select(saved ?? first ?? "", false);
}

function currentSection(): void {
  const links = new Map<string, HTMLAnchorElement>();
  for (const a of document.querySelectorAll<HTMLAnchorElement>(".toc a")) links.set(decodeURIComponent(a.hash.slice(1)), a);
  if (!links.size || !("IntersectionObserver" in window)) return;
  const headings = [...links.keys()].map((id) => document.getElementById(id)).filter((h): h is HTMLElement => !!h);
  const visible = new Set<string>();
  const mark = () => {
    const id = headings.find((h) => visible.has(h.id))?.id;
    if (!id) return;
    for (const [key, a] of links) a.setAttribute("aria-current", String(key === id));
  };
  const observer = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (e.isIntersecting) visible.add(e.target.id);
        else visible.delete(e.target.id);
      }
      mark();
    },
    { rootMargin: "-56px 0px -60% 0px" },
  );
  for (const h of headings) observer.observe(h);
}

/**
 * The move diagram's one motion: the environment travels from the source to the target once, when the diagram
 * first scrolls into view. Nothing moves under prefers-reduced-motion, and without script the diagram is static.
 */
function diagramMotion(): void {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches || !("IntersectionObserver" in window)) return;
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        observer.unobserve(entry.target);
        for (const anim of entry.target.querySelectorAll<SVGAnimationElement>("animate, animateMotion")) anim.beginElement();
      }
    },
    { threshold: 0.5 },
  );
  for (const svg of document.querySelectorAll(".dg-move")) observer.observe(svg);
}

copyButtons();
tabs();
diagramMotion();
currentSection();
startSearch();
startLanding();
