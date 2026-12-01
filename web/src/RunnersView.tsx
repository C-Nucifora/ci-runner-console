import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api';
import { ATTENTION_STATES, Banner, HeadroomStrip, StateBadge } from './components';
import { ACTION_LABEL, planBatch, type BatchAction, type BatchProgress, type BatchResult } from './batch';
import type { Inventory, Me, RunnerView } from './types';

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const AUTOMATIC_LABELS = new Set(['self-hosted', 'Linux', 'X64', 'Windows', 'macOS', 'ARM64']);
export type Action = 'start' | 'stop' | 'restart';
type Filter = 'all' | 'online' | 'busy' | 'stopped' | 'attention';

interface Props {
  inventory: Inventory | null;
  me: Me | null;
  busy: string | null;
  batch: BatchProgress | null;
  onAction: (name: string, action: Action) => void;
  onCreate: (name: string, labels: string[]) => Promise<void>;
  onBatch: (names: string[], action: BatchAction) => Promise<BatchResult[]>;
  onCancelBatch: () => void;
  onDismissBatch: () => void;
  onRefresh: () => Promise<void>;
}

export function RunnersView({ inventory, me, busy, batch, onAction, onCreate, onBatch, onCancelBatch, onDismissBatch, onRefresh }: Props) {
  const [adding, setAdding] = useState(false);
  const [logs, setLogs] = useState<{ name: string; lines: string[] } | null>(null);
  const [logError, setLogError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [confirm, setConfirm] = useState<{ action: BatchAction; names: string[] } | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const selectAll = useRef<HTMLInputElement>(null);
  const runners = inventory?.runners ?? [];
  const visible = useMemo(() => (inventory?.runners ?? []).filter(r => {
    const text = [r.name, ...(r.github?.labels ?? []), r.local?.unit ?? ''].join(' ').toLowerCase();
    return text.includes(query.toLowerCase()) && (filter === 'all' || (filter === 'attention' ? ATTENTION_STATES.includes(r.state) : r.state === filter));
  }).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })), [inventory, query, filter]);
  const selectable = visible.filter(r => !r.protectedRunner && Object.values(r.actions).some(Boolean));
  const chosen = selectable.filter(r => selected.has(r.name));
  // Actions are scoped to visible rows, even if polling removes or protects a row.
  const effectiveSelection = new Set(chosen.map(r => r.name));
  useEffect(() => {
    if (selectAll.current) selectAll.current.indeterminate = chosen.length > 0 && chosen.length < selectable.length;
  }, [chosen.length, selectable.length]);

  async function showLogs(name: string) {
    setLogError(null);
    try { setLogs({ name, lines: (await api.logs(name)).lines }); }
    catch (err) { setLogError(err instanceof Error ? err.message : String(err)); }
  }
  function changeFilter(next: Filter) { setFilter(next); setSelected(new Set()); }
  function requestAction(name: string, action: BatchAction) {
    if (action === 'start') onAction(name, action);
    else setConfirm({ action, names: [name] });
  }
  if (!inventory) return <div className="empty" role="status">Loading runners…</div>;

  const filters: [Filter, string, number][] = [
    ['all', 'All runners', runners.length],
    ['online', 'Online', runners.filter(r => r.state === 'online').length],
    ['busy', 'Running jobs', runners.filter(r => r.state === 'busy').length],
    ['stopped', 'Stopped', runners.filter(r => r.state === 'stopped').length],
    ['attention', 'Needs attention', runners.filter(r => !r.protectedRunner && ATTENTION_STATES.includes(r.state)).length],
  ];
  const pending = confirm ? planBatch(runners, new Set(confirm.names), confirm.action) : null;
  return <>
    <div className="page-heading">
      <div><h1>Runners</h1><p>{inventory.target}</p></div>
      <div className="heading-actions">
        <span className="inventory-time">Updated {new Date(inventory.fetchedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
        <button className="btn" disabled={refreshing || busy !== null} onClick={async () => { setRefreshing(true); try { await onRefresh(); } finally { setRefreshing(false); } }}>{refreshing ? 'Refreshing…' : 'Refresh'}</button>
        <button className="btn primary" disabled={!inventory.cap.canCreate || busy !== null} title={!inventory.cap.canCreate ? `All ${inventory.cap.limit} runner slots are in use` : undefined} onClick={() => setAdding(true)}>Add runner</button>
      </div>
    </div>
    {inventory.warnings.map(w => <Banner key={w} tone="warning">{w}</Banner>)}
    {logError ? <Banner tone="critical" hint={logError}>Could not read the service log</Banner> : null}
    <HeadroomStrip headroom={inventory.headroom} />
    <div className="runner-workspace">
      <div className="filter-tabs" aria-label="Filter runners by status">
        {filters.map(([value, label, count]) => <button key={value} aria-pressed={filter === value} disabled={busy !== null} onClick={() => changeFilter(value)}>{label}<span>{count}</span></button>)}
      </div>
      <div className="table-tools">
        <input type="search" aria-label="Search runners" placeholder="Search name or label…" value={query} disabled={busy !== null} onChange={e => { setQuery(e.target.value); setSelected(new Set()); }} />
        <span className="table-count">{visible.length} of {runners.length} runners</span>
        {query || filter !== 'all' ? <button className="link" disabled={busy !== null} onClick={() => { setQuery(''); changeFilter('all'); }}>Clear filters</button> : null}
      </div>
      {chosen.length > 0 ? <div className="batch-toolbar" aria-label="Batch actions">
        <strong>{chosen.length} selected</strong>
        <div className="batch-buttons">{(['start', 'stop', 'restart', 'delete'] as const).map(action => {
          const { eligible } = planBatch(runners, effectiveSelection, action);
          return <button key={action} className={`btn${action === 'delete' ? ' danger' : ''}`} disabled={busy !== null || eligible.length === 0} onClick={() => setConfirm({ action, names: [...effectiveSelection] })}>{ACTION_LABEL[action]} <span>{eligible.length}</span></button>;
        })}</div>
        <button className="link" disabled={busy !== null} onClick={() => setSelected(new Set())}>Clear selection</button>
      </div> : <div className="selection-hint">Select runners to start, stop, restart or delete them together.</div>}
      {batch ? <div className="batch-results">
        <div className="results-heading">
          <strong role="status">{batch.running ? `${ACTION_LABEL[batch.action]}: ${batch.results.length} of ${batch.total} processed` : `${ACTION_LABEL[batch.action]} finished: ${batch.results.filter(r => r.status === 'success').length} succeeded, ${batch.results.filter(r => r.status === 'failure').length} failed, ${batch.results.filter(r => r.status === 'skipped').length} skipped`}</strong>
          {batch.running ? <button className="btn" disabled={cancelling} onClick={() => { setCancelling(true); onCancelBatch(); }}>{cancelling ? 'Stopping after this runner…' : 'Cancel remaining'}</button> : <button className="link" onClick={onDismissBatch}>Dismiss results</button>}
        </div>
        {batch.running ? <><progress max={batch.total} value={batch.results.length} aria-label="Batch progress" /><p>{batch.current ? `Waiting for ${batch.current}…` : 'Preparing next runner…'} Keep this page open until the batch finishes.</p></> : null}
        <details open={batch.results.some(r => r.status !== 'success')}><summary>Results by runner</summary><ul>{batch.results.map(r => <li key={r.name} data-result={r.status}><code>{r.name}</code><span>{r.status === 'success' ? 'Completed' : r.message}</span></li>)}</ul></details>
      </div> : null}
      <div className="table-scroll" tabIndex={0} role="region" aria-label="Runner inventory">
        <table className="runner-table">
          <caption className="sr-only">Runner status, boot behavior and actions</caption>
          <thead><tr>
            <th className="check-cell"><input ref={selectAll} type="checkbox" aria-label="Select all visible runners" checked={selectable.length > 0 && chosen.length === selectable.length} disabled={busy !== null || !selectable.length} onChange={e => setSelected(new Set(e.target.checked ? selectable.map(r => r.name) : []))} /></th>
            <th scope="col">Runner</th><th scope="col">Status</th><th scope="col">Labels</th><th scope="col">Start on boot</th><th scope="col" className="row-actions-heading">Actions</th>
          </tr></thead>
          <tbody>{visible.map(r => <tr key={r.name} data-selected={effectiveSelection.has(r.name)}>
            <td className="check-cell"><input type="checkbox" aria-label={`Select ${r.name}`} disabled={busy !== null || r.protectedRunner || !Object.values(r.actions).some(Boolean)} checked={effectiveSelection.has(r.name)} onChange={e => setSelected(previous => { const next = new Set(previous); if (e.target.checked) next.add(r.name); else next.delete(r.name); return next; })} /></td>
            <th scope="row"><span className="runner-name">{r.name}</span>{r.protectedRunner ? <span className="protected-note">Protected</span> : null}<span className="runner-description">{r.detail}</span></th>
            <td><StateBadge state={r.state} /></td>
            <td><div className="runner-labels">{(r.github?.labels ?? []).filter(l => !AUTOMATIC_LABELS.has(l)).map(l => <span className="chip" key={l}>{l}</span>)}<span className="automatic-labels">{(r.github?.labels ?? []).filter(l => AUTOMATIC_LABELS.has(l)).join(' · ') || (r.github ? 'No labels' : r.local?.registered ? 'Labels unavailable' : 'No GitHub registration')}</span></div></td>
            <td><span className="boot-state">{r.local?.serviceInstalled ? r.local.enabled === 'enabled' ? 'Enabled' : r.local.enabled === 'disabled' ? 'Disabled' : r.local.enabled ?? 'Unknown' : 'No service'}</span></td>
            <td><div className="row-actions">
              {r.local?.unit ? <button className="btn" disabled={busy !== null} onClick={() => void showLogs(r.name)} aria-label={`Logs for ${r.name}`}>Logs</button> : null}
              {!r.protectedRunner && r.actions.start ? <button className="btn" disabled={busy !== null || chosen.length > 0} onClick={() => requestAction(r.name, 'start')} aria-label={`Start ${r.name}`}>Start</button> : null}
              {!r.protectedRunner && !r.actions.start && r.actions.stop ? <button className="btn" disabled={busy !== null || chosen.length > 0} onClick={() => requestAction(r.name, 'stop')} aria-label={`Stop ${r.name}`}>Stop</button> : null}
              {!r.protectedRunner ? <details className="row-menu"><summary aria-label={`More actions for ${r.name}`}>•••</summary><div>
                {r.actions.restart ? <button className="btn" disabled={busy !== null || chosen.length > 0} onClick={() => requestAction(r.name, 'restart')}>Restart</button> : null}
                {r.actions.delete ? <button className="btn danger" disabled={busy !== null || chosen.length > 0} onClick={() => requestAction(r.name, 'delete')}>Delete</button> : null}
              </div></details> : null}
            </div></td>
          </tr>)}</tbody>
        </table>
        {!visible.length ? <div className="empty"><strong>{runners.length ? 'No runners match these filters' : 'No runners yet'}</strong>{runners.length ? 'Try a different name, label or status.' : 'Add a runner to start accepting jobs.'}</div> : null}
      </div>
      <div className="table-footnote"><span>{inventory.cap.used} / {inventory.cap.limit} slots used</span><span>Start enables boot startup. Stop disables it. Status refreshes every 15 seconds.</span></div>
    </div>
    {confirm && pending ? <ConfirmBatch action={confirm.action} eligible={pending.eligible} skipped={pending.skipped} onClose={() => setConfirm(null)} onConfirm={() => {
      const action = confirm.action; const names = pending.eligible.map(r => r.name);
      setConfirm(null); setCancelling(false);
      void onBatch(names, action).then(results => setSelected(new Set(results.filter(r => r.status !== 'success').map(r => r.name))));
    }} /> : null}
    {adding ? <AddRunnerDialog inventory={inventory} defaultLabels={me?.defaultLabels ?? []} onClose={() => setAdding(false)} onCreate={onCreate} /> : null}
    {logs ? <LogDialog name={logs.name} lines={logs.lines} onClose={() => setLogs(null)} /> : null}
  </>;
}

function ConfirmBatch({ action, eligible, skipped, onClose, onConfirm }: { action: BatchAction; eligible: RunnerView[]; skipped: RunnerView[]; onClose: () => void; onConfirm: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [confirmation, setConfirmation] = useState('');
  useEffect(() => { ref.current?.showModal(); }, []);
  const busyCount = eligible.filter(r => r.state === 'busy' || r.github?.busy).length;
  const phrase = `delete ${eligible.length}`;
  return <dialog ref={ref} onCancel={onClose} onClose={onClose} aria-labelledby="batch-title" aria-describedby="batch-description">
    <form onSubmit={e => { e.preventDefault(); if (eligible.length && (action !== 'delete' || confirmation === phrase)) onConfirm(); }}>
      <div className="dialog-head"><h3 id="batch-title">{ACTION_LABEL[action]} {eligible.length} runner{eligible.length === 1 ? '' : 's'}?</h3><p id="batch-description">{action === 'start' ? 'Start the selected services and enable them at boot.' : action === 'stop' ? 'Stop the selected services and disable them at boot.' : action === 'restart' ? 'Restart the selected services. Boot settings stay as they are.' : 'Remove these instances from the VM and deregister them from GitHub. This cannot be undone.'}</p></div>
      <div className="dialog-body">
        {action !== 'start' ? <Banner tone="warning">{busyCount ? `${busyCount} selected runner${busyCount === 1 ? ' is' : 's are'} running a job. ` : ''}Jobs running when this action starts may be interrupted.</Banner> : null}
        <ul className="confirm-names">{eligible.map(r => <li key={r.name}>{r.name}</li>)}</ul>
        {skipped.length ? <p className="hint">Skipping {skipped.length} unavailable for this action: {skipped.map(r => r.name).join(', ')}.</p> : null}
        <p className="hint">Runners are processed one at a time. Each result is recorded separately. Keep this page open until the batch finishes.</p>
        {action === 'delete' ? <div className="field"><label htmlFor="delete-confirm">Type <code>{phrase}</code> to confirm</label><input id="delete-confirm" autoComplete="off" value={confirmation} onChange={e => setConfirmation(e.target.value)} /></div> : null}
      </div>
      <div className="dialog-actions"><button type="button" className="btn" autoFocus onClick={onClose}>Cancel</button><button className={`btn ${action === 'delete' ? 'danger' : 'primary'}`} disabled={!eligible.length || (action === 'delete' && confirmation !== phrase)}>{ACTION_LABEL[action]} {eligible.length} runner{eligible.length === 1 ? '' : 's'}</button></div>
    </form>
  </dialog>;
}

/* ----------------------------------------------------------- add dialog */

function AddRunnerDialog({
  inventory,
  defaultLabels,
  onClose,
  onCreate,
}: {
  inventory: Inventory;
  defaultLabels: string[];
  onClose: () => void;
  onCreate: (name: string, labels: string[]) => Promise<void>;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState('');
  const [labels, setLabels] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    ref.current?.showModal();
  }, []);

  const duplicate = inventory.runners.some((r) => r.name === name);
  const badName = name.length > 0 && !NAME_RE.test(name);
  const problem = badName
    ? 'Use letters, digits, dot, dash or underscore, starting with a letter or digit.'
    : duplicate
      ? `A runner named ${name} already exists — names must be unique, and reusing one would take over its registration.`
      : null;

  const close = () => {
    ref.current?.close();
    onClose();
  };

  return (
    <dialog ref={ref} onCancel={close} onClose={onClose} aria-label="Add a runner">
      <form
        method="dialog"
        onSubmit={async (e) => {
          e.preventDefault();
          if (problem || !name || submitting) return;
          setSubmitting(true);
          try {
            await onCreate(
              name,
              labels.split(',').map((s) => s.trim()).filter(Boolean),
            );
            close();
          } finally {
            setSubmitting(false);
          }
        }}
      >
        <div className="dialog-head">
          <h3>Add a runner</h3>
          <p>
            Registers a new instance on the CI VM and waits for GitHub to report it online.{' '}
            {inventory.cap.remaining} slot{inventory.cap.remaining === 1 ? '' : 's'} remaining.
          </p>
        </div>

        <div className="dialog-body">
          <div className="field">
            <label htmlFor="rname">Name</label>
            <input
              id="rname"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="ci-runner-2"
              autoComplete="off"
              autoFocus
              disabled={submitting}
              aria-invalid={Boolean(problem)}
            />
            <span className="hint" data-error={Boolean(problem)}>
              {problem ?? 'Must be unique across the target.'}
            </span>
          </div>

          <div className="field">
            <label htmlFor="rlabels">Extra labels</label>
            <input
              id="rlabels"
              value={labels}
              onChange={(e) => setLabels(e.target.value)}
              placeholder="gpu, large  (optional)"
              autoComplete="off"
              disabled={submitting}
            />
            <span className="hint">
              {defaultLabels.length > 0
                ? `self-hosted, Linux and X64 are added by GitHub. Always applied here: ${defaultLabels.join(', ')}.`
                : 'self-hosted, Linux and X64 are added by GitHub automatically.'}
            </span>
          </div>
        </div>

        <div className="dialog-actions">
          <button type="button" className="btn" onClick={close} disabled={submitting}>
            Cancel
          </button>
          <button className="btn primary" type="submit" disabled={submitting || !name || Boolean(problem)}>
            {submitting ? 'Creating…' : 'Add runner'}
          </button>
        </div>
      </form>
    </dialog>
  );
}

function LogDialog({ name, lines, onClose }: { name: string; lines: string[]; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  const close = () => {
    ref.current?.close();
    onClose();
  };
  return (
    <dialog ref={ref} onCancel={close} onClose={onClose} aria-label={`Logs for ${name}`}>
      <div className="dialog-head">
        <h3>{name}</h3>
        <p>Last {lines.length} lines from the runner's systemd service.</p>
      </div>
      <div className="dialog-body">
        <pre className="logs">{lines.length ? lines.join('\n') : 'No log lines returned.'}</pre>
      </div>
      <div className="dialog-actions">
        <button className="btn" onClick={close}>
          Close
        </button>
      </div>
    </dialog>
  );
}
