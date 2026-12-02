import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Link } from 'react-router-dom';
import { api, errorText } from './api';
import type {
  ExecutionStatus,
  HealthState,
  IncidentStatus,
  ActionStatus,
  Severity,
  NotificationState,
} from '../shared/types';

// ---------- formatting -----------------------------------------------------

export function formatDateTime(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'medium',
  }).format(date);
}

export function formatDate(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(date);
}

export function formatTime(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat(undefined, { timeStyle: 'medium' }).format(date);
}

export function relativeTime(value: string | null | undefined): string {
  if (!value) return 'never';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'unknown';
  const diff = Date.now() - date.getTime();
  const abs = Math.abs(diff);
  const suffix = diff >= 0 ? 'ago' : 'from now';
  const minute = 60_000;
  const hour = 3_600_000;
  const day = 86_400_000;
  if (abs < 45_000) return diff >= 0 ? 'just now' : 'in a moment';
  if (abs < hour) return `${Math.round(abs / minute)}m ${suffix}`;
  if (abs < day) return `${Math.round(abs / hour)}h ${suffix}`;
  if (abs < 30 * day) return `${Math.round(abs / day)}d ${suffix}`;
  return formatDate(value);
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—';
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  if (minutes < 60) return `${minutes}m ${seconds}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

export function formatNumber(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  return new Intl.NumberFormat().format(value);
}

export function formatPercent(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined) return '—';
  return `${value.toFixed(digits)}%`;
}

export function titleCase(value: string): string {
  return value
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

// ---------- status → tone --------------------------------------------------

export type Tone = 'ok' | 'danger' | 'warn' | 'info' | 'violet' | 'muted';

export function executionTone(status: ExecutionStatus | string): Tone {
  switch (status) {
    case 'success':
      return 'ok';
    case 'error':
    case 'crashed':
      return 'danger';
    case 'running':
      return 'info';
    case 'waiting':
      return 'violet';
    case 'canceled':
      return 'muted';
    default:
      return 'muted';
  }
}

export function healthTone(state: HealthState | string): Tone {
  switch (state) {
    case 'healthy':
      return 'ok';
    case 'failing':
      return 'danger';
    case 'degraded':
      return 'warn';
    case 'paused':
      return 'muted';
    default:
      return 'info';
  }
}

export function severityTone(severity: Severity | string): Tone {
  switch (severity) {
    case 'critical':
      return 'danger';
    case 'high':
      return 'warn';
    case 'medium':
      return 'info';
    default:
      return 'muted';
  }
}

export function incidentTone(status: IncidentStatus | string): Tone {
  switch (status) {
    case 'resolved':
    case 'closed':
      return 'ok';
    case 'open':
      return 'danger';
    case 'acknowledged':
    case 'investigating':
      return 'warn';
    case 'mitigated':
      return 'info';
    default:
      return 'muted';
  }
}

export function actionTone(status: ActionStatus | string): Tone {
  switch (status) {
    case 'completed':
      return 'ok';
    case 'failed':
      return 'danger';
    case 'unknown':
      return 'warn';
    case 'awaiting_approval':
      return 'warn';
    case 'approved':
    case 'executing':
      return 'info';
    case 'accepted':
      return 'violet';
    case 'rejected':
    case 'cancelled':
      return 'muted';
    default:
      return 'muted';
  }
}

export function notificationTone(state: NotificationState | string): Tone {
  switch (state) {
    case 'accepted':
    case 'delivered':
      return 'ok';
    case 'failed':
      return 'danger';
    case 'unknown':
      return 'warn';
    default:
      return 'info';
  }
}

export function connectionTone(status: string): Tone {
  switch (status) {
    case 'healthy':
      return 'ok';
    case 'auth_failed':
    case 'unreachable':
      return 'danger';
    case 'degraded':
      return 'warn';
    case 'pending':
      return 'info';
    default:
      return 'muted';
  }
}

export function Pill({
  tone = 'muted',
  children,
  dot = false,
  className = '',
}: {
  tone?: Tone;
  children: React.ReactNode;
  dot?: boolean;
  className?: string;
}) {
  return (
    <span className={`pill pill-${tone} ${className}`.trim()}>
      {dot && <span className="pill-dot" aria-hidden="true" />}
      {children}
    </span>
  );
}

export function StatusPill({ status, dot = true }: { status: string; dot?: boolean }) {
  return (
    <Pill tone={executionTone(status)} dot={dot}>
      {titleCase(status)}
    </Pill>
  );
}

// ---------- data fetching --------------------------------------------------

export interface UseApiResult<T> {
  data: T | null;
  error: unknown;
  loading: boolean;
  refresh: () => void;
  setData: React.Dispatch<React.SetStateAction<T | null>>;
}

export function useApi<T>(
  path: string | null,
  options: { intervalMs?: number; refreshKey?: unknown[] } = {},
): UseApiResult<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(Boolean(path));
  const [tick, setTick] = useState(0);
  const refreshKey = JSON.stringify(options.refreshKey ?? []);

  useEffect(() => {
    if (!path) {
      setData(null);
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    let mounted = true;
    setLoading(true);
    api<T>(path, { signal: controller.signal })
      .then((result) => {
        if (!mounted) return;
        setData(result);
        setError(null);
      })
      .catch((err) => {
        if (!mounted) return;
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setError(err);
      })
      .finally(() => {
        if (mounted) setLoading(false);
      });
    return () => {
      mounted = false;
      controller.abort();
    };
  }, [path, tick, refreshKey]);

  useEffect(() => {
    if (!options.intervalMs || !path) return;
    const interval = setInterval(() => setTick((t) => t + 1), options.intervalMs);
    return () => clearInterval(interval);
  }, [options.intervalMs, path]);

  const refresh = useCallback(() => setTick((t) => t + 1), []);
  return { data, error, loading, refresh, setData };
}

export function useDebounced<T>(value: T, delay = 300): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);
  return debounced;
}

export function useDocumentTitle(title: string): void {
  useEffect(() => {
    document.title = title ? `${title} · Automation Control Plane` : 'Automation Control Plane';
  }, [title]);
}

// ---------- layout helpers -------------------------------------------------

export function PageHead({
  title,
  subtitle,
  actions,
}: {
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  actions?: React.ReactNode;
}) {
  return (
    <div className="page-head">
      <div>
        <h1>{title}</h1>
        {subtitle && <p>{subtitle}</p>}
      </div>
      {actions && <div className="row">{actions}</div>}
    </div>
  );
}

export function Card({
  title,
  actions,
  children,
  className = '',
  flush = false,
  tight = false,
}: {
  title?: React.ReactNode;
  actions?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
  flush?: boolean;
  tight?: boolean;
}) {
  return (
    <section className={`card ${flush ? 'flush' : ''} ${tight ? 'tight' : ''} ${className}`.trim()}>
      {(title || actions) && (
        <div className={`card-head ${flush ? 'p-12' : ''}`.trim()} style={flush ? { padding: '14px 16px', marginBottom: 0 } : undefined}>
          <div className="card-title">{title}</div>
          {actions && <div className="row-tight">{actions}</div>}
        </div>
      )}
      {flush ? children : <div>{children}</div>}
    </section>
  );
}

export function Metric({
  label,
  value,
  meta,
  tone,
  to,
}: {
  label: string;
  value: React.ReactNode;
  meta?: React.ReactNode;
  tone?: Tone;
  to?: string;
}) {
  const content = (
    <div className="card kpi">
      <div className="kpi-accent" style={tone ? { background: `var(--${tone}-soft)` } : undefined} />
      <div className="kpi-label">{label}</div>
      <div className="kpi-value" style={tone ? { color: `var(--${tone})` } : undefined}>
        {value}
      </div>
      {meta && <div className="kpi-meta">{meta}</div>}
    </div>
  );
  return to ? (
    <Link to={to} style={{ color: 'inherit' }}>
      {content}
    </Link>
  ) : (
    content
  );
}

export function HealthPill({ state }: { state: HealthState | string }) {
  return (
    <Pill tone={healthTone(state)} dot>
      {titleCase(state)}
    </Pill>
  );
}

export function ErrorState({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  if (!error) return null;
  return (
    <div className="error-state" role="alert">
      <div className="grow">
        <strong>Could not load this view.</strong>
        <div className="small" style={{ marginTop: 4 }}>
          {errorText(error)}
        </div>
      </div>
      {onRetry && (
        <button className="btn btn-sm" onClick={onRetry}>
          Retry
        </button>
      )}
    </div>
  );
}

export function Loading({ label = 'Loading…' }: { label?: string }) {
  return (
    <div className="loading-block" role="status" aria-live="polite">
      <span className="spinner" aria-hidden="true" />
      <span>{label}</span>
    </div>
  );
}

export function EmptyState({
  title,
  children,
  action,
}: {
  title: string;
  children?: React.ReactNode;
  action?: React.ReactNode;
}) {
  return (
    <div className="empty-state">
      <h3>{title}</h3>
      {children && <p>{children}</p>}
      {action}
    </div>
  );
}

export function Field({
  label,
  hint,
  children,
  full = false,
}: {
  label: string;
  hint?: React.ReactNode;
  children: React.ReactNode;
  full?: boolean;
}) {
  const id = React.useId();
  const child = React.isValidElement(children)
    ? React.cloneElement(children as React.ReactElement<{ id?: string }>, { id })
    : children;
  return (
    <div className={`field ${full ? 'full' : ''}`.trim()}>
      <label htmlFor={id}>{label}</label>
      {child}
      {hint && <span className="hint">{hint}</span>}
    </div>
  );
}

export function Pagination({
  total,
  limit,
  offset,
  onChange,
}: {
  total: number;
  limit: number;
  offset: number;
  onChange: (offset: number) => void;
}) {
  const start = total === 0 ? 0 : offset + 1;
  const end = Math.min(total, offset + limit);
  const canPrev = offset > 0;
  const canNext = offset + limit < total;
  return (
    <div className="pagination">
      <span>
        Showing <b className="num">{start}</b>–<b className="num">{end}</b> of <b className="num">{formatNumber(total)}</b>
      </span>
      <div className="row-tight">
        <button className="btn btn-sm" disabled={!canPrev} onClick={() => onChange(Math.max(0, offset - limit))}>
          Previous
        </button>
        <button className="btn btn-sm" disabled={!canNext} onClick={() => onChange(offset + limit)}>
          Next
        </button>
      </div>
    </div>
  );
}

export function Tabs({
  tabs,
  active,
  onChange,
}: {
  tabs: Array<{ id: string; label: React.ReactNode; count?: number }>;
  active: string;
  onChange: (id: string) => void;
}) {
  return (
    <div className="tabs" role="tablist">
      {tabs.map((tab) => (
        <button
          key={tab.id}
          role="tab"
          aria-selected={active === tab.id}
          className={`tab ${active === tab.id ? 'active' : ''}`.trim()}
          onClick={() => onChange(tab.id)}
        >
          {tab.label}
          {tab.count !== undefined && <span className="badge-count" style={{ marginLeft: 6 }}>{tab.count}</span>}
        </button>
      ))}
    </div>
  );
}

// ---------- modal ----------------------------------------------------------

export function Modal({
  open,
  onClose,
  title,
  children,
  footer,
  large = false,
}: {
  open: boolean;
  onClose: () => void;
  title: React.ReactNode;
  children: React.ReactNode;
  footer?: React.ReactNode;
  large?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement as HTMLElement | null;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onCloseRef.current();
    };
    document.addEventListener('keydown', onKey);
    // Prefer the first real form control. Focusing the close button made the
    // dialog feel like it was stealing focus on every keystroke.
    const firstField = ref.current?.querySelector<HTMLElement>(
      'input:not([type="hidden"]), select, textarea',
    );
    const firstControl = ref.current?.querySelector<HTMLElement>(
      'button, [href], [tabindex]:not([tabindex="-1"])',
    );
    (firstField ?? firstControl)?.focus();
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = '';
      previous?.focus();
    };
  }, [open]);
  if (!open) return null;
  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className={`modal ${large ? 'modal-lg' : ''}`.trim()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="modal-title"
        ref={ref}
      >
        <div className="modal-head">
          <h2 id="modal-title">{title}</h2>
          <button className="btn btn-ghost btn-icon" onClick={onClose} aria-label="Close dialog">
            ×
          </button>
        </div>
        {children}
        {footer && <div className="modal-actions">{footer}</div>}
      </div>
    </div>
  );
}

// ---------- toasts ---------------------------------------------------------

interface ToastItem {
  id: number;
  message: string;
  tone: 'success' | 'error';
}

const ToastContext = createContext<{
  push: (message: string, tone?: 'success' | 'error') => void;
}>({ push: () => undefined });

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const counter = useRef(0);
  const push = useCallback((message: string, tone: 'success' | 'error' = 'success') => {
    counter.current += 1;
    const id = counter.current;
    setItems((current) => [...current, { id, message, tone }]);
    setTimeout(() => setItems((current) => current.filter((item) => item.id !== id)), 5000);
  }, []);
  const value = useMemo(() => ({ push }), [push]);
  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="toast-region" role="status" aria-live="polite">
        {items.map((item) => (
          <div key={item.id} className={`toast toast-${item.tone}`}>
            <span aria-hidden="true">{item.tone === 'error' ? '⚠' : '✓'}</span>
            <span>{item.message}</span>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast() {
  return useContext(ToastContext);
}

// ---------- charts ---------------------------------------------------------

export function DailyBarChart({
  data,
}: {
  data: Array<{ day: string; executions: number; success: number; failed: number }>;
}) {
  const max = Math.max(1, ...data.map((d) => d.executions));
  return (
    <div>
      <div className="bar-chart" role="img" aria-label="Daily executions, failures highlighted">
        {data.map((d) => {
          const height = Math.max(2, Math.round((d.executions / max) * 100));
          const failHeight = d.executions > 0 ? Math.round((d.failed / d.executions) * height) : 0;
          return (
            <div
              key={d.day}
              className="bar-col"
              title={`${d.day}: ${d.executions} executions, ${d.failed} failed`}
            >
              <div style={{ height: `${height}%`, display: 'flex', flexDirection: 'column', justifyContent: 'flex-end' }}>
                <div className="bar" style={{ height: `${Math.max(1, height - failHeight)}%` }} />
                {failHeight > 0 && <div className="bar bar-fail" style={{ height: `${failHeight}%` }} />}
              </div>
            </div>
          );
        })}
      </div>
      <div className="between" style={{ marginTop: 6 }}>
        <span className="tiny muted">{data[0]?.day}</span>
        <div className="chart-legend">
          <span>
            <span className="legend-dot" style={{ background: 'var(--accent)' }} />
            Success
          </span>
          <span>
            <span className="legend-dot" style={{ background: 'var(--danger)' }} />
            Failed
          </span>
        </div>
        <span className="tiny muted">{data[data.length - 1]?.day}</span>
      </div>
    </div>
  );
}

export function HealthBar({ score }: { score: number | null }) {
  const value = score ?? 0;
  const tone = value >= 90 ? '' : value >= 60 ? 'warn' : 'bad';
  return (
    <div className={`health-bar ${tone}`.trim()} aria-hidden="true">
      <span style={{ width: `${Math.max(3, value)}%` }} />
    </div>
  );
}

export function CopyButton({ value, label = 'Copy' }: { value: string; label?: string }) {
  const { push } = useToast();
  return (
    <button
      type="button"
      className="btn btn-ghost btn-sm"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          push('Copied to clipboard');
        } catch {
          push('Clipboard is not available', 'error');
        }
      }}
    >
      {label}
    </button>
  );
}

export function ErrorText({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <div className="banner banner-danger" role="alert">
      {errorText(error)}
    </div>
  );
}
