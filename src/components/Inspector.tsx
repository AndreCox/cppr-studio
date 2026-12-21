import { useEffect, useState } from 'react';
import type {
  CutType,
  Material,
  Project,
  SegmentConfig,
  SegmentResult,
  ShapePreset,
  TransmissionPattern,
} from '../core/types';
import type { TipForce, TipStiffnessResult } from '../core/cosserat/stiffness';
import { findMaterial } from '../core/materials';
import { PRESET_PROFILES, compileDesiredCurve, waypointsFromCurve } from '../core/geometry/curve';
import { tubeLengths } from '../core/design/segment';
import { buildLaserPatterns } from '../core/fab/patterns';
import { convertExtensions, proximalLayout } from '../core/fab/layout';
import { baseHoleSetback } from '../core/fab/tipFeature';
import {
  effectiveTransmissionPattern,
  planarMisalignmentDeg,
  planeMod180,
  transmissionDesign,
  upstreamBendPlanesDeg,
} from '../core/fab/transmission';
import { AUTO_PATH_KAPPA_MARGIN, pathCurvatureIsAuto } from '../core/fab/pathCurvature';
import {
  estimateTransmissionStiffness,
  optimizeTransmission,
  type TransmissionOptResult,
  type TransmissionProcess,
} from '../core/fab/transmissionOpt';
import { StiffnessPanel } from './StiffnessPanel';
import {
  Button,
  Collapsible,
  IconButton,
  NumberField,
  SelectField,
  Toggle,
  fmt,
} from './ui';

type Tab = 'shape' | 'tubes' | 'tx' | 'limits';

interface Props {
  project: Project;
  result: import('../core/types').RobotResult;
  segment: SegmentConfig;
  res: SegmentResult | undefined;
  index: number;
  view: string;
  fraction: number;
  onUpdateSegment: (fn: (s: SegmentConfig) => SegmentConfig, recordHistory?: boolean) => void;
  onUpdateProject: (fn: (p: Project) => Project, recordHistory?: boolean) => void;
  onOpenMaterials: () => void;
  onOpenDiagnostics: () => void;
  onCollapse: () => void;
  // Stiffness view context
  tipForce: TipForce;
  onTipForceChange: (patch: Partial<TipForce>) => void;
  stiffness: TipStiffnessResult | null;
  stiffnessError: string | null;
  stiffnessPending: boolean;
  tipGravity: boolean;
  onTipGravityChange: (v: boolean) => void;
  tipPlan2d: boolean;
  onTipPlan2dChange: (v: boolean) => void;
}

const PRESET_OPTIONS: { value: ShapePreset; label: string }[] = (
  Object.keys(PRESET_PROFILES) as ShapePreset[]
).map((key) => ({
  value: key,
  label: PRESET_PROFILES[key].label,
}));

export function Inspector({
  project,
  result,
  segment: seg,
  res,
  index,
  view,
  fraction,
  onUpdateSegment,
  onUpdateProject,
  onOpenMaterials,
  onOpenDiagnostics,
  onCollapse,
  tipForce,
  onTipForceChange,
  stiffness,
  stiffnessError,
  stiffnessPending,
  tipGravity,
  onTipGravityChange,
  tipPlan2d,
  onTipPlan2dChange,
}: Props) {
  const [tab, setTab] = useState<Tab>('shape');
  const [nameDraft, setNameDraft] = useState(seg.name);
  const [notesDraft, setNotesDraft] = useState(seg.notes ?? '');
  const [optProcess, setOptProcess] = useState<TransmissionProcess>('auto');
  const [optPattern, setOptPattern] = useState<'discrete' | 'brickwork' | 'planar'>('discrete');
  const [optTargetEiPct, setOptTargetEiPct] = useState<number>(0);
  const [optMinFeature, setOptMinFeature] = useState<number>(0);
  const [optMinGjPct, setOptMinGjPct] = useState<number>(1);
  const [optReport, setOptReport] = useState<TransmissionOptResult | null>(null);

  useEffect(() => {
    setNameDraft(seg.name);
    setNotesDraft(seg.notes ?? '');
  }, [seg.id, seg.name, seg.notes]);

  useEffect(() => {
    setOptReport(null);
  }, [seg.id]);

  useEffect(() => {
    if (view === 'section') setTab('tubes');
    else if (view === 'pattern' || view === 'tube') setTab((prev) => (prev === 'shape' ? 'tx' : prev));
  }, [view]);

  const set = (patch: Partial<SegmentConfig>) => onUpdateSegment((s) => ({ ...s, ...patch }));
  const setOuter = (patch: Partial<SegmentConfig['outerTube']>) => {
    setOptReport(null);
    onUpdateSegment((s) => ({ ...s, outerTube: { ...s.outerTube, ...patch } }));
  };
  const setInner = (patch: Partial<SegmentConfig['innerTube']>) => {
    setOptReport(null);
    onUpdateSegment((s) => ({ ...s, innerTube: { ...s.innerTube, ...patch } }));
  };
  const setShape = (patch: Partial<SegmentConfig['shape']>) =>
    onUpdateSegment((s) => ({ ...s, shape: { ...s.shape, ...patch } }));
  const setTx = (patch: Partial<SegmentConfig['transmission']>, clearReport = true) => {
    if (clearReport) setOptReport(null);
    onUpdateSegment((s) => ({ ...s, transmission: { ...s.transmission, ...patch } }));
  };
  const setTipPin = (patch: Partial<SegmentConfig['tipFeature']>) =>
    onUpdateSegment((s) => ({ ...s, tipFeature: { ...s.tipFeature, ...patch } }));
  const setBaseHole = (patch: Partial<SegmentConfig['baseHole']>) =>
    onUpdateSegment((s) => ({ ...s, baseHole: { ...s.baseHole, ...patch } }));

  if (view === 'stiffness') {
    return (
      <aside className="sidebar right" aria-label="Tip Stiffness Inspector">
        <div className="panel-head">
          <span className="panel-title">Tip Stiffness</span>
          <IconButton icon="chevronRight" label="Collapse inspector" size="sm" onClick={onCollapse} />
        </div>
        <div className="sidebar-scroll">
          <div className="inspector">
            <StiffnessPanel
              project={project}
              result={result}
              force={tipForce}
              onForce={onTipForceChange}
              stiffness={stiffness}
              pending={stiffnessPending}
              error={stiffnessError}
              gravityEnabled={tipGravity}
              onGravityEnabled={onTipGravityChange}
              plan2d={tipPlan2d}
              onPlan2d={onTipPlan2dChange}
              fraction={fraction}
            />
          </div>
        </div>
      </aside>
    );
  }

  const matOuter = findMaterial(project.materials, seg.outerTube.materialId);
  const matInner = findMaterial(project.materials, seg.innerTube.materialId);
  const outerId = Math.max(0.05, seg.outerTube.od - 2 * seg.outerTube.wall);
  const innerId = Math.max(0.05, seg.innerTube.od - 2 * seg.innerTube.wall);
  const radialClearance = (outerId - seg.innerTube.od) / 2;
  const diamClearance = outerId - seg.innerTube.od;
  const lengthInfo = res ? tubeLengths(seg, res) : null;
  const fromBase = seg.extensionFrom === 'base';
  const customSchedule = !!(seg.customNotches && seg.customNotches.gOuter.length > 0 && seg.customNotches.gInner.length > 0);
  const layout = res ? proximalLayout(seg, res) : null;
  const outerTxPattern = effectiveTransmissionPattern(seg, 'outer');
  const innerTxPattern = effectiveTransmissionPattern(seg, 'inner');
  const txPrimaryTube: 'outer' | 'inner' = outerTxPattern !== 'solid' ? 'outer' : innerTxPattern !== 'solid' ? 'inner' : 'outer';
  const txPrimaryPattern = txPrimaryTube === 'outer' ? outerTxPattern : innerTxPattern;
  const txOuter = transmissionDesign(seg, txPrimaryTube);
  const stiffOuter = estimateTransmissionStiffness(seg, 'outer', matOuter);
  const stiffInner = estimateTransmissionStiffness(seg, 'inner', matInner);
  const txStiff = txPrimaryTube === 'outer' ? stiffOuter : stiffInner;
  const upstreamPlanes = upstreamBendPlanesDeg(project, seg.id);
  const upstreamPlanesRounded = upstreamPlanes.map((p) => Math.round(p * 10) / 10);
  const isPlanarTx = txPrimaryPattern === 'planar';
  const hasUpstream = project.segments.filter((s) => s.enabled).findIndex((s) => s.id === seg.id) > 0;
  const pathKappaAuto = hasUpstream && pathCurvatureIsAuto(seg.transmission);
  const pathKappaField = (
    <div>
      <NumberField
        label={pathKappaAuto ? 'Max Path κ (auto)' : 'Max Path κ'}
        value={seg.transmission.maxCurvature * 1000}
        unit="1/m"
        min={0}
        max={400}
        step={1}
        precision={1}
        disabled={pathKappaAuto}
        tooltip={
          hasUpstream
            ? `Largest curvature the transmission is bent through: the upstream sections' peak notch curvature. Auto adds a ${Math.round((AUTO_PATH_KAPPA_MARGIN - 1) * 100)}% margin and follows the upstream design.`
            : 'Largest curvature the transmission is bent through. This is the first section, so nothing upstream bends it; set it for the path behind the base.'
        }
        onChange={(v) => setTx({ maxCurvature: v / 1000 })}
      />
      {hasUpstream && (
        <Toggle
          label="Auto from upstream"
          checked={pathKappaAuto}
          onChange={(v) => setTx({ maxCurvatureAuto: v })}
          hint="Size Max Path κ from the upstream sections' peak notch curvature"
        />
      )}
    </div>
  );
  const isCardanTx = txPrimaryPattern === 'cardan_oval';
  // Switching to the orthogonal oval pattern: 90° riffle, two cutouts per ring, and (if the
  // kerf is still a fine slot value) cutout proportions to start from, scaled to the tube.
  const withCardanDefaults = (v: string): Partial<SegmentConfig['transmission']> => {
    if (v !== 'cardan_oval' || outerTxPattern === 'cardan_oval' || innerTxPattern === 'cardan_oval') return {};
    const od = Math.min(seg.outerTube.od, seg.innerTube.od);
    const seed = seg.transmission.kerf < 0.2
      ? { kerf: Math.round(0.28 * od * 100) / 100, pitch: Math.round(0.44 * od * 100) / 100, separationDeg: 10 }
      : {};
    return { riffleDeg: 90, cutsPerRev: 2, ...seed };
  };
  const planarMisalign =
    isPlanarTx && upstreamPlanes.length ? planarMisalignmentDeg(seg.transmission.planar, upstreamPlanes) : 0;
  const setPlanar = (patch: Partial<SegmentConfig['transmission']['planar']>) =>
    setTx({ planar: { ...seg.transmission.planar, ...patch } });
  const withPlanarPlanes = (v: string) =>
    v === 'planar' && upstreamPlanesRounded.length
      ? { planar: { ...seg.transmission.planar, planesDeg: upstreamPlanesRounded } }
      : {};

  const runTxOptimizer = () => {
    const prevSegRes = index > 0 ? result.segments[index - 1] : undefined;
    const prevMid = prevSegRes?.notches[Math.floor((prevSegRes.notches.length ?? 0) / 2)];
    const hostEI = prevMid ? prevMid.EIOuter + prevMid.EIInner : null;
    const opt = optimizeTransmission(seg, project.materials, {
      process: optProcess,
      pattern: optPattern,
      targetEiStar: optTargetEiPct > 0 ? optTargetEiPct / 100 : null,
      hostEI,
      planesDeg: upstreamPlanesRounded,
      minFeature: optMinFeature > 0 ? optMinFeature : null,
      minGjStar: optMinGjPct / 100,
      axialLoad: res ? Math.abs(res.tauDesign) : null,
    });
    setOptReport(opt);
    setTx(opt.patch, false);
  };

  const midNotch = res?.notches[Math.floor((res?.notches.length ?? 0) / 2)];
  const peakStrainUtil = res && res.notches.length
    ? Math.max(...res.notches.map((n) => n.strainUtilisation))
    : 0;
  const peakBucklingRatio = res && res.notches.length
    ? Math.max(...res.notches.map((n) => n.bucklingRatio))
    : 0;
  const eiRatio = midNotch && midNotch.EIOuter > 0 ? midNotch.EIInner / midNotch.EIOuter : null;

  const commitName = () => {
    const trimmed = nameDraft.trim() || `Segment ${index + 1}`;
    setNameDraft(trimmed);
    if (trimmed !== seg.name) set({ name: trimmed });
  };

  const commitNotes = () => {
    if (notesDraft !== (seg.notes ?? '')) set({ notes: notesDraft });
  };

  const switchToWaypoints = () => {
    const pts = seg.shape.waypoints.length >= 2
      ? seg.shape.waypoints
      : waypointsFromCurve(
          compileDesiredCurve(
            { kind: 'preset', preset: seg.shape.preset, kappaMax: seg.shape.kappaMax, waypoints: [] },
            seg.activeLength,
          ),
          6,
        );
    setShape({ kind: 'waypoints', waypoints: pts });
  };

  const resetWaypoints = () => {
    const pts = waypointsFromCurve(
      compileDesiredCurve(
        { kind: 'preset', preset: seg.shape.preset, kappaMax: seg.shape.kappaMax, waypoints: [] },
        seg.activeLength,
      ),
      6,
    );
    setShape({ waypoints: pts });
  };

  const legacyCoupler = seg.transmission.coupler;
  const hasLegacyCoupler = Boolean(legacyCoupler?.enabled && legacyCoupler.length > 0);
  const mergeLegacyCoupler = () => {
    if (!legacyCoupler) return;
    const len = Math.max(0, legacyCoupler.length);
    onUpdateSegment((s) => ({
      ...s,
      outerExtension:
        legacyCoupler.tubes === 'outer' || legacyCoupler.tubes === 'both'
          ? (s.outerExtension ?? 0) + len
          : s.outerExtension,
      innerExtension:
        legacyCoupler.tubes === 'inner' || legacyCoupler.tubes === 'both'
          ? (s.innerExtension ?? 0) + len
          : s.innerExtension,
      transmission: {
        ...s.transmission,
        coupler: { ...s.transmission.coupler, enabled: false, length: 0 },
      },
    }));
  };

  const anyFlexTx =
    seg.transmission.pattern !== 'solid' ||
    (seg.transmission.innerPattern !== 'same' && seg.transmission.innerPattern !== 'solid');

  return (
    <aside className="sidebar right" aria-label="Segment Inspector">
      <div className="panel-head">
        <span className="panel-title">Inspector · Seg {index + 1}</span>
        <div className="panel-head-actions">
          <IconButton icon="sliders" label="Material library" size="sm" onClick={onOpenMaterials} />
          <IconButton icon="chevronRight" label="Collapse inspector" size="sm" onClick={onCollapse} />
        </div>
      </div>

      <div className="insp-title">
        <div className="flex gap6">
          <input
            className="input"
            value={nameDraft}
            onChange={(e) => setNameDraft(e.target.value)}
            onBlur={commitName}
            onKeyDown={(e) => {
              if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
              if (e.key === 'Escape') {
                setNameDraft(seg.name);
                (e.target as HTMLInputElement).blur();
              }
            }}
            aria-label="Segment name"
            style={{ fontWeight: 650, height: 28 }}
          />
          {!seg.enabled && <span className="chip gray">off</span>}
        </div>
        <div className="sub mono">
          {index === 0 ? 'Proximal base' : `Distal #${index + 1} (roll ${seg.rollDeg.toFixed(0)}°)`}
          {res ? ` · q ${res.qDesign.toFixed(2)} mm · τ ${res.tauDesign.toFixed(1)} N` : ''}
        </div>
      </div>

      <div className="insp-tabs" role="tablist" aria-label="Segment property groups">
        {([
          { id: 'shape' as const, label: 'Shape' },
          { id: 'tubes' as const, label: 'Tubes' },
          { id: 'tx' as const, label: 'Trans.' },
          { id: 'limits' as const, label: 'Limits' },
        ]).map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            className={`insp-tab ${tab === t.id ? 'on' : ''}`}
            onClick={() => setTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>

      <div className="sidebar-scroll">
        <div className="inspector">
          {view === 'section' && (
            <Collapsible
              title="Cross-Section Properties"
              badge={
                midNotch ? (
                  <span className="chip info mono">Notch #{midNotch.index + 1}</span>
                ) : undefined
              }
            >
              <div className="metric-grid">
                <div className="metric">
                  <div className="v mono">{seg.outerTube.od.toFixed(2)} / {outerId.toFixed(2)}</div>
                  <div className="l">Outer OD / ID (mm)</div>
                </div>
                <div className="metric">
                  <div className="v mono">{seg.innerTube.od.toFixed(2)} / {innerId.toFixed(2)}</div>
                  <div className="l">Inner OD / ID (mm)</div>
                </div>
                <div className="metric">
                  <div className="v mono" style={{ color: radialClearance <= 0 ? 'var(--error)' : undefined }}>
                    {radialClearance.toFixed(3)} mm
                  </div>
                  <div className="l">Radial clearance</div>
                </div>
                <div className="metric">
                  <div className="v mono">{eiRatio !== null ? `${eiRatio.toFixed(2)}×` : '—'}</div>
                  <div className="l">Inner / Outer EI</div>
                </div>
                {midNotch && (
                  <>
                    <div className="metric">
                      <div className="v mono">{(midNotch.EIOuter * 1e-3).toFixed(2)} mN·m²</div>
                      <div className="l">Outer EI (γ̄ {midNotch.gammaOuter.toFixed(2)} mm)</div>
                    </div>
                    <div className="metric">
                      <div className="v mono">{(midNotch.EIInner * 1e-3).toFixed(2)} mN·m²</div>
                      <div className="l">Inner EI (γ̄ {midNotch.gammaInner.toFixed(2)} mm)</div>
                    </div>
                  </>
                )}
              </div>
              {lengthInfo && (
                <div className="help-text mono" style={{ marginTop: 8 }}>
                  Outer total {lengthInfo.outer.toFixed(1)} mm · Inner total {lengthInfo.inner.toFixed(1)} mm
                </div>
              )}
            </Collapsible>
          )}

          {tab === 'shape' && (
            <>
              {seg.customNotches && (
                <div className="callout info" style={{ marginBottom: 10 }}>
                  <div>
                    Imported custom notch schedule active ({seg.customNotches.gOuter.length} notches,{' '}
                    q = {seg.customNotches.qDesign.toFixed(2)} mm). Editing shape preset parameters will not alter
                    depths until switched back.
                  </div>
                  <div style={{ marginTop: 6 }}>
                    <Button size="xs" icon="rotate" onClick={() => set({ customNotches: undefined })}>
                      Switch to shape-driven design
                    </Button>
                  </div>
                </div>
              )}
              <Collapsible title="Target Centerline" ordinal="01">
                <SelectField
                  label="Shape Mode"
                  value={seg.shape.kind}
                  options={[
                    { value: 'preset', label: 'Parametric curvature preset' },
                    { value: 'waypoints', label: 'Custom waypoints (drag in 2D)' },
                  ]}
                  onChange={(v) => (v === 'waypoints' ? switchToWaypoints() : setShape({ kind: 'preset' }))}
                />

                {seg.shape.kind === 'waypoints' ? (
                  <div className="callout info" style={{ marginBottom: 10 }}>
                    <div>Drag handles in the 2D Shape canvas to edit waypoints directly.</div>
                    <div style={{ marginTop: 6 }}>
                      <Button size="xs" icon="rotate" onClick={resetWaypoints}>
                        Reset from preset
                      </Button>
                    </div>
                  </div>
                ) : (
                  <>
                    <SelectField
                      label="Curvature Profile"
                      value={seg.shape.preset}
                      options={PRESET_OPTIONS}
                      tooltip={PRESET_PROFILES[seg.shape.preset]?.description}
                      onChange={(v) => setShape({ preset: v as ShapePreset })}
                    />
                    <div className="row2">
                      <NumberField
                        label="Peak Curvature"
                        value={seg.shape.kappaMax * 1000}
                        unit="1/m"
                        min={-250}
                        max={250}
                        step={1}
                        precision={1}
                        tooltip="Maximum signed target curvature (100 1/m = 10 mm bend radius)."
                        onChange={(v) => setShape({ kappaMax: v / 1000 })}
                      />
                      <NumberField
                        label="Min Bend Radius"
                        value={Math.abs(seg.shape.kappaMax) > 1e-6 ? 1 / Math.abs(seg.shape.kappaMax) : 9999}
                        unit="mm"
                        min={2}
                        max={2000}
                        step={0.5}
                        precision={1}
                        tooltip="Minimum radius of curvature matching |κ_max|."
                        onChange={(v) => {
                          const sign = seg.shape.kappaMax < 0 ? -1 : 1;
                          setShape({ kappaMax: (sign * 1) / Math.max(2, v) });
                        }}
                      />
                    </div>
                  </>
                )}

                <div className="row2">
                  <NumberField
                    label="Active Length L"
                    value={seg.activeLength}
                    unit="mm"
                    min={8}
                    max={400}
                    step={1}
                    precision={1}
                    onChange={(v) => set({ activeLength: v })}
                  />
                  <NumberField
                    label="Section Roll"
                    value={seg.rollDeg}
                    unit="deg"
                    min={-180}
                    max={180}
                    step={5}
                    precision={1}
                    tooltip="Rotation of this section's bending plane relative to its parent."
                    onChange={(v) => set({ rollDeg: v })}
                  />
                </div>
              </Collapsible>

              <Collapsible title="Notch Discretization" ordinal="02">
                <div className="row2">
                  <NumberField
                    label="Notch Count N"
                    value={customSchedule ? seg.customNotches!.gOuter.length : seg.notches}
                    min={1}
                    max={40}
                    step={1}
                    precision={0}
                    disabled={customSchedule}
                    onChange={(v) => set({ notches: Math.max(1, Math.round(v)) })}
                  />
                  <NumberField
                    label="Rigid Ratio β"
                    value={seg.beta}
                    min={0.1}
                    max={0.9}
                    step={0.05}
                    precision={2}
                    tooltip="Fraction of centreline occupied by rigid uncut spacers c (lower β = longer flexible notches)."
                    disabled={customSchedule}
                    onChange={(v) => set({ beta: v })}
                  />
                </div>
                {customSchedule && (
                  <div className="help-text" style={{ marginBottom: 8 }}>
                    Set by the imported optimizer schedule ({seg.customNotches!.gOuter.length} notches with their own depths,
                    lengths and rings), so these fields have no effect. To change the notch count, re-run the optimizer with
                    a different notches-per-section, or use "Switch to shape-driven design" above, which redesigns the
                    notches here from the target centreline and discards the optimized schedule.
                  </div>
                )}

                <SelectField
                  label="Curvature Sizing Mode"
                  value={seg.fitMode}
                  options={[
                    { value: 'sequential', label: 'Sequential shape fit (Oliver-Butler)' },
                    { value: 'direct', label: 'Direct κ(s) sampling' },
                  ]}
                  onChange={(v) => set({ fitMode: v as 'direct' | 'sequential' })}
                />

                <Toggle
                  label="First-notch push lockout"
                  checked={seg.firstNotchLockout}
                  onChange={(v) => set({ firstNotchLockout: v })}
                  hint="Ignore notch #1 under negative actuation to match cantilevered base"
                />
              </Collapsible>

              <Collapsible title="Notes" ordinal="03" defaultOpen={false}>
                <textarea
                  className="input"
                  rows={3}
                  value={notesDraft}
                  placeholder="Design notes, test bench serial, print settings…"
                  onChange={(e) => setNotesDraft(e.target.value)}
                  onBlur={commitNotes}
                />
              </Collapsible>
            </>
          )}

          {tab === 'tubes' && (
            <>
              <Collapsible title="Tube Stock & Clearance" ordinal="01">
                <div className="row2">
                  <NumberField
                    label="Outer OD"
                    value={seg.outerTube.od}
                    unit="mm"
                    min={0.4}
                    max={30}
                    step={0.1}
                    precision={2}
                    onChange={(v) => setOuter({ od: v })}
                  />
                  <NumberField
                    label="Outer Wall"
                    value={seg.outerTube.wall}
                    unit="mm"
                    min={0.05}
                    max={Math.max(0.1, seg.outerTube.od / 2 - 0.1)}
                    step={0.05}
                    precision={2}
                    onChange={(v) => setOuter({ wall: v })}
                  />
                </div>
                <div className="row2">
                  <NumberField
                    label="Inner OD"
                    value={seg.innerTube.od}
                    unit="mm"
                    min={0.2}
                    max={28}
                    step={0.1}
                    precision={2}
                    onChange={(v) => setInner({ od: v })}
                  />
                  <NumberField
                    label="Inner Wall"
                    value={seg.innerTube.wall}
                    unit="mm"
                    min={0.05}
                    max={Math.max(0.1, seg.innerTube.od / 2 - 0.05)}
                    step={0.05}
                    precision={2}
                    onChange={(v) => setInner({ wall: v })}
                  />
                </div>
                <div className="help-text mono">
                  ID O {outerId.toFixed(2)} mm · ID I {innerId.toFixed(2)} mm · Clearance {diamClearance.toFixed(3)} mm diam ({radialClearance.toFixed(3)} mm rad)
                </div>

                <SelectField
                  label="Notch Cut Profile"
                  value={seg.cutType}
                  options={[
                    { value: 'chord', label: 'Planar chord saw / laser' },
                    { value: 'radial', label: 'Radial 3D-printed sector' },
                  ]}
                  tooltip="Chord: straight planar cut across the tube wall. Radial: constant-angle pie-sector slot centered at the tube axis."
                  onChange={(v) => set({ cutType: v as CutType })}
                />
              </Collapsible>

              <Collapsible
                title="Materials"
                ordinal="02"
                badge={<Button size="xs" variant="ghost" onClick={onOpenMaterials}>Edit Library</Button>}
              >
                <SelectField
                  label="Outer Tube Material"
                  value={seg.outerTube.materialId}
                  options={project.materials.map((m: Material) => ({
                    value: m.id,
                    label: `${m.name} (${(m.E / 1000).toFixed(1)} GPa, ${(m.strainLimit * 100).toFixed(1)}%)`,
                  }))}
                  onChange={(v) => setOuter({ materialId: v })}
                />
                <SelectField
                  label="Inner Tube Material"
                  value={seg.innerTube.materialId}
                  options={project.materials.map((m: Material) => ({
                    value: m.id,
                    label: `${m.name} (${(m.E / 1000).toFixed(1)} GPa, ${(m.strainLimit * 100).toFixed(1)}%)`,
                  }))}
                  onChange={(v) => setInner({ materialId: v })}
                />
                <div className="help-text mono">
                  Outer: {matOuter.name} · Inner: {matInner.name}
                </div>
              </Collapsible>

              <Collapsible title="Proximal Extensions" ordinal="03">
                <SelectField
                  label="Measured From"
                  value={fromBase ? 'base' : 'tube'}
                  options={[
                    { value: 'tube', label: 'Transmission start (solid length)' },
                    { value: 'base', label: 'Robot base (z = 0)' },
                  ]}
                  onChange={(v) => {
                    const to = v === 'base' ? 'base' : 'tube';
                    if (to === (fromBase ? 'base' : 'tube')) return;
                    onUpdateSegment((s) => {
                      const conv = res ? convertExtensions(s, res, to) : {};
                      return {
                        ...s,
                        ...conv,
                        extensionFrom: to,
                        // a legacy solid end section is folded into the base-referenced lengths
                        ...(to === 'base' && s.transmission.coupler?.enabled
                          ? { transmission: { ...s.transmission, coupler: { ...s.transmission.coupler, enabled: false, length: 0 } } }
                          : {}),
                      };
                    });
                  }}
                />
                <div className="row2">
                  <NumberField
                    label={fromBase ? 'Outer End ← Base' : 'Outer Solid Ext.'}
                    value={seg.outerExtension ?? 0}
                    unit="mm"
                    min={0}
                    max={fromBase ? 600 : 250}
                    step={1}
                    precision={1}
                    tooltip={fromBase
                      ? "Distance from the robot base (z = 0) back to the outer tube's proximal end. The tube end stays put when the transmission length changes."
                      : 'Solid proximal sheath/mount extension behind the outer transmission.'}
                    onChange={(v) => set({ outerExtension: Math.max(0, v) })}
                  />
                  <NumberField
                    label={fromBase ? 'Inner End ← Base' : 'Inner Handle Ext.'}
                    value={seg.innerExtension ?? 0}
                    unit="mm"
                    min={0}
                    max={fromBase ? 600 : 250}
                    step={1}
                    precision={1}
                    tooltip={fromBase
                      ? "Distance from the robot base (z = 0) back to the inner tube's proximal end. The tube end stays put when the transmission length changes."
                      : 'Solid proximal actuation handle extending past the outer sheath.'}
                    onChange={(v) => set({ innerExtension: Math.max(0, v) })}
                  />
                </div>
                {fromBase && layout && (
                  <div className="help-text" style={{ marginTop: 6 }}>
                    Solid behind the transmission: outer {layout.outer.toFixed(1)} mm · inner {layout.inner.toFixed(1)} mm.
                    {layout.baseOffset > 0 || seg.transmission.length > 0
                      ? ` Transmission starts ${Math.abs(layout.txBehindBase).toFixed(1)} mm ${layout.txBehindBase >= 0 ? 'behind' : 'in front of'} the base` +
                        (res ? ` (design push/pull ${Math.abs(res.qDesign).toFixed(1)} mm)` : '') + '.'
                      : ''}
                    {layout.overrun.outer || layout.overrun.inner ? ' The transmission runs past a tube end you set, so that tube is lengthened.' : ''}
                  </div>
                )}
                {hasLegacyCoupler && legacyCoupler && (
                  <div className="callout warn" style={{ marginTop: 6 }}>
                    <div>Legacy coupler enabled (+{legacyCoupler.length.toFixed(1)} mm on {legacyCoupler.tubes}).</div>
                    <div style={{ marginTop: 6 }}>
                      <Button size="xs" onClick={mergeLegacyCoupler}>Merge into Extensions</Button>
                    </div>
                  </div>
                )}
              </Collapsible>

              <Collapsible
                title="Tip Cross-Pin"
                ordinal="04"
                badge={seg.tipFeature?.enabled ? <span className="chip ok">on</span> : undefined}
              >
                <Toggle
                  label="Include straight tip pin collar"
                  checked={Boolean(seg.tipFeature?.enabled)}
                  onChange={(v) => setTipPin({ enabled: v })}
                  hint="Adds a smooth cross-hole collar past the final notch for mechanical tip locking"
                />
                {seg.tipFeature?.enabled && (
                  <div style={{ marginTop: 10 }}>
                    <div className="row2">
                      <NumberField
                        label="Collar Extension"
                        value={seg.tipFeature.extension}
                        unit="mm"
                        min={1}
                        max={40}
                        step={0.5}
                        precision={1}
                        onChange={(v) => setTipPin({ extension: v })}
                      />
                      <NumberField
                        label="Hole Ø"
                        value={seg.tipFeature.holeDiameter}
                        unit="mm"
                        min={0.3}
                        max={Math.max(0.5, innerId - 0.1)}
                        step={0.05}
                        precision={2}
                        onChange={(v) => setTipPin({ holeDiameter: v })}
                      />
                    </div>
                    <div className="row2">
                      <NumberField
                        label="Tip Setback"
                        value={seg.tipFeature.holeDistance}
                        unit="mm"
                        min={0.5}
                        max={30}
                        step={0.5}
                        precision={1}
                        tooltip="Center distance of the cross-pin bore inward from the distal tip."
                        onChange={(v) => setTipPin({ holeDistance: v })}
                      />
                      <NumberField
                        label="Clocking Angle"
                        value={seg.tipFeature.angleDeg}
                        unit="deg"
                        min={-180}
                        max={180}
                        step={15}
                        precision={0}
                        tooltip="0° aligns with the notch cut plane; 90° pierces the lateral walls."
                        onChange={(v) => setTipPin({ angleDeg: v })}
                      />
                    </div>
                  </div>
                )}
              </Collapsible>
            </>
          )}

          {tab === 'tx' && (
            <>
              <Collapsible title="Auto-Optimize (Dang et al.)" ordinal="01">
                <div className="row2">
                  <SelectField
                    label="Process"
                    value={optProcess}
                    options={[
                      { value: 'auto', label: 'Auto (from material)' },
                      { value: 'laser', label: 'Laser-cut' },
                      { value: 'fdm', label: '3D-Print FDM' },
                      { value: 'sls', label: '3D-Print SLS/SLA' },
                    ]}
                    onChange={(v) => setOptProcess(v as TransmissionProcess)}
                  />
                  <SelectField
                    label="Target Pattern"
                    value={optPattern}
                    options={[
                      { value: 'discrete', label: 'Discrete asymmetric' },
                      { value: 'brickwork', label: 'Brickwork slots' },
                      { value: 'planar', label: 'Planar notches (fewest cuts)' },
                    ]}
                    onChange={(v) => setOptPattern(v as 'discrete' | 'brickwork' | 'planar')}
                  />
                </div>
                {optPattern === 'planar' && (
                  <div className="row2">
                    <NumberField
                      label="Min Post (0=auto)"
                      value={optMinFeature}
                      unit="mm"
                      min={0}
                      max={3}
                      step={0.05}
                      precision={2}
                      tooltip="Narrowest post or ring to cut. Auto: 0.4 mm laser (thinner posts can burn), 0.6 mm SLS, 1.0 mm FDM."
                      onChange={setOptMinFeature}
                    />
                    <NumberField
                      label="Min Torsion GJ*"
                      value={optMinGjPct}
                      unit="%"
                      min={0}
                      max={20}
                      step={0.25}
                      precision={2}
                      tooltip="Torsional stiffness floor per tube, % of the solid tube. Lower = fewer, longer notches but a softer twist."
                      onChange={setOptMinGjPct}
                    />
                  </div>
                )}
                <div className="row2" style={{ alignItems: 'end' }}>
                  <NumberField
                    label="Max EI* (0=auto)"
                    value={optTargetEiPct}
                    unit="%"
                    min={0}
                    max={50}
                    step={0.5}
                    precision={1}
                    tooltip="Maximum bending stiffness as % of the solid tube. Leave 0 to derive automatically from material modulus E, tube diameter, and any proximal host segment."
                    onChange={setOptTargetEiPct}
                  />
                  <Button variant="primary" icon="sparkles" onClick={runTxOptimizer}>
                    Optimize
                  </Button>
                </div>
                {optReport && (
                  <div
                    className={`callout ${optReport.relaxedTarget ? 'warn' : 'info'}`}
                    style={{ marginTop: 8 }}
                  >
                    <div>{optReport.summary}</div>
                    {optReport.notes.length > 0 && (
                      <div style={{ marginTop: 4, opacity: 0.9 }}>{optReport.notes.join(' · ')}</div>
                    )}
                  </div>
                )}
              </Collapsible>

              <Collapsible title="Transmission Patterns" ordinal="02">
                <div className="row2">
                  <SelectField
                    label="Outer Pattern"
                    value={seg.transmission.pattern}
                    options={[
                      { value: 'solid', label: 'Solid (rigid)' },
                      { value: 'brickwork', label: 'Brickwork slots' },
                      { value: 'discrete', label: 'Discrete rings' },
                      { value: 'planar', label: 'Planar notches' },
                      { value: 'cardan_oval', label: 'Orthogonal oval' },
                    ]}
                    onChange={(v) => setTx({ pattern: v as TransmissionPattern, ...withPlanarPlanes(v), ...withCardanDefaults(v) })}
                  />
                  <SelectField
                    label="Inner Pattern"
                    value={seg.transmission.innerPattern ?? 'same'}
                    options={[
                      { value: 'same', label: 'Same as outer' },
                      { value: 'solid', label: 'Solid (rigid)' },
                      { value: 'brickwork', label: 'Brickwork slots' },
                      { value: 'discrete', label: 'Discrete rings' },
                      { value: 'planar', label: 'Planar notches' },
                      { value: 'cardan_oval', label: 'Orthogonal oval' },
                    ]}
                    onChange={(v) => setTx({ innerPattern: v as 'same' | TransmissionPattern, ...withPlanarPlanes(v), ...withCardanDefaults(v) })}
                  />
                </div>

                <div className="row2">
                  <NumberField
                    label="Transmission Length"
                    value={seg.transmission.length}
                    unit="mm"
                    min={0}
                    max={1500}
                    step={2}
                    precision={1}
                    onChange={(v) => setTx({ length: v })}
                  />
                  {isPlanarTx ? (
                    pathKappaField
                  ) : (
                    <NumberField
                      label="Kerf Width"
                      value={seg.transmission.kerf}
                      unit="mm"
                      min={0.02}
                      max={3}
                      step={0.05}
                      precision={2}
                      onChange={(v) => setTx({ kerf: v })}
                    />
                  )}
                </div>

                {isPlanarTx && (
                  <>
                    <div className="row2">
                      <NumberField
                        label="Notch Pitch"
                        value={seg.transmission.planar.pitch}
                        unit="mm"
                        min={0.5}
                        max={40}
                        step={0.1}
                        precision={1}
                        tooltip="Axial spacing between notch pairs."
                        onChange={(v) => setPlanar({ pitch: v })}
                      />
                      <NumberField
                        label="Window Length"
                        value={seg.transmission.planar.windowLength}
                        unit="mm"
                        min={0.2}
                        max={30}
                        step={0.1}
                        precision={1}
                        tooltip="Axial length of each window: the length of the flexing posts."
                        onChange={(v) => setPlanar({ windowLength: v })}
                      />
                    </div>
                    <div className="row2" style={{ alignItems: 'end' }}>
                      <NumberField
                        label="Post Width"
                        value={seg.transmission.planar.postWidth}
                        unit="mm"
                        min={0.1}
                        max={5}
                        step={0.05}
                        precision={2}
                        tooltip="Width of each of the two posts left on the neutral axis, on the outer surface."
                        onChange={(v) => setPlanar({ postWidth: v })}
                      />
                      <NumberField
                        label="Bend Plane"
                        value={seg.transmission.planar.planesDeg[0] ?? 0}
                        unit="deg"
                        min={-180}
                        max={360}
                        step={5}
                        precision={1}
                        tooltip="Plane the transmission bends in, in this section's tube frame. Windows are cut at this angle and 180° from it."
                        onChange={(v) => setPlanar({ planesDeg: [v, ...seg.transmission.planar.planesDeg.slice(1)] })}
                      />
                    </div>
                    <div className="flex gap4" style={{ alignItems: 'center', marginTop: 4 }}>
                      <span
                        className="help-text grow"
                        style={{ color: planarMisalign > 2 ? 'var(--error)' : undefined }}
                      >
                        {upstreamPlanes.length
                          ? `Upstream bend plane ${upstreamPlanes.map((p) => `${p.toFixed(1)}°`).join(' / ')} in this tube's frame` +
                            (planarMisalign > 2
                              ? ` · notches are ${planarMisalign.toFixed(0)}° off: they will not bend with it`
                              : ' · aligned')
                          : 'No upstream bending section: set the plane by hand.'}
                        {seg.transmission.planar.planesDeg.length > 1
                          ? ` · cycling planes ${seg.transmission.planar.planesDeg.map((p) => `${planeMod180(p).toFixed(1)}°`).join(' / ')}`
                          : ''}
                      </span>
                      {upstreamPlanes.length > 0 && (
                        <Button size="xs" variant="ghost" onClick={() => setPlanar({ planesDeg: upstreamPlanesRounded })}>
                          Align
                        </Button>
                      )}
                    </div>
                  </>
                )}

                {isCardanTx && (
                  <>
                    <div className="row2">
                      <NumberField
                        label="Axial Pitch"
                        value={seg.transmission.pitch}
                        unit="mm"
                        min={0.2}
                        max={25}
                        step={0.1}
                        precision={2}
                        tooltip="Centre-to-centre spacing of the cutout rings. Solid ring width = pitch − kerf."
                        onChange={(v) => setTx({ pitch: v })}
                      />
                      <NumberField
                        label="Cuts / Rev"
                        value={2}
                        precision={0}
                        disabled
                        tooltip="Orthogonal oval rings always have two opposing cutouts."
                        onChange={() => undefined}
                      />
                    </div>
                    <div className="row2">
                      <NumberField
                        label="Separation Angle"
                        value={seg.transmission.separationDeg}
                        unit="deg"
                        min={1}
                        max={120}
                        step={1}
                        precision={1}
                        tooltip="Angular width of each of the two flexure hinges, 180° apart. Each cutout spans 180° minus this."
                        onChange={(v) => setTx({ separationDeg: v })}
                      />
                      <NumberField
                        label="Riffle Angle"
                        value={seg.transmission.riffleDeg}
                        unit="deg"
                        min={0}
                        max={180}
                        step={5}
                        precision={1}
                        tooltip="Rotation between consecutive rings. 90° gives a Cardan (universal-joint) shaft."
                        onChange={(v) => setTx({ riffleDeg: v })}
                      />
                    </div>
                    <div className="row2">
                      <NumberField
                        label="Corner Radius (0=auto)"
                        value={seg.transmission.cornerRadius ?? 0}
                        unit="mm"
                        min={0}
                        max={5}
                        step={0.05}
                        precision={2}
                        tooltip="Fillet radius of the cutout corners. 0 = kerf / 2, a full stadium. Clamped to kerf / 2 and half the cutout length."
                        onChange={(v) => setTx({ cornerRadius: Math.max(0, v) })}
                      />
                      {pathKappaField}
                    </div>
                  </>
                )}

                {anyFlexTx && !isPlanarTx && !isCardanTx && (
                  <>
                    <div className="row2">
                      <NumberField
                        label="Axial Pitch"
                        value={seg.transmission.pitch}
                        unit="mm"
                        min={0.2}
                        max={25}
                        step={0.1}
                        precision={2}
                        onChange={(v) => setTx({ pitch: v })}
                      />
                      <NumberField
                        label="Cuts / Rev"
                        value={seg.transmission.cutsPerRev}
                        min={2}
                        max={12}
                        step={1}
                        precision={0}
                        onChange={(v) => setTx({ cutsPerRev: Math.max(2, Math.round(v)) })}
                      />
                    </div>
                    <div className="row2">
                      <NumberField
                        label="Separation Angle"
                        value={seg.transmission.separationDeg}
                        unit="deg"
                        min={2}
                        max={90}
                        step={2}
                        precision={1}
                        tooltip="Angular width α of the two opposing solid axial posts 180° apart (Dang et al., Fig. 4)."
                        onChange={(v) => setTx({ separationDeg: v })}
                      />
                      <NumberField
                        label="Overlap Angle"
                        value={seg.transmission.overlapDeg}
                        unit="deg"
                        min={txPrimaryPattern === 'brickwork' ? -20 : 0}
                        max={60}
                        step={2}
                        precision={1}
                        tooltip="Row-to-row circumferential slot overlap β between staggered rows (negative = axial gap in brickwork)."
                        onChange={(v) => setTx({ overlapDeg: v })}
                      />
                    </div>
                    <div className="row2">
                      <NumberField
                        label="Levels / Segment"
                        value={seg.transmission.levels}
                        min={1}
                        max={24}
                        step={1}
                        precision={0}
                        onChange={(v) => setTx({ levels: Math.max(1, Math.round(v)) })}
                      />
                      <NumberField
                        label="Segment Gap (0=auto)"
                        value={seg.transmission.gap}
                        unit="mm"
                        min={0}
                        max={50}
                        step={0.5}
                        precision={1}
                        onChange={(v) => setTx({ gap: v })}
                      />
                    </div>
                    <div className="row2">
                      <NumberField
                        label="Riffle Angle"
                        value={seg.transmission.riffleDeg}
                        unit="deg"
                        min={0}
                        max={180}
                        step={5}
                        precision={1}
                        onChange={(v) => setTx({ riffleDeg: v })}
                      />
                      {pathKappaField}
                    </div>
                  </>
                )}
              </Collapsible>

              <Collapsible title="Transmission Readout" ordinal="03">
                <div className="metric-grid">
                  <div className="metric">
                    <div className="v mono">
                      {isPlanarTx || isCardanTx ? `${txOuter.meta.segments} (${txOuter.meta.slotCount})` : `${txOuter.meta.segments} × ${txOuter.meta.levels}`}
                    </div>
                    <div className="l">{isPlanarTx ? 'Notch pairs (windows)' : isCardanTx ? 'Oval rings (cutouts)' : 'Segments × levels'}</div>
                  </div>
                  <div className="metric">
                    <div className="v mono">{txOuter.meta.minFeature.toFixed(2)} mm</div>
                    <div className="l">Min feature</div>
                  </div>
                  <div className="metric">
                    <div className="v mono">{(txOuter.meta.achievableCurvature * 1000).toFixed(1)} 1/m</div>
                    <div className="l">Bend capacity</div>
                  </div>
                  <div className="metric">
                    <div className="v mono">{txOuter.meta.gap.toFixed(2)} mm</div>
                    <div className="l">{isPlanarTx || isCardanTx ? 'Ring length' : 'Inter-segment gap'}</div>
                  </div>
                  <div
                    className="metric"
                    title={
                      `Effective EI ≈ ${txStiff.EI.toFixed(0)} N·mm² (solid ${txStiff.EI0.toFixed(0)} N·mm²)` +
                      (txStiff.eiStiffStar != null ? ` · out of plane ${(txStiff.eiStiffStar * 100).toFixed(1)}%` : '') +
                      (txStiff.eiRangeStar ? ` · ${(txStiff.eiRangeStar[0] * 100).toFixed(2)}–${(txStiff.eiRangeStar[1] * 100).toFixed(2)}% over bend directions` : '') +
                      (txStiff.hingeEffectiveLength != null ? ` · hinge effective length ${txStiff.hingeEffectiveLength.toFixed(2)} mm` : '') +
                      (txStiff.postBucklingLoad != null ? ` · ${isCardanTx ? 'hinge' : 'post'} buckling ≈ ${txStiff.postBucklingLoad.toFixed(0)} N` : '')
                    }
                  >
                    <div className="v mono">
                      {txStiff.invalid ? '—' : `${(txStiff.eiStar * 100).toFixed(isPlanarTx ? 3 : 2)}%`}
                    </div>
                    <div className="l">{isPlanarTx ? 'In-plane EI*' : isCardanTx ? 'Mean EI*' : 'Bending EI*'} ({txPrimaryTube})</div>
                  </div>
                  <div className="metric" title={`Effective AE ≈ ${(txStiff.AE / 1000).toFixed(2)} kN (${txStiff.decouplingRatio.toFixed(2)}× EI*)`}>
                    <div className="v mono">{txStiff.invalid ? '—' : `${(txStiff.aeStar * 100).toFixed(2)}%`}</div>
                    <div className="l">Axial AE* ({txStiff.decouplingRatio.toFixed(1)}×)</div>
                  </div>
                  <div className="metric" title={`Effective GJ ≈ ${txStiff.GJ.toFixed(0)} N·mm²`}>
                    <div className="v mono">{txStiff.invalid ? '—' : `${(txStiff.gjStar * 100).toFixed(1)}%`}</div>
                    <div className="l">Torsion GJ*</div>
                  </div>
                  <div
                    className="metric"
                    title={
                      txStiff.ribStrainLimit > txStiff.strainAllowable + 1e-6
                        ? `Post ${(txStiff.postStrain * 100).toFixed(2)}% · Rib ${(txStiff.ribStrain * 100).toFixed(2)}% (linear ${(txStiff.strainAllowable * 100).toFixed(2)}%, superelastic ≤${(txStiff.ribStrainLimit * 100).toFixed(2)}% at κ = ${(seg.transmission.maxCurvature * 1000).toFixed(0)} 1/m)`
                        : `Post ${(txStiff.postStrain * 100).toFixed(2)}% · Rib ${(txStiff.ribStrain * 100).toFixed(2)}% (limit ${(txStiff.strainAllowable * 100).toFixed(2)}% at κ = ${(seg.transmission.maxCurvature * 1000).toFixed(0)} 1/m)`
                    }
                  >
                    <div
                      className="v mono"
                      style={{
                        color:
                          txStiff.strainStatus === 'error'
                            ? 'var(--error)'
                            : txStiff.strainStatus === 'warn'
                              ? 'var(--warn)'
                              : undefined,
                      }}
                    >
                      {txStiff.invalid ? '—' : `${(txStiff.peakStrain * 100).toFixed(2)}%`}
                    </div>
                    <div className="l">Bend strain</div>
                  </div>
                </div>
                {txStiff.invalid && (
                  <div className="help-text" style={{ marginTop: 8, color: 'var(--error)' }}>
                    These pattern parameters do not produce a valid geometry (the posts leave no room for bridges).
                    Reduce the post angle α or the slots per revolution.
                  </div>
                )}
                {txOuter.notes.length > 0 && (
                  <div className="help-text" style={{ marginTop: 8 }}>{txOuter.notes.join(' · ')}</div>
                )}
              </Collapsible>

              <Collapsible
                title="Mounting Cross-Pin"
                ordinal="04"
                badge={seg.baseHole?.enabled ? <span className="chip ok">on</span> : undefined}
              >
                <Toggle
                  label="Mounting hole at the proximal end"
                  checked={Boolean(seg.baseHole?.enabled)}
                  onChange={(v) => setBaseHole({ enabled: v })}
                  hint="Diametric cross-pin hole in the solid transmission end, for a gearbox or drive coupling"
                />
                {seg.baseHole?.enabled && (() => {
                  const pats = res ? buildLaserPatterns(seg, res, true) : [];
                  const solid = pats.map((p) => ({
                    tube: p.tube,
                    firstCut: Math.min(...p.cuts.map((c) => c.z0), Infinity),
                    placed: p.notes.some((n) => n.startsWith('Mounting cross-pin:')),
                    skipped: p.notes.some((n) => n.startsWith('Mounting cross-pin skipped')),
                  }));
                  return (
                    <div style={{ marginTop: 10 }}>
                      <div className="row2">
                        <SelectField
                          label="Tubes"
                          value={seg.baseHole.tubes}
                          options={[
                            { value: 'both', label: 'Outer and inner' },
                            { value: 'outer', label: 'Outer only' },
                            { value: 'inner', label: 'Inner only' },
                          ]}
                          onChange={(v) => setBaseHole({ tubes: v as SegmentConfig['baseHole']['tubes'] })}
                        />
                        <NumberField
                          label="Hole Ø"
                          value={seg.baseHole.holeDiameter}
                          unit="mm"
                          min={0.3}
                          max={8}
                          step={0.05}
                          precision={2}
                          onChange={(v) => setBaseHole({ holeDiameter: v })}
                        />
                      </div>
                      <div className="row2">
                        {seg.baseHole.tubes !== 'inner' && (
                          <NumberField
                            label="Outer Setback"
                            value={seg.baseHole.holeDistance}
                            unit="mm"
                            min={0.5}
                            max={300}
                            step={0.5}
                            precision={1}
                            tooltip="Distance from the outer tube's proximal end (the gearbox end) to the hole centre. At least the hole radius + 0.4 mm, so the hole never breaks through the end."
                            onChange={(v) => setBaseHole({ holeDistance: v })}
                          />
                        )}
                        {seg.baseHole.tubes !== 'outer' && (
                          <NumberField
                            label="Inner Setback"
                            value={seg.baseHole.innerHoleDistance ?? seg.baseHole.holeDistance}
                            unit="mm"
                            min={0.5}
                            max={300}
                            step={0.5}
                            precision={1}
                            tooltip="Distance from the inner tube's proximal end (the gearbox end) to the hole centre. At least the hole radius + 0.4 mm, so the hole never breaks through the end."
                            onChange={(v) => setBaseHole({ innerHoleDistance: v })}
                          />
                        )}
                      </div>
                      <div className="row2">
                        <NumberField
                          label="Clocking Angle"
                          value={seg.baseHole.angleDeg}
                          unit="deg"
                          min={-180}
                          max={180}
                          step={15}
                          precision={0}
                          tooltip="0° aligns with the notch cut plane; 90° pierces the lateral walls."
                          onChange={(v) => setBaseHole({ angleDeg: v })}
                        />
                      </div>
                      <div className="help-text" style={{ marginTop: 6 }}>
                        {solid.length === 0
                          ? 'Complete the design to place the hole.'
                          : solid
                              .map((s) =>
                                `${s.tube}: solid end ${Number.isFinite(s.firstCut) ? s.firstCut.toFixed(1) : '—'} mm` +
                                  (s.placed
                                    ? (() => {
                                        const sb = baseHoleSetback(seg, s.tube);
                                        return sb.raised
                                          ? ` · hole centre raised to ${sb.used.toFixed(1)} mm (min. radius + 0.4 mm)`
                                          : ` · hole centre ${sb.used.toFixed(1)} mm`;
                                      })()
                                    : s.skipped ? ' · does not fit, lengthen the solid end or move the hole' : ' · not selected'),
                              )
                              .join(' · ')}
                      </div>
                    </div>
                  );
                })()}
              </Collapsible>
            </>
          )}

          {tab === 'limits' && (
            <>
              {res && (
                <Collapsible title="Design Performance" ordinal="01">
                  <div className="metric-grid">
                    <div className="metric">
                      <div className="v mono">{(res.rmsError * seg.activeLength).toFixed(2)} mm ({(res.rmsError * 100).toFixed(1)}%)</div>
                      <div className="l">RMS shape error</div>
                    </div>
                    <div className="metric">
                      <div className="v mono">{fmt.mm(res.tipError)}</div>
                      <div className="l">Tip position error</div>
                    </div>
                    <div className="metric">
                      <div className="v mono" style={{ color: peakStrainUtil > 1 ? 'var(--error)' : undefined }}>
                        {fmt.pct(peakStrainUtil)}
                      </div>
                      <div className="l">Peak strain util.</div>
                    </div>
                    <div className="metric">
                      <div className="v mono">{fmt.mm(res.qDesign)}</div>
                      <div className="l">Design stroke q</div>
                    </div>
                    <div className="metric">
                      <div className="v mono" style={{ color: peakBucklingRatio > 1 ? 'var(--error)' : undefined }}>
                        {peakBucklingRatio > 0 ? `${peakBucklingRatio.toFixed(2)}×` : '—'}
                      </div>
                      <div className="l">Max buckling h/h_crit</div>
                    </div>
                    <div className="metric">
                      <div className="v mono">{res.tauDesign.toFixed(2)} N</div>
                      <div className="l">Inner tension τ</div>
                    </div>
                  </div>
                </Collapsible>
              )}

              <Collapsible title="Constraints & Print Bed" ordinal={res ? '02' : '01'}>
                <div className="row2">
                  <NumberField
                    label="Safety Factor"
                    value={seg.safetyFactor}
                    min={0.5}
                    max={5}
                    step={0.05}
                    precision={2}
                    tooltip="Divides material recoverable strain limit (1.0 = full allowable strain)."
                    onChange={(v) => set({ safetyFactor: v })}
                  />
                  <NumberField
                    label="Min Backbone"
                    value={seg.minBackbone}
                    unit="mm"
                    min={0.05}
                    max={5}
                    step={0.05}
                    precision={2}
                    tooltip="Minimum residual uncut wall thickness opposite each notch."
                    onChange={(v) => set({ minBackbone: v })}
                  />
                </div>
                <div className="row2">
                  <NumberField
                    label="Max Depth / OD"
                    value={seg.maxDepthFrac * 100}
                    unit="%"
                    min={20}
                    max={98}
                    step={1}
                    precision={0}
                    onChange={(v) => set({ maxDepthFrac: v / 100 })}
                  />
                  <NumberField
                    label="Min Radial Clear."
                    value={seg.minClearance}
                    unit="mm"
                    min={0}
                    max={2}
                    step={0.02}
                    precision={2}
                    onChange={(v) => set({ minClearance: v })}
                  />
                </div>
                <div className="row2">
                  <NumberField
                    label="Notch Corner Radius"
                    value={seg.notchCornerRadius ?? 0}
                    unit="mm"
                    min={0}
                    max={2}
                    step={0.05}
                    precision={2}
                    tooltip="Fillet at the four corners of each notch window, where the backbone meets the notch face. Lowers the stress peak there and stops the laser dwelling in a sharp corner. 0 = sharp."
                    onChange={(v) => set({ notchCornerRadius: Math.max(0, v) })}
                  />
                </div>
                <Toggle
                  label="Strict fabrication checks"
                  checked={project.settings.strictFabrication}
                  onChange={(v) => onUpdateProject((p) => ({ ...p, settings: { ...p.settings, strictFabrication: v } }))}
                  hint="Treat thin walls/ribs as blocking errors"
                />
                <div className="row2" style={{ marginTop: 8 }}>
                  <NumberField
                    label="Print Bed Width"
                    value={project.settings.bedWidth}
                    unit="mm"
                    min={50}
                    max={1000}
                    step={10}
                    precision={0}
                    onChange={(v) => onUpdateProject((p) => ({ ...p, settings: { ...p.settings, bedWidth: v } }))}
                  />
                  <NumberField
                    label="Print Bed Depth"
                    value={project.settings.bedHeight}
                    unit="mm"
                    min={50}
                    max={1000}
                    step={10}
                    precision={0}
                    onChange={(v) => onUpdateProject((p) => ({ ...p, settings: { ...p.settings, bedHeight: v } }))}
                  />
                </div>
              </Collapsible>

              {res && (res.errors.length > 0 || res.warnings.length > 0) && (
                <Collapsible
                  title="Segment Diagnostics"
                  ordinal={res ? '03' : '02'}
                  badge={
                    <span className={`chip ${res.errors.length ? 'err' : 'warn'}`}>
                      {res.errors.length + res.warnings.length}
                    </span>
                  }
                >
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {res.errors.map((e, k) => (
                      <div key={`e${k}`} className="callout err">{e}</div>
                    ))}
                    {res.warnings.map((w, k) => (
                      <div key={`w${k}`} className="callout warn">{w}</div>
                    ))}
                  </div>
                  <div style={{ marginTop: 8 }}>
                    <Button size="xs" icon="alert" onClick={onOpenDiagnostics}>
                      Open Diagnostics Drawer
                    </Button>
                  </div>
                </Collapsible>
              )}
            </>
          )}
        </div>
      </div>
    </aside>
  );
}
