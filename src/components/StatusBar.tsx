interface Props {
  projectName: string;
  segmentName?: string;
  notchCount: number;
  peakStrainUtil: number;
  errors: number;
  warnings: number;
  onOpenDiagnostics: () => void;
}

export function StatusBar({
  projectName,
  segmentName,
  notchCount,
  peakStrainUtil,
  errors,
  warnings,
  onOpenDiagnostics,
}: Props) {
  const tone = errors > 0 ? 'err' : warnings > 0 ? 'warn' : 'ok';
  const statusLabel = errors > 0
    ? `${errors} error${errors === 1 ? '' : 's'}${warnings > 0 ? ` · ${warnings} warn` : ''}`
    : warnings > 0
      ? `${warnings} warning${warnings === 1 ? '' : 's'}`
      : 'All checks passing';

  return (
    <footer className="statusbar" role="status" aria-label="Workspace status">
      <div className="statusbar-left">
        <button
          type="button"
          className="statusbar-btn"
          onClick={onOpenDiagnostics}
          title="Open validation diagnostics"
        >
          <span className={`statusbar-dot ${tone}`} />
          <span>{statusLabel}</span>
        </button>

        <span className="statusbar-sep" aria-hidden="true" />

        <span className="statusbar-item nowrap-ellipsis" style={{ maxWidth: 220 }}>
          <span>{projectName}</span>
        </span>

        {segmentName && (
          <>
            <span className="statusbar-sep" aria-hidden="true" />
            <span className="statusbar-item">
              <span className="statusbar-mono">{segmentName}</span>
            </span>
          </>
        )}

        <span className="statusbar-sep" aria-hidden="true" />
        <span className="statusbar-item">
          <span className="statusbar-mono">{notchCount}</span>
          <span>notches</span>
        </span>

        <span className="statusbar-sep" aria-hidden="true" />
        <span className="statusbar-item">
          <span>Peak strain</span>
          <span className="statusbar-mono">{(peakStrainUtil * 100).toFixed(1)}%</span>
        </span>
      </div>

      <div className="statusbar-right">
        <span className="statusbar-hint">
          <kbd className="statusbar-kbd">Ctrl+Z</kbd>
          <span>Undo</span>
        </span>
        <span className="statusbar-hint">
          <kbd className="statusbar-kbd">Ctrl+Shift+Z</kbd>
          <span>Redo</span>
        </span>
        <span className="statusbar-hint">
          <kbd className="statusbar-kbd">?</kbd>
          <span>Guide</span>
        </span>
      </div>
    </footer>
  );
}
