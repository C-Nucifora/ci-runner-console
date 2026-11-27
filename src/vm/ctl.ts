import { RunnerVm } from './ssh.js';

/**
 * The units the VM helper writes give a runner five minutes to stop
 * (TimeoutStopSec=5min) and systemctl waits for that, so a call that stops a runner
 * may take that long. It gets a minute more, or RUNNER_VM_COMMAND_TIMEOUT_MS if longer.
 */
const STOPPING_MS = 6 * 60_000;

export interface LocalInstance {
  dir: string;
  name: string;
  unit: string | null;
  registered: boolean;
  serviceInstalled: boolean;
  active: string | null;
  enabled: string | null;
  subState: string | null;
  activeSince: string | null;
  legacy: boolean;
  managed?: boolean;
  registrationId?: number | null;
}

export interface Headroom {
  managedProtocol?: number;
  cpus: number;
  load: { one: number; five: number; fifteen: number };
  memory: { totalBytes: number; availableBytes: number };
  disk: { totalBytes: number; freeBytes: number };
  instances: number;
  cap: number;
  remaining: number;
}

/**
 * The complete set of privileged operations this application can perform on the
 * runner VM. There is intentionally no general-purpose "run a command" method:
 * anything not expressible here is not something the control plane can do.
 */
export class RunnerVmControl {
  constructor(private readonly vm: RunnerVm) {}

  async list(): Promise<LocalInstance[]> {
    const res = await this.vm.json<{ instances: LocalInstance[] }>(['list']);
    return res.instances;
  }

  async headroom(): Promise<Headroom> {
    return this.vm.json<Headroom>(['headroom']);
  }

  async logs(name: string, lines = 200): Promise<string[]> {
    const res = await this.vm.json<{ lines: string[] }>(['logs', name, String(lines)]);
    return res.lines;
  }

  async start(name: string) {
    return this.vm.json<{ name: string; unit: string; active: string }>(['start', name]);
  }

  async stop(name: string) {
    return this.vm.json<{ name: string; unit: string; active: string }>(['stop', name], undefined, STOPPING_MS);
  }

  async restart(name: string) {
    return this.vm.json<{ name: string; unit: string; active: string }>(['restart', name], undefined, STOPPING_MS);
  }

  /** `registrationToken` is passed over stdin and is never logged or persisted. */
  async create(args: {
    name: string;
    labels: string[];
    url: string;
    runnerGroup?: string;
    registrationToken: string;
  }) {
    const argv = ['create', args.name, args.labels.join(','), args.url];
    if (args.runnerGroup) argv.push(args.runnerGroup);
    return this.vm.json<{ name: string; dir: string; unit: string; active: string; registrationId: number }>(
      argv,
      args.registrationToken,
    );
  }

  async remove(name: string) {
    return this.vm.json<{ name: string }>(['remove', name], undefined, STOPPING_MS);
  }
}
