import type { GitHubRunner, RunnerRegistry } from './github/registry.js';
import type { Headroom, LocalInstance, RunnerVmControl } from './vm/ctl.js';
import { VmError } from './vm/ssh.js';

/**
 * A runner exists in two places that can disagree. Rather than trusting either
 * side, every name seen on either side gets a row, and the row's state names the
 * disagreement explicitly. Silent divergence is exactly the failure this console
 * is meant to surface.
 */
export type RunnerState =
  /** Registered, service running, GitHub agrees it is connected. */
  | 'online'
  /** Online and currently executing a job. */
  | 'busy'
  /** Service is running locally but GitHub does not see it connected. */
  | 'disconnected'
  /** Registered with GitHub, service installed but not running. Deliberate stop. */
  | 'stopped'
  /** Registered with GitHub, present locally, but no systemd unit was ever installed. */
  | 'no-service'
  /** GitHub has a registration with nothing backing it on this VM. */
  | 'orphan-github'
  /** A registered instance on this VM that GitHub has no record of. */
  | 'orphan-local'
  /** An instance directory that was never registered with GitHub. */
  | 'unregistered'
  | 'unknown'
  | 'failed';

export interface RunnerView {
  name: string;
  state: RunnerState;
  /** Plain-language explanation of the state, shown in the UI. */
  detail: string;
  github: GitHubRunner | null;
  local: LocalInstance | null;
  protectedRunner: boolean;
  actions: {
    start: boolean;
    stop: boolean;
    restart: boolean;
    delete: boolean;
    /** The VM helper reads the journal only for a managed runner with an installed unit. */
    logs: boolean;
  };
}

export interface Inventory {
  runners: RunnerView[];
  headroom: Headroom;
  cap: {
    limit: number;
    used: number;
    remaining: number;
    canCreate: boolean;
    verified: boolean;
  };
  target: string;
  registrationUrl: string;
  /** Non-fatal problems, e.g. GitHub unreachable while the VM answered fine. */
  warnings: string[];
  fetchedAt: string;
}

const NEEDS_ATTENTION: ReadonlySet<RunnerState> = new Set<RunnerState>([
  'orphan-github',
  'orphan-local',
  'unregistered',
  'no-service',
  'disconnected',
  'unknown',
  'failed',
]);

export function needsAttention(state: RunnerState): boolean {
  return NEEDS_ATTENTION.has(state);
}

function classify(
  github: GitHubRunner | null,
  local: LocalInstance | null,
): { state: RunnerState; detail: string } {
  if (github && !local) {
    return {
      state: 'orphan-github',
      detail: 'GitHub registration is outside the set of runners managed by this VM.',
    };
  }

  if (!github && local) {
    if (!local.registered) {
      return {
        state: 'unregistered',
        detail:
          'An instance directory exists on the VM but was never registered with GitHub. ' +
          'It cannot pick up jobs.',
      };
    }
    if (local.managed !== true) {
      // Only registrations this console recorded can be matched, so a pre-existing
      // runner's registration may well exist under another name.
      return {
        state: 'unknown',
        detail:
          'A runner set up before this console. It has no ownership record, so its GitHub ' +
          'registration cannot be matched; it is shown read-only.',
      };
    }
    return {
      state: 'orphan-local',
      detail:
        'This instance holds a registration on the VM but GitHub has no record of it. ' +
        (local.registrationId == null
          ? 'Its registration ID was never recorded, so it cannot be removed from here. Review it on the VM.'
          : 'It was most likely removed from the GitHub side; delete it here to clean up.'),
    };
  }

  if (github && local) {
    if (!local.registered) {
      return { state: 'unregistered', detail: 'The VM no longer has credentials for its recorded registration.' };
    }
    if (!local.unit || !local.serviceInstalled) {
      return {
        state: 'no-service',
        detail:
          'Registered with GitHub, but no systemd service is installed for it, so it will ' +
          'not start on boot.',
      };
    }
    // systemd is authoritative for whether the process is running. GitHub's view is
    // eventually consistent and lags a stop by some seconds, so a runner that was
    // deliberately stopped must not flash up as a fault in the meantime.
    if (local.active === 'failed') {
      return { state: 'failed', detail: 'The runner service failed. Check its logs.' };
    }
    if (local.active !== 'active') {
      return {
        state: 'stopped',
        detail:
          github.status === 'online'
            ? 'Service is stopped. GitHub has not registered the disconnect yet but will not be able to send it work.'
            : 'Service is stopped. GitHub shows it offline and will not send it work.',
      };
    }

    if (github.busy) {
      return { state: 'busy', detail: 'Currently executing a job.' };
    }
    if (github.status === 'online') {
      return { state: 'online', detail: 'Connected to GitHub and waiting for work.' };
    }
    return {
      state: 'disconnected',
      detail:
        'The service is running on the VM but GitHub does not see it connected. ' +
        'Check the runner logs for network or token errors.',
    };
  }

  // Unreachable: a name only enters the map from one side or the other.
  return { state: 'unregistered', detail: 'Unknown state.' };
}

export async function buildInventory(
  registry: RunnerRegistry,
  control: RunnerVmControl,
  opts: { cap: number; protectedNames: string[] },
): Promise<Inventory> {
  const warnings: string[] = [];

  // Query both sides concurrently, but do not let one side's outage hide the other.
  const [githubResult, localResult, headroomResult] = await Promise.allSettled([
    registry.listRunners(),
    control.list(),
    control.headroom(),
  ]);

  if (localResult.status === 'rejected') {
    throw new VmError(
      `Cannot reach the runner VM: ${errText(localResult.reason)}. ` +
        'Inventory would be misleading without it, so nothing is shown.',
      localResult.reason instanceof VmError ? localResult.reason.stderr : undefined,
    );
  }

  let githubRunners: GitHubRunner[] = [];
  if (githubResult.status === 'fulfilled') {
    githubRunners = githubResult.value;
  } else {
    warnings.push(
      `GitHub could not be queried (${errText(githubResult.reason)}). ` +
        'Rows below show local state only, so registrations may be missing.',
    );
  }

  const locals = localResult.value;
  const headroom: Headroom =
    headroomResult.status === 'fulfilled'
      ? headroomResult.value
      : {
          cpus: 0,
          load: { one: 0, five: 0, fifteen: 0 },
          memory: { totalBytes: 0, availableBytes: 0 },
          disk: { totalBytes: 0, freeBytes: 0 },
          instances: locals.length,
          cap: opts.cap,
          remaining: Math.max(0, opts.cap - locals.length),
        };
  if (headroomResult.status === 'rejected') {
    warnings.push(`VM resource headroom is unavailable (${errText(headroomResult.reason)}).`);
  }

  // Match only registrations recorded by the privileged VM helper.
  const byId = new Map(githubRunners.map((runner) => [runner.id, runner]));
  const matched = new Set<number>();
  const githubAvailable = githubResult.status === 'fulfilled';
  const views = locals.map((local) => {
    const github = local.registrationId == null ? null : byId.get(local.registrationId) ?? null;
    if (github) matched.add(github.id);
    const conflictingName = githubRunners.some((runner) =>
      runner.name.toLowerCase() === local.name.toLowerCase() && runner.id !== github?.id,
    );
    return makeView(local.name, github, local, opts.protectedNames,
      githubAvailable && !conflictingName && (!github || github.name === local.name));
  });
  for (const github of githubRunners) {
    if (!matched.has(github.id)) views.push(makeView(github.name, github, null, opts.protectedNames, true));
  }

  views.sort((a, b) => {
    const attention = Number(needsAttention(b.state)) - Number(needsAttention(a.state));
    return attention !== 0 ? attention : a.name.localeCompare(b.name);
  });

  const used = locals.length;
  const limit = Math.min(opts.cap, headroom.cap);
  const verified = githubAvailable && headroomResult.status === 'fulfilled' && headroom.managedProtocol === 1;
  if (headroomResult.status === 'fulfilled' && headroom.managedProtocol !== 1) {
    warnings.push('The VM helper needs upgrading before runner management is enabled.');
  }
  return {
    runners: views,
    headroom,
    cap: {
      limit,
      used,
      remaining: Math.max(0, limit - used),
      canCreate: verified && used < limit,
      verified,
    },
    target: registry.describe(),
    registrationUrl: registry.registrationUrl(),
    warnings,
    fetchedAt: new Date().toISOString(),
  };
}

function makeView(
  name: string,
  github: GitHubRunner | null,
  local: LocalInstance | null,
  protectedNames: string[],
  verified: boolean,
): RunnerView {
  const { state, detail } = !verified
    ? { state: 'unknown' as const, detail: 'GitHub state or runner ownership could not be verified.' }
    : classify(github, local);
  // The pre-existing instance is not this console's to manage. It predates the
  // console and may be someone else's production runner.
  const isProtected = protectedNames.some((entry) => entry.toLowerCase() === name.toLowerCase()) || local?.managed !== true;
  const hasUnit = Boolean(local?.unit && local.serviceInstalled);
  const running = local?.active === 'active';

  const canChange = verified && !isProtected && !github?.busy;

  return {
    name,
    state,
    detail,
    github,
    local,
    protectedRunner: isProtected,
    actions: {
      start: canChange && hasUnit && !running && !!github && !!local?.registered,
      stop: canChange && hasUnit && running,
      restart: canChange && hasUnit && !!github && !!local?.registered,
      // Unmanaged and ambiguous GitHub registrations stay read-only, and so does a
      // registered instance whose registration ID was never recorded.
      delete: canChange && !!local && (local.registrationId != null || !local.registered),
      logs: !isProtected && hasUnit,
    },
  };
}

function errText(reason: unknown): string {
  if (reason instanceof Error) return reason.message;
  return String(reason);
}
