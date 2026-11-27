import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from './api';
import { ATTENTION_STATES } from './components';
import { RunnersView, type Action } from './RunnersView';
import { SettingsView } from './SettingsView';
import type { Inventory, Me } from './types';

const POLL_MS = 15_000;

type Route = 'runners' | 'settings';

interface Toast {
  id: number;
  tone: 'good' | 'critical' | 'busy';
  message: string;
  hint?: string;
}

function routeFromPath(path: string): Route {
  return path.replace(/\/+$/, '') === '/settings' ? 'settings' : 'runners';
}

export function App() {
  const [route, setRoute] = useState<Route>(() => routeFromPath(window.location.pathname));
  const [me, setMe] = useState<Me | null>(null);
  const [inventory, setInventory] = useState<Inventory | null>(null);
  const [fatal, setFatal] = useState<{ message: string; expired: boolean } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);

  const pushToast = useCallback((t: Omit<Toast, 'id'>) => {
    const id = Date.now() + Math.random();
    setToasts((prev) => [...prev, { ...t, id }]);
    // Failures stay until dismissed; successes are transient.
    if (t.tone !== 'critical') {
      setTimeout(() => setToasts((prev) => prev.filter((x) => x.id !== id)), 6000);
    }
  }, []);

  const navigate = useCallback((next: Route) => {
    setRoute(next);
    window.history.pushState({}, '', next === 'settings' ? '/settings' : '/');
  }, []);

  useEffect(() => {
    const onPop = () => setRoute(routeFromPath(window.location.pathname));
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const activeRefresh = useRef<AbortController | null>(null);
  const refresh = useCallback(async (force = false) => {
    if (activeRefresh.current && !force) return;
    activeRefresh.current?.abort();
    const controller = new AbortController();
    activeRefresh.current = controller;
    try {
      const result = await api.inventory(controller.signal);
      if (controller.signal.aborted) return;
      setInventory(result);
      setFatal(null);
    } catch (err) {
      if (controller.signal.aborted) return;
      setFatal({
        message: err instanceof Error ? err.message : String(err),
        expired: err instanceof ApiError && err.status === 401,
      });
    } finally {
      if (activeRefresh.current === controller) activeRefresh.current = null;
    }
  }, []);

  useEffect(() => {
    api.me().then(setMe).catch(() => undefined);
    void refresh();
    return () => {
      activeRefresh.current?.abort();
      activeRefresh.current = null;
    };
  }, [refresh]);

  const pollInterval = me?.pollIntervalMs ?? POLL_MS;
  useEffect(() => {
    const timer = setInterval(() => void refresh(), pollInterval);
    return () => clearInterval(timer);
  }, [refresh, pollInterval]);

  /** Runs a mutation, reports it as a toast, and re-reads state either way. */
  const run = useCallback(
    async <T,>(key: string, fn: () => Promise<T>, success: string | ((result: T) => string)) => {
      setBusy(key);
      try {
        const result = await fn();
        pushToast({ tone: 'good', message: typeof success === 'string' ? success : success(result) });
        return null;
      } catch (err) {
        pushToast({
          tone: 'critical',
          message: err instanceof Error ? err.message : String(err),
          hint: err instanceof ApiError ? err.hint : undefined,
        });
        return err instanceof Error ? err.message : String(err);
      } finally {
        await refresh(true);
        setBusy(null);
      }
    },
    [pushToast, refresh],
  );

  const attentionCount =
    inventory?.runners.filter((r) => !r.protectedRunner && ATTENTION_STATES.includes(r.state)).length ?? 0;

  return (
    <>
      <header className="topbar">
        <div className="topbar-inner">
          <span className="brand">
            <span className="mark" data-degraded={attentionCount > 0 || Boolean(fatal)} />
            CI Runners
          </span>
          {inventory ? <span className="target-chip">{inventory.target}</span> : null}

          <nav className="nav" aria-label="Sections">
            <a href="/" onClick={(event) => {
              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              navigate('runners');
            }} aria-current={route === 'runners' ? 'page' : undefined}>
              Runners
            </a>
            <a href="/settings" onClick={(event) => {
              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              navigate('settings');
            }} aria-current={route === 'settings' ? 'page' : undefined}>
              Settings
            </a>
          </nav>

          <div className="whoami">
            <span>{me?.user.name || me?.user.username || '…'}</span>
            <button
              className="link"
              onClick={async () => {
                try {
                  const { endSessionUrl } = await api.logout();
                  window.location.href = endSessionUrl ?? '/';
                } catch (err) {
                  pushToast({ tone: 'critical', message: err instanceof Error ? err.message : String(err) });
                }
              }}
            >
              Sign out
            </button>
          </div>
        </div>
      </header>

      <main>
        {fatal ? (
          <div className="banner" data-tone="critical" role="alert">
            <span className="glyph" aria-hidden="true">
              ✕
            </span>
            <div className="body">
              <div>
                <strong>Cannot load runner state</strong>
              </div>
                <div className="hint">{fatal.message}{inventory ? ' Showing the last verified snapshot.' : ''}</div>
              {fatal.expired ? (
                <a href={`/auth/login?returnTo=${encodeURIComponent(location.pathname + location.search)}`}>Sign in</a>
              ) : null}
            </div>
            <div style={{ marginLeft: 'auto' }}>
              <button className="btn" onClick={() => void refresh(true)}>
                Retry
              </button>
            </div>
          </div>
        ) : null}

        {route === 'runners' ? (
          <RunnersView
            inventory={inventory}
            me={me}
            busy={busy}
            stale={fatal !== null}
            onAction={(name, action: Action) =>
              run(`${action}:${name}`, () => api[action](name), `${name} ${pastTense(action)}.`)
            }
            onDelete={(name) =>
              run(
                `delete:${name}`,
                () => api.remove(name),
                // Only a runner GitHub still listed is deregistered there.
                (result) =>
                  result.deregistered
                    ? `${name} removed from the VM and deregistered from GitHub.`
                    : `${name} removed from the VM.`,
              )
            }
            onCreate={(name, labels) =>
              run('create', () => api.create(name, labels), `${name} created. Waiting for GitHub to report it online.`)
            }
          />
        ) : (
          <SettingsView me={me} />
        )}
      </main>

      <div className="toasts" aria-live="polite">
        {busy ? <span role="status">Runner operation in progress…</span> : null}
        {toasts.map((t) => (
          <div className="toast" role={t.tone === 'critical' ? 'alert' : undefined} data-tone={t.tone} key={t.id}>
            <span aria-hidden="true">{t.tone === 'good' ? '✓' : '✕'}</span>
            <div>
              <div>{t.message}</div>
              {t.hint ? <div className="hint">{t.hint}</div> : null}
            </div>
            <button
              className="close"
              aria-label="Dismiss"
              onClick={() => setToasts((prev) => prev.filter((x) => x.id !== t.id))}
            >
              ×
            </button>
          </div>
        ))}
      </div>
    </>
  );
}

function pastTense(action: Action): string {
  return action === 'stop' ? 'stopped' : `${action}ed`;
}
