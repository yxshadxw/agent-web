import { useEffect, useState } from 'react';

export type AppTheme =
  | 'dark'
  | 'oled'
  | 'carbon'
  | 'light'
  | 'midnight'
  | 'emerald'
  | 'crimson'
  | 'violet'
  | 'cyan'
  | 'gold';

export const THEME_OPTIONS: {
  id: AppTheme;
  label: string;
  desc: string;
  bg: string;
  accent: string;
}[] = [
  { id: 'dark', label: '시그니처 오렌지', desc: '기본 시그니처 주황 다크', bg: '#0b0b0c', accent: '#f2763a' },
  { id: 'oled', label: 'OLED 오렌지', desc: '리얼 블랙 · 시그니처 주황', bg: '#000000', accent: '#f2763a' },
  { id: 'carbon', label: '딥 카본', desc: '차콜 그레이 · 시그니처 주황', bg: '#131316', accent: '#ff8c42' },
  { id: 'light', label: '라이트 오렌지', desc: '밝은 페이퍼 · 시그니처 주황', bg: '#f4f3ef', accent: '#e06224' },
  { id: 'midnight', label: '미드나잇', desc: '딥 네이비 블루', bg: '#090d16', accent: '#4c95f0' },
  { id: 'emerald', label: '에메랄드', desc: '포레스트 민트', bg: '#07130f', accent: '#2dd487' },
  { id: 'crimson', label: '크림슨', desc: '딥 루비 레드', bg: '#13080b', accent: '#f45d72' },
  { id: 'violet', label: '바이올렛', desc: '아메시스트 퍼플', bg: '#0e0917', accent: '#a77bff' },
  { id: 'cyan', label: '사이버 시안', desc: '네온 아쿠아', bg: '#071116', accent: '#28d2e6' },
  { id: 'gold', label: '로열 골드', desc: '샴페인 앰버', bg: '#110e08', accent: '#eab346' },
];

export type AppSettings = {
  theme: AppTheme;
  expandThinking: boolean;
  notifications: boolean;
  contextRing: boolean;
  subscriptionLimit: boolean;
  subscriptionNumbers: boolean;
  retry100h: boolean;
  zeroWaste: boolean;
  showcase: boolean;
  followUp: string;
};

export const SETTINGS_KEY = 'agent-web:settings';
const CHANGE_EVENT = 'agent-web:settings-changed';

export const DEFAULT_SETTINGS: AppSettings = {
  theme: 'dark',
  expandThinking: true,
  notifications: true,
  contextRing: true,
  subscriptionLimit: true,
  subscriptionNumbers: false,
  retry100h: true,
  zeroWaste: true,
  showcase: true,
  followUp: '계속해',
};

export function applyTheme(theme: AppTheme) {
  if (typeof document === 'undefined') return;
  const valid = THEME_OPTIONS.some((item) => item.id === theme) ? theme : 'dark';
  document.documentElement.dataset.theme = valid;
  document.documentElement.style.colorScheme = valid === 'light' ? 'light' : 'dark';
}

let cached: AppSettings | null = null;

function readSettings(): AppSettings {
  if (cached) return cached;
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    cached = raw
      ? { ...DEFAULT_SETTINGS, ...(JSON.parse(raw) as Partial<AppSettings>) }
      : DEFAULT_SETTINGS;
  } catch {
    cached = DEFAULT_SETTINGS;
  }
  applyTheme(cached.theme);
  return cached;
}

export function getSettings(): AppSettings {
  return readSettings();
}

export function saveSettings(settings: AppSettings) {
  cached = settings;
  applyTheme(settings.theme);
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // storage can be unavailable in private modes; keep the in-memory value
  }
  window.dispatchEvent(new CustomEvent(CHANGE_EVENT));
}

export function useAppSettings(): AppSettings {
  const [settings, setSettings] = useState<AppSettings>(readSettings);

  useEffect(() => {
    const refresh = () => {
      cached = null;
      setSettings(readSettings());
    };
    window.addEventListener(CHANGE_EVENT, refresh);
    window.addEventListener('storage', refresh);
    return () => {
      window.removeEventListener(CHANGE_EVENT, refresh);
      window.removeEventListener('storage', refresh);
    };
  }, []);

  return settings;
}
