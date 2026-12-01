import {
  normaliseRegistrationUrl,
  type GitHubRunner,
  type RunnerRegistry,
  type RunnerRegistryRouter,
} from './github/registry.js';
import type { Headroom, LocalInstance, RunnerVmControl } from './vm/ctl.js';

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
  | 'github-unknown'
  /** Registered with GitHub, service installed but not running. Deliberate stop. */
  | 'stopped'
  /** Registered with GitHub, present locally, but no systemd unit was ever installed. */
  | 'no-service'
  /** GitHub has a registration with nothing backing it on this VM. */
  | 'orphan-github'
  /** A registered instance on this VM that GitHub has no record of. */
  | 'orphan-local'
  /** An instance directory that was never registered with GitHub. */
  | 'unregistered';

export interface RunnerView {
  name: string;
  state: RunnerState;
  /** Plain-language explanation of the state, shown in the UI. */
  detail: string;
  github: GitHubRunner | null;
  local: LocalInstance | null;
  /** GitHub org or repository that owns this registration. */
  registrationUrl: string | null;
  protectedRunner: boolean;
  actions: {
    start: boolean;
    stop: boolean;
    restart: boolean;
    delete: boolean;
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
  'github-unknown',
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
      detail:
        'GitHub has a registration for this runner but no matching instance exists on the VM. ' +
        'Deleting it here will remove the stale registration.',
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
    return {
      state: 'orphan-local',
      detail:
        'This instance holds a registration on the VM but GitHub has no record of it. ' +
        'It was most likely removed from the GitHub side; delete it here to clean up.',
    };
  }

  if (github && local) {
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
  registries: RunnerRegistryRouter,
  control: RunnerVmControl,
  opts: { cap: number; protectedNames: string[] },
): Promise<Inventory> {
  const warnings: string[] = [];
  const primary = registries.primary;

  // Local metadata says which GitHub endpoint owns each runner, so it must be read
  // before GitHub is queried. Headroom is independent and can run alongside it.
  const [localResult, headroomResult] = await Promise.allSettled([
    control.list(),
    control.headroom(),
  ]);

  if (localResult.status === 'rejected') {
    throw new Error(
      `Cannot reach the runner VM: ${errText(localResult.reason)}. ` +
        'Inventory would be misleading without it, so nothing is shown.',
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

  const primaryUrl = normaliseRegistrationUrl(primary.registrationUrl());
  const targetForLocal = new Map<LocalInstance, string>();
  const targetUrls = new Set<string>([primaryUrl]);
  for (const local of locals) {
    if (!local.registered) continue;
    const targetUrl = normaliseTarget(local.registrationUrl ?? primaryUrl);
    targetForLocal.set(local, targetUrl);
    targetUrls.add(targetUrl);
  }

  // A denied organization endpoint must not hide status that is available from a
  // permitted repository endpoint. Query every discovered target independently.
  const targetResults = new Map<string, TargetResult>();
  await Promise.all(
    [...targetUrls].map(async (targetUrl) => {
      let registry: RunnerRegistry | null = null;
      try {
        registry = registries.forRegistrationUrl(targetUrl);
        targetResults.set(targetUrl, {
          registry,
          runners: await registry.listRunners(),
          error: null,
        });
      } catch (error) {
        targetResults.set(targetUrl, { registry, runners: [], error });
      }
    }),
  );

  // Only registered instances can correspond to a GitHub registration. An
  // unregistered directory that happens to share a name is a different thing and
  // must not be silently merged with one.
  const unregisteredLocals = locals.filter((l) => !l.registered);

  const views: RunnerView[] = [];
  for (const [targetUrl, result] of targetResults) {
    const targetLocals = locals.filter((local) => targetForLocal.get(local) === targetUrl);
    if (result.error) {
      if (targetLocals.length === 0) {
        warnings.push(
          `GitHub could not be queried for ${result.registry?.describe() ?? targetUrl} ` +
            `(${errText(result.error)}).`,
        );
      }
      for (const local of targetLocals) {
        views.push(makeUnavailableView(local, targetUrl, result, opts.protectedNames));
      }
      continue;
    }

    const localByName = new Map(targetLocals.map((local) => [local.name, local]));
    const seen = new Set<string>();
    for (const gh of result.runners) {
      const local = localByName.get(gh.name) ?? null;
      views.push(makeView(gh.name, gh, local, opts.protectedNames, targetUrl));
      seen.add(gh.name);
    }
    for (const local of targetLocals) {
      if (seen.has(local.name)) continue;
      views.push(makeView(local.name, null, local, opts.protectedNames, targetUrl));
    }
  }

  for (const local of unregisteredLocals) {
    views.push(makeView(local.name, null, local, opts.protectedNames, null));
  }

  views.sort((a, b) => {
    const attention = Number(needsAttention(b.state)) - Number(needsAttention(a.state));
    return attention !== 0 ? attention : a.name.localeCompare(b.name);
  });

  const used = locals.length;
  return {
    runners: views,
    headroom,
    cap: {
      limit: opts.cap,
      used,
      remaining: Math.max(0, opts.cap - used),
      canCreate: used < opts.cap,
    },
    target:
      targetResults.size === 1
        ? primary.describe()
        : `${targetResults.size} GitHub targets; new runners use ${primary.describe()}`,
    registrationUrl: primary.registrationUrl(),
    warnings,
    fetchedAt: new Date().toISOString(),
  };
}

function makeView(
  name: string,
  github: GitHubRunner | null,
  local: LocalInstance | null,
  protectedNames: string[],
  registrationUrl: string | null,
): RunnerView {
  const { state, detail } = classify(github, local);
  // The pre-existing instance is not this console's to manage. It predates the
  // console and may be someone else's production runner.
  const isProtected = protectedNames.includes(name) || Boolean(local?.legacy);
  const hasUnit = Boolean(local?.unit && local.serviceInstalled);
  const running = local?.active === 'active';

  return {
    name,
    state,
    detail,
    github,
    local,
    registrationUrl,
    protectedRunner: isProtected,
    actions: {
      start: !isProtected && hasUnit && !running,
      stop: !isProtected && hasUnit && running,
      restart: !isProtected && hasUnit,
      // An orphan on either side must still be deletable — that is how it gets cleaned up.
      delete: !isProtected && (Boolean(local) || Boolean(github)),
    },
  };
}

interface TargetResult {
  registry: RunnerRegistry | null;
  runners: GitHubRunner[];
  error: unknown | null;
}

function makeUnavailableView(
  local: LocalInstance,
  registrationUrl: string,
  result: TargetResult,
  protectedNames: string[],
): RunnerView {
  const view = makeView(local.name, null, local, protectedNames, registrationUrl);
  const target = result.registry?.describe() ?? registrationUrl;
  const failure = errText(result.error);

  if (!local.unit || !local.serviceInstalled) {
    return {
      ...view,
      state: 'no-service',
      detail: `No service is installed. GitHub access failed for ${target} (${failure}), so registration status is unknown.`,
    };
  }
  if (local.active === 'active') {
    return {
      ...view,
      state: 'github-unknown',
      detail: `Service is running. GitHub access failed for ${target} (${failure}), so connection and job status are unknown.`,
    };
  }
  return {
    ...view,
    state: 'stopped',
    detail: `Service is ${local.active ?? 'unknown'}. GitHub access failed for ${target} (${failure}), so registration status is unknown.`,
  };
}

function normaliseTarget(value: string): string {
  try {
    return normaliseRegistrationUrl(value);
  } catch {
    return value;
  }
}

function errText(reason: unknown): string {
  if (reason instanceof Error) return reason.message;
  return String(reason);
}
