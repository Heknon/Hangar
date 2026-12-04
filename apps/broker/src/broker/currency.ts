import { CurrencyView, DisplayCurrencyRequest, HangarError } from "@hangar/protocol";
import { parseOrThrow } from "@hangar/core";
import { BASE_CURRENCY, ecbRates, fixedRates, type ExchangeRates } from "@hangar/pricing";
import type { Logger } from "@hangar/telemetry";
import type { Audited } from "./audit.ts";
import type { Principal } from "./auth.ts";
import type { BrokerConfig } from "../config.ts";
import type { Db } from "./db.ts";
import { orgOwner } from "./orgs.ts";
import { allowList, checkedGet } from "./outbound.ts";

/**
 * Currencies (next.md section 10). Every amount is stored, budgeted and reported in US dollars; a provider that
 * prices in another currency (Hetzner's euros) is converted when its prices are read (costs.ts), keeping what it
 * said. A person or an org may choose a currency to see amounts in: clients convert to it for display only, with
 * the rates GET /v1/currency hands them.
 */

/** Where the broker's exchange rates come from (broker.yaml `cost.exchangeRates`). */
export type RatesSourceFn = () => Promise<ExchangeRates | undefined>;

/**
 * The rates broker.yaml asks for: the ECB's daily reference rates fetched through the outbound guard (at most once
 * a day, the last good ones kept a week), rates the operator set (an air gap), or none (amounts in another currency
 * stay unpriced, and amounts show in dollars).
 */
export function ratesFromConfig(config: BrokerConfig["cost"]["exchangeRates"], logger: Logger): RatesSourceFn {
  if (config.source === "none") return async () => undefined;
  if (config.source === "fixed") {
    const rates = fixedRates(config.perUsd, config.asOf);
    return async () => rates;
  }
  const allow = allowList(config.allowPrivate);
  let warned = false;
  const ecb = ecbRates({
    url: config.url,
    get: async (url) => {
      try {
        return await checkedGet(new URL(url), { headers: { accept: "application/xml" }, allow, timeoutMs: 15_000, maxBytes: 64 * 1024 });
      } catch (error) {
        // Said once: a broker without the internet keeps saying nothing new by repeating it.
        if (!warned) logger.warn("The ECB's exchange rates could not be fetched; amounts in other currencies stay unpriced until they are (or set cost.exchangeRates)", { error: error instanceof Error ? error.name : "unknown" });
        warned = true;
        throw error;
      }
    },
  });
  return () => ecb.rates();
}

/** Whether `code` is a currency this runtime can write amounts in. */
const KNOWN: ReadonlySet<string> = new Set(typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("currency") : []);
const known = (code: string) => KNOWN.size === 0 || KNOWN.has(code);

export interface CurrenciesOptions {
  db: Db;
  rates: RatesSourceFn;
  audited: Audited;
  /** Throws unless the caller has at least `role` in org `slug` (not found when not in it). */
  requireOrg: (user: Principal, slug: string, role: "member" | "admin") => Promise<void>;
}

/** How often the broker asks its rates source on its own: the ECB's are fetched at most once a day whatever this is. */
export const RATES_REFRESH_MS = 3_600_000;

export class Currencies {
  readonly #options: CurrenciesOptions;
  /** The rates the last ask returned, for those who must not cause one (GET /v1/exchange-rates, anonymous). */
  #held: ExchangeRates | undefined;
  constructor(options: CurrenciesOptions) {
    this.#options = options;
  }

  /** The rates in force, or none (the ECB unreachable and none set). May fetch them (at most once a day). */
  async rates(): Promise<ExchangeRates | undefined> {
    const rates = await this.#options.rates().catch(() => undefined);
    this.#held = rates;
    return rates;
  }

  /** The rates already at hand, without asking for any: none until the broker's own refresh, or a signed-in request, got them. */
  held(): ExchangeRates | undefined {
    return this.#held;
  }

  /**
   * Asks for the rates now and every `everyMs` (RATES_REFRESH_MS) on the broker's own schedule, so `held` has them
   * without an anonymous request ever causing a fetch. Returns the stop.
   */
  startRefresh(everyMs = RATES_REFRESH_MS): () => void {
    void this.rates();
    const timer = setInterval(() => void this.rates(), everyMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  /** What the caller sees amounts in: an org's choice when asked for one (`?org=`), else their own, else dollars. */
  async view(user: Principal, org?: string): Promise<CurrencyView> {
    const { db } = this.#options;
    let display: string | undefined;
    let displayFrom: CurrencyView["displayFrom"] = "default";
    if (org) {
      await this.#options.requireOrg(user, org, "member");
      const { rows } = await db.query<{ display_currency: string | null }>("select display_currency from orgs where slug = $1 and deleted_at is null", [org]);
      if (rows[0]?.display_currency) [display, displayFrom] = [rows[0].display_currency, "org"];
    }
    if (!display) {
      const { rows } = await db.query<{ display_currency: string | null }>("select display_currency from users where id = $1", [user.id]);
      if (rows[0]?.display_currency) [display, displayFrom] = [rows[0].display_currency, "user"];
    }
    const rates = await this.rates();
    return CurrencyView.parse({ base: BASE_CURRENCY, display: display ?? BASE_CURRENCY, displayFrom, ...(rates ? { rates } : {}) });
  }

  /** The caller's own display currency, or none (null). */
  async putUser(user: Principal, body: unknown): Promise<CurrencyView> {
    const currency = this.#parse(body);
    return this.#options.audited(user.id, "currency.set", async () => {
      await this.#options.db.query("update users set display_currency = $2 where id = $1", [user.id, currency]);
      return this.view(user);
    });
  }

  /** An org's display currency (its admins'), or none (null). */
  async putOrg(user: Principal, slug: string, body: unknown): Promise<CurrencyView> {
    const currency = this.#parse(body);
    await this.#options.requireOrg(user, slug, "admin");
    return this.#options.audited(
      user.id,
      "currency.set",
      async () => {
        await this.#options.db.query("update orgs set display_currency = $2 where slug = $1 and deleted_at is null", [slug, currency]);
        return this.view(user, slug);
      },
      () => orgOwner(slug),
    );
  }

  #parse(body: unknown): string | null {
    const { currency } = parseOrThrow(DisplayCurrencyRequest.strict(), body, "currency");
    if (currency !== null && !known(currency)) throw new HangarError("invalid_spec", `${currency} is not a currency code this broker knows (ISO 4217, like EUR)`, { path: "currency" });
    return currency;
  }
}
