import { useEffect, useRef, useState } from 'react';
import type { RobotResult } from '../core/types';
import { Icon, IconButton } from './ui';
import type { Theme } from '../state/useTheme';

export type WorkspaceId = 'design' | 'analyze' | 'manufacture';

interface Props {
  projectName: string;
  onRename: (name: string, recordHistory?: boolean) => void;
  workspace: WorkspaceId;
  onWorkspace: (w: WorkspaceId) => void;
  result: RobotResult;
  enabledCount: number;
  onOpenDiagnostics: () => void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onNewBlank: () => void;
  onOpenExamples: () => void;
  onExportJson: () => void;
  onImportJson: (file: File) => void;
  onOpenHelp: () => void;
  theme: Theme;
  onToggleTheme: () => void;
}

export function TopBar({
  projectName,
  onRename,
  workspace,
  onWorkspace,
  result,
  enabledCount,
  onOpenDiagnostics,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  onNewBlank,
  onOpenExamples,
  onExportJson,
  onImportJson,
  onOpenHelp,
  theme,
  onToggleTheme,
}: Props) {
  const fileRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [fileMenuOpen, setFileMenuOpen] = useState(false);
  const [nameDraft, setNameDraft] = useState(projectName);

  useEffect(() => {
    setNameDraft(projectName);
  }, [projectName]);

  useEffect(() => {
    if (!fileMenuOpen) return;
    const onPointer = (e: PointerEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setFileMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setFileMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointer, true);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer, true);
      document.removeEventListener('keydown', onKey);
    };
  }, [fileMenuOpen]);

  const errors = result.segments.reduce((s, r) => s + r.errors.length, 0);
  const warnings = result.segments.reduce((s, r) => s + r.warnings.length, 0);

  const statusTone = errors > 0 ? 'err' : warnings > 0 ? 'warn' : 'ok';
  const statusText = errors > 0
    ? `${errors} error${errors > 1 ? 's' : ''}`
    : warnings > 0
      ? `${warnings} warning${warnings > 1 ? 's' : ''}`
      : `Valid · ${enabledCount} seg${enabledCount === 1 ? '' : 's'}`;

  const commitName = () => {
    const trimmed = nameDraft.trim() || 'Untitled CPPR';
    setNameDraft(trimmed);
    if (trimmed !== projectName) onRename(trimmed, true);
  };

  return (
    <header className="topbar">
      <div className="topbar-left">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
              <path d="M5 19C5 12 9 10 12 10s7-2 7-7" stroke="var(--accent)" strokeWidth="2.4" strokeLinecap="round" />
              <path d="M9 19C9 14 11 13 12 13s3-1 3-5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
            </svg>
          </div>
          <div className="brand-text">
            <span className="brand-name">CPPR Studio</span>
            <span className="brand-sub">Surgical Robotics</span>
          </div>
        </div>

        <div className="topbar-sep" />

        <div className="topbar-menu-wrap" ref={menuRef}>
          <button
            type="button"
            className={`tbtn ${fileMenuOpen ? 'active' : ''}`}
            onClick={() => setFileMenuOpen((v) => !v)}
            aria-expanded={fileMenuOpen}
            aria-haspopup="menu"
          >
            <Icon name="folder" className="sm" />
            <span>File</span>
            <Icon name="chevronDown" className="sm" />
          </button>
          {fileMenuOpen && (
            <div className="dropdown topbar-dropdown" role="menu">
              <button type="button" role="menuitem" onClick={() => { setFileMenuOpen(false); onNewBlank(); }}>
                <Icon name="plus" className="sm" /> New Blank Design
              </button>
              <button type="button" role="menuitem" onClick={() => { setFileMenuOpen(false); onOpenExamples(); }}>
                <Icon name="sparkles" className="sm" /> Load Example…
              </button>
              <div className="sep" />
              <button type="button" role="menuitem" onClick={() => { setFileMenuOpen(false); fileRef.current?.click(); }}>
                <Icon name="upload" className="sm" /> Open Project JSON…
              </button>
              <button type="button" role="menuitem" onClick={() => { setFileMenuOpen(false); onExportJson(); }}>
                <Icon name="save" className="sm" /> Save Project JSON
              </button>
            </div>
          )}
        </div>

        <input
          className="project-name"
          value={nameDraft}
          onChange={(e) => setNameDraft(e.target.value)}
          onBlur={commitName}
          onKeyDown={(e) => {
            if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
            if (e.key === 'Escape') {
              setNameDraft(projectName);
              (e.target as HTMLInputElement).blur();
            }
          }}
          aria-label="Project name"
        />
      </div>

      <nav className="workspace-switcher" aria-label="Primary workspaces">
        {([
          { id: 'design' as const, label: 'Design', icon: 'spline' },
          { id: 'analyze' as const, label: 'Analyze', icon: 'gauge' },
          { id: 'manufacture' as const, label: 'Manufacture', icon: 'cube' },
        ]).map((ws) => (
          <button
            key={ws.id}
            type="button"
            className={`ws-btn ${workspace === ws.id ? 'on' : ''}`}
            onClick={() => onWorkspace(ws.id)}
          >
            <Icon name={ws.icon} className="sm" />
            <span>{ws.label}</span>
          </button>
        ))}
      </nav>

      <div className="topbar-actions">
        <IconButton icon="undo" label="Undo (Ctrl+Z)" onClick={onUndo} disabled={!canUndo} />
        <IconButton icon="redo" label="Redo (Ctrl+Shift+Z)" onClick={onRedo} disabled={!canRedo} />

        <div className="topbar-sep" />

        <button
          type="button"
          className={`tstatus ${statusTone}`}
          onClick={onOpenDiagnostics}
          title="Open engineering diagnostics"
        >
          <span className={`status-dot ${statusTone}`} />
          <span>{statusText}</span>
        </button>

        <IconButton
          icon={theme === 'dark' ? 'sun' : 'moon'}
          label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
          onClick={onToggleTheme}
        />
        <IconButton icon="help" label="Engineering guide (?)" onClick={onOpenHelp} />

        <input
          ref={fileRef}
          type="file"
          accept=".json,.cppr.json"
          className="sr-only"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) onImportJson(f);
            e.target.value = '';
          }}
        />
      </div>
    </header>
  );
}
