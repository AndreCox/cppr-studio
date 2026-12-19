import { useCallback, useState } from 'react';
import { DEFAULT_RT1000_OPTIONS, type Rt1000Options } from '../core/export/gcodeRt1000';

/**
 * RT1000 machine settings (G53 offsets, L-codes, kerf…) belong to the machine,
 * not to a design, so they persist in the browser across projects, like the
 * rt1000-post converter's saved presets.
 */
const KEY = 'cppr.rt1000';

function load(): Rt1000Options {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { ...DEFAULT_RT1000_OPTIONS };
    const parsed = JSON.parse(raw) as Partial<Rt1000Options>;
    const out = { ...DEFAULT_RT1000_OPTIONS };
    for (const k of Object.keys(out) as (keyof Rt1000Options)[]) {
      const v = parsed[k];
      if (v !== undefined && typeof v === typeof out[k]) (out as Record<string, unknown>)[k] = v;
    }
    return out;
  } catch {
    return { ...DEFAULT_RT1000_OPTIONS };
  }
}

export function useLaserGcodeSettings() {
  const [settings, setSettings] = useState<Rt1000Options>(load);
  const update = useCallback((patch: Partial<Rt1000Options>) => {
    setSettings((prev) => {
      const next = { ...prev, ...patch };
      try {
        localStorage.setItem(KEY, JSON.stringify(next));
      } catch {
        /* storage unavailable: keep the in-memory value */
      }
      return next;
    });
  }, []);
  const reset = useCallback(() => {
    try {
      localStorage.removeItem(KEY);
    } catch {
      /* ignore */
    }
    setSettings({ ...DEFAULT_RT1000_OPTIONS });
  }, []);
  return { settings, update, reset };
}
