import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, mock, spyOn } from "bun:test";
import { Button, OverflowMenu, useKeepFocus } from "./ui.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mount = async (element: React.ReactElement) => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(element));
  return { host, root };
};

describe("focus while controls are busy or replaced", () => {
  it("keeps a busy button focusable and deaf to clicks, instead of disabling it", async () => {
    const click = mock();
    function Busy() {
      const [busy, setBusy] = useState(false);
      return (
        <Button onClick={() => (click(), setBusy(true))} busy={busy}>
          Save
        </Button>
      );
    }
    const { host, root } = await mount(<Busy />);
    const button = host.querySelector("button")!;
    button.focus();
    await act(async () => button.click());
    expect([button.disabled, button.getAttribute("aria-disabled"), document.activeElement]).toEqual([false, "true", button]);
    await act(async () => button.click());
    expect(click).toHaveBeenCalledOnce();
    await act(async () => root.unmount());
  });

  it("moves focus to the control that replaced the one that had it (Pause, then Resume)", async () => {
    function Actions() {
      const [paused, setPaused] = useState(false);
      const focus = useKeepFocus(paused);
      return (
        // As in the drawer: Resume and Pause are different controls in different places, not one relabelled.
        <div {...focus}>
          {paused && (
            <Button data-focus-next onClick={() => setPaused(false)}>
              Resume
            </Button>
          )}
          <Button>Delete</Button>
          {!paused && <Button onClick={() => setPaused(true)}>Pause</Button>}
        </div>
      );
    }
    const { host, root } = await mount(<Actions />);
    const pause = [...host.querySelectorAll("button")].find((b) => b.textContent === "Pause")!;
    await act(async () => pause.focus());
    await act(async () => pause.click());
    expect(document.activeElement?.textContent).toBe("Resume");
    // Back to running: no preferred control, so the first one (Delete) has it, never the page.
    await act(async () => (document.activeElement as HTMLButtonElement).click());
    expect(document.activeElement?.textContent).toBe("Delete");
    await act(async () => root.unmount());
  });

  it("keeps a menu 8 px inside the screen on the side it would cross", async () => {
    Object.defineProperty(window, "innerWidth", { value: 375, configurable: true });
    const { host, root } = await mount(<OverflowMenu label="Pause my-app" actions={[{ label: "Pause (archive)", hint: "snapshot kept, disk deleted, storage billed, back in about 2 min", onSelect: () => {} }]} />);
    const button = host.querySelector<HTMLButtonElement>('button[aria-label="Pause my-app"]')!;
    // Opened from the right half, it grows leftwards; the menu is wider than the room it has there.
    button.getBoundingClientRect = () => ({ left: 200, right: 260, top: 100, bottom: 130, width: 60, height: 30, x: 200, y: 100, toJSON: () => ({}) }) as DOMRect;
    const measure = spyOn(HTMLDivElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLDivElement) {
      const left = this.style.left === "8px" ? 8 : -45;
      return { left, right: left + 320, top: 134, bottom: 200, width: 320, height: 66, x: left, y: 134, toJSON: () => ({}) } as DOMRect;
    });
    await act(async () => button.click());
    const menu = host.querySelector<HTMLElement>("[role=menu]")!;
    expect([menu.style.left, menu.style.right]).toEqual(["8px", ""]);
    measure.mockRestore();
    await act(async () => root.unmount());
  });
});
