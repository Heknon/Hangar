import { moneyIn, type DisplayCurrency } from "../../web/app/lib/format.ts";
import { month, rateKey, type PriceTable } from "../src/calc.ts";

interface RatesView {
  source: string;
  asOf: string;
  perUsd: Record<string, number>;
}

/** The cost calculator: the bundled rates (prices.json, from the build), times the hours and gigabytes asked. */
function calculator(): void {
  const form = document.querySelector<HTMLFormElement>("[data-calc]");
  if (!form) return;
  let table: PriceTable | undefined;
  let rates: RatesView | undefined;
  const field = <T extends HTMLElement>(name: string) => form.elements.namedItem(name) as T;
  /** The field's value, or undefined (the field marked invalid and its message shown) when it is outside its range. */
  const number = (name: string) => {
    const input = field<HTMLInputElement>(name);
    const value = input.value.trim() === "" ? Number.NaN : Number(input.value);
    const ok = Number.isFinite(value) && value >= Number(input.min) && value <= Number(input.max);
    input.toggleAttribute("aria-invalid", !ok);
    const error = document.getElementById(`calc-${name}-error`);
    if (error) error.hidden = ok;
    return ok ? value : undefined;
  };

  const update = () => {
    if (!table) return;
    const [hoursPerDay, daysPerMonth, diskGb] = [number("hours"), number("days"), number("disk")];
    // A value outside its range is refused where it was typed; the rows keep the last figures until it is fixed.
    if (hoursPerDay === undefined || daysPerMonth === undefined || diskGb === undefined) return;
    const [cpus, memoryGb] = field<HTMLSelectElement>("size").value.split("x").map(Number) as [number, number];
    const arch = field<HTMLSelectElement>("arch").value;
    const spot = field<HTMLInputElement>("spot").checked;
    const input = { hoursPerDay, daysPerMonth, diskGb };
    const chosen = field<HTMLSelectElement>("currency").value;
    const display: DisplayCurrency | undefined = chosen && rates ? { display: chosen, rates } : undefined;
    const { money, hourly } = moneyIn(display);
    for (const cloud of ["aws", "hetzner"] as const) {
      const region = field<HTMLSelectElement>(cloud).value;
      const row = form.querySelector<HTMLTableRowElement>(`[data-row="${cloud}"]`)!;
      const rate = table.rates[cloud]?.[region]?.[rateKey(cpus, memoryGb, arch, cloud === "aws" && spot)];
      const label = cloud === "aws" ? "AWS" : "Hetzner Cloud";
      row.replaceChildren();
      const th = document.createElement("th");
      th.scope = "row";
      th.append(`${label} `);
      const where = document.createElement("span");
      where.className = "muted";
      th.append(where);
      row.append(th);
      if (!rate) {
        where.textContent = region;
        const td = document.createElement("td");
        td.colSpan = 4;
        td.textContent = `No ${arch} size of ${cpus} CPUs and ${memoryGb} GB is sold there`;
        row.append(td);
        continue;
      }
      // A converted row keeps what the cloud asks, in its own currency.
      const asPriced = display && rate.currency !== display.display ? `, ${moneyIn(undefined).hourly(rate.computeHourly, rate.currency)} as priced` : "";
      where.textContent = `${region}, ${rate.sku}${asPriced}`;
      const m = month(rate, input);
      for (const text of [hourly(rate.computeHourly, rate.currency), money(m.compute, rate.currency), money(m.disk, rate.currency)]) {
        const td = document.createElement("td");
        td.textContent = text;
        row.append(td);
      }
      const total = document.createElement("td");
      const strong = document.createElement("strong");
      strong.textContent = money(m.total, rate.currency);
      total.append(strong);
      row.append(total);
    }
    const hours = form.querySelector<HTMLElement>("[data-calc-hours]");
    if (hours) hours.textContent = `${Math.round(input.hoursPerDay * input.daysPerMonth * 10) / 10} running hours`;
  };

  form.addEventListener("input", update);
  form.addEventListener("submit", (event) => event.preventDefault());
  void fetch("/_site/prices.json")
    .then((r) => (r.ok ? (r.json() as Promise<PriceTable>) : Promise.reject(new Error(String(r.status)))))
    .then((t) => {
      table = t;
      update();
    })
    .catch(() => {
      const note = form.querySelector<HTMLElement>("[data-rates-note]");
      if (note) note.textContent = "The price table did not load, so the numbers stay at the defaults. Reload to try again.";
    });
  const asPriced = () => {
    const note = form.querySelector<HTMLElement>("[data-rates-note]");
    if (note) note.textContent = "No exchange rates here, so each cloud's amounts are in its own currency.";
  };
  // The broker's exchange rates (the ECB's, or the operator's in an air gap), when this page is served by one.
  void fetch("/v1/exchange-rates")
    .then((r) => (r.ok ? (r.json() as Promise<{ rates?: RatesView }>) : Promise.reject(new Error(String(r.status)))))
    .then((view) => {
      if (!view.rates) return asPriced();
      rates = view.rates;
      const select = field<HTMLSelectElement>("currency");
      const codes = Object.keys(view.rates.perUsd).sort((a, b) => (a === "USD" ? -1 : b === "USD" ? 1 : a === "EUR" ? -1 : b === "EUR" ? 1 : a.localeCompare(b)));
      for (const code of codes) {
        const option = document.createElement("option");
        option.value = code;
        option.textContent = code;
        select.append(option);
      }
      form.querySelector<HTMLElement>("[data-currency]")!.hidden = false;
      // Every amount in US dollars by default, as the console shows them: Hetzner's euros converted.
      if ("USD" in view.rates.perUsd) select.value = "USD";
      update();
      const note = form.querySelector<HTMLElement>("[data-rates-note]");
      if (note) note.textContent = `Converted amounts (marked ≈) use ${view.rates.source === "ecb" ? "the ECB's reference rates" : "the operator's rates"} of ${view.rates.asOf}.`;
    })
    // No broker, or no rates: amounts stay in the currency each cloud prices in, and the note says so.
    .catch(asPriced);
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * The recorded terminals play once when they scroll into view: each command typed, then its output line by line.
 * The markup holds every line, so without script, or with reduced motion, the final state is all there is. Only
 * the timing is the page's own.
 */
function terminals(): void {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches || !("IntersectionObserver" in window)) return;
  for (const frame of document.querySelectorAll<HTMLElement>("[data-play]")) {
    const pre = frame.querySelector<HTMLElement>("pre");
    const replay = frame.querySelector<HTMLButtonElement>("[data-replay]");
    if (!pre || !replay) continue;
    const lines = [...pre.querySelectorAll<HTMLElement>(".t-line")];
    const typed = new Map(lines.map((line) => [line, line.querySelector<HTMLElement>(".t-typed")]));
    const texts = new Map([...typed].map(([line, span]) => [line, span?.textContent ?? ""]));
    let run = 0;
    const reset = () => {
      // Keep the frame its final height, so nothing below it moves while it plays.
      frame.style.setProperty("--term-height", `${pre.offsetHeight}px`);
      frame.classList.add("playing");
      for (const line of lines) {
        line.classList.add("t-pending");
        const span = typed.get(line);
        if (span) span.textContent = "";
      }
    };
    const finish = () => {
      for (const line of lines) {
        line.classList.remove("t-pending", "t-typing");
        const span = typed.get(line);
        if (span) span.textContent = texts.get(line)!;
      }
      frame.classList.remove("playing");
      replay.hidden = false;
    };
    const play = async () => {
      const id = ++run;
      reset();
      replay.hidden = true;
      await wait(300);
      for (const line of lines) {
        if (id !== run) return;
        const span = typed.get(line);
        line.classList.remove("t-pending");
        if (span) {
          const text = texts.get(line)!;
          const step = Math.min(32, 1100 / Math.max(text.length, 1));
          line.classList.add("t-typing");
          for (let i = 1; i <= text.length; i++) {
            if (id !== run) return;
            span.textContent = text.slice(0, i);
            await wait(step);
          }
          await wait(450);
          line.classList.remove("t-typing");
        } else await wait(110);
      }
      if (id === run) finish();
    };
    reset();
    replay.addEventListener("click", () => void play());
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        observer.disconnect();
        void play();
      },
      { threshold: 0.4 },
    );
    observer.observe(frame);
  }
}

export function startLanding(): void {
  calculator();
  terminals();
}
