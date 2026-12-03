import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { NavLink, Navigate, Route, Routes, useNavigate } from 'react-router-dom';
import type { EnvironmentRef, MeResponse } from '../shared/types';
import { api, ApiError, setCsrfToken, errorText } from './api';
import {
  ErrorState,
  Loading,
  ToastProvider,
  useApi,
  useToast,
} from './ui';
import { LoginPage, SetupPage } from './pages/auth';
import { OverviewPage } from './pages/overview';
import { EnvironmentsPage } from './pages/environments';
import { EnvironmentDetailPage } from './pages/environment-detail';
import { WorkflowsPage } from './pages/workflows';
import { WorkflowDetailPage } from './pages/workflow-detail';
import { ExecutionsPage } from './pages/executions';
import { ExecutionDetailPage } from './pages/execution-detail';
import { IncidentsPage } from './pages/incidents';
import { IncidentDetailPage } from './pages/incident-detail';
import { ApprovalsPage } from './pages/approvals';
import { ActionDetailPage } from './pages/action-detail';
import { AlertsPage } from './pages/alerts';
import { ReportsPage } from './pages/reports';
import { AuditPage } from './pages/audit';
import { SettingsPage } from './pages/settings';

interface Meta {
  name: string;
  version: string;
  setupRequired: boolean;
  demoMode: boolean;
}

interface Me extends MeResponse {
  authKind?: 'session' | 'bearer';
}

interface AuthContextValue {
  meta: Meta | null;
  me: Me | null;
  loading: boolean;
  bootError: unknown;
  login: (email: string, password: string) => Promise<void>;
  setup: (input: { name: string; email: string; password: string; teamName: string }) => Promise<void>;
  logout: () => Promise<void>;
  refreshMe: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error('useAuth outside provider');
  return value;
}

interface WorkspaceContextValue {
  environments: EnvironmentRef[];
  selectedEnvId: string;
  selectedEnv: EnvironmentRef | null;
  setSelectedEnvId: (id: string) => void;
  overview: OverviewData | null;
  overviewLoading: boolean;
  overviewError: unknown;
  refreshOverview: () => void;
}

export interface OverviewData {
  environments: Array<{
    id: string;
    name: string;
    role: string;
    isSample: boolean;
    criticality: string;
    health: {
      state: string;
      score: number | null;
      activeWorkflows: number;
      failingWorkflows: number;
      degradedWorkflows: number;
      stuckExecutions: number;
      executions24h: number;
      failures24h: number;
      successRate24h: number | null;
      openIncidents: number;
      reasons: string[];
    };
    connectionCount: number;
    openIncidents: number;
    workflowCount: number;
  }>;
  totals: {
    environments: number;
    activeWorkflows: number;
    failingWorkflows: number;
    openIncidents: number;
    pendingApprovals: number;
    openAlerts: number;
  };
  recentFailures: import('../shared/types').ExecutionDto[];
  pendingApprovalRequests: import('../shared/types').ActionRequestDto[];
  openIncidentList: Array<{
    id: string;
    title: string;
    severity: import('../shared/types').Severity;
    status: import('../shared/types').IncidentStatus;
    updated_at: string;
    environment_name: string;
  }>;
  generatedAt: string;
}

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);

export function useWorkspace(): WorkspaceContextValue {
  const value = useContext(WorkspaceContext);
  if (!value) throw new Error('useWorkspace outside provider');
  return value;
}

function useTheme(): [string, () => void] {
  const [theme, setTheme] = useState<string>(() => {
    const stored = localStorage.getItem('acp-theme');
    if (stored === 'light' || stored === 'dark') return stored;
    return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  });
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('acp-theme', theme);
  }, [theme]);
  return [theme, () => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))];
}

const NAV_ITEMS: Array<{ to: string; label: string; icon: React.ReactNode; end?: boolean; section?: string }> = [
  { to: '/', label: 'Overview', icon: <Icon name="grid" />, end: true, section: 'Operate' },
  { to: '/environments', label: 'Environments', icon: <Icon name="stack" /> },
  { to: '/workflows', label: 'Workflows', icon: <Icon name="workflow" /> },
  { to: '/executions', label: 'Executions', icon: <Icon name="activity" /> },
  { to: '/incidents', label: 'Incidents', icon: <Icon name="alert" /> },
  { to: '/approvals', label: 'Approvals', icon: <Icon name="shield" /> },
  { to: '/alerts', label: 'Alerts', icon: <Icon name="bell" />, section: 'Assure' },
  { to: '/reports', label: 'Reports', icon: <Icon name="chart" /> },
  { to: '/audit', label: 'Audit', icon: <Icon name="list" /> },
  { to: '/settings', label: 'Settings', icon: <Icon name="sliders" />, section: 'Administer' },
];

export function Icon({ name, size = 16 }: { name: string; size?: number }) {
  const paths: Record<string, React.ReactNode> = {
    grid: (
      <>
        <rect x="2" y="2" width="5" height="5" rx="1" />
        <rect x="9" y="2" width="5" height="5" rx="1" />
        <rect x="2" y="9" width="5" height="5" rx="1" />
        <rect x="9" y="9" width="5" height="5" rx="1" />
      </>
    ),
    workflow: (
      <>
        <rect x="2" y="2" width="5" height="4" rx="1" />
        <rect x="9" y="10" width="5" height="4" rx="1" />
        <path d="M4.5 6v3.5a1.5 1.5 0 0 0 1.5 1.5h3" />
      </>
    ),
    stack: (
      <>
        <path d="m8 1.5 5.5 3L8 7.5 2.5 4.5 8 1.5Z" />
        <path d="m2.5 8 5.5 3 5.5-3" />
        <path d="m2.5 11.5 5.5 3 5.5-3" />
      </>
    ),
    activity: <path d="M1 8h3l2-5 3 10 2-5h4" />,
    alert: (
      <>
        <path d="M8 2 1.5 13.5h13L8 2Z" />
        <path d="M8 6v4M8 12v.5" />
      </>
    ),
    shield: (
      <>
        <path d="M8 1.5 13 3v4c0 3.5-2.2 5.8-5 7-2.8-1.2-5-3.5-5-7V3l5-1.5Z" />
        <path d="m5.5 7.5 1.8 1.8 3.4-3.6" />
      </>
    ),
    bell: (
      <>
        <path d="M4 11V7a4 4 0 0 1 8 0v4l1.5 2h-11L4 11Z" />
        <path d="M6.5 13.5a1.5 1.5 0 0 0 3 0" />
      </>
    ),
    chart: (
      <>
        <path d="M2 13.5V2.5M2 13.5h12" />
        <path d="M5 10V7M8 10V4M11 10V6" />
      </>
    ),
    list: (
      <>
        <path d="M5.5 4h9M5.5 8h9M5.5 12h9" />
        <circle cx="2.5" cy="4" r=".7" fill="currentColor" />
        <circle cx="2.5" cy="8" r=".7" fill="currentColor" />
        <circle cx="2.5" cy="12" r=".7" fill="currentColor" />
      </>
    ),
    sliders: (
      <>
        <path d="M2 4h12M2 8h12M2 12h12" />
        <circle cx="6" cy="4" r="1.7" fill="var(--bg-elevated)" />
        <circle cx="11" cy="8" r="1.7" fill="var(--bg-elevated)" />
        <circle cx="5" cy="12" r="1.7" fill="var(--bg-elevated)" />
      </>
    ),
    refresh: (
      <>
        <path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9" />
        <path d="M13.5 2.5V5h-2.6" />
      </>
    ),
    sun: (
      <>
        <circle cx="8" cy="8" r="3" />
        <path d="M8 1v1.5M8 13.5V15M1 8h1.5M13.5 8H15M3 3l1 1M12 12l1 1M3 13l1-1M12 4l1-1" />
      </>
    ),
    moon: <path d="M13.5 9.5A5.7 5.7 0 0 1 6.5 2.5a5.8 5.8 0 1 0 7 7Z" />,
  };
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {paths[name] ?? paths.grid}
    </svg>
  );
}

function AuthProvider({ children }: { children: React.ReactNode }) {
  const [meta, setMeta] = useState<Meta | null>(null);
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);
  const [bootError, setBootError] = useState<unknown>(null);

  const loadMe = useCallback(async (): Promise<Me | null> => {
    const response = await api<Me>('/auth/me');
    setCsrfToken(response.csrfToken);
    setMe(response);
    return response;
  }, []);

  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        // In development Vite can be ready before Fastify has finished
        // migrations and started listening. A proxy 500/502/503 is transient,
        // not a reason to show a permanent boot error.
        let metaData: Meta | null = null;
        let lastError: unknown = null;
        for (let attempt = 0; attempt < 12; attempt += 1) {
          try {
            metaData = await api<Meta>('/meta');
            break;
          } catch (err) {
            lastError = err;
            const transient =
              err instanceof TypeError ||
              (err instanceof ApiError && [500, 502, 503, 504].includes(err.status));
            if (!transient || attempt === 11) throw err;
            await new Promise((resolve) => setTimeout(resolve, 1000));
          }
        }
        if (!metaData) throw lastError;
        if (!mounted) return;
        setMeta(metaData);
        if (!metaData.setupRequired) {
          try {
            await loadMe();
          } catch (err) {
            if (!(err instanceof Error) || !('status' in err) || (err as { status: number }).status !== 401) {
              throw err;
            }
          }
        }
      } catch (err) {
        if (mounted) setBootError(err);
      } finally {
        if (mounted) setLoading(false);
      }
    })();
    return () => {
      mounted = false;
    };
  }, [loadMe]);

  useEffect(() => {
    const handler = () => {
      setMe(null);
      setCsrfToken('');
    };
    window.addEventListener('acp:unauthorized', handler);
    return () => window.removeEventListener('acp:unauthorized', handler);
  }, []);

  const login = useCallback(
    async (email: string, password: string) => {
      const result = await api<{ csrfToken: string }>('/auth/login', {
        method: 'POST',
        body: { email, password },
      });
      setCsrfToken(result.csrfToken);
      await loadMe();
    },
    [loadMe],
  );

  const setup = useCallback(
    async (input: { name: string; email: string; password: string; teamName: string }) => {
      const result = await api<{ csrfToken: string }>('/setup', { method: 'POST', body: input });
      setCsrfToken(result.csrfToken);
      setMeta((current) => (current ? { ...current, setupRequired: false } : current));
      await loadMe();
    },
    [loadMe],
  );

  const logout = useCallback(async () => {
    try {
      await api('/auth/logout', { method: 'POST' });
    } finally {
      setMe(null);
      setCsrfToken('');
    }
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({ meta, me, loading, bootError, login, setup, logout, refreshMe: async () => void (await loadMe()) }),
    [meta, me, loading, bootError, login, setup, logout, loadMe],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

function WorkspaceProvider({ children }: { children: React.ReactNode }) {
  const { me } = useAuth();
  const environments = useMemo(() => me?.environments ?? [], [me]);
  const [selectedEnvId, setSelectedEnvIdState] = useState<string>(() => localStorage.getItem('acp-env') ?? '');

  useEffect(() => {
    if (selectedEnvId && !environments.some((env) => env.id === selectedEnvId)) {
      setSelectedEnvIdState('');
      localStorage.setItem('acp-env', '');
    }
  }, [environments, selectedEnvId]);

  const setSelectedEnvId = useCallback((id: string) => {
    setSelectedEnvIdState(id);
    localStorage.setItem('acp-env', id);
  }, []);

  const overview = useApi<OverviewData>(me ? '/v1/overview' : null, { intervalMs: 30_000 });  const selectedEnv = environments.find((env) => env.id === selectedEnvId) ?? null;
  const value = useMemo<WorkspaceContextValue>(
    () => ({
      environments,
      selectedEnvId,
      selectedEnv,
      setSelectedEnvId,
      overview: overview.data,
      overviewLoading: overview.loading,
      overviewError: overview.error,
      refreshOverview: overview.refresh,
    }),
    [environments, selectedEnvId, selectedEnv, setSelectedEnvId, overview.data, overview.loading, overview.error, overview.refresh],
  );
  // Clear stale selection when navigating to a page that does not use a global
  // env filter; pages that do use it read the same context.
  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}

function RequireAuth({ children }: { children: React.ReactNode }) {
  const { me, meta, loading, bootError } = useAuth();
  if (loading) {
    return (
      <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center' }}>
        <Loading label="Starting control plane…" />
      </div>
    );
  }
  if (bootError) {
    return (
      <div style={{ maxWidth: 620, margin: '12vh auto', padding: 20 }}>
        <ErrorState error={bootError} onRetry={() => window.location.reload()} />
      </div>
    );
  }
  if (meta?.setupRequired) return <SetupPage />;
  if (!me) return <LoginPage />;
  return <>{children}</>;
}

function Shell() {
  const { me, logout, meta } = useAuth();
  const { environments, selectedEnvId, setSelectedEnvId, selectedEnv, overview } = useWorkspace();
  const [theme, toggleTheme] = useTheme();
  const navigate = useNavigate();
  const toast = useToast();
  const pendingApprovals = overview?.totals.pendingApprovals ?? 0;
  const openIncidents = overview?.totals.openIncidents ?? 0;

  const navBadge = (to: string): number | null => {
    if (to === '/approvals' && pendingApprovals > 0) return pendingApprovals;
    if (to === '/incidents' && openIncidents > 0) return openIncidents;
    return null;
  };

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">
        Skip to content
      </a>
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">
            CP
          </div>
          <div>
            <div className="brand-name">Control Plane</div>
            <div className="brand-sub">Automation operations</div>
          </div>
        </div>
        <nav className="nav" aria-label="Main navigation">
          {NAV_ITEMS.map((item, index) => (
            <React.Fragment key={item.to}>
              {item.section && <div className="nav-section">{item.section}</div>}
              <NavLink
                to={item.to}
                end={item.end}
                className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}
                onClick={() => {
                  if (index === 0) window.scrollTo(0, 0);
                }}
              >
                <span className="nav-icon">{item.icon}</span>
                <span>{item.label}</span>
                {navBadge(item.to) !== null && <span className="nav-badge">{navBadge(item.to)}</span>}
              </NavLink>
            </React.Fragment>
          ))}
        </nav>
        <div className="sidebar-foot">
          <div className="user-chip">
            <div className="avatar" aria-hidden="true">
              {(me?.user.name ?? '?')
                .split(' ')
                .map((p) => p[0])
                .slice(0, 2)
                .join('')
                .toUpperCase()}
            </div>
            <div className="grow" style={{ minWidth: 0 }}>
              <div className="small truncate" style={{ fontWeight: 600 }}>
                {me?.user.name}
              </div>
              <div className="tiny muted truncate">{me?.user.email}</div>
            </div>
            <button
              className="btn btn-ghost btn-sm"
              onClick={async () => {
                await logout();
                navigate('/');
              }}
              title="Sign out"
            >
              Exit
            </button>
          </div>
          <div className="tiny faint" style={{ marginTop: 8 }}>
            v{meta?.version ?? '1.0.0'} · {me?.authKind === 'bearer' ? 'API session' : 'Session'}
          </div>
        </div>
      </aside>

      <div className="main-col">
        <header className="topbar">
          <div className="topbar-title">
            {selectedEnv ? (
              <>
                {selectedEnv.teamName} <span>/ {selectedEnv.name}</span>
              </>
            ) : (
              <>All environments</>
            )}
          </div>
          <div className="grow" />
          <label className="row-tight small" style={{ gap: 6 }}>
            <span className="muted">Environment</span>
            <select
              className="select"
              style={{ minWidth: 190, minHeight: 32, padding: '5px 28px 5px 9px' }}
              value={selectedEnvId}
              onChange={(event) => {
                setSelectedEnvId(event.target.value);
                toast.push(
                  event.target.value
                    ? `Filtering by ${environments.find((env) => env.id === event.target.value)?.name ?? 'environment'}`
                    : 'Showing all accessible environments',
                );
              }}
            >
              <option value="">All environments</option>
              {environments.map((env) => (
                <option key={env.id} value={env.id}>
                  {env.name}
                  {env.isSample ? ' (sample)' : ''}
                </option>
              ))}
            </select>
          </label>
          <button
            className="btn btn-ghost btn-icon"
            onClick={toggleTheme}
            aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
            title="Toggle theme"
          >
            <Icon name={theme === 'dark' ? 'sun' : 'moon'} />
          </button>
        </header>
        <main className="page" id="main-content" tabIndex={-1}>
          {(selectedEnv?.isSample || (!selectedEnvId && environments.some((env) => env.isSample))) && (
            <div className="banner banner-warn" style={{ marginBottom: 16 }} role="status">
              <strong>Sample data</strong>
              <span>
                {selectedEnv?.isSample
                  ? 'This environment contains synthetic records and a disabled placeholder connection. Nothing here contacts a real provider.'
                  : 'Your workspace includes a clearly marked sample environment. Synthetic records are excluded from real operational conclusions.'}
              </span>
            </div>
          )}
          <Routes>
            <Route path="/" element={<OverviewPage />} />
            <Route path="/environments" element={<EnvironmentsPage />} />
            <Route path="/environments/:id" element={<EnvironmentDetailPage />} />
            <Route path="/workflows" element={<WorkflowsPage />} />
            <Route path="/workflows/:id" element={<WorkflowDetailPage />} />
            <Route path="/executions" element={<ExecutionsPage />} />
            <Route path="/executions/:id" element={<ExecutionDetailPage />} />
            <Route path="/incidents" element={<IncidentsPage />} />
            <Route path="/incidents/:id" element={<IncidentDetailPage />} />
            <Route path="/approvals" element={<ApprovalsPage />} />
            <Route path="/approvals/:id" element={<ActionDetailPage />} />
            <Route path="/alerts" element={<AlertsPage />} />
            <Route path="/reports" element={<ReportsPage />} />
            <Route path="/audit" element={<AuditPage />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </main>
      </div>
    </div>
  );
}

export function App() {
  return (
    <ToastProvider>
      <AuthProvider>
        <RequireAuth>
          <WorkspaceProvider>
            <Shell />
          </WorkspaceProvider>
        </RequireAuth>
      </AuthProvider>
    </ToastProvider>
  );
}
