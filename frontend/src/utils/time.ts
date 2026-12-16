import { useEffect, useState } from 'preact/hooks';

export type TimeFormat = '12h' | '24h';

const STORAGE_KEY = 'agylity-time-format';
const EVENT_NAME = 'agylity:timeformat-changed';

const getTimeFormat = (): TimeFormat => {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored === '24h' || stored === '12h') return stored;
  } catch {}
  return '12h';
};

export const setTimeFormat = (format: TimeFormat): void => {
  try {
    localStorage.setItem(STORAGE_KEY, format);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(EVENT_NAME, { detail: format }));
    }
  } catch {}
};

export const formatTime = (
  date: Date | string | number | null | undefined,
  options?: { includeSeconds?: boolean; timeFormat?: TimeFormat }
): string => {
  if (!date) return '';
  const d = date instanceof Date ? date : new Date(date);
  if (isNaN(d.getTime())) return '';
  const fmt = options?.timeFormat ?? getTimeFormat();
  const hour12 = fmt === '12h';
  return d.toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: options?.includeSeconds ? '2-digit' : undefined,
    hour12,
  });
};

export const formatDateTime = (
  date: Date | string | number | null | undefined,
  options?: { timeFormat?: TimeFormat }
): string => {
  if (!date) return '';
  const d = date instanceof Date ? date : new Date(date);
  if (isNaN(d.getTime())) return '';
  const fmt = options?.timeFormat ?? getTimeFormat();
  const hour12 = fmt === '12h';
  return d.toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12,
  });
};

export const useTimeFormat = (): [TimeFormat, (fmt: TimeFormat) => void] => {
  const [fmt, setFmt] = useState<TimeFormat>(getTimeFormat);

  useEffect(() => {
    const handleFormatChange = (e: Event) => {
      const custom = e as CustomEvent<TimeFormat>;
      if (custom.detail) {
        setFmt(custom.detail);
      } else {
        setFmt(getTimeFormat());
      }
    };
    window.addEventListener(EVENT_NAME, handleFormatChange);
    return () => window.removeEventListener(EVENT_NAME, handleFormatChange);
  }, []);

  const update = (newFmt: TimeFormat) => {
    setTimeFormat(newFmt);
    setFmt(newFmt);
  };

  return [fmt, update];
};

export const formatRelativeTime = (
  date: Date | string | number | null | undefined,
  nowMs: number = Date.now()
): string => {
  if (!date) return '';
  const time = date instanceof Date ? date.getTime() : new Date(date).getTime();
  if (!Number.isFinite(time)) return '';
  const seconds = Math.max(0, Math.round((nowMs - time) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
};

export const formatDuration = (ms: number): string => {
  if (ms < 1000) return `${ms}ms`;
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
};

export const formatWindow = (hours: number | null): string => {
  if (hours === null || !Number.isFinite(hours)) return 'N/A';
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}m`;
  if (hours < 24) return `${Math.round(hours)}h`;
  return `${Math.floor(hours / 24)}d ${Math.round(hours % 24)}h`;
};
