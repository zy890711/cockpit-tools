import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  CircleDollarSign,
  Clock,
  HelpCircle,
  Loader2,
  Play,
  Square,
  XCircle,
} from 'lucide-react';
import {
  API_KEY_MONITOR_INTERVAL_OPTIONS,
  isOpenAIOfficialMonitorTarget,
  makeApiKeyMonitorId,
  useApiKeyMonitorStore,
  type ApiKeyHealthRecord,
  type ApiKeyHealthStatus,
  type ApiKeyMonitorTarget,
} from '../../stores/useApiKeyMonitorStore';
import { useCodexAccountStore } from '../../stores/useCodexAccountStore';
import { isOpenAIOfficialUsageAccount, OPENAI_OFFICIAL_USAGE_BASE_URL } from '../../utils/openaiOfficialUsage';
import './CodexApiKeyMonitor.css';

function formatCheckedTime(ts?: number | null): string {
  if (!ts || !Number.isFinite(ts)) return '尚未检测';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  return new Date(ts).toLocaleString();
}

function formatIntervalLabel(minutes: number): string {
  if (minutes >= 60 && minutes % 60 === 0) {
    return `${minutes / 60}小时`;
  }
  return `${minutes}分钟`;
}

function getStatusMeta(status: ApiKeyHealthStatus): { label: string; shortLabel: string } {
  switch (status) {
    case 'available':
      return { label: '可用（有额度）', shortLabel: '可用' };
    case 'quota_exhausted':
      return { label: '无额度 / 余额不足', shortLabel: '无额度' };
    case 'invalid_key':
      return { label: 'Key 无效或已停用', shortLabel: '无效' };
    case 'rate_limited':
      return { label: '触发限流（Key 有效）', shortLabel: '限流' };
    case 'error':
      return { label: '检测异常', shortLabel: '异常' };
    default:
      return { label: '尚未检测', shortLabel: '未测' };
  }
}

function buildTooltip(record: ApiKeyHealthRecord | undefined, checking: boolean): string {
  if (checking) return '正在检测 API Key 可用性...';
  if (!record) return 'API 可用状态：尚未检测（点击立即检测）';
  const meta = getStatusMeta(record.status);
  const parts = [`API 状态：${meta.label}`];
  if (record.model) parts.push(`模型：${record.model}`);
  if (typeof record.latencyMs === 'number' && record.latencyMs > 0) {
    parts.push(`耗时：${record.latencyMs}ms`);
  }
  if (record.httpStatus) parts.push(`HTTP ${record.httpStatus}`);
  if (record.message) parts.push(`详情：${record.message}`);
  parts.push(`检测时间：${formatCheckedTime(record.checkedAt)}（点击重测）`);
  return parts.join('\n');
}

export function ApiKeyMonitorHost() {
  const enabled = useApiKeyMonitorStore((s) => s.enabled);
  const intervalMinutes = useApiKeyMonitorStore((s) => s.intervalMinutes);
  const lastRunAt = useApiKeyMonitorStore((s) => s.lastRunAt);
  const checkAllKeys = useApiKeyMonitorStore((s) => s.checkAllKeys);
  const accountsCount = useCodexAccountStore((s) => s.accounts.length);
  const startupCheckedRef = useRef(false);

  // Run an initial check shortly after accounts load if enabled and stale.
  useEffect(() => {
    if (!enabled || accountsCount === 0 || startupCheckedRef.current) return;
    const intervalMs = Math.max(1, intervalMinutes) * 60_000;
    const isStale = !lastRunAt || Date.now() - lastRunAt >= intervalMs;
    if (!isStale) {
      startupCheckedRef.current = true;
      return;
    }
    const timer = window.setTimeout(() => {
      startupCheckedRef.current = true;
      void checkAllKeys();
    }, 4500);
    return () => window.clearTimeout(timer);
  }, [accountsCount, checkAllKeys, enabled, intervalMinutes, lastRunAt]);

  // Recurring polling timer.
  useEffect(() => {
    if (!enabled) return;
    const intervalMs = Math.max(1, intervalMinutes) * 60_000;
    const timer = window.setInterval(() => {
      void checkAllKeys();
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [checkAllKeys, enabled, intervalMinutes]);

  return null;
}

interface CodexApiKeyHealthIconProps {
  baseUrl?: string | null;
  apiKey?: string | null;
  wireApi?: string | null;
  authScheme?: 'x-api-key' | 'bearer' | null;
  modelCatalog?: string[];
  showLabel?: boolean;
  compact?: boolean;
  asSpan?: boolean;
}

export function CodexApiKeyHealthIcon({
  baseUrl,
  apiKey,
  wireApi,
  authScheme,
  modelCatalog,
  showLabel = false,
  compact = false,
  asSpan = false,
}: CodexApiKeyHealthIconProps) {
  const isOfficial = isOpenAIOfficialMonitorTarget(baseUrl);
  const monitorId = useMemo(
    () => (isOfficial ? makeApiKeyMonitorId(OPENAI_OFFICIAL_USAGE_BASE_URL, apiKey) : ''),
    [apiKey, isOfficial],
  );
  const record = useApiKeyMonitorStore((s) => (monitorId ? s.records[monitorId] : undefined));
  const checking = useApiKeyMonitorStore((s) => (monitorId ? Boolean(s.checkingIds[monitorId]) : false));
  const checkSingleKey = useApiKeyMonitorStore((s) => s.checkSingleKey);

  if (!isOfficial || !monitorId || !apiKey?.trim()) return null;

  const status: ApiKeyHealthStatus = record?.status ?? 'unknown';
  const meta = getStatusMeta(status);
  const tooltip = buildTooltip(record, checking);
  const iconSize = compact ? 12 : 13;

  const renderIcon = () => {
    if (checking) return <Loader2 size={iconSize} className="api-key-health-spin" />;
    switch (status) {
      case 'available':
        return <CheckCircle2 size={iconSize} />;
      case 'quota_exhausted':
        return <CircleDollarSign size={iconSize} />;
      case 'invalid_key':
        return <XCircle size={iconSize} />;
      case 'rate_limited':
        return <Clock size={iconSize} />;
      case 'error':
        return <AlertTriangle size={iconSize} />;
      default:
        return <HelpCircle size={iconSize} />;
    }
  };

  const handleClick = (event: React.MouseEvent) => {
    event.stopPropagation();
    if (checking) return;
    const target: ApiKeyMonitorTarget = {
      baseUrl,
      apiKey,
      wireApi,
      authScheme,
      modelCatalog,
    };
    void checkSingleKey(target);
  };

  const className = `api-key-health-icon-btn ${compact ? 'compact' : ''} status-${checking ? 'checking' : status}`;
  const content = (
    <>
      {renderIcon()}
      {showLabel && <span>{checking ? '检测中' : meta.shortLabel}</span>}
    </>
  );

  if (asSpan) {
    return (
      <span className={className} title={tooltip} aria-label={tooltip}>
        {content}
      </span>
    );
  }

  return (
    <button
      type="button"
      className={className}
      title={tooltip}
      aria-label={tooltip}
      onClick={handleClick}
    >
      {content}
    </button>
  );
}

export function CodexApiKeyMonitorButton() {
  const [open, setOpen] = useState(false);
  const wrapperRef = useRef<HTMLDivElement>(null);

  const enabled = useApiKeyMonitorStore((s) => s.enabled);
  const intervalMinutes = useApiKeyMonitorStore((s) => s.intervalMinutes);
  const records = useApiKeyMonitorStore((s) => s.records);
  const running = useApiKeyMonitorStore((s) => s.running);
  const progress = useApiKeyMonitorStore((s) => s.progress);
  const lastRunAt = useApiKeyMonitorStore((s) => s.lastRunAt);
  const setEnabled = useApiKeyMonitorStore((s) => s.setEnabled);
  const setIntervalMinutes = useApiKeyMonitorStore((s) => s.setIntervalMinutes);
  const checkAllKeys = useApiKeyMonitorStore((s) => s.checkAllKeys);
  const cancelRun = useApiKeyMonitorStore((s) => s.cancelRun);
  const accounts = useCodexAccountStore((s) => s.accounts);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (event: MouseEvent) => {
      if (wrapperRef.current && !wrapperRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [open]);

  const stats = useMemo(() => {
    const seen = new Set<string>();
    let available = 0;
    let quotaExhausted = 0;
    let invalidOrError = 0;
    let total = 0;

    for (const acc of accounts) {
      if ((acc.auth_mode ?? '').toLowerCase() !== 'apikey') continue;
      const key = (acc.openai_api_key ?? '').trim();
      if (!key) continue;
      const isOfficial = isOpenAIOfficialUsageAccount(acc);
      if (!isOfficial) continue;
      const id = makeApiKeyMonitorId(OPENAI_OFFICIAL_USAGE_BASE_URL, key);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      total++;
      const status = records[id]?.status;
      if (status === 'available' || status === 'rate_limited') available++;
      else if (status === 'quota_exhausted') quotaExhausted++;
      else if (status === 'invalid_key' || status === 'error') invalidOrError++;
    }
    return { total, available, quotaExhausted, invalidOrError };
  }, [accounts, records]);

  const hasIssues = stats.quotaExhausted > 0 || stats.invalidOrError > 0;
  const badgeText = running
    ? `${progress.completed}/${progress.total}`
    : stats.total > 0 && (stats.available > 0 || hasIssues)
      ? `${stats.available}/${stats.total}`
      : null;

  return (
    <div className="api-key-monitor-wrapper" ref={wrapperRef}>
      <button
        type="button"
        className={`btn btn-secondary api-key-monitor-trigger ${badgeText ? '' : 'icon-only'}`}
        onClick={() => setOpen((prev) => !prev)}
        title={`OpenAI 官方 Key 可用监控（${enabled ? `每 ${formatIntervalLabel(intervalMinutes)} 轮询` : '已暂停'}）`}
      >
        <Activity size={14} className={running ? 'api-key-health-spin' : undefined} />
        {badgeText && (
          <span
            className={`api-key-monitor-trigger-badge ${
              running ? 'is-running' : hasIssues ? 'has-issue' : ''
            }`}
          >
            {badgeText}
          </span>
        )}
      </button>

      {open && (
        <div className="api-key-monitor-popover" onClick={(e) => e.stopPropagation()}>
          <div className="api-key-monitor-popover-header">
            <span className="api-key-monitor-popover-title">
              <Activity size={14} />
              OpenAI 官方 Key 监控
            </span>
            <label className="switch" title="开启或关闭定时轮询">
              <input
                type="checkbox"
                checked={enabled}
                onChange={(e) => setEnabled(e.target.checked)}
              />
              <span className="slider" />
            </label>
          </div>

          <div className="api-key-monitor-summary-grid">
            <div className="api-key-monitor-stat tone-ok">
              <strong>{stats.available}</strong>
              <span>可用</span>
            </div>
            <div className="api-key-monitor-stat tone-quota">
              <strong>{stats.quotaExhausted}</strong>
              <span>无额度</span>
            </div>
            <div className="api-key-monitor-stat tone-bad">
              <strong>{stats.invalidOrError}</strong>
              <span>无效/异常</span>
            </div>
          </div>

          <div className="api-key-monitor-row">
            <span>轮询周期</span>
            <div className="api-key-monitor-intervals">
              {API_KEY_MONITOR_INTERVAL_OPTIONS.map((mins) => (
                <button
                  key={mins}
                  type="button"
                  className={`api-key-monitor-interval-btn ${intervalMinutes === mins ? 'active' : ''}`}
                  onClick={() => setIntervalMinutes(mins)}
                >
                  {formatIntervalLabel(mins)}
                </button>
              ))}
            </div>
          </div>

          <div className="api-key-monitor-footer">
            <span className="api-key-monitor-meta">
              {running
                ? `检测中 ${progress.completed}/${progress.total}...`
                : `上次检测：${formatCheckedTime(lastRunAt)}`}
            </span>
            {running ? (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => cancelRun()}
              >
                <Square size={12} /> 停止
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => void checkAllKeys()}
              >
                <Play size={12} /> 立即检测
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
