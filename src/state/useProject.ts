import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { BaseHoleConfig, CustomNotchSchedule, PlanarTransmission, Project, TipFeatureConfig } from '../core/types';
import { cloneMaterials } from '../core/materials';
import { PRINTED_DEMO, defaultBaseHole, defaultPlanarTransmission, defaultSettings, defaultTransmission } from '../core/defaults';

const KEY = 'cppr-studio.project.v1';
const HISTORY_LIMIT = 60;

/** Orthogonal-oval corner radius: older files omit it; anything non-finite or negative means auto (0). */
function normalizeCornerRadius(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 0;
}

/** Mounting hole: older files omit it (off); keep valid saved values, default the rest. */
function normalizeBaseHole(raw: unknown): BaseHoleConfig {
  const d = defaultBaseHole();
  if (!raw || typeof raw !== 'object') return d;
  const r = raw as Record<string, unknown>;
  const pos = (v: unknown, fb: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fb);
  return {
    enabled: r.enabled === true,
    tubes: r.tubes === 'outer' || r.tubes === 'inner' || r.tubes === 'both' ? r.tubes : d.tubes,
    holeDiameter: pos(r.holeDiameter, d.holeDiameter),
    holeDistance: pos(r.holeDistance, d.holeDistance),
    // files saved before the inner setback existed used one setback for both tubes
    innerHoleDistance: pos(r.innerHoleDistance, pos(r.holeDistance, d.innerHoleDistance)),
    angleDeg: typeof r.angleDeg === 'number' && Number.isFinite(r.angleDeg) ? r.angleDeg : d.angleDeg,
  };
}

function normalizePlanar(raw: unknown): PlanarTransmission {
  const d = defaultPlanarTransmission();
  const p = (raw && typeof raw === 'object' ? raw : {}) as Partial<PlanarTransmission>;
  const num = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback);
  const planes = Array.isArray(p.planesDeg)
    ? p.planesDeg.filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
    : [];
  return {
    pitch: num(p.pitch, d.pitch),
    windowLength: num(p.windowLength, d.windowLength),
    postWidth: num(p.postWidth, d.postWidth),
    planesDeg: planes.length ? planes : d.planesDeg,
  };
}

export function normalizeProject(p: unknown): Project | null {
  if (!p || typeof p !== 'object') return null;
  const raw = p as Partial<Project>;
  if (raw.version !== 1 || !Array.isArray(raw.segments) || raw.segments.length === 0) return null;
  return {
    ...PRINTED_DEMO(),
    ...raw,
    version: 1,
    // A saved project keeps its own (possibly edited) materials; built-in presets added since it
    // was saved are appended so they can be picked.
    materials: (() => {
      const saved = Array.isArray(raw.materials) ? raw.materials : [];
      if (!saved.length) return cloneMaterials();
      return [...saved, ...cloneMaterials().filter((m) => !saved.some((r: { id?: unknown }) => r?.id === m.id))];
    })(),
    settings: { ...defaultSettings(), ...(raw.settings ?? {}) },
    segments: raw.segments.map((s) => {
      const tf = (s.tipFeature ?? {}) as Partial<TipFeatureConfig>;
      const cn = s.customNotches as Partial<CustomNotchSchedule> | undefined;
      const customNotches: CustomNotchSchedule | undefined =
        cn &&
        Array.isArray(cn.gOuter) &&
        Array.isArray(cn.gInner) &&
        cn.gOuter.length > 0 &&
        cn.gInner.length > 0 &&
        cn.gOuter.every((v) => typeof v === 'number' && Number.isFinite(v)) &&
        cn.gInner.every((v) => typeof v === 'number' && Number.isFinite(v)) &&
        typeof cn.qDesign === 'number' &&
        Number.isFinite(cn.qDesign)
          ? {
              gOuter: cn.gOuter.map(Number),
              gInner: cn.gInner.map(Number),
              qDesign: Number(cn.qDesign),
              ...(typeof cn.notchLength === 'number' && Number.isFinite(cn.notchLength)
                ? { notchLength: Number(cn.notchLength) }
                : {}),
              ...(typeof cn.uncutLength === 'number' && Number.isFinite(cn.uncutLength)
                ? { uncutLength: Number(cn.uncutLength) }
                : {}),
              ...(Array.isArray(cn.notchLengths) &&
              cn.notchLengths.length === Math.min(cn.gOuter.length, cn.gInner.length) &&
              cn.notchLengths.every((v) => typeof v === 'number' && Number.isFinite(v) && v > 0)
                ? { notchLengths: cn.notchLengths.map(Number) }
                : {}),
              ...(typeof cn.phiOuter === 'number' && Number.isFinite(cn.phiOuter)
                ? { phiOuter: Number(cn.phiOuter) }
                : {}),
            }
          : undefined;
      return {
        ...s,
        innerExtension: s.innerExtension ?? 0,
        outerExtension: s.outerExtension ?? 0,
        extensionFrom: s.extensionFrom === 'base' ? 'base' : 'tube',
        notchCornerRadius: normalizeCornerRadius(s.notchCornerRadius),
        baseHole: normalizeBaseHole(s.baseHole),
        tipFeature: {
          enabled: false, extension: 6, holeDiameter: 2, holeDistance: 2,
          angleDeg: 90, ...tf,
        },
        transmission: {
          ...defaultTransmission(),
          ...(s.transmission ?? {}),
          innerPattern: s.transmission?.innerPattern ?? 'same',
          maxCurvatureAuto: s.transmission?.maxCurvatureAuto !== false,
          coupler: { ...defaultTransmission().coupler, ...(s.transmission?.coupler ?? {}) },
          planar: normalizePlanar(s.transmission?.planar),
          cornerRadius: normalizeCornerRadius(s.transmission?.cornerRadius),
        },
        customNotches,
      };
    }),
  } as Project;
}

function load(): Project {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const parsed = normalizeProject(JSON.parse(raw));
      if (parsed) return parsed;
    }
  } catch {
    /* ignore corrupt storage */
  }
  return PRINTED_DEMO();
}

export function useProject() {
  const [history, setHistory] = useState<{ past: Project[]; present: Project; future: Project[] }>(() => ({
    past: [],
    present: load(),
    future: [],
  }));
  const saveTimer = useRef<number | null>(null);

  useEffect(() => {
    if (saveTimer.current) window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => {
      try {
        localStorage.setItem(KEY, JSON.stringify(history.present));
      } catch {
        /* quota — ignore */
      }
    }, 400);
    return () => {
      if (saveTimer.current) window.clearTimeout(saveTimer.current);
    };
  }, [history.present]);

  const setProject = useCallback((updater: (p: Project) => Project, recordHistory = true) => {
    setHistory((h) => {
      const next = updater(h.present);
      if (next === h.present) return h;
      next.updatedAt = new Date().toISOString();
      if (!recordHistory) return { ...h, present: next };
      return {
        past: [...h.past.slice(-HISTORY_LIMIT + 1), h.present],
        present: next,
        future: [],
      };
    });
  }, []);

  const replaceProject = useCallback((p: Project) => {
    setHistory({ past: [], present: p, future: [] });
  }, []);

  const recordCheckpoint = useCallback((snapshot: Project) => {
    setHistory((h) => {
      if (snapshot === h.present) return h;
      return {
        past: [...h.past.slice(-HISTORY_LIMIT + 1), snapshot],
        present: h.present,
        future: [],
      };
    });
  }, []);

  const undo = useCallback(() => {
    setHistory((h) => {
      if (h.past.length === 0) return h;
      const prev = h.past[h.past.length - 1];
      return { past: h.past.slice(0, -1), present: prev, future: [h.present, ...h.future].slice(0, HISTORY_LIMIT) };
    });
  }, []);

  const redo = useCallback(() => {
    setHistory((h) => {
      if (h.future.length === 0) return h;
      const next = h.future[0];
      return { past: [...h.past, h.present], present: next, future: h.future.slice(1) };
    });
  }, []);

  const canUndo = history.past.length > 0;
  const canRedo = history.future.length > 0;

  // keyboard shortcuts
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable);
      if (typing) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !e.shiftKey) {
        e.preventDefault();
        undo();
      } else if ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === 'y' || (e.key.toLowerCase() === 'z' && e.shiftKey))) {
        e.preventDefault();
        redo();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [undo, redo]);

  return useMemo(
    () => ({
      project: history.present,
      setProject,
      replaceProject,
      recordCheckpoint,
      undo,
      redo,
      canUndo,
      canRedo,
    }),
    [history.present, setProject, replaceProject, recordCheckpoint, undo, redo, canUndo, canRedo],
  );
}
