import { createContext, useContext, type ReactNode } from "react";
import type { CurrencyView } from "@hangar/protocol";
import { api } from "./api.ts";
import { moneyIn } from "./format.ts";
import { useResource } from "./hooks.ts";

/**
 * The currency amounts are shown in (next.md section 10): amounts are kept in US dollars, and converted to the
 * person's or the org's choice only to show them. Without a choice, or without rates, amounts show as they are.
 */
const DisplayContext = createContext<{ view: CurrencyView | undefined; reload: () => void }>({ view: undefined, reload: () => {} });

/** Loads what amounts are shown in for the caller, or for an org's amounts (`org`). */
export function CurrencyProvider({ org, children }: { org?: string | undefined; children: ReactNode }) {
  const view = useResource(() => api.currency.get(org), [org]);
  return <DisplayContext.Provider value={{ view: view.data, reload: view.reload }}>{children}</DisplayContext.Provider>;
}

/** A display currency already known (tests, and a page that loaded it itself). */
export function CurrencyViewProvider({ view, children }: { view: CurrencyView | undefined; children: ReactNode }) {
  return <DisplayContext.Provider value={{ view, reload: () => {} }}>{children}</DisplayContext.Provider>;
}

/** The display currency in force and a way to read it again after it is changed. */
export const useCurrency = () => useContext(DisplayContext);

/** `money` and `hourly` that show amounts in the display currency in force. */
export function useMoney() {
  return moneyIn(useContext(DisplayContext).view);
}
