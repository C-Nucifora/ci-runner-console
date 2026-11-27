/** What one load of the Settings page produced. A part that could not be loaded is absent. */
export interface SettingsLoad<Groups, Entries, Checks> {
  groups?: Groups;
  entries?: Entries;
  checks?: Checks;
  /** Why each missing part could not be loaded, for the page's banner. */
  errors: string[];
}

/**
 * Loads the parts of the Settings page independently, so that one failing request
 * (an unreadable audit log, say) neither hides the configuration nor stops the
 * health checks from running.
 */
export async function loadSettings<Groups, Entries, Checks>(
  api: {
    settings(): Promise<{ groups: Groups }>;
    audit(limit: number): Promise<{ entries: Entries }>;
    health(): Promise<{ checks: Checks }>;
  },
  probe: boolean,
): Promise<SettingsLoad<Groups, Entries, Checks>> {
  const [settings, audit, health] = await Promise.allSettled([
    api.settings(),
    api.audit(300),
    probe ? api.health() : null,
  ]);
  const loaded: SettingsLoad<Groups, Entries, Checks> = { errors: [] };
  const failures: [part: string, message: string][] = [];
  const failed = (part: string, reason: unknown) => {
    failures.push([part, reason instanceof Error ? reason.message : String(reason)]);
  };

  if (settings.status === 'fulfilled') loaded.groups = settings.value.groups;
  else failed('Configuration', settings.reason);
  if (audit.status === 'fulfilled') loaded.entries = audit.value.entries;
  else failed('Audit log', audit.reason);
  if (health.status === 'rejected') failed('Health checks', health.reason);
  else if (health.value) loaded.checks = health.value.checks;

  // A shared cause, such as an expired session, is reported once.
  const messages = new Set(failures.map(([, message]) => message));
  loaded.errors =
    failures.length > 1 && messages.size === 1
      ? [...messages]
      : failures.map(([part, message]) => `${part}: ${message}`);
  return loaded;
}
