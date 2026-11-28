import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { OverflowMenu } from "./ui.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const key = (target: Element, name: string) => target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true }));
const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));

describe("OverflowMenu", () => {
  it("opens from its button, moves with arrow keys, runs an action, and closes on Escape or an outside click", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const copy = vi.fn();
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
    expect(document.activeElement).toBe(items()[0]);
    await act(async () => key(items()[0]!, "ArrowDown"));
    expect(document.activeElement).toBe(items()[1]);
    // The disabled item is skipped: down from the last enabled one wraps to the first.
    await act(async () => key(items()[1]!, "ArrowDown"));
    expect(document.activeElement).toBe(items()[0]);
    await act(async () => key(items()[0]!, "Escape"));
    expect(host.querySelector("[role=menu]")).toBeNull();
    expect(document.activeElement).toBe(button);

    await act(async () => key(button, "ArrowUp"));
    await act(frame);
    expect(document.activeElement).toBe(items()[1]);
    await act(async () => items()[1]!.click());
    expect(copy).toHaveBeenCalledOnce();
    expect(host.querySelector("[role=menu]")).toBeNull();

    await act(async () => button.click());
    await act(async () => document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    expect(host.querySelector("[role=menu]")).toBeNull();
    await act(async () => root.unmount());
  });
});
