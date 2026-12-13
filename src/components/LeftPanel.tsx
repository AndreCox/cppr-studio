import type { Project, RobotResult } from '../core/types';
import { Icon, IconButton, Stat } from './ui';
import { SEGMENT_COLORS as COLORS } from '../lib/colors';

interface Props {
  project: Project;
  result: RobotResult;
  selectedId: string;
  onSelect: (id: string) => void;
  onAdd: () => void;
  onDuplicate: (id: string) => void;
  onDelete: (id: string) => void;
  onMove: (id: string, dir: -1 | 1) => void;
  onToggleEnabled: (id: string) => void;
  onCollapse: () => void;
}

export function LeftPanel({
  project,
  result,
  selectedId,
  onSelect,
  onAdd,
  onDuplicate,
  onDelete,
  onMove,
  onToggleEnabled,
  onCollapse,
}: Props) {
  const tip = result.worldShape[result.worldShape.length - 1] ?? [0, 0, 0];
  const totalNotches = result.segments.reduce((s, r) => s + r.notches.length, 0);
  const maxStrain = Math.max(
    0,
    ...result.segments.flatMap((r) => r.notches.map((n) => n.strainUtilisation)),
  );
  const enabledCount = project.segments.filter((s) => s.enabled).length;

  return (
    <aside className="sidebar left" aria-label="Assembly Tree">
      <div className="panel-head">
        <span className="panel-title">Assembly ({project.segments.length})</span>
        <div className="panel-head-actions">
          <IconButton icon="plus" label="Add distal segment" size="sm" onClick={onAdd} />
          <IconButton icon="chevronLeft" label="Collapse assembly panel" size="sm" onClick={onCollapse} />
        </div>
      </div>

      <div className="sidebar-scroll">
        <div className="suite-card">
          <div className="suite-card-head">
            <span className="suite-card-title">Segments</span>
            <span className="suite-ordinal">01</span>
          </div>
          <div className="seg-list">
          {project.segments.map((seg, i) => {
            const res = result.segments.find((r) => r.segmentId === seg.id);
            const isSel = seg.id === selectedId;
            const tone = !seg.enabled
              ? 'gray'
              : res?.errors.length
                ? 'err'
                : res?.warnings.length
                  ? 'warn'
                  : 'ok';
            const statusLabel = !seg.enabled
              ? 'off'
              : res?.errors.length
                ? 'error'
                : res?.warnings.length
                  ? 'warn'
                  : 'ok';

            return (
              <div
                key={seg.id}
                role="button"
                tabIndex={0}
                className={`seg-item ${isSel ? 'selected' : ''} ${!seg.enabled ? 'disabled' : ''}`}
                onClick={() => onSelect(seg.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelect(seg.id);
                  }
                }}
              >
                <div className="seg-top">
                  <span className="seg-dot" style={{ background: COLORS[i % COLORS.length] }} />
                  <div className="grow" style={{ minWidth: 0 }}>
                    <div className="seg-name nowrap-ellipsis">{seg.name}</div>
                    <div className="seg-spec mono">
                      {seg.notches}n · {seg.activeLength.toFixed(0)} mm · Ø{seg.outerTube.od.toFixed(1)}
                    </div>
                  </div>
                  <span className={`chip ${tone}`}>{statusLabel}</span>
                </div>

                {isSel && (
                  <div className="seg-actions" onClick={(e) => e.stopPropagation()}>
                    <button
                      type="button"
                      className={`btn xs ${seg.enabled ? 'on' : 'ghost'}`}
                      onClick={() => onToggleEnabled(seg.id)}
                      title={seg.enabled ? 'Disable segment in assembly' : 'Enable segment in assembly'}
                    >
                      {seg.enabled ? 'Enabled' : 'Disabled'}
                    </button>
                    <div className="grow" />
                    {project.segments.length > 1 && (
                      <>
                        <IconButton icon="arrowUp" label="Move proximal" size="sm" disabled={i === 0} onClick={() => onMove(seg.id, -1)} />
                        <IconButton icon="arrowDown" label="Move distal" size="sm" disabled={i === project.segments.length - 1} onClick={() => onMove(seg.id, 1)} />
                      </>
                    )}
                    <IconButton icon="copy" label="Duplicate segment" size="sm" onClick={() => onDuplicate(seg.id)} />
                    {project.segments.length > 1 && (
                      <IconButton icon="trash" label="Delete segment" size="sm" variant="danger" onClick={() => onDelete(seg.id)} />
                    )}
                  </div>
                )}
              </div>
            );
          })}

          <button type="button" className="add-seg" onClick={onAdd}>
            <Icon name="plus" className="sm" /> Add distal segment
          </button>
          </div>
        </div>

        <div className="suite-card">
          <div className="suite-card-head">
            <span className="suite-card-title">
              Assembly Summary {enabledCount !== project.segments.length ? `(${enabledCount} active)` : ''}
            </span>
            <span className="suite-ordinal">02</span>
          </div>
          <div className="robot-stats">
            <Stat label="Active length" value={`${result.totalLength.toFixed(0)} mm`} />
            <Stat label="Notches" value={totalNotches} />
            <Stat label="Tip Z reach" value={`${tip[2].toFixed(1)} mm`} />
            <Stat label="Peak strain" value={`${(maxStrain * 100).toFixed(0)}%`} />
          </div>
        </div>
      </div>
    </aside>
  );
}
