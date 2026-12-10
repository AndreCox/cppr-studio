import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

export type Theme = 'light' | 'dark';
const KEY = 'cppr.theme';

function stored(): Theme | null {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' ? v : null;
  } catch {
    return null;
  }
}

function systemTheme(): Theme {
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function syncMetaThemeColor(theme: Theme) {
  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) {
    meta = document.createElement('meta');
    meta.name = 'theme-color';
    document.head.appendChild(meta);
  }
  meta.content = theme === 'dark' ? '#0b101b' : '#eef1f5';
}

export function useTheme() {
  const userPicked = useRef(stored() !== null);
  const [theme, setThemeState] = useState<Theme>(() => stored() ?? systemTheme());

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
    syncMetaThemeColor(theme);
  }, [theme]);

  useEffect(() => {
    if (userPicked.current) return;
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
    if (!mq) return;
    const onChange = (e: MediaQueryListEvent) => {
      if (!userPicked.current) setThemeState(e.matches ? 'dark' : 'light');
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const setTheme = useCallback((next: Theme) => {
    userPicked.current = true;
    try {
      localStorage.setItem(KEY, next);
    } catch {
      /* storage unavailable */
    }
    setThemeState(next);
  }, []);

  const toggle = useCallback(() => {
    userPicked.current = true;
    setThemeState((prev) => {
      const next: Theme = prev === 'dark' ? 'light' : 'dark';
      try {
        localStorage.setItem(KEY, next);
      } catch {
        /* storage unavailable */
      }
      return next;
    });
  }, []);

  return { theme, setTheme, toggle };
}
