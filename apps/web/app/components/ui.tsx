import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type KeyboardEvent,
  type Ref,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from "react";
import type { PauseState, State } from "@hangar/protocol";
import { describeError, isApiError } from "../lib/api.ts";
import { capitalize, stateWords } from "../lib/pauseWords.ts";
import { Icon, type IconName } from "./icons.tsx";

export const cx = (...names: (string | false | null | undefined)[]) => names.filter(Boolean).join(" ");

// ---------------------------------------------------------------------------------------------
// Buttons

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  ref?: Ref<HTMLButtonElement>;
  variant?: "primary" | "secondary" | "ghost" | "danger";
  size?: "sm" | "md";
  icon?: IconName;
  busy?: boolean;
};

/**
 * A button. While `busy` it is aria-disabled rather than disabled, and ignores clicks: a disabled button
 * drops keyboard focus to the page, and the user is left nowhere once the work is done.
 */
export function Button({ variant = "secondary", size = "md", icon, busy, children, className, disabled, type = "button", onClick, ...rest }: ButtonProps) {
  return (
    <button
      type={type}
      className={cx("btn", `btn-${variant}`, size === "sm" && "btn-sm", !children && "btn-icon", className)}
      disabled={disabled}
      aria-disabled={busy || undefined}
      aria-busy={busy || undefined}
      data-autofocus={rest.autoFocus || undefined}
      onClick={(event) => {
        if (busy) return event.preventDefault();
        onClick?.(event);
      }}
      {...rest}
    >
      {icon && <Icon name={icon} size={size === "sm" ? 14 : 16} />}
      {children}
      {busy && <span className="btn-busy" aria-hidden="true">…</span>}
    </button>
  );
}

// ---------------------------------------------------------------------------------------------
// Form fields

export function Field({
  label,
  hint,
  error,
  children,
  htmlFor,
  optional,
  className,
}: {
  label: ReactNode;
  hint?: ReactNode;
  error?: string | undefined;
  children: ReactNode;
  htmlFor?: string;
  optional?: boolean;
  className?: string;
}) {
  return (
    <div className={cx("field", error && "field-invalid", className)}>
      <label className="field-label" htmlFor={htmlFor}>
        {label}
        {optional && <span className="field-optional">optional</span>}
      </label>
      {children}
      {error ? (
        <p className="field-error" role="alert">
          <Icon name="alert" size={13} /> {error}
        </p>
      ) : hint ? (
        <p className="field-hint">{hint}</p>
      ) : null}
    </div>
  );
}

export function TextInput({ invalid, className, ...rest }: InputHTMLAttributes<HTMLInputElement> & { invalid?: boolean }) {
  return <input className={cx("input", className)} aria-invalid={invalid || undefined} data-autofocus={rest.autoFocus || undefined} {...rest} />;
}

export function TextArea({ invalid, className, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement> & { invalid?: boolean }) {
  return <textarea className={cx("input textarea", className)} aria-invalid={invalid || undefined} {...rest} />;
}

export function Select({ className, children, ...rest }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <div className={cx("select", className)}>
      <select {...rest}>{children}</select>
      <Icon name="chevronDown" size={14} />
    </div>
  );
}

export function Checkbox({ label, hint, checked, onChange, disabled }: { label: ReactNode; hint?: ReactNode; checked: boolean; onChange: (checked: boolean) => void; disabled?: boolean }) {
  // The label names the box; the hint describes it, so a screen reader reads the name first and the detail after.
  const labelId = useId();
  const hintId = useId();
  return (
    <label className={cx("check", disabled && "check-disabled")}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} aria-labelledby={labelId} aria-describedby={hint ? hintId : undefined} />
      <span className="check-text">
        <span id={labelId}>{label}</span>
        {hint && (
          <span className="check-hint" id={hintId}>
            {hint}
          </span>
        )}
      </span>
    </label>
  );
}

export function Segmented<T extends string>({ value, options, onChange, label }: { value: T; options: { value: T; label: ReactNode }[]; onChange: (value: T) => void; label: string }) {
  return (
    <div className="segmented" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} type="button" role="radio" aria-checked={o.value === value} className={cx(o.value === value && "on")} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Status

const STATE_TONE: Record<State, string> = {
  pending: "neutral",
  provisioning: "progress",
  bootstrapping: "progress",
  ready: "ok",
  pausing: "neutral",
  paused: "muted",
  failed: "bad",
  deleted: "muted",
};

export function StateBadge({ state, phase, pause }: { state: State; phase?: string | undefined; pause?: Pick<PauseState, "level" | "label"> | undefined }) {
  return (
    <span className={cx("state", `tone-${STATE_TONE[state]}`)}>
      <span className="dot" aria-hidden="true" />
      <span className="state-name state-words">{capitalize(stateWords(state, phase, pause))}</span>
      {phase && (state === "bootstrapping" || state === "provisioning") && <span className="badge-phase">· {phase}</span>}
    </span>
  );
}

export function Badge({ children, tone = "neutral", title }: { children: ReactNode; tone?: "neutral" | "ok" | "bad" | "warn" | "accent" | "muted" | "progress"; title?: string }) {
  return (
    <span className={cx("badge", `tone-${tone}`)} title={title}>
      {children}
    </span>
  );
}

/** An empty list: what's missing and the next step, in words. */
export function Empty({ title, children, action }: { icon?: IconName; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty">
      <h3>{title}</h3>
      {children && <div className="empty-body">{children}</div>}
      {action && <div className="empty-action">{action}</div>}
    </div>
  );
}

export function Callout({ tone = "info", title, children }: { tone?: "info" | "warn" | "bad" | "ok"; title?: ReactNode; children?: ReactNode }) {
  return (
    <div className={cx("callout", `callout-${tone}`)} role={tone === "bad" ? "alert" : undefined}>
      <Icon name={tone === "info" ? "info" : tone === "ok" ? "check" : "alert"} size={16} />
      <div>
        {title && <strong className="callout-title">{title}</strong>}
        {children && <div className="callout-body">{children}</div>}
      </div>
    </div>
  );
}

/** What failed, by the error's code: never a bare "something went wrong". */
const ERROR_TITLES: Record<string, string> = {
  network: "Can't reach the broker",
  backend_unavailable: "The broker can't reach a backend it needs",
  unauthorized: "Your session ended",
  forbidden: "You don't have access to this",
  not_found: "Not found",
  quota_exceeded: "A limit was reached",
  plan_required: "This needs the Team plan",
  internal: "The broker failed to answer",
};
function errorTitle(error: unknown): string {
  return (isApiError(error) && ERROR_TITLES[error.code]) || "The request failed";
}

export function ErrorState({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return (
    <Callout tone="bad" title={errorTitle(error)}>
      <p>{describeError(error)}</p>
      {onRetry && (
        <Button size="sm" icon="refresh" onClick={onRetry}>
          Try again
        </Button>
      )}
    </Callout>
  );
}

/** A wait that says what it waits for, and after three seconds for how long. */
export function Loading({ label = "Loading" }: { label?: string }) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const started = Date.now();
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <div className="loading" role="status" aria-live="polite">
      <span className="skeleton" />
      <span className="skeleton short" />
      {seconds >= 3 ? (
        <span className="muted small">
          {label}, {seconds} s
        </span>
      ) : (
        <span className="sr-only">{label}…</span>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Copy and secrets

export async function copyText(value: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    // Clipboard API needs a secure context; fall back to a hidden textarea.
    const area = document.createElement("textarea");
    area.value = value;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  }
}

export function CopyButton({ value, label = "Copy", size = "sm", variant = "ghost" }: { value: string; label?: string; size?: "sm" | "md"; variant?: "ghost" | "secondary" }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <Button size={size} variant={variant} icon={copied ? "check" : "copy"} onClick={async () => setCopied(await copyText(value))} aria-label={`${label}${copied ? " (copied)" : ""}`} title={label}>
      <span aria-live="polite">{copied ? "Copied" : label}</span>
    </Button>
  );
}

/** A secret value: masked until revealed, always copyable. */
export function SecretValue({ value, label }: { value: string; label: string }) {
  const [shown, setShown] = useState(false);
  return (
    <div className="secret">
      <code className={cx("secret-value", !shown && "masked")} aria-label={shown ? label : `${label} (hidden)`}>
        {shown ? value : "•".repeat(Math.min(32, Math.max(12, value.length / 4)))}
      </code>
      <Button size="sm" variant="ghost" icon={shown ? "eyeOff" : "eye"} onClick={() => setShown(!shown)} aria-pressed={shown}>
        {shown ? "Hide" : "Reveal"}
      </Button>
      <CopyButton value={value} />
    </div>
  );
}

export function CodeBlock({ code, label, wrap }: { code: string; label?: string; wrap?: boolean }) {
  return (
    <div className="codeblock">
      <div className="codeblock-copy">
        <CopyButton value={code} label={label ?? "Copy"} />
      </div>
      <pre className={cx(wrap && "wrap")}>
        <code>{code}</code>
      </pre>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Dialogs (native <dialog>: focus trap, Escape and an inert background for free)

export function Dialog({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  size = "md",
  variant = "modal",
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  size?: "sm" | "md" | "lg";
  variant?: "modal" | "drawer";
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  // Mirror the `open` prop onto the native dialog (showModal gives the focus trap and inert page).
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      // React's autoFocus ran while the dialog was still closed, and leaves no attribute behind: our
      // controls mark it as data-autofocus. Without one, start on the content rather than ringing the
      // close button; Tab still reaches it first.
      (dialog.querySelector<HTMLElement>("[data-autofocus]") ?? dialog.querySelector<HTMLElement>(".dialog-inner"))?.focus();
    }
    if (!open && dialog.open) dialog.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      className={cx("dialog", `dialog-${size}`, variant === "drawer" && "drawer")}
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onMouseDown={(e) => {
        if (e.target === ref.current) onClose();
      }}
    >
      {open && (
        <div className="dialog-inner" tabIndex={-1}>
          <header className="dialog-header">
            <div>
              <h2 id={titleId}>{title}</h2>
              {description && <p className="dialog-description">{description}</p>}
            </div>
            <Button variant="ghost" icon="x" onClick={onClose} aria-label="Close" />
          </header>
          <div className="dialog-body">{children}</div>
          {footer && <footer className="dialog-footer">{footer}</footer>}
        </div>
      )}
    </dialog>
  );
}

/**
 * Keeps keyboard focus with a group of controls whose members come and go (Pause replaced by Resume once an
 * environment has paused): when `key` changes and the control that had focus is gone, the group's preferred
 * control (`data-focus-next`), else its first enabled one, takes it. Focus that left the group stays away.
 */
export function useKeepFocus(key: unknown) {
  const box = useRef<HTMLDivElement>(null);
  const inside = useRef(false);
  useEffect(() => {
    const away = (event: Event) => {
      if (!box.current?.contains(event.target as Node)) inside.current = false;
    };
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, []);
  useEffect(() => {
    const el = box.current;
    const active = document.activeElement;
    if (!el || !inside.current || (active && active !== document.body && active.isConnected)) return;
    el.querySelector<HTMLElement>("[data-focus-next]:not(:disabled), button:not(:disabled)")?.focus();
  }, [key]);
  return {
    ref: box,
    onFocus: () => void (inside.current = true),
    onBlur: (event: { relatedTarget: EventTarget | null }) => {
      // Gone (the control was replaced) is not away: only focus moving somewhere else is.
      if (event.relatedTarget && !box.current?.contains(event.relatedTarget as Node)) inside.current = false;
    },
  };
}

/** `confirm(title, body, action?, variant?)` resolves true when the user picks `action`; destructive (`danger`) by default. */
export function useConfirm() {
  const [request, setRequest] = useState<{ title: string; body: ReactNode; action: string; variant: "danger" | "primary"; resolve: (ok: boolean) => void } | undefined>();
  const confirm = useCallback(
    (title: string, body: ReactNode, action = "Delete", variant: "danger" | "primary" = "danger") =>
      new Promise<boolean>((resolve) => setRequest({ title, body, action, variant, resolve })),
    [],
  );
  const close = (ok: boolean) => {
    request?.resolve(ok);
    setRequest(undefined);
  };
  const element = (
    <Dialog
      open={!!request}
      onClose={() => close(false)}
      title={request?.title}
      size="sm"
      footer={
        <>
          <Button onClick={() => close(false)}>Cancel</Button>
          <Button variant={request?.variant ?? "danger"} onClick={() => close(true)} autoFocus>
            {request?.action}
          </Button>
        </>
      }
    >
      {request?.body}
    </Dialog>
  );
  return [confirm, element] as const;
}

// ---------------------------------------------------------------------------------------------
// Overflow menu

export interface MenuAction {
  label: string;
  /** A second, quieter line under the label. */
  hint?: string;
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
}

/**
 * A "…" button with a short menu of row actions. Fixed-positioned from the button so a scrolling
 * table can't clip it; arrow keys move, Escape and outside clicks close and return focus.
 */
export function OverflowMenu({ label, actions, trigger }: { label: string; actions: MenuAction[]; trigger?: { label: string; icon?: IconName; busy?: boolean } }) {
  const [at, setAt] = useState<{ top: number; left?: number; right?: number; up: boolean } | undefined>();
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const items = () => [...(menu.current?.querySelectorAll<HTMLButtonElement>("[role=menuitem]:not(:disabled)") ?? [])];
  const close = (refocus = true) => {
    setAt(undefined);
    if (refocus) button.current?.focus();
  };
  const place = () => {
    const rect = button.current?.getBoundingClientRect();
    if (!rect) return;
    const up = rect.bottom + 40 * actions.length + 16 > window.innerHeight;
    // Opened from the left half of the screen it grows rightwards, else leftwards; either way it keeps
    // 8 px from the edges (its max-width leaves room), so a phone never cuts it off.
    const fromLeft = rect.left + rect.width / 2 < window.innerWidth / 2;
    const side = fromLeft ? { left: Math.max(8, rect.left) } : { right: Math.max(8, window.innerWidth - rect.right) };
    setAt({ top: up ? rect.top - 4 : rect.bottom + 4, ...side, up });
  };
  const open = (focus: "first" | "last" = "first") => {
    place();
    requestAnimationFrame(() => (focus === "first" ? items()[0] : items().at(-1))?.focus());
  };
  const isOpen = !!at;
  // Placed from the button, then measured: whichever side it grew to, it stays 8 px inside the screen.
  useLayoutEffect(() => {
    const rect = menu.current?.getBoundingClientRect();
    if (!at || !rect || !rect.width) return;
    if (rect.left < 8 && at.left !== 8) setAt({ ...at, left: 8, right: undefined });
    else if (rect.right > window.innerWidth - 8 && at.right !== 8) setAt({ ...at, right: 8, left: undefined });
  }, [at]);
  // Fixed to the button: it follows scrolling and resizing, and closes on clicks elsewhere.
  useEffect(() => {
    if (!isOpen) return;
    const outside = (event: Event) => {
      if (!menu.current?.contains(event.target as Node) && !button.current?.contains(event.target as Node)) close(false);
    };
    document.addEventListener("mousedown", outside);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      document.removeEventListener("mousedown", outside);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [isOpen]);
  const onKeyDown = (event: KeyboardEvent) => {
    const list = items();
    const index = list.indexOf(document.activeElement as HTMLButtonElement);
    const move = (to: number) => (event.preventDefault(), list[(to + list.length) % list.length]?.focus());
    if (event.key === "ArrowDown") move(index + 1);
    else if (event.key === "ArrowUp") move(index - 1);
    else if (event.key === "Home") move(0);
    else if (event.key === "End") move(list.length - 1);
    else if (event.key === "Escape") (event.preventDefault(), close());
    else if (event.key === "Tab") close(false);
  };
  return (
    <>
      <Button
        ref={button}
        size="sm"
        variant="ghost"
        icon={trigger?.icon ?? "dots"}
        busy={trigger?.busy}
        aria-label={label}
        title={trigger ? undefined : "More actions"}
        aria-haspopup="menu"
        aria-expanded={!!at}
        onClick={() => (at ? close() : open())}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            open(event.key === "ArrowDown" ? "first" : "last");
          }
        }}
      >
        {trigger?.label}
        {trigger && <Icon name="chevronDown" size={14} />}
      </Button>
      {at && (
        <div
          ref={menu}
          role="menu"
          aria-label={label}
          className="menu menu-popover"
          style={{ top: at.top, left: at.left, right: at.right, transform: at.up ? "translateY(-100%)" : undefined }}
          onKeyDown={onKeyDown}
        >
          {actions.map((action, i) => (
            <button
              key={action.label}
              type="button"
              role="menuitem"
              tabIndex={-1}
              className={cx("menu-item", action.danger && "menu-item-danger")}
              disabled={action.disabled}
              // The label names the item; the hint is read after it, as its description.
              aria-labelledby={action.hint ? `${menuId}-${i}` : undefined}
              aria-describedby={action.hint ? `${menuId}-${i}-hint` : undefined}
              onClick={() => {
                close();
                action.onSelect();
              }}
            >
              {action.hint ? (
                <span className="menu-item-text">
                  <span id={`${menuId}-${i}`}>{action.label}</span>
                  <span id={`${menuId}-${i}-hint`} className="menu-item-hint">
                    {action.hint}
                  </span>
                </span>
              ) : (
                action.label
              )}
            </button>
          ))}
        </div>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------------------------
// Toasts

interface Toast {
  id: number;
  tone: "ok" | "bad" | "info";
  message: ReactNode;
}
const ToastContext = createContext<(tone: Toast["tone"], message: ReactNode) => void>(() => {});

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const next = useRef(1);
  const push = useCallback((tone: Toast["tone"], message: ReactNode) => {
    const id = next.current++;
    setToasts((t) => [...t.slice(-3), { id, tone, message }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), tone === "bad" ? 8000 : 4000);
  }, []);
  return (
    <ToastContext.Provider value={push}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={cx("toast", `toast-${t.tone}`)}>
            <Icon name={t.tone === "ok" ? "check" : t.tone === "bad" ? "alert" : "info"} size={16} />
            <div className="toast-message">{t.message}</div>
            <button className="toast-close" aria-label="Dismiss" onClick={() => setToasts((all) => all.filter((x) => x.id !== t.id))}>
              <Icon name="x" size={14} />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast() {
  const push = useContext(ToastContext);
  return {
    ok: (message: ReactNode) => push("ok", message),
    info: (message: ReactNode) => push("info", message),
    error: (error: unknown) => push("bad", describeError(error)),
  };
}

// ---------------------------------------------------------------------------------------------
// Tabs

export function Tabs<T extends string>({ value, tabs, onChange, label }: { value: T; tabs: { value: T; label: ReactNode }[]; onChange: (v: T) => void; label: string }) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  return (
    <div className="tabs" role="tablist" aria-label={label}>
      {tabs.map((t, i) => (
        <button
          key={t.value}
          ref={(el) => {
            refs.current[i] = el;
          }}
          role="tab"
          type="button"
          aria-selected={t.value === value}
          tabIndex={t.value === value ? 0 : -1}
          className={cx("tab", t.value === value && "on")}
          onClick={() => onChange(t.value)}
          onKeyDown={(e) => {
            const dir = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
            if (!dir) return;
            const next = (i + dir + tabs.length) % tabs.length;
            onChange(tabs[next]!.value);
            refs.current[next]?.focus();
          }}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
}

export function PageHeader({ title, description, actions }: { title: ReactNode; description?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="page-header">
      <div>
        <h1>{title}</h1>
        {description && <p className="page-description">{description}</p>}
      </div>
      {actions && <div className="page-actions">{actions}</div>}
    </header>
  );
}
