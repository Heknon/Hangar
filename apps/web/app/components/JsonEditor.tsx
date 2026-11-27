import { createScanner, type SyntaxKind } from "jsonc-parser";
import { memo, useMemo, useRef, type KeyboardEvent, type ReactNode } from "react";
import { cx } from "./ui.tsx";

/** jsonc-parser's SyntaxKind is a const enum, which isolated modules can't read; these are its values. */
const K = {
  OpenBraceToken: 1,
  CloseBraceToken: 2,
  OpenBracketToken: 3,
  CloseBracketToken: 4,
  CommaToken: 5,
  ColonToken: 6,
  NullKeyword: 7,
  TrueKeyword: 8,
  FalseKeyword: 9,
  StringLiteral: 10,
  NumericLiteral: 11,
  LineCommentTrivia: 12,
  BlockCommentTrivia: 13,
  Unknown: 16,
  EOF: 17,
} as const;

/**
 * A JSONC editor: a plain textarea over a syntax-highlighted mirror, with line numbers and an error
 * line marker. Small and dependency-free; good for the few hundred lines a devcontainer.json has.
 */

function tokenClass(kind: number, isKey: boolean): string | undefined {
  switch (kind) {
    case K.StringLiteral:
      return isKey ? "tk-key" : "tk-str";
    case K.NumericLiteral:
      return "tk-num";
    case K.TrueKeyword:
    case K.FalseKeyword:
    case K.NullKeyword:
      return "tk-lit";
    case K.LineCommentTrivia:
    case K.BlockCommentTrivia:
      return "tk-com";
    case K.OpenBraceToken:
    case K.CloseBraceToken:
    case K.OpenBracketToken:
    case K.CloseBracketToken:
    case K.ColonToken:
    case K.CommaToken:
      return "tk-punct";
    case K.Unknown:
      return "tk-err";
    default:
      return undefined;
  }
}

export function highlight(text: string): ReactNode[] {
  const scanner = createScanner(text, false);
  const out: ReactNode[] = [];
  let kind: SyntaxKind | number = scanner.scan();
  let i = 0;
  while (kind !== K.EOF) {
    const start = scanner.getTokenOffset();
    const value = text.slice(start, start + scanner.getTokenLength());
    let isKey = false;
    if (kind === K.StringLiteral) {
      // A string followed (after trivia) by a colon is a property key.
      const rest = text.slice(start + value.length);
      isKey = /^\s*:/.test(rest);
    }
    const cls = tokenClass(kind, isKey);
    out.push(cls ? <span key={i++} className={cls}>{value}</span> : value);
    kind = scanner.scan();
  }
  return out;
}

const Highlighted = memo(function Highlighted({ text }: { text: string }) {
  return <>{highlight(text)}</>;
});

export function JsonEditor({
  value,
  onChange,
  readOnly,
  errorLine,
  errorMessage,
  label,
  minLines = 18,
  id,
}: {
  value: string;
  onChange?: (value: string) => void;
  readOnly?: boolean;
  errorLine?: number | undefined;
  errorMessage?: string | undefined;
  label: string;
  minLines?: number;
  id?: string;
}) {
  const area = useRef<HTMLTextAreaElement>(null);
  const mirror = useRef<HTMLPreElement>(null);
  const gutter = useRef<HTMLDivElement>(null);
  const lines = useMemo(() => Math.max(minLines, value.split("\n").length), [value, minLines]);

  const sync = () => {
    const a = area.current;
    if (!a) return;
    if (mirror.current) {
      mirror.current.scrollTop = a.scrollTop;
      mirror.current.scrollLeft = a.scrollLeft;
    }
    if (gutter.current) gutter.current.scrollTop = a.scrollTop;
  };

  /** Insert at the caret through the browser's editing stack, so undo/redo keep working. */
  const insert = (a: HTMLTextAreaElement, text: string) => {
    if (document.execCommand?.("insertText", false, text)) return;
    const { selectionStart: s, selectionEnd: end } = a;
    onChange?.(value.slice(0, s) + text + value.slice(end));
    requestAnimationFrame(() => a.setSelectionRange(s + text.length, s + text.length));
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const a = e.currentTarget;
    // Tab indents; after Escape, Tab moves focus on as usual so keyboard users are never trapped.
    if (e.key === "Escape") {
      a.dataset.escaped = "1";
      return;
    }
    if (e.key === "Tab" && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && a.dataset.escaped !== "1") {
      e.preventDefault();
      insert(a, "  ");
      return;
    }
    if (e.key !== "Tab") a.dataset.escaped = "";
    if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      // Keep the current line's indentation, one level deeper after an opening bracket.
      e.preventDefault();
      const s = a.selectionStart;
      const lineStart = value.lastIndexOf("\n", s - 1) + 1;
      const before = value.slice(lineStart, s);
      const indent = /^\s*/.exec(before)?.[0] ?? "";
      insert(a, "\n" + indent + (/[{[]\s*$/.test(before) ? "  " : ""));
    }
  };

  return (
    <div className={cx("code-editor", readOnly && "readonly")} style={{ minHeight: `${minLines * 1.6 + 1.5}em` }}>
      <div className="code-gutter" ref={gutter} aria-hidden="true">
        {Array.from({ length: lines }, (_, i) => (
          <div key={i} className={cx(errorLine === i + 1 && "gutter-error")} title={errorLine === i + 1 ? errorMessage : undefined}>
            {i + 1}
          </div>
        ))}
      </div>
      <div className="code-main">
        <pre className="code-mirror" ref={mirror} aria-hidden="true">
          {errorLine !== undefined && <div className="code-error-line" style={{ top: `calc(${(errorLine - 1) * 1.6}em + 0.75em)` }} />}
          <Highlighted text={value} />
          {"\n"}
        </pre>
        <textarea
          id={id}
          ref={area}
          className="code-input"
          value={value}
          readOnly={readOnly}
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          wrap="off"
          aria-label={label}
          aria-invalid={errorLine !== undefined || undefined}
          onChange={(e) => onChange?.(e.target.value)}
          onScroll={sync}
          onKeyDown={readOnly ? undefined : onKeyDown}
        />
      </div>
    </div>
  );
}
