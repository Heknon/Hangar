import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, mock } from "bun:test";
import { OverflowMenu, useConfirm } from "./ui.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const key = (target: Element, name: string) => target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true }));
const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));

describe("OverflowMenu", () => {
  it("opens from its button, moves with arrow keys, runs an action, and closes on Escape or an outside click", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const copy = mock();
    const root = createRoot(host);
    await act(async () =>
      root.render(
        <OverflowMenu
          label="Actions for env-1"
          actions={[
            { label: "Stop", onSelect: () => {} },
            { label: "Copy ID", onSelect: copy },
            { label: "Delete", onSelect: () => {}, danger: true, disabled: true },
          ]}
        />,
      ),
    );
    const button = host.querySelector<HTMLButtonElement>('button[aria-label="Actions for env-1"]')!;
    expect(button.getAttribute("aria-expanded")).toBe("false");

    await act(async () => button.click());
    await act(frame);
    const items = () => [...host.querySelectorAll<HTMLButtonElement>("[role=menuitem]")];
    expect(items().map((i) => i.textContent)).toEqual(["Stop", "Copy ID", "Delete"]);
    expect(document.activeElement).toBe(items()[0]!);
    await act(async () => key(items()[0]!, "ArrowDown"));
    expect(document.activeElement).toBe(items()[1]!);
    // The disabled item is skipped: down from the last enabled one wraps to the first.
    await act(async () => key(items()[1]!, "ArrowDown"));
    expect(document.activeElement).toBe(items()[0]!);
    await act(async () => key(items()[0]!, "Escape"));
    expect(host.querySelector("[role=menu]")).toBeNull();
    expect(document.activeElement).toBe(button);

    await act(async () => key(button, "ArrowUp"));
    await act(frame);
    expect(document.activeElement).toBe(items()[1]!);
    await act(async () => items()[1]!.click());
    expect(copy).toHaveBeenCalledOnce();
    expect(host.querySelector("[role=menu]")).toBeNull();

    await act(async () => button.click());
    await act(async () => document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    expect(host.querySelector("[role=menu]")).toBeNull();
    await act(async () => root.unmount());
  });

  it("reads a hint as the item's description, and keeps the menu on a phone's screen from either side", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const actions = [{ label: "Pause (stop)", hint: "disk kept, nothing billed, back in about 20 s", onSelect: () => {} }, { label: "Delete", onSelect: () => {} }];
    await act(async () => root.render(<OverflowMenu label="Pause my-app" actions={actions} />));
    const button = host.querySelector<HTMLButtonElement>('button[aria-label="Pause my-app"]')!;
    const at = (left: number) => (button.getBoundingClientRect = () => ({ left, right: left + 60, top: 100, bottom: 130, width: 60, height: 30, x: left, y: 100, toJSON: () => ({}) }) as DOMRect);
    Object.defineProperty(window, "innerWidth", { value: 375, configurable: true });

    at(4);
    await act(async () => button.click());
    await act(frame);
    const [item] = host.querySelectorAll<HTMLButtonElement>("[role=menuitem]");
    expect(document.getElementById(item!.getAttribute("aria-labelledby")!)!.textContent).toBe("Pause (stop)");
    expect(document.getElementById(item!.getAttribute("aria-describedby")!)!.textContent).toBe("disk kept, nothing billed, back in about 20 s");
    expect(host.querySelectorAll("[role=menuitem]")[1]!.hasAttribute("aria-describedby")).toBe(false);
    // From the left edge it grows rightwards, 8 px in at least.
    const menu = () => host.querySelector<HTMLElement>("[role=menu]")!;
    expect([menu().style.left, menu().style.right]).toEqual(["8px", ""]);
    await act(async () => key(item!, "Escape"));

    // From the right edge it grows leftwards, 8 px in at least.
    at(330);
    await act(async () => button.click());
    expect([menu().style.left, menu().style.right]).toEqual(["", "8px"]);
    await act(async () => root.unmount());
  });
});

describe("useConfirm", () => {
  it("starts on its action button, which confirms", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    let ask: ReturnType<typeof useConfirm>[0] | undefined;
    function Asker() {
      const [confirm, element] = useConfirm();
      ask = confirm;
      return element;
    }
    const root = createRoot(host);
    await act(async () => root.render(<Asker />));
    let answer: Promise<boolean> | undefined;
    await act(async () => void (answer = ask!("Archive my-app?", <p>Its disk is deleted.</p>, "Archive", "primary")));
    expect(document.activeElement?.textContent).toBe("Archive");
    await act(async () => (document.activeElement as HTMLButtonElement).click());
    expect(await answer).toBe(true);
    await act(async () => root.unmount());
  });
});
