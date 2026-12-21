import { useMemo, useState } from 'react';
import type { Project, RobotResult, SegmentConfig, SegmentResult } from '../core/types';
import { buildAssemblyStl, buildSegmentTubes, type SegmentFab, type TubeBuild } from '../core/fab/build';
import { meshToStlBinary } from '../core/fab/tubeMesh';
import { buildAssemblyStepInputs, tubeToStepInput, type StepTubeInput } from '../core/export/stepOcct';
import { exportDetailedStep } from '../lib/stepExport';
import { effectiveTransmissionPattern, transmissionDesign } from '../core/fab/transmission';
import { buildLaserPatterns, patternCutCount, patternToDxf, patternToSvg, type TubePattern } from '../core/fab/patterns';
import { tubeToRt1000Gcode } from '../core/export/gcodeRt1000';
import { useLaserGcodeSettings } from '../state/useLaserGcodeSettings';
import { buildReportHtml, designJson, notchesCsv } from '../core/export/report';
import { Button, Chip, Collapsible, Icon, NumberField, SelectField, Toggle } from './ui';
import { downloadBlob, downloadText, makeZip, slugify, type ZipEntry } from '../lib/files';

interface Props {
  project: Project;
  result: RobotResult;
  onToast?: (text: string, tone?: 'ok' | 'err') => void;
  onExportReport?: () => void;
}

interface Row {
  cfg: SegmentConfig;
  res: SegmentResult;
  active: SegmentFab;
  full: SegmentFab;
}

export function FabricateView({ project, result, onToast, onExportReport }: Props) {
  const rows: Row[] = useMemo(() => {
    const out: Row[] = [];
    for (const cfg of project.segments) {
      if (!cfg.enabled) continue;
      const res = result.segments.find((r) => r.segmentId === cfg.id);
      if (!res || !res.designState) continue;
      const active = buildSegmentTubes(cfg, res, { includeTransmission: false });
      const hasFullExtras =
        cfg.transmission.length > 0 ||
        (cfg.outerExtension ?? 0) > 0 ||
        (cfg.innerExtension ?? 0) > 0 ||
        Boolean(cfg.transmission.coupler?.enabled && cfg.transmission.coupler.length > 0);
      const full = hasFullExtras ? buildSegmentTubes(cfg, res, { includeTransmission: true }) : active;
      out.push({ cfg, res, active, full });
    }
    return out;
  }, [project, result]);

  const patterns = useMemo(
    () => rows.flatMap((r) => buildLaserPatterns(r.cfg, r.res, true)),
    [rows],
  );
  const slug = slugify(project.name);
  const laser = useLaserGcodeSettings();
  const cfgForPattern = (p: TubePattern) => rows.find((r) => p.key === `${r.cfg.id}-${p.tube}`)?.cfg;
  const gcodeFor = (p: TubePattern) =>
    tubeToRt1000Gcode(p, laser.settings, { projectName: project.name, cutType: cfgForPattern(p)?.cutType });
  const gcodeName = (p: TubePattern) => `${slug}_${p.tube}_${slugify(p.label)}_RT1000.nc`;
  const gcodeWarnings = useMemo(() => {
    const all = new Set<string>();
    for (const p of patterns) {
      for (const w of tubeToRt1000Gcode(p, laser.settings, { cutType: rows.find((r) => p.key === `${r.cfg.id}-${p.tube}`)?.cfg.cutType }).warnings) {
        all.add(w);
      }
    }
    return [...all];
  }, [patterns, rows, laser.settings]);
  const downloadGcode = (p: TubePattern) => {
    const prog = gcodeFor(p);
    downloadText(gcodeName(p), prog.gcode, 'text/plain');
    onToast?.(
      `${p.label}: ${prog.stats.cuts} pierces, ${(prog.stats.cutLength / 1000).toFixed(2)} m cut, ` +
        `${(prog.stats.rapidY / 1000).toFixed(2)} m rotary rapids${prog.warnings.length ? ` · ${prog.warnings.length} warning(s)` : ''}`,
      prog.warnings.length ? 'err' : 'ok',
    );
  };
  const totalTriangles = useMemo(
    () => rows.reduce((a, r) => a
      + r.active.outer.mesh.triangles.length / 3 + r.active.inner.mesh.triangles.length / 3
      + r.full.outer.mesh.triangles.length / 3 + r.full.inner.mesh.triangles.length / 3, 0),
    [rows],
  );
  const bedW = Math.max(40, project.settings.bedWidth || 200);
  const bedH = Math.max(40, project.settings.bedHeight || 200);

  const tipPlate = useMemo(
    () => (rows.length ? buildAssemblyStl(rows.map((r) => ({ cfg: r.cfg, res: r.res, fab: r.active })), `${project.name} — tip only`, bedW, bedH) : null),
    [rows, project.name, bedW, bedH],
  );

  /** All complete tubes on one (print-oriented) build plate. Built lazily because it is large. */
  const buildCompletePlate = () =>
    rows.length
      ? buildAssemblyStl(rows.map((r) => ({ cfg: r.cfg, res: r.res, fab: r.full })), `${project.name} — complete`, bedW, bedH)
      : null;

  const downloadCompletePlate = () => {
    if (busy) return;
    setBusy(true);
    try {
      const p = buildCompletePlate();
      if (!p) return;
      if (p.overflow) {
        onToast?.(`Complete plate exceeds ${bedW}×${bedH} mm bed — consider splitting long tubes`, 'err');
      }
      downloadBlob(`${slug}_complete_print_plate.stl`, new Blob([p.content as unknown as BlobPart], { type: 'model/stl' }));
    } finally {
      setBusy(false);
    }
  };

  const disabled = !result.ok || rows.length === 0;
  const [busy, setBusy] = useState(false);

  const downloadStl = (row: Row, which: 'outer' | 'inner', full: boolean) => {
    const fab = full ? row.full : row.active;
    const tube = which === 'outer' ? fab.outer : fab.inner;
    const name = `${slug}_${slugify(row.cfg.name)}_${which}${full ? '_complete' : '_active'}.stl`;
    downloadBlob(name, new Blob([meshToStlBinary(tube.mesh, tube.label, tube.od / 2) as unknown as BlobPart], { type: 'model/stl' }));
  };

  const [stepProgress, setStepProgress] = useState<{ stage: string; done: number; total: number } | null>(null);
  const [stepError, setStepError] = useState<string | null>(null);

  const stepTube = (row: Row, tube: TubeBuild, zOffset = 0, rollDeg = 0): StepTubeInput =>
    tubeToStepInput(tube.label, tube, row.cfg.tipFeature, zOffset, rollDeg);

  const stepParts = (): StepTubeInput[] => buildAssemblyStepInputs(rows);

  const downloadStep = async (row: Row, which: 'outer' | 'inner', full = true) => {
    if (busy) return;
    setBusy(true);
    setStepError(null);
    setStepProgress({ stage: 'Loading CAD kernel', done: 0, total: 1 });
    try {
      const fab = full ? row.full : row.active;
      const tube = which === 'outer' ? fab.outer : fab.inner;
      const parts = [stepTube(row, tube)];
      const suffix = full ? '' : '_tip';
      const name = `${slug}_${slugify(row.cfg.name)}_${which}${suffix}.step`;
      const bytes = await exportDetailedStep(parts, name, (stage, done, total) => setStepProgress({ stage, done, total }));
      downloadBlob(name, new Blob([bytes as unknown as BlobPart], { type: 'model/step' }));
      onToast?.(`Exported ${name}`, 'ok');
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Could not build the STEP model.';
      setStepError(msg);
      onToast?.(msg, 'err');
    } finally {
      setStepProgress(null);
      setBusy(false);
    }
  };

  const downloadAssemblyStep = async () => {
    if (busy) return;
    setBusy(true);
    setStepError(null);
    setStepProgress({ stage: 'Loading CAD kernel', done: 0, total: 1 });
    try {
      const parts = stepParts();
      const name = `${slug}_robot_parts.step`;
      const bytes = await exportDetailedStep(parts, name, (stage, done, total) => setStepProgress({ stage, done, total }));
      downloadBlob(name, new Blob([bytes as unknown as BlobPart], { type: 'model/step' }));
      onToast?.(`Exported ${name}`, 'ok');
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Could not build the STEP model.';
      setStepError(msg);
      onToast?.(msg, 'err');
    } finally {
      setStepProgress(null);
      setBusy(false);
    }
  };

  const downloadAll = async () => {
    if (busy) return;
    setBusy(true);
    setStepError(null);
    try {
      const entries: ZipEntry[] = [];
      for (const row of rows) {
        for (const which of ['outer', 'inner'] as const) {
          const activeTube = which === 'outer' ? row.active.outer : row.active.inner;
          entries.push({
            name: `stl/${slug}_${slugify(row.cfg.name)}_${which}_active.stl`,
            content: meshToStlBinary(activeTube.mesh, activeTube.label, activeTube.od / 2),
          });
          setStepProgress({ stage: `Building ${row.cfg.name} ${which} tip STEP`, done: 0, total: 1 });
          const tipStepBytes = await exportDetailedStep(
            [stepTube(row, activeTube)],
            `${slug}_${slugify(row.cfg.name)}_${which}_tip.step`,
            (stage, done, total) => setStepProgress({ stage, done, total }),
          );
          entries.push({
            name: `step/${slug}_${slugify(row.cfg.name)}_${which}_tip.step`,
            content: tipStepBytes,
          });

          const ft = which === 'outer' ? row.full.outer : row.full.inner;
          if (row.full !== row.active) {
            entries.push({
              name: `stl/${slug}_${slugify(row.cfg.name)}_${which}_complete.stl`,
              content: meshToStlBinary(ft.mesh, ft.label, ft.od / 2),
            });
            setStepProgress({ stage: `Building ${row.cfg.name} ${which} STEP`, done: 0, total: 1 });
            const stepBytes = await exportDetailedStep(
              [stepTube(row, ft)],
              `${slug}_${slugify(row.cfg.name)}_${which}.step`,
              (stage, done, total) => setStepProgress({ stage, done, total }),
            );
            entries.push({
              name: `step/${slug}_${slugify(row.cfg.name)}_${which}.step`,
              content: stepBytes,
            });
          } else {
            entries.push({
              name: `step/${slug}_${slugify(row.cfg.name)}_${which}.step`,
              content: tipStepBytes,
            });
          }
        }
      }

      if (tipPlate) entries.push({ name: `stl/${slug}_tip_print_plate.stl`, content: tipPlate.content });
      const completePlate = buildCompletePlate();
      if (completePlate) entries.push({ name: `stl/${slug}_complete_print_plate.stl`, content: completePlate.content });
      entries.push({ name: `laser/${slug}_patterns.svg`, content: patternToSvg(patterns, project.name, 'Unrolled notch and transmission patterns') });
      entries.push({ name: `laser/${slug}_patterns.dxf`, content: patternToDxf(patterns) });
      for (const p of patterns) entries.push({ name: `laser/${gcodeName(p)}`, content: gcodeFor(p).gcode });
      entries.push({ name: `docs/${slug}_design_report.html`, content: buildReportHtml(project, result) });
      entries.push({ name: `docs/${slug}_notch_schedule.csv`, content: notchesCsv(project, result) });
      entries.push({ name: `${slug}_design.json`, content: designJson(project, result) });
      entries.push({ name: 'README.txt', content: readme(project.name, rows) });
      downloadBlob(`${slug}_cppr_package.zip`, await makeZip(entries));
      onToast?.('Exported full fabrication archive (.zip)', 'ok');
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Failed to build fabrication archive.';
      setStepError(msg);
      onToast?.(msg, 'err');
    } finally {
      setStepProgress(null);
      setBusy(false);
    }
  };

  return (
    <div className="fab-scroll">
      <div className="fab-hero">
        <div className="flex" style={{ justifyContent: 'space-between', alignItems: 'flex-start', gap: 16 }}>
          <div>
            <h2>Fabricate this robot</h2>
            <p>
              Every file is generated from the same model and notch schedule. Print the complete tubes or just the notched tip sections, or laser-cut the
              unrolled patterns from tube stock. Check the strain and clearance warnings before committing material.
            </p>
          </div>
          <div className="flex gap6">
            <Button variant="primary" icon="package" onClick={downloadAll} disabled={disabled || busy} title="All complete and tip tubes, both build plates, laser SVG/DXF and RT1000 G-code, report, CSV and project JSON">{busy ? 'Preparing…' : 'Download everything (.zip)'}</Button>
          </div>
        </div>
        <div className="pill-row" style={{ marginTop: 10 }}>
          <Chip tone={result.ok ? 'ok' : 'err'} icon={result.ok ? 'check' : 'error'}>{result.ok ? 'Design complete' : `${result.errors.length} blocking issue${result.errors.length === 1 ? '' : 's'}`}</Chip>
          <Chip tone="gray" icon="cube">{rows.length} tube pair{rows.length === 1 ? '' : 's'}</Chip>
          <Chip tone="gray" icon="layers">{rows.length * 4} STLs · STEP · 2 plates</Chip>
          <Chip tone="gray" icon="zap">{patterns.reduce((a, p) => a + patternCutCount(p), 0)} laser cuts</Chip>
        </div>
      </div>

      {disabled && (
        <div className="callout err" style={{ maxWidth: 900, marginBottom: 14 }}>
          <b>Fix the design before exporting.</b> {result.errors[0] ?? 'No segment could be designed.'}
        </div>
      )}

      {stepProgress && (
        <div className="callout info" style={{ maxWidth: 1120, marginBottom: 14, display: 'flex', alignItems: 'center', gap: 10 }}>
          <span className="spinner" />
          <span>
            <b>Preparing CAD STEP…</b> {stepProgress.stage}
            {stepProgress.total > 1 ? ` (${Math.min(stepProgress.done, stepProgress.total)}/${stepProgress.total})` : ''}
          </span>
        </div>
      )}
      {stepError && (
        <div className="callout err" style={{ maxWidth: 1120, marginBottom: 14 }}>
          <b>STEP export failed.</b> {stepError}
        </div>
      )}

      <div className="fab-grid">
        <div className="fab-card">
          <div className="flex" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
            <h3><Icon name="cube" /> 3D printing</h3>
            <span className="suite-ordinal">01</span>
          </div>
          <p>
            Print each tube horizontally with the layers running along the axis. <b>Complete tube</b> files include the transmission
            section <b>and</b> the active notch pattern; solid proximal extensions are part of the complete tube. <b>Tip-only</b>
            files omit the transmission. Align the distal tips when assembling; the inner handle then protrudes behind the base.
          </p>
          {tipPlate && (() => {
            const usedW = Math.max(55, ...tipPlate.layout.map((l) => l.x + l.width)) + 22;
            const usedH = Math.max(60, ...tipPlate.layout.map((l) => l.y + l.height)) + 5;
            return (
              <>
                <svg viewBox={`0 0 ${usedW} ${usedH}`} style={{ width: '100%', height: 150, background: 'var(--canvas-bg)', border: '1px solid var(--border)', borderRadius: 7 }}>
                  {tipPlate.layout.map((l, i) => (
                    <g key={i}>
                      <rect x={l.x} y={l.y} width={Math.max(1.2, l.width)} height={Math.max(1.2, Math.min(bedH, l.height))} fill={i % 2 ? '#cce0f5' : '#dbeafe'} stroke="#005eb8" strokeWidth={0.4} rx={Math.min(1, l.width / 4)} />
                    </g>
                  ))}
                  <text x={4} y={usedH - 3} fontSize={Math.max(2.5, usedW * 0.025)} fill="#94a3b8">{tipPlate.layout.length} tip parts · print-oriented · bed {bedW} × {bedH} mm</text>
                </svg>
                {tipPlate.overflow && (
                  <div className="callout warn" style={{ fontSize: 10.5 }}>
                    Tip-only build plate overflows {bedW} × {bedH} mm print bed. Adjust bed size in Inspector → Limits or export individual parts.
                  </div>
                )}
              </>
            );
          })()}
          <div className="fab-list">
            {rows.map((r) => {
              const txO = transmissionDesign(r.cfg, 'outer').meta;
              const txI = transmissionDesign(r.cfg, 'inner').meta;
              const nSlots = txO.slotCount + txI.slotCount;
              const minFeature = Math.min(txO.minFeature || 99, txI.minFeature || 99);
              return (
                <div className="fab-item" key={r.cfg.id} style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
                  <div className="flex" style={{ gap: 8 }}>
                    <div className="grow" style={{ minWidth: 0 }}>
                      <div className="fab-item-title">{r.cfg.name}</div>
                      <div className="faint tiny">
                        tip {r.active.outer.totalLength.toFixed(0)} mm · full outer {r.full.outer.totalLength.toFixed(0)} mm
                        {r.full.inner.totalLength !== r.full.outer.totalLength ? ` · full inner ${r.full.inner.totalLength.toFixed(0)} mm` : ''}
                        {r.full.outerExtension > 0 ? ` · +${r.full.outerExtension} solid outer` : ''}
                        {r.full.innerExtension > 0 ? ` · +${r.full.innerExtension} solid inner` : ''}
                        {nSlots > 0 ? ` · ${nSlots} transmission ${txO.pattern === 'planar' || txI.pattern === 'planar' ? 'windows' : txO.pattern === 'cardan_oval' || txI.pattern === 'cardan_oval' ? 'oval cutouts' : 'slots'}` : r.cfg.transmission.pattern === 'solid' ? ' · solid transmission' : ''}{r.cfg.tipFeature?.enabled ? ` · +${r.cfg.tipFeature.extension} tip cross-pin` : ''}
                      </div>
                    </div>
                  </div>
                  <SectionMap
                    tube="Outer"
                    extension={r.full.outerExtension}
                    transmission={r.cfg.transmission.length}
                    active={r.res.activeTubeLength}
                    flex={effectiveTransmissionPattern(r.cfg, 'outer') !== 'solid'}
                    tipExtension={r.cfg.tipFeature?.enabled ? r.cfg.tipFeature.extension : 0}
                  />
                  <SectionMap
                    tube="Inner"
                    extension={r.full.innerExtension}
                    transmission={r.cfg.transmission.length}
                    active={r.res.activeTubeLength}
                    flex={effectiveTransmissionPattern(r.cfg, 'inner') !== 'solid'}
                    tipExtension={r.cfg.tipFeature?.enabled ? r.cfg.tipFeature.extension : 0}
                  />
                  <div className="flex gap4" style={{ justifyContent: 'space-between' }}>
                    <span className="faint tiny" style={{ width: 116, lineHeight: 1.25 }}>
                      Complete tube<br /><span style={{ fontSize: 9 }}>+ transmission{ r.cfg.innerExtension > 0 ? ' + handle' : ''}</span>
                    </span>
                    <div className="flex gap4">
                      <Button size="xs" variant="primary" disabled={disabled} onClick={() => downloadStl(r, 'outer', true)}>Outer STL</Button>
                      <Button size="xs" variant="primary" disabled={disabled} onClick={() => downloadStl(r, 'inner', true)}>Inner STL</Button>
                      <Button size="xs" variant="ghost" disabled={disabled || busy} onClick={() => void downloadStep(r, 'outer', true)}>Outer STEP</Button>
                      <Button size="xs" variant="ghost" disabled={disabled || busy} onClick={() => void downloadStep(r, 'inner', true)}>Inner STEP</Button>
                    </div>
                  </div>
                  <div className="flex gap4" style={{ justifyContent: 'space-between' }}>
                    <span className="faint tiny" style={{ width: 116, lineHeight: 1.25 }}>
                      Tip only<br /><span style={{ fontSize: 9 }}>no transmission</span>
                    </span>
                    <div className="flex gap4">
                      <Button size="xs" disabled={disabled} onClick={() => downloadStl(r, 'outer', false)}>Outer STL</Button>
                      <Button size="xs" disabled={disabled} onClick={() => downloadStl(r, 'inner', false)}>Inner STL</Button>
                      <Button size="xs" variant="ghost" disabled={disabled || busy} onClick={() => void downloadStep(r, 'outer', false)}>Outer STEP</Button>
                      <Button size="xs" variant="ghost" disabled={disabled || busy} onClick={() => void downloadStep(r, 'inner', false)}>Inner STEP</Button>
                    </div>
                  </div>
                  {nSlots > 0 && minFeature < 0.4 && (
                    <div className="tiny" style={{ color: '#b45309' }}>
                      Smallest transmission feature {minFeature.toFixed(2)} mm — below a typical FDM nozzle. Increase the kerf/pitch or use laser cutting.
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          <div className="actions">
            <Button size="sm" variant="primary" icon="download" onClick={downloadCompletePlate} disabled={busy}>{busy ? 'Preparing…' : 'Complete build plate'}</Button>
            {tipPlate && <Button size="sm" icon="download" onClick={() => downloadBlob(`${slug}_tip_print_plate.stl`, new Blob([tipPlate.content as unknown as BlobPart], { type: 'model/stl' }))}>Tip-only build plate</Button>}
            <Button size="sm" variant="ghost" icon="package" onClick={downloadAll} disabled={disabled || busy}>{busy ? 'Preparing…' : 'Everything (.zip)'}</Button>
            <span className="meta">{Math.round(totalTriangles).toLocaleString()} triangles total</span>
          </div>
          <p className="meta">
            The <b>active bending section is the notched tip</b>; the long proximal section is the transmission that reaches back to the base.
            The section maps show handle (purple), solid transmission (grey), flex transmission (blue), active notches (orange) and the optional tip cross-pin extension (green).
            The <b>complete-tube</b> STL includes all of it; the <b>tip-only</b> STL omits the transmission and handle.
          </p>
        </div>

        <div className="fab-card">
          <div className="flex" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
            <h3><Icon name="zap" /> Laser cutting</h3>
            <span className="suite-ordinal">02</span>
          </div>
          <p>Unrolled 1:1 pattern of every notch and transmission slot, with a cut/reference layer. Trace the rectangles through the wall.</p>
          <div className="fab-list">
            {patterns.map((p) => (
              <div className="fab-item" key={p.key}>
                <div className="grow" style={{ minWidth: 0 }}>
                  <div className="fab-item-title">{p.label}</div>
                  <div className="faint tiny">⌀{(p.radius * 2).toFixed(2)} mm · {patternCutCount(p)} cuts · {p.length.toFixed(0)} mm</div>
                </div>
                <div className="flex gap4">
                  <Button size="xs" onClick={() => downloadText(`${slug}_${p.tube}_${slugify(p.label)}.svg`, patternToSvg([p], project.name, p.label), 'image/svg+xml')}>SVG</Button>
                  <Button size="xs" variant="ghost" onClick={() => downloadText(`${slug}_${p.tube}_${slugify(p.label)}.dxf`, patternToDxf([p]), 'application/dxf')}>DXF</Button>
                  <Button size="xs" variant="ghost" onClick={() => downloadGcode(p)} title="Preco RT1000 / AcuNav II G-code with fitted hole arcs">G-code</Button>
                </div>
              </div>
            ))}
          </div>
          <div className="actions">
            <Button size="sm" icon="download" onClick={() => downloadText(`${slug}_patterns.svg`, patternToSvg(patterns, project.name, 'Unrolled notch and transmission patterns'), 'image/svg+xml')}>SVG (all)</Button>
            <Button size="sm" icon="download" onClick={() => downloadText(`${slug}_patterns.dxf`, patternToDxf(patterns), 'application/dxf')}>DXF (all)</Button>
            <Button size="sm" icon="download" disabled={patterns.length === 0} onClick={() => { for (const p of patterns) downloadGcode(p); }}>G-code (all)</Button>
          </div>
          <Collapsible title="Preco RT1000 G-code settings" defaultOpen={false}>
            <p className="meta" style={{ marginTop: 0 }}>
              One AcuNav II program per tube, in the same format as the rt1000-post converter: <code>G07.1A&lt;R&gt;</code> cylindrical
              interpolation, Y as arc length on the outer surface, and the <code>M74 / G4 / L6 / M96 / L5 … M97 / M75</code> wrapper on
              every cut. Notches and slots are cut in one piece across the seam. Cross-pin holes follow the exact unrolled hole, which is
              stretched around the tube, as a chain of G2 arcs within the arc tolerance. These settings are saved in this browser.
            </p>
            <div className="row3">
              <NumberField label="G53 X" value={laser.settings.g53X} step={0.1} precision={3} onChange={(v) => laser.update({ g53X: v })} />
              <NumberField label="G53 Z" value={laser.settings.g53Z} step={0.1} precision={3} onChange={(v) => laser.update({ g53Z: v })} />
              <NumberField label="G53 V" value={laser.settings.g53V} step={0.1} precision={3} onChange={(v) => laser.update({ g53V: v })} />
            </div>
            <div className="row3">
              <NumberField label="Pierce dwell" unit="s" value={laser.settings.pierceDelayS} min={0} max={10} step={0.05} precision={2} onChange={(v) => laser.update({ pierceDelayS: v })} />
              <NumberField label="Pierce L-code" value={laser.settings.pierceL} min={0} max={99} step={1} precision={0} onChange={(v) => laser.update({ pierceL: Math.round(v) })} />
              <NumberField label="Cut L-code" value={laser.settings.cutL} min={0} max={99} step={1} precision={0} onChange={(v) => laser.update({ cutL: Math.round(v) })} />
            </div>
            <div className="row3">
              <NumberField label="Kerf" unit="mm" value={laser.settings.kerf} min={0} max={1} step={0.005} precision={3} tooltip="Laser kerf width. Slots no wider than the kerf are cut as a single pass." onChange={(v) => laser.update({ kerf: v })} />
              <NumberField label="Arc tolerance" unit="mm" value={laser.settings.arcTolerance} min={0.0005} max={0.1} step={0.001} precision={4} tooltip="Maximum deviation of the hole arcs from the exact unrolled hole." onChange={(v) => laser.update({ arcTolerance: v })} />
              <NumberField label="Parting overlap" unit="mm" value={laser.settings.partingOverlap} min={0} max={5} step={0.05} precision={2} onChange={(v) => laser.update({ partingOverlap: v })} />
            </div>
            <SelectField
              label="X origin"
              value={laser.settings.xOrigin}
              options={[
                { value: 'tip', label: 'Distal tip (X0 at the tip, as in the Fusion setups)' },
                { value: 'proximal', label: 'Proximal end' },
              ]}
              onChange={(v) => laser.update({ xOrigin: v as 'tip' | 'proximal' })}
            />
            <div className="flex gap6" style={{ flexWrap: 'wrap', marginTop: 6 }}>
              <Toggle label="Kerf compensation (offset inward by kerf/2)" checked={laser.settings.kerfCompensation} onChange={(v) => laser.update({ kerfCompensation: v })} />
              <Toggle label="Split full circles into two 180° arcs" checked={laser.settings.splitFullCircles} onChange={(v) => laser.update({ splitFullCircles: v })} />
              <Toggle label="360° parting cut at the far end" checked={laser.settings.partingCut} onChange={(v) => laser.update({ partingCut: v })} />
            </div>
            <div className="actions">
              <Button size="xs" variant="ghost" onClick={laser.reset}>Reset to defaults</Button>
            </div>
          </Collapsible>
          {gcodeWarnings.length > 0 && (
            <div className="callout warn" style={{ marginTop: 4, fontSize: 10.5 }}>
              {gcodeWarnings.map((w) => <div key={w}>{w}</div>)}
            </div>
          )}
          <div className="callout" style={{ marginTop: 4, fontSize: 10.5 }}>
            Chord-cut designs show the outer window outline, but their flat notch floor needs a 4-axis/milling cut. Use the radial cut profile for a 3-axis laser.
          </div>
        </div>

        <div className="fab-card">
          <div className="flex" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
            <h3><Icon name="cube" /> CAD / STEP</h3>
            <span className="suite-ordinal">03</span>
          </div>
          <p>
            Export the complete tubes as a <b>detailed AP214 B-rep</b> with the actual notches, transmission slots and tip cross-pin
            holes cut into the wall. Each part is a separate solid body in millimetre units; use the STEP buttons on a complete tube
            for a single-part file, or export all parts as one multibody file.
          </p>
          <div className="actions">
            <Button size="sm" icon="download" onClick={() => void downloadAssemblyStep()} disabled={disabled || busy}>{busy ? 'Preparing…' : 'All parts STEP'}</Button>
          </div>
          <div className="meta">
            The STEP export runs OpenCascade (WebAssembly) and includes the real boolean-cut notch/slot geometry. The first export
            loads the CAD kernel (about 63 MB); later exports use the cached kernel. This can take a few seconds for a full set of
            transmission slots.
          </div>
        </div>

        <div className="fab-card">
          <div className="flex" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
            <h3><Icon name="file" /> Documentation</h3>
            <span className="suite-ordinal">04</span>
          </div>
          <p>A printable design report with the full notch schedule, strain table, shape comparison and fabrication notes.</p>
          <div className="actions">
            <Button size="sm" icon="external" onClick={() => openHtml(buildReportHtml(project, result))}>Open report</Button>
            <Button size="sm" icon="download" onClick={onExportReport ?? (() => downloadText(`${slug}_design_report.html`, buildReportHtml(project, result), 'text/html'))}>HTML</Button>
            <Button size="sm" icon="download" onClick={() => downloadText(`${slug}_notch_schedule.csv`, notchesCsv(project, result), 'text/csv')}>CSV</Button>
            <Button size="sm" icon="download" onClick={() => downloadText(`${slug}_design.json`, designJson(project, result), 'application/json')}>JSON</Button>
          </div>
          <div className="meta">Tip: use your browser's “Print → Save as PDF” on the report for a shareable document.</div>
        </div>
      </div>

      <div className="callout info" style={{ maxWidth: 900, marginTop: 14, fontSize: 11 }}>
        <b>Before you cut:</b> verify the actual wall thickness, modulus and strain limit of your stock; add a safety factor for surface finish and
        notch stress concentrations; deburr every cut edge; and prototype one tube pair before building a multi-segment device. The model assumes
        rigid uncut sections, pure bending at each notch, negligible friction, and no notch self-contact.
      </div>
    </div>
  );
}

function SectionMap({ tube, extension, transmission, active, flex, tipExtension = 0 }: {
  tube: string;
  extension: number;
  transmission: number;
  active: number;
  flex: boolean;
  tipExtension?: number;
}) {
  const total = Math.max(1, extension + transmission + active + tipExtension);
  const pct = (n: number) => `${(n / total) * 100}%`;
  return (
    <div>
      <div style={{ display: 'flex', height: 6, borderRadius: 3, overflow: 'hidden', background: '#e2e8f0' }}>
        {extension > 0 && <div style={{ width: pct(extension), background: '#a78bfa' }} title={`${tube} solid extension ${extension} mm`} />}
        <div style={{ width: pct(transmission), background: flex ? '#60a5fa' : '#94a3b8' }} title={`${tube} transmission ${transmission} mm (${flex ? 'flex' : 'solid'})`} />
        <div style={{ width: pct(active), background: '#fb923c' }} title={`${tube} active bending section ${active.toFixed(0)} mm`} />
        {tipExtension > 0 && <div style={{ width: pct(tipExtension), background: '#10b981' }} title={`${tube} tip cross-pin extension ${tipExtension} mm`} />}
      </div>
      <div className="faint" style={{ fontSize: 9.5, marginTop: 2 }}>
        {tube}: {extension > 0 ? `${extension} solid extension · ` : ''}{transmission} {flex ? 'flex' : 'solid'} transmission · {active.toFixed(0)} active{tipExtension > 0 ? ` · +${tipExtension} tip pin` : ''}
      </div>
    </div>
  );
}

function readme(name: string, rows: Row[]): string {
  const lines = [
    `CPPR Studio fabrication package`,
    `Project: ${name}`,
    `Generated: ${new Date().toISOString()}`,
    '',
    'Contents:',
    '  stl/    Binary STL files, print-oriented (tube axis along +Y, resting on the bed).',
    '          *_active.stl is the notched tip only (no transmission).',
    '          *_complete.stl is the complete tube: transmission slots + active notches (+ solid extensions).',
    '          *_tip_print_plate.stl lays out all tip-only tubes.',
    '          *_complete_print_plate.stl lays out all complete tubes (transmission + handles). Long tubes may need splitting.',
    '  step/   Analytical AP214 B-Rep STEP solids in mm (true boolean chord/radial notches, slots, and cross-pin bores).',
    '  laser/  Unrolled 1:1 SVG and DXF (AC1015) patterns. The red CUT layer includes active notches, slots, and pin holes.',
    '          *_RT1000.nc: Preco RT1000 / AcuNav II G-code per tube (G07.1A cylindrical interpolation, Y = arc length,',
    '          hole outlines as fitted G2 arcs). Check the G53 offsets and L-codes before running.',
    '          The pattern starts after each tube’s solid extension; align distal tips when assembling. Solid end sections are part of the complete tube.',
    '  docs/   Printable design report and the notch schedule as CSV.',
    '',
    'Segments:',
  ];
  for (const r of rows) {
    lines.push(
      `  - ${r.cfg.name}: L ${r.cfg.activeLength} mm, ${r.cfg.notches} notches, OD ${r.cfg.outerTube.od} / ${r.cfg.innerTube.od} mm, ` +
        `cut ${r.cfg.cutType}, q_design ${r.res.qDesign.toFixed(3)} mm, tau ${r.res.tauDesign.toFixed(2)} N` +
        (r.cfg.extensionFrom === 'base'
          ? `, tube ends ${r.cfg.outerExtension} / ${r.cfg.innerExtension} mm (outer / inner) behind the base`
          : `${r.cfg.innerExtension > 0 ? `, inner handle +${r.cfg.innerExtension} mm` : ''}` +
            `${(r.cfg.outerExtension ?? 0) > 0 ? `, outer solid extension +${r.cfg.outerExtension} mm` : ''}` +
            `${r.cfg.transmission.coupler.enabled ? `, +${r.cfg.transmission.coupler.length} mm solid proximal end section` : ''}`),
    );
  }
  lines.push(
    '',
    'Printing: lay each tube horizontally so the layers run along the tube axis. Complete-tube files include the transmission; tip-only files do not.',
    'Assembly: align the distal tips. The inner handle extension then protrudes behind the base.',
    'Laser: trace each rectangle outline through the wall. Radial-notch designs are 3-axis cuttable.',
    'Safety: this is a design aid. Validate strain, friction, tolerances and bonding with a prototype.',
  );
  return lines.join('\n');
}

function openHtml(html: string): void {
  const w = window.open('', '_blank');
  if (!w) {
    downloadText('cppr_report.html', html, 'text/html');
    return;
  }
  w.document.open();
  w.document.write(html);
  w.document.close();
}
