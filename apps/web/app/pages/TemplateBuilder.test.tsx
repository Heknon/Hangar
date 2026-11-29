import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, mock } from "bun:test";
import type { SpecPreviewResponse } from "@hangar/protocol";
import { parseSource, setIn } from "../lib/devcontainer.ts";
import { ForgesSection, InstructionsSection, PackagesSection } from "./TemplateBuilder.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const preview: SpecPreviewResponse = {
  ok: true,
  unsupported: [],
  instructions: {
    text: "# Environment instructions (from Hangar)\n\n…",
    operator: "Packages come only from Artifactory ({{artifactory.url}}).",
    placeholders: { "artifactory.url": "https://artifactory.corp/artifactory", "artifactory.pypi.default": "pypi-team" },
  },
  artifactory: { url: "https://artifactory.corp/artifactory", defaults: { pypi: "pypi-official", npm: "npm-official", apt: { "debian-12": "debian-bookworm" } }, allowRepos: ["pypi-*"], osPackages: "deny" },
};

const SOURCE = `{
  // our team's template
  "image": "registry.internal/python:3.12",
  "customizations": {
    "hangar": {
      "instructions": "Run make test.",
      "packages": { "pypi": { "default": "pypi-team" } }
    }
  }
}
`;

function Harness({ onSource }: { onSource: (text: string) => void }) {
  const [source, setSource] = useState(SOURCE);
  const doc = parseSource(source).value!;
  const props = {
    doc,
    set: (path: (string | number)[], value: unknown) =>
      setSource((text) => {
        const next = setIn(text, path, value);
        onSource(next);
        return next;
      }),
    edit: () => {},
    errorAt: () => undefined,
    disabled: false,
    preview,
  };
  return (
    <>
      <InstructionsSection {...props} />
      <PackagesSection {...props} />
    </>
  );
}

const type = (element: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")!.set!.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
};

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("template builder: instructions and package sources", () => {
  it("shows the operator's block and placeholders, and edits round-trip through the JSONC text with its comments", async () => {
    const fetch = mock(async () => new Response(JSON.stringify({ items: [{ key: "pypi-team", type: "LOCAL", packageType: "pypi" }, { key: "pypi-official", type: "VIRTUAL", packageType: "pypi" }] }), { status: 200 }));
    globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
    const host = document.createElement("div");
    document.body.append(host);
    let source = SOURCE;
    const root = createRoot(host);
    await act(async () => root.render(<Harness onSource={(text) => (source = text)} />));

    expect(host.querySelector('[aria-label="Operator instructions"]')?.textContent).toBe("Packages come only from Artifactory ({{artifactory.url}}).");
    expect(host.textContent).toContain("always included");
    expect(host.textContent).toContain("{{artifactory.pypi.default}}pypi-team");
    expect(host.textContent).toContain("Your operator allows pypi-*.");
    expect(fetch).toHaveBeenCalledWith("/v1/artifactory/repositories?type=pypi", expect.anything());
    expect([...host.querySelectorAll('datalist[id$="-pypi-repos"] option')].map((o) => (o as HTMLOptionElement).value)).toEqual(["pypi-team", "pypi-official"]);

    const textarea = host.querySelector("textarea")!;
    expect(textarea.value).toBe("Run make test.");
    await act(async () => type(textarea, "Run make test.\nUse {{artifactory.pypi.default}}."));
    expect(parseSource(source).value).toMatchObject({ customizations: { hangar: { instructions: "Run make test.\nUse {{artifactory.pypi.default}}." } } });
    expect(source).toContain("// our team's template");

    const pypi = [...host.querySelectorAll("input")].find((input) => input.value === "pypi-team")!;
    expect(pypi.placeholder).toBe("pypi-official");
    await act(async () => type(pypi, ""));
    expect((parseSource(source).value as { customizations: { hangar: Record<string, unknown> } }).customizations.hangar.packages).toBeUndefined();
    const npm = [...host.querySelectorAll("input")].find((input) => input.placeholder === "npm-official")!;
    await act(async () => type(npm, "npm-team"));
    expect(parseSource(source).value).toMatchObject({ customizations: { hangar: { packages: { npm: { default: "npm-team" } } } } });
    expect(host.textContent).toContain("Operator defaults: debian-12: debian-bookworm.");

    await act(async () => type(textarea, ""));
    expect((parseSource(source).value as { customizations: { hangar: Record<string, unknown> } }).customizations.hangar.instructions).toBeUndefined();
    expect(source).toContain("// our team's template");
    await act(async () => root.unmount());
  });

  it("hides package sources when the operator has no Artifactory and the template sets none", async () => {
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () => root.render(<PackagesSection doc={{}} set={() => {}} edit={() => {}} errorAt={() => undefined} disabled={false} preview={{ ok: true, unsupported: [] }} />));
    expect(host.innerHTML).toBe("");
    await act(async () => root.unmount());
  });
});

describe("template builder: forges", () => {
  const FORGES = [
    { host: "gitlab.corp.internal", kind: "gitlab" as const, label: "GitLab", oauth: true, connected: true, account: "alice" },
    { host: "github.com", kind: "github" as const, label: "GitHub", oauth: true, connected: false },
  ];
  const SOURCE_WITH_FORGES = `{
  // forges
  "image": "registry.internal/python:3.12",
  "customizations": { "hangar": { "forges": ["gitlab.corp.internal", "git.gone.example"] } }
}
`;

  function ForgesHarness({ onSource }: { onSource: (text: string) => void }) {
    const [source, setSource] = useState(SOURCE_WITH_FORGES);
    const edit = (fn: (text: string) => string) =>
      setSource((text) => {
        const next = fn(text);
        onSource(next);
        return next;
      });
    return <ForgesSection doc={parseSource(source).value!} set={() => {}} edit={edit} errorAt={() => undefined} disabled={false} forges={FORGES} />;
  }

  it("lists the operator's forges with the user's connection, and toggles round-trip through the JSONC text", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    let source = SOURCE_WITH_FORGES;
    const root = createRoot(host);
    await act(async () => root.render(<ForgesHarness onSource={(text) => (source = text)} />));
    expect(host.textContent).toContain("connected as alice");
    expect(host.textContent).toContain("not connected · Connect in Account");
    expect(host.querySelector('a[href="/account"]')).not.toBeNull();
    expect(host.textContent).toContain("not configured on this broker");

    const boxes = [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    expect(boxes.map((b) => b.checked)).toEqual([true, false, true]);
    await act(async () => boxes[1]!.click());
    expect(parseSource(source).value).toMatchObject({ customizations: { hangar: { forges: ["gitlab.corp.internal", "git.gone.example", "github.com"] } } });
    await act(async () => boxes[0]!.click());
    await act(async () => [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].filter((b) => b.checked).forEach((b) => b.click()));
    expect((parseSource(source).value as { customizations?: { hangar?: Record<string, unknown> } }).customizations?.hangar?.forges).toBeUndefined();
    expect(source).toContain("// forges");
    await act(async () => root.unmount());
  });

  it("is hidden when the operator configured no forges and the template names none", async () => {
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () => root.render(<ForgesSection doc={{}} set={() => {}} edit={() => {}} errorAt={() => undefined} disabled={false} forges={[]} />));
    expect(host.innerHTML).toBe("");
    await act(async () => root.unmount());
  });
});
