import { useRef, useState, type ReactNode } from "react";
import { Button, cx } from "./ui.tsx";

export type Pairs = Record<string, string | null>;

interface Row {
  id: number;
  key: string;
  value: string;
  /** null values (explicit unsets) are shown as such and kept. */
  isNull: boolean;
}

let nextId = 1;
const toRows = (map: Pairs): Row[] => Object.entries(map).map(([key, value]) => ({ id: nextId++, key, value: value ?? "", isNull: value === null }));
const fromRows = (rows: Row[]): Pairs | undefined => {
  const out: Pairs = {};
  for (const r of rows) {
    const key = r.key.trim();
    if (!key) continue;
    if (key in out) return undefined;
    out[key] = r.isNull && r.value === "" ? null : r.value;
  }
  return out;
};
const same = (a: Pairs, b: Pairs) => JSON.stringify(a) === JSON.stringify(b);

export interface ValueSlotProps {
  key: string;
  value: string;
  input: HTMLInputElement | null;
  set: (value: string, caret?: number) => void;
}

/**
 * Key/value rows over a map. Rows with an empty key are drafts kept only here until named, so a
 * half-typed row never writes `"": ""` into the document. When the map changes from outside
 * (the JSON pane), the rows reset to match it.
 */
export function KeyValueRows({
  value,
  onChange,
  keyLabel = "Name",
  valueLabel = "Value",
  keyPlaceholder = "NAME",
  valuePlaceholder = "value",
  addLabel = "Add variable",
  keyPattern,
  valueSlot,
  errorFor,
  monospace = true,
}: {
  value: Pairs;
  onChange: (next: Pairs) => void;
  keyLabel?: string;
  valueLabel?: string;
  keyPlaceholder?: string;
  valuePlaceholder?: string;
  addLabel?: string;
  keyPattern?: RegExp;
  /** Extra control after a row's value input (e.g. the secret picker). */
  valueSlot?: (props: ValueSlotProps) => ReactNode;
  errorFor?: (key: string) => string | undefined;
  monospace?: boolean;
}) {
  const [rows, setRows] = useState<Row[]>(() => toRows(value));
  const [synced, setSynced] = useState<Pairs>(value);
  const inputs = useRef(new Map<number, HTMLInputElement | null>());
  const container = useRef<HTMLDivElement>(null);

  // Derived-state reset: the document changed underneath us (typed in the JSON pane).
  if (!same(value, synced)) {
    const local = fromRows(rows);
    if (!local || !same(local, value)) setRows(toRows(value));
    setSynced(value);
  }

  const update = (next: Row[], focusId?: number, caret?: number) => {
    setRows(next);
    const map = fromRows(next);
    if (map && !same(map, value)) {
      setSynced(map);
      onChange(map);
    }
    if (focusId !== undefined) {
      requestAnimationFrame(() => {
        const el = inputs.current.get(focusId);
        el?.focus();
        if (caret !== undefined) el?.setSelectionRange(caret, caret);
      });
    }
  };

  const keys = rows.map((r) => r.key.trim());
  return (
    <div className={cx("kv", monospace && "kv-mono")} ref={container}>
      {rows.length > 0 && (
        <div className="kv-head" aria-hidden="true">
          <span>{keyLabel}</span>
          <span>{valueLabel}</span>
        </div>
      )}
      {rows.map((row, i) => {
        const key = row.key.trim();
        const duplicate = key && keys.indexOf(key) !== i;
        const badKey = key && keyPattern && !keyPattern.test(key);
        const error = duplicate ? "duplicate name" : badKey ? "invalid name" : key ? errorFor?.(key) : undefined;
        return (
          <div key={row.id} className={cx("kv-row", error && "kv-invalid")}>
            <input
              className="input"
              aria-label={`${keyLabel} ${i + 1}`}
              placeholder={keyPlaceholder}
              value={row.key}
              spellCheck={false}
              aria-invalid={!!error || undefined}
              onChange={(e) => update(rows.map((r) => (r.id === row.id ? { ...r, key: e.target.value } : r)))}
            />
            <div className="kv-value">
              <input
                className="input"
                ref={(el) => {
                  inputs.current.set(row.id, el);
                }}
                aria-label={`${valueLabel} for ${key || `row ${i + 1}`}`}
                placeholder={row.isNull ? "(unset)" : valuePlaceholder}
                value={row.value}
                spellCheck={false}
                onChange={(e) => update(rows.map((r) => (r.id === row.id ? { ...r, value: e.target.value, isNull: false } : r)))}
              />
              {valueSlot?.({
                key,
                value: row.value,
                input: inputs.current.get(row.id) ?? null,
                set: (v, caret) => update(rows.map((r) => (r.id === row.id ? { ...r, value: v, isNull: false } : r)), row.id, caret),
              })}
            </div>
            <Button variant="ghost" size="sm" icon="x" aria-label={`Remove ${key || `row ${i + 1}`}`} onClick={() => update(rows.filter((r) => r.id !== row.id))} />
            {error && <p className="kv-error">{error}</p>}
          </div>
        );
      })}
      <Button
        size="sm"
        variant="ghost"
        icon="plus"
        onClick={() => {
          const row = { id: nextId++, key: "", value: "", isNull: false };
          setRows([...rows, row]);
          requestAnimationFrame(() => container.current?.querySelector<HTMLInputElement>(".kv-row:last-of-type input")?.focus());
        }}
      >
        {addLabel}
      </Button>
    </div>
  );
}
