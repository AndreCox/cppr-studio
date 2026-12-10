import type { SegmentResult } from '../core/types';

interface Props {
  fraction: number;
  onChange: (fraction: number) => void;
  res?: SegmentResult;
  compact?: boolean;
  label?: string;
}

export function ActuationBar({ fraction, onChange, res, compact = false, label = 'Stroke' }: Props) {
  const qMm = res ? res.qDesign * fraction : null;
  const tauN = res ? res.tauDesign * fraction : null;
  return (
    <div className="actuation" title="Sweep push/pull actuation fraction (0 = straight, 1 = full design bend)">
      <span className="lbl">{label}</span>
      <input
        className="range"
        type="range"
        min={-0.6}
        max={1.2}
        step={0.01}
        value={fraction}
        onChange={(e) => onChange(Number(e.target.value))}
        aria-label="Actuation stroke fraction"
      />
      <span className="val mono" title={tauN !== null ? `Inner-tube tension ≈ ${tauN.toFixed(2)} N` : undefined}>
        {qMm !== null ? `${qMm >= 0 ? '+' : ''}${qMm.toFixed(2)} mm` : `${Math.round(fraction * 100)}%`}
      </span>
      {!compact && tauN !== null && (
        <span className="actuation-tau mono">
          {`${tauN.toFixed(1)} N`}
        </span>
      )}
      <button
        type="button"
        className={`btn xs ghost ${Math.abs(fraction) < 1e-3 ? 'on' : ''}`}
        onClick={() => onChange(0)}
        title="Reset to neutral straight configuration"
      >
        0%
      </button>
      <button
        type="button"
        className={`btn xs ghost ${Math.abs(fraction - 1) < 1e-3 ? 'on' : ''}`}
        onClick={() => onChange(1)}
        title="Jump to full design actuation (100%)"
      >
        Design
      </button>
    </div>
  );
}
