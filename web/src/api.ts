import type { AuditEntry, HealthCheck, Inventory, Me, SettingsGroup } from './types';

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly hint?: string,
  ) {
    super(message);
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      accept: 'application/json',
      ...(init?.body ? { 'content-type': 'application/json' } : {}),
      ...init?.headers,
    },
  });

  if (res.status === 401) throw new ApiError('Your session expired. Sign in again.', 401);

  const text = await res.text();
  let body: Record<string, unknown> = {};
  if (text) {
    try {
      const value: unknown = JSON.parse(text);
      if (typeof value === 'object' && value !== null) body = value as Record<string, unknown>;
      else if (res.ok) throw new Error();
    } catch {
      if (res.ok) throw new ApiError('The server returned an invalid response.', res.status);
    }
  }

  if (!res.ok) {
    throw new ApiError(
      typeof body.error === 'string' ? body.error : `Request failed (${res.status})`,
      res.status,
      typeof body.hint === 'string' ? body.hint : undefined,
    );
  }
  return body as T;
}

export const api = {
  me: () => request<Me>('/api/me'),
  inventory: (signal?: AbortSignal) => request<Inventory>('/api/inventory', { signal }),
  audit: (limit = 100) => request<{ entries: AuditEntry[] }>(`/api/audit?limit=${limit}`),
  health: () => request<{ checks: HealthCheck[] }>('/api/health'),
  settings: () => request<{ groups: SettingsGroup[] }>('/api/settings'),
  logs: (name: string) => request<{ lines: string[] }>(`/api/runners/${encodeURIComponent(name)}/logs`),

  start: (name: string) => request(`/api/runners/${encodeURIComponent(name)}/start`, { method: 'POST' }),
  stop: (name: string) => request(`/api/runners/${encodeURIComponent(name)}/stop`, { method: 'POST' }),
  restart: (name: string) => request(`/api/runners/${encodeURIComponent(name)}/restart`, { method: 'POST' }),

  create: (name: string, labels: string[]) =>
    request<{ githubStatus: 'pending' }>('/api/runners', {
      method: 'POST',
      body: JSON.stringify({ name, labels }),
    }),

  remove: (name: string) =>
    request<{ ok: boolean; deregistered?: boolean }>(`/api/runners/${encodeURIComponent(name)}`, { method: 'DELETE' }),

  logout: () => request<{ endSessionUrl: string | null }>('/auth/logout', { method: 'POST' }),
};
