import { create } from 'zustand';
import { invoke } from '@tauri-apps/api/core';
import { useCodexAccountStore } from './useCodexAccountStore';
import { listCodexModelProviders } from '../services/codexModelProviderService';
import { isOpenAIOfficialUsageAccount, isOpenAIOfficialUsageUrl, OPENAI_OFFICIAL_USAGE_BASE_URL } from '../utils/openaiOfficialUsage';
import type { CodexProviderWireApi } from '../types/codex';

export type ApiKeyHealthStatus =
  | 'available'
  | 'quota_exhausted'
  | 'invalid_key'
  | 'rate_limited'
  | 'error'
  | 'unknown';

export interface ApiKeyHealthRecord {
  status: ApiKeyHealthStatus;
  httpStatus?: number | null;
  model?: string | null;
  latencyMs?: number;
  message?: string | null;
  checkedAt: number;
}

export interface ApiKeyMonitorTarget {
  baseUrl?: string | null;
  apiKey: string;
  wireApi?: CodexProviderWireApi | string | null;
  authScheme?: 'x-api-key' | 'bearer' | null;
  modelCatalog?: string[];
}

interface PersistedMonitorState {
  enabled: boolean;
  intervalMinutes: number;
  records: Record<string, ApiKeyHealthRecord>;
  lastRunAt: number | null;
}

interface ApiKeyMonitorStoreState {
  enabled: boolean;
  intervalMinutes: number;
  records: Record<string, ApiKeyHealthRecord>;
  checkingIds: Record<string, boolean>;
  running: boolean;
  progress: { completed: number; total: number };
  lastRunAt: number | null;
  setEnabled: (enabled: boolean) => void;
  setIntervalMinutes: (minutes: number) => void;
  checkSingleKey: (target: ApiKeyMonitorTarget) => Promise<ApiKeyHealthRecord | null>;
  checkAllKeys: () => Promise<void>;
  cancelRun: () => void;
}

const STORAGE_KEY = 'cockpit.api_key_monitor.v1';
const CONCURRENCY = 3;
export const API_KEY_MONITOR_INTERVAL_OPTIONS = [5, 15, 30, 60, 120] as const;

let activeRunToken = 0;

export function isOpenAIOfficialMonitorTarget(baseUrl?: string | null): boolean {
  const trimmed = (baseUrl ?? '').trim();
  return Boolean(trimmed) && isOpenAIOfficialUsageUrl(trimmed);
}

export function normalizeMonitorBaseUrl(raw?: string | null): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || isOpenAIOfficialUsageUrl(trimmed)) {
    return OPENAI_OFFICIAL_USAGE_BASE_URL;
  }
  return trimmed.replace(/\/+$/, '').toLowerCase();
}

/** Non-reversible 64-bit FNV-1a hex fingerprint so raw API keys are never stored in localStorage. */
export function makeApiKeyMonitorId(baseUrl: string | null | undefined, apiKey: string | null | undefined): string {
  const key = (apiKey ?? '').trim();
  if (!key) return '';
  const input = `${normalizeMonitorBaseUrl(baseUrl)}|${key}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `ak_${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

function loadPersistedState(): PersistedMonitorState {
  const fallback: PersistedMonitorState = {
    enabled: true,
    intervalMinutes: 30,
    records: {},
    lastRunAt: null,
  };
  if (typeof localStorage === 'undefined') return fallback;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<PersistedMonitorState>;
    return {
      enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : true,
      intervalMinutes:
        typeof parsed.intervalMinutes === 'number' && parsed.intervalMinutes >= 1
          ? parsed.intervalMinutes
          : 30,
      records: parsed.records && typeof parsed.records === 'object' ? parsed.records : {},
      lastRunAt: typeof parsed.lastRunAt === 'number' ? parsed.lastRunAt : null,
    };
  } catch {
    return fallback;
  }
}

function persistState(state: PersistedMonitorState): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // ignore storage quota errors
  }
}

interface ProbeResponse {
  status: string;
  httpStatus?: number | null;
  model?: string | null;
  latencyMs: number;
  message?: string | null;
  checkedAt: number;
}

function normalizeStatus(value: string): ApiKeyHealthStatus {
  if (
    value === 'available' ||
    value === 'quota_exhausted' ||
    value === 'invalid_key' ||
    value === 'rate_limited' ||
    value === 'error'
  ) {
    return value;
  }
  return 'error';
}

async function probeTarget(target: ApiKeyMonitorTarget): Promise<ApiKeyHealthRecord> {
  const baseUrl = normalizeMonitorBaseUrl(target.baseUrl);
  try {
    const res = await invoke<ProbeResponse>('codex_probe_api_key_availability', {
      baseUrl,
      apiKey: target.apiKey.trim(),
      wireApi: target.wireApi ?? null,
      authScheme: target.authScheme ?? null,
      modelCatalog: target.modelCatalog ?? null,
    });
    return {
      status: normalizeStatus(res.status),
      httpStatus: res.httpStatus ?? null,
      model: res.model ?? null,
      latencyMs: res.latencyMs,
      message: res.message ?? null,
      checkedAt: res.checkedAt || Date.now(),
    };
  } catch (err) {
    return {
      status: 'error',
      httpStatus: null,
      model: null,
      latencyMs: 0,
      message: err instanceof Error ? err.message : String(err),
      checkedAt: Date.now(),
    };
  }
}

async function collectAllTargets(): Promise<Array<{ id: string; target: ApiKeyMonitorTarget }>> {
  const map = new Map<string, ApiKeyMonitorTarget>();

  // 1. From Codex accounts store (OpenAI Official API keys only; skip third-party relays)
  const accounts = useCodexAccountStore.getState().accounts;
  for (const acc of accounts) {
    if ((acc.auth_mode ?? '').toLowerCase() !== 'apikey') continue;
    const key = (acc.openai_api_key ?? '').trim();
    if (!key) continue;
    const isOfficial = isOpenAIOfficialUsageAccount(acc);
    if (!isOfficial) continue;
    const baseUrl = OPENAI_OFFICIAL_USAGE_BASE_URL;
    const id = makeApiKeyMonitorId(baseUrl, key);
    if (!id || map.has(id)) continue;
    map.set(id, {
      baseUrl,
      apiKey: key,
      wireApi: acc.api_wire_api ?? 'responses',
      authScheme: acc.api_auth_scheme ?? 'x-api-key',
      modelCatalog: acc.api_model_catalog ?? undefined,
    });
  }

  // 2. From saved Codex model providers (OpenAI Official provider only)
  try {
    const providers = await listCodexModelProviders();
    for (const provider of providers) {
      if (provider.deletedAt) continue;
      if (!isOpenAIOfficialUsageUrl(provider.baseUrl)) continue;
      for (const item of provider.apiKeys ?? []) {
        const key = (item.apiKey ?? '').trim();
        if (!key) continue;
        const id = makeApiKeyMonitorId(OPENAI_OFFICIAL_USAGE_BASE_URL, key);
        if (!id || map.has(id)) continue;
        map.set(id, {
          baseUrl: OPENAI_OFFICIAL_USAGE_BASE_URL,
          apiKey: key,
          wireApi: provider.wireApi ?? 'responses',
          authScheme: provider.authScheme ?? 'x-api-key',
          modelCatalog: item.modelCatalog ?? provider.modelCatalog ?? undefined,
        });
      }
    }
  } catch {
    // ignore if providers cannot be loaded yet
  }

  return Array.from(map.entries()).map(([id, target]) => ({ id, target }));
}

const initial = loadPersistedState();

export const useApiKeyMonitorStore = create<ApiKeyMonitorStoreState>((set, get) => ({
  enabled: initial.enabled,
  intervalMinutes: initial.intervalMinutes,
  records: initial.records,
  checkingIds: {},
  running: false,
  progress: { completed: 0, total: 0 },
  lastRunAt: initial.lastRunAt,

  setEnabled: (enabled) => {
    set({ enabled });
    const s = get();
    persistState({
      enabled: s.enabled,
      intervalMinutes: s.intervalMinutes,
      records: s.records,
      lastRunAt: s.lastRunAt,
    });
  },

  setIntervalMinutes: (intervalMinutes) => {
    const clamped = Math.max(1, Math.round(intervalMinutes));
    set({ intervalMinutes: clamped });
    const s = get();
    persistState({
      enabled: s.enabled,
      intervalMinutes: s.intervalMinutes,
      records: s.records,
      lastRunAt: s.lastRunAt,
    });
  },

  cancelRun: () => {
    activeRunToken++;
    set({ running: false, checkingIds: {} });
  },

  checkSingleKey: async (target) => {
    if (!isOpenAIOfficialMonitorTarget(target.baseUrl)) return null;
    const id = makeApiKeyMonitorId(OPENAI_OFFICIAL_USAGE_BASE_URL, target.apiKey);
    if (!id) return null;
    set((state) => ({
      checkingIds: { ...state.checkingIds, [id]: true },
    }));
    try {
      const record = await probeTarget(target);
      set((state) => {
        const nextChecking = { ...state.checkingIds };
        delete nextChecking[id];
        const nextRecords = { ...state.records, [id]: record };
        persistState({
          enabled: state.enabled,
          intervalMinutes: state.intervalMinutes,
          records: nextRecords,
          lastRunAt: state.lastRunAt,
        });
        return {
          checkingIds: nextChecking,
          records: nextRecords,
        };
      });
      return record;
    } catch {
      set((state) => {
        const nextChecking = { ...state.checkingIds };
        delete nextChecking[id];
        return { checkingIds: nextChecking };
      });
      return null;
    }
  },

  checkAllKeys: async () => {
    if (get().running) return;
    const runToken = ++activeRunToken;
    const targets = await collectAllTargets();
    if (runToken !== activeRunToken) return;
    if (targets.length === 0) {
      set({ running: false, progress: { completed: 0, total: 0 } });
      return;
    }

    set({
      running: true,
      progress: { completed: 0, total: targets.length },
    });

    let cursor = 0;
    let completed = 0;

    const worker = async () => {
      while (runToken === activeRunToken) {
        const index = cursor++;
        if (index >= targets.length) break;
        const { id, target } = targets[index];

        set((state) => ({
          checkingIds: { ...state.checkingIds, [id]: true },
        }));

        const record = await probeTarget(target);
        if (runToken !== activeRunToken) break;

        completed++;
        set((state) => {
          const nextChecking = { ...state.checkingIds };
          delete nextChecking[id];
          const nextRecords = { ...state.records, [id]: record };
          return {
            checkingIds: nextChecking,
            records: nextRecords,
            progress: { completed, total: targets.length },
          };
        });
      }
    };

    const workerCount = Math.min(CONCURRENCY, targets.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    if (runToken === activeRunToken) {
      const finishedAt = Date.now();
      set((state) => {
        persistState({
          enabled: state.enabled,
          intervalMinutes: state.intervalMinutes,
          records: state.records,
          lastRunAt: finishedAt,
        });
        return {
          running: false,
          checkingIds: {},
          lastRunAt: finishedAt,
        };
      });
    }
  },
}));
