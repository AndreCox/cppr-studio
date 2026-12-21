import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Project, SegmentConfig } from './core/types';
import { cloneSegment, makeSegment, newProject, defaultShape } from './core/defaults';
import { designProject } from './core/design/robot';
import { autoPathCurvatures, withAutoPathCurvatures } from './core/fab/pathCurvature';
import { buildReportHtml } from './core/export/report';
import type { TipForce } from './core/cosserat/stiffness';
import { useProject, normalizeProject } from './state/useProject';
import { useTheme } from './state/useTheme';
import { useCosseratPreview, useTipStiffness, type CosseratPhysicsMode } from './state/useCosserat';
import { TopBar, type WorkspaceId } from './components/TopBar';
import { LeftPanel } from './components/LeftPanel';
import { Inspector } from './components/Inspector';
import { ShapeView } from './components/ShapeView';
import { Robot3D } from './components/Robot3D';
import { CrossSectionView } from './components/CrossSectionView';
import { TubeViewer } from './components/TubeViewer';
import { PatternView } from './components/PatternView';
import { CompareView } from './components/CompareView';
import { FabricateView } from './components/FabricateView';
import { BottomPanel } from './components/BottomPanel';
import { HelpModal } from './components/HelpModal';
import { ExamplesModal } from './components/ExamplesModal';
import { MaterialsModal } from './components/MaterialsModal';
import { ActuationBar } from './components/ActuationBar';
import { StatusBar } from './components/StatusBar';
import { Icon, IconButton, useDebounced } from './components/ui';

type View = 'shape' | 'robot' | 'section' | 'stiffness' | 'compare' | 'tube' | 'pattern' | 'fabricate';

function workspaceOf(v: View): WorkspaceId {
  if (v === 'stiffness' || v === 'compare') return 'analyze';
  if (v === 'tube' || v === 'pattern' || v === 'fabricate') return 'manufacture';
  return 'design';
}

const WORKSPACE_TABS: Record<WorkspaceId, { id: View; label: string; icon: string }[]> = {
  design: [
    { id: 'shape', label: '2D Shape', icon: 'spline' },
    { id: 'robot', label: '3D Assembly', icon: 'cube' },
    { id: 'section', label: 'Cross-Section', icon: 'crosshair' },
  ],
  analyze: [
    { id: 'stiffness', label: 'Tip Stiffness', icon: 'gauge' },
    { id: 'compare', label: 'Model Validation', icon: 'chart' },
  ],
  manufacture: [
    { id: 'tube', label: 'Tube 3D', icon: 'layers' },
    { id: 'pattern', label: 'Laser Pattern', icon: 'ruler' },
    { id: 'fabricate', label: 'Export', icon: 'package' },
  ],
};

function download(name: string, text: string, type = 'text/plain;charset=utf-8') {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
}

export default function App() {
  const { project, setProject, replaceProject, recordCheckpoint, undo, redo, canUndo, canRedo } = useProject();
  const { theme, toggle: toggleTheme } = useTheme();
  const [selectedId, setSelectedId] = useState(() => project.segments[0]?.id ?? '');
  const [view, setView] = useState<View>('shape');
  const [lastViewByWs, setLastViewByWs] = useState<Record<WorkspaceId, View>>({
    design: 'shape',
    analyze: 'stiffness',
    manufacture: 'tube',
  });
  const [fraction, setFraction] = useState(1);
  const [selectedNotch, setSelectedNotch] = useState<number>(0);
  const [bottomTab, setBottomTab] = useState<'notches' | 'charts' | 'diagnostics'>('notches');
  const [bottomOpen, setBottomOpen] = useState(true);
  const [bottomHeight, setBottomHeight] = useState(215);
  const [leftCollapsed, setLeftCollapsed] = useState(false);
  const [rightCollapsed, setRightCollapsed] = useState(false);

  const [helpOpen, setHelpOpen] = useState(false);
  const [examplesOpen, setExamplesOpen] = useState(false);
  const [materialsOpen, setMaterialsOpen] = useState(false);
  const [toast, setToast] = useState<{ text: string; tone?: 'ok' | 'err' } | null>(null);

  // 3D Bending physics controls (used in 3D Assembly)
  const [bendingMode, setBendingMode] = useState<CosseratPhysicsMode>('analytic');
  const [gravityEnabled, setGravityEnabled] = useState(false);

  // Tip Stiffness load input (used in Analyze -> Tip Stiffness)
  const [tipForce, setTipForce] = useState<TipForce>({ magnitude: 0.25, azimuthDeg: 0, elevationDeg: 0 });
  const [tipPlan2d, setTipPlan2d] = useState(true);
  const [tipGravity, setTipGravity] = useState(false);

  const showToast = useCallback((text: string, tone?: 'ok' | 'err') => {
    setToast({ text, tone });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 3200);
    return () => window.clearTimeout(t);
  }, [toast]);

  const debouncedProject = useDebounced(project, 85);
  const { result, designing } = useMemo(() => {
    const out = designProject(debouncedProject);
    return { result: out, designing: debouncedProject !== project };
  }, [debouncedProject, project]);

  // Automatic Max Path κ follows the upstream design: write it into the project (outside the undo
  // history) so the fabrication views, exports and saved files all use the same value.
  useEffect(() => {
    const values = autoPathCurvatures(debouncedProject, result);
    if (values.size) setProject((p) => withAutoPathCurvatures(p, values), false);
  }, [debouncedProject, result, setProject]);

  const selectedIndex = Math.max(0, project.segments.findIndex((s) => s.id === selectedId));
  const selected = project.segments[selectedIndex] ?? project.segments[0];
  const selectedRes = result.segments.find((r) => r.segmentId === selected?.id);

  useEffect(() => {
    if (!project.segments.some((s) => s.id === selectedId) && project.segments[0]) {
      setSelectedId(project.segments[0].id);
    }
  }, [project.segments, selectedId]);

  useEffect(() => {
    setSelectedNotch(0);
  }, [selected?.id]);

  // Keep workspace -> last subview synced
  const workspace = workspaceOf(view);
  const switchView = useCallback((nextView: View) => {
    setView(nextView);
    const ws = workspaceOf(nextView);
    setLastViewByWs((prev) => ({ ...prev, [ws]: nextView }));
  }, []);

  const switchWorkspace = useCallback((ws: WorkspaceId) => {
    setView(lastViewByWs[ws] ?? WORKSPACE_TABS[ws][0].id);
  }, [lastViewByWs]);

  // Cosserat 3D preview & Tip Stiffness hooks
  const {
    cosserat,
    error: cosseratError,
    pending: cosseratPending,
  } = useCosseratPreview(debouncedProject, result, {
    enabled: view === 'robot' && bendingMode !== 'analytic',
    fraction,
    planar: bendingMode === 'cosserat2d',
    gravity: gravityEnabled,
  });

  const {
    stiffness,
    error: stiffnessError,
    pending: stiffnessPending,
  } = useTipStiffness(debouncedProject, result, {
    enabled: view === 'stiffness',
    fraction,
    force: tipForce,
    plan2d: tipPlan2d,
    gravityEnabled: tipGravity,
  });

  // Keyboard shortcuts (? guarded against typing inside form elements)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing = target && (
        target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable
      );
      if (typing) return;
      if (e.key === '?' && !e.ctrlKey && !e.metaKey) {
        setHelpOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Segment CRUD
  const updateSelected = useCallback((fn: (s: SegmentConfig) => SegmentConfig, recordHistory = true) => {
    setProject((p) => ({
      ...p,
      segments: p.segments.map((s) => (s.id === selected.id ? fn(s) : s)),
    }), recordHistory);
  }, [selected?.id, setProject]);

  const addSegment = () => {
    const prev = project.segments[project.segments.length - 1];
    const idx = project.segments.length + 1;
    const prevInnerId = prev ? Math.max(1.2, prev.innerTube.od - 2 * prev.innerTube.wall) : 4.0;
    const od = Number(Math.max(0.8, prevInnerId - 0.3).toFixed(2));
    const wall = Number(Math.max(0.12, Math.min(od * 0.14, prev?.outerTube.wall ?? 0.16)).toFixed(2));
    const innerOd = Number(Math.max(0.5, od - 2 * wall - 0.2).toFixed(2));
    const distal = makeSegment({
      name: `Distal ${idx}`,
      rollDeg: idx % 2 === 0 ? 90 : 0,
      activeLength: Math.max(20, (prev?.activeLength ?? 52.5) * 0.8),
      outerTube: { od, wall, materialId: prev?.outerTube.materialId ?? 'nitinol' },
      innerTube: { od: innerOd, wall: Number((wall * 0.9).toFixed(2)), materialId: prev?.innerTube.materialId ?? 'nitinol' },
      cutType: prev?.cutType ?? 'chord',
      safetyFactor: prev?.safetyFactor ?? 1,
      minBackbone: Math.max(0.1, Number((wall * 0.7).toFixed(2))),
      shape: defaultShape('constant', 0.03),
      transmission: {
        ...(prev?.transmission ?? makeSegment().transmission),
        length: (prev?.transmission.length ?? 40) + (prev?.activeLength ?? 40),
      },
    });
    setProject((p) => ({ ...p, segments: [...p.segments, distal] }));
    setSelectedId(distal.id);
    showToast(`Added ${distal.name}`, 'ok');
  };

  const duplicateSegment = (id: string) => {
    const src = project.segments.find((s) => s.id === id);
    if (!src) return;
    const copy = cloneSegment(src);
    setProject((p) => ({
      ...p,
      segments: p.segments.flatMap((s) => (s.id === id ? [s, copy] : [s])),
    }));
    setSelectedId(copy.id);
    showToast(`Duplicated ${src.name}`, 'ok');
  };

  const deleteSegment = (id: string) => {
    if (project.segments.length <= 1) return;
    const idx = project.segments.findIndex((s) => s.id === id);
    const nextSel = project.segments[idx === 0 ? 1 : idx - 1]?.id ?? '';
    setProject((p) => ({ ...p, segments: p.segments.filter((s) => s.id !== id) }));
    setSelectedId(nextSel);
  };

  const moveSegment = (id: string, dir: -1 | 1) => {
    setProject((p) => {
      const idx = p.segments.findIndex((s) => s.id === id);
      const nextIdx = idx + dir;
      if (idx < 0 || nextIdx < 0 || nextIdx >= p.segments.length) return p;
      const arr = [...p.segments];
      [arr[idx], arr[nextIdx]] = [arr[nextIdx], arr[idx]];
      return { ...p, segments: arr };
    });
  };

  const toggleEnabled = (id: string) => {
    setProject((p) => ({
      ...p,
      segments: p.segments.map((s) => (s.id === id ? { ...s, enabled: !s.enabled } : s)),
    }));
  };

  // Drag resize for Bottom Drawer
  const dragStartY = useRef<number | null>(null);
  const dragStartH = useRef(215);
  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      if (dragStartY.current === null) return;
      const dy = dragStartY.current - e.clientY;
      setBottomHeight(Math.max(120, Math.min(460, dragStartH.current + dy)));
    };
    const onUp = () => {
      dragStartY.current = null;
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, []);

  const exportJson = () => {
    const slug = (project.name || 'cppr_project').toLowerCase().replace(/[^a-z0-9]+/g, '_');
    download(`${slug}.cppr.json`, JSON.stringify(project, null, 2), 'application/json');
    showToast('Saved project JSON', 'ok');
  };

  const importJson = async (file: File) => {
    try {
      const parsed = normalizeProject(JSON.parse(await file.text()));
      if (!parsed) throw new Error('Unrecognized CPPR project file format.');
      replaceProject(parsed);
      setSelectedId(parsed.segments[0]?.id ?? '');
      showToast(`Loaded "${parsed.name}"`, 'ok');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to load JSON file', 'err');
    }
  };

  const loadProject = (next: Project, label?: string) => {
    replaceProject(next);
    setSelectedId(next.segments[0]?.id ?? '');
    setFraction(1);
    setExamplesOpen(false);
    showToast(label ?? `Loaded "${next.name}"`, 'ok');
  };

  const exportReport = () => {
    if (!selected || !selectedRes) return;
    const slug = (project.name || 'cppr').toLowerCase().replace(/[^a-z0-9]+/g, '_');
    download(`${slug}_report.html`, buildReportHtml(project, result), 'text/html;charset=utf-8');
    showToast('Exported engineering report', 'ok');
  };

  const openDiagnostics = () => {
    switchView('shape');
    setBottomTab('diagnostics');
    setBottomOpen(true);
  };

  const showRobot3D = view === 'robot' || view === 'stiffness';
  const showBottomDrawer = workspace === 'design';
  const enabledCount = project.segments.filter((s) => s.enabled).length;
  const mainCols = `${leftCollapsed ? '36px' : '236px'} minmax(0, 1fr) ${rightCollapsed ? '36px' : '312px'}`;

  return (
    <div className="app">
      <TopBar
        projectName={project.name}
        onRename={(name, record = true) => setProject((p) => ({ ...p, name }), record)}
        workspace={workspace}
        onWorkspace={switchWorkspace}
        result={result}
        enabledCount={enabledCount}
        onOpenDiagnostics={openDiagnostics}
        canUndo={canUndo}
        canRedo={canRedo}
        onUndo={undo}
        onRedo={redo}
        onNewBlank={() => loadProject(newProject(), 'Started blank project')}
        onOpenExamples={() => setExamplesOpen(true)}
        onExportJson={exportJson}
        onImportJson={importJson}
        onOpenHelp={() => setHelpOpen(true)}
        theme={theme}
        onToggleTheme={toggleTheme}
      />

      <div className="main" style={{ gridTemplateColumns: mainCols }}>
        {leftCollapsed ? (
          <aside className="sidebar left collapsed" aria-label="Collapsed Assembly Panel">
            <IconButton icon="chevronRight" label="Expand assembly panel" size="sm" onClick={() => setLeftCollapsed(false)} />
            <span className="collapsed-label">Assembly</span>
          </aside>
        ) : (
          <LeftPanel
            project={project}
            result={result}
            selectedId={selected?.id ?? ''}
            onSelect={setSelectedId}
            onAdd={addSegment}
            onDuplicate={duplicateSegment}
            onDelete={deleteSegment}
            onMove={moveSegment}
            onToggleEnabled={toggleEnabled}
            onCollapse={() => setLeftCollapsed(true)}
          />
        )}

        <main className="center">
          <div className="view-tabs">
            <div className="viewtab-wrap" role="tablist" aria-label="Workspace subviews">
              {WORKSPACE_TABS[workspace].map((t) => (
                <button
                  key={t.id}
                  type="button"
                  role="tab"
                  aria-selected={view === t.id}
                  className={`view-tab ${view === t.id ? 'on' : ''}`}
                  onClick={() => switchView(t.id)}
                >
                  <Icon name={t.icon} className="sm" />
                  <span>{t.label}</span>
                </button>
              ))}
            </div>

            <div className="spacer" />

            <div className="view-tools">
              {(view === 'shape' || view === 'robot' || view === 'stiffness' || view === 'compare') && (
                <ActuationBar fraction={fraction} onChange={setFraction} res={selectedRes} compact={view === 'stiffness'} />
              )}
              {view === 'section' && selectedRes && (
                <span className="tiny faint mono">
                  Mid-notch cross-section · {selected.cutType === 'radial' ? 'Radial cut' : 'Chord cut'}
                </span>
              )}
              {designing && <span className="chip info">Solving…</span>}
            </div>
          </div>

          <div className="viewport">
            {view === 'shape' && selected && (
              <div className="view-surface">
                <ShapeView
                  cfg={selected}
                  res={selectedRes}
                  fraction={fraction}
                  notchIndex={selectedNotch}
                  onSelectNotch={setSelectedNotch}
                  onWaypoints={(waypoints) => updateSelected((s) => ({ ...s, shape: { ...s.shape, waypoints } }), false)}
                  onBeginDrag={() => project}
                  onCommitDrag={(snapshot) => recordCheckpoint(snapshot)}
                  showFan={project.settings.showActuationFan}
                  colourByStrain={project.settings.colourByStrain}
                  onToggleFan={() =>
                    setProject((p) => ({
                      ...p,
                      settings: { ...p.settings, showActuationFan: !p.settings.showActuationFan },
                    }))
                  }
                  onToggleStrain={() =>
                    setProject((p) => ({
                      ...p,
                      settings: { ...p.settings, colourByStrain: !p.settings.colourByStrain },
                    }))
                  }
                />
              </div>
            )}

            {/* Shared persistent WebGL viewport across 3D Assembly and Tip Stiffness */}
            <div className="view-surface" style={{ display: showRobot3D ? 'flex' : 'none' }}>
              <Robot3D
                project={project}
                result={result}
                fraction={fraction}
                selectedSegmentId={selected?.id ?? ''}
                onSelectSegment={setSelectedId}
                solverMode={
                  view === 'stiffness'
                    ? (stiffness ? 'cosserat' : 'analytic')
                    : (bendingMode === 'analytic' ? 'analytic' : 'cosserat')
                }
                cosserat={view === 'stiffness' ? (stiffness?.loaded ?? null) : cosserat}
                theme={theme}
                viewContext={view === 'stiffness' ? 'stiffness' : 'robot'}
                bendingMode={bendingMode}
                onBendingModeChange={setBendingMode}
                gravityEnabled={gravityEnabled}
                onGravityChange={setGravityEnabled}
                cosseratPending={cosseratPending}
                cosseratError={cosseratError}
                tipForce={
                  view === 'stiffness' && stiffness
                    ? { vector: stiffness.forceVector, magnitude: stiffness.force.magnitude }
                    : undefined
                }
                baselineTip={view === 'stiffness' && stiffness ? stiffness.baselineTip : undefined}
                baselineShape={view === 'stiffness' && stiffness ? stiffness.baseline.centerline : undefined}
              />
            </div>

            {view === 'section' && selected && (
              <div className="view-surface">
                <CrossSectionView
                  cfg={selected}
                  res={selectedRes}
                  notchIndex={selectedNotch}
                  onSelectNotch={setSelectedNotch}
                />
              </div>
            )}

            {view === 'compare' && selected && (
              <div className="view-surface">
                <CompareView
                  project={project}
                  result={result}
                  selected={selected}
                  res={selectedRes}
                  fraction={fraction}
                  onFraction={setFraction}
                />
              </div>
            )}

            {view === 'tube' && selected && (
              <div className="view-surface">
                <TubeViewer cfg={selected} res={selectedRes} designing={designing} theme={theme} />
              </div>
            )}

            {view === 'pattern' && selected && (
              <div className="view-surface">
                <PatternView cfg={selected} res={selectedRes} onToast={showToast} />
              </div>
            )}

            {view === 'fabricate' && (
              <div className="view-surface">
                <FabricateView
                  project={project}
                  result={result}
                  onToast={showToast}
                  onExportReport={exportReport}
                />
              </div>
            )}
          </div>

          {showBottomDrawer && selected && (
            <BottomPanel
              project={project}
              result={result}
              cfg={selected}
              res={selectedRes}
              selectedNotch={selectedNotch}
              onSelectNotch={setSelectedNotch}
              tab={bottomTab}
              onTab={setBottomTab}
              open={bottomOpen}
              onToggleOpen={() => setBottomOpen((v) => !v)}
              height={bottomHeight}
              onDragStart={(e) => {
                dragStartY.current = e.clientY;
                dragStartH.current = bottomHeight;
              }}
            />
          )}
        </main>

        {rightCollapsed ? (
          <aside className="sidebar right collapsed" aria-label="Collapsed Inspector Panel">
            <IconButton icon="chevronLeft" label="Expand inspector" size="sm" onClick={() => setRightCollapsed(false)} />
            <span className="collapsed-label">Inspector</span>
          </aside>
        ) : (
          selected && (
            <Inspector
              project={project}
              result={result}
              segment={selected}
              res={selectedRes}
              index={selectedIndex}
              view={view}
              fraction={fraction}
              onUpdateSegment={updateSelected}
              onUpdateProject={setProject}
              onOpenMaterials={() => setMaterialsOpen(true)}
              onOpenDiagnostics={openDiagnostics}
              onCollapse={() => setRightCollapsed(true)}
              tipForce={tipForce}
              onTipForceChange={(patch) => setTipForce((prev) => ({ ...prev, ...patch }))}
              stiffness={stiffness}
              stiffnessError={stiffnessError}
              stiffnessPending={stiffnessPending}
              tipGravity={tipGravity}
              onTipGravityChange={setTipGravity}
              tipPlan2d={tipPlan2d}
              onTipPlan2dChange={setTipPlan2d}
            />
          )
        )}
      </div>

      <StatusBar
        projectName={project.name}
        segmentName={selected?.name}
        notchCount={result.segments.reduce((s, r) => s + r.notches.length, 0)}
        peakStrainUtil={Math.max(0, ...result.segments.flatMap((r) => r.notches.map((n) => n.strainUtilisation)))}
        errors={result.segments.reduce((s, r) => s + r.errors.length, 0)}
        warnings={result.segments.reduce((s, r) => s + r.warnings.length, 0)}
        onOpenDiagnostics={openDiagnostics}
      />

      {helpOpen && <HelpModal onClose={() => setHelpOpen(false)} />}
      {examplesOpen && <ExamplesModal onClose={() => setExamplesOpen(false)} onLoad={(p) => loadProject(p)} />}
      {materialsOpen && (
        <MaterialsModal
          project={project}
          onUpdateProject={setProject}
          onClose={() => setMaterialsOpen(false)}
        />
      )}

      {toast && (
        <div className={`toast ${toast.tone ?? ''}`} role="status">
          <Icon name={toast.tone === 'err' ? 'alert' : 'checkCircle'} className="sm" />
          <span>{toast.text}</span>
        </div>
      )}
    </div>
  );
}
