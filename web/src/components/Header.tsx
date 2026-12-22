import type { BoardLite, BoardStatic, LinkKind } from '../protocol/types';

export type TabId = 'race' | 'planner' | 'board' | 'bridge' | 'tune' | 'ros' | 'term';

interface HeaderProps {
  staticInfo: BoardStatic | null;
  lite: BoardLite | null;
  activeTab: TabId;
  onTab: (tab: TabId) => void;
  wsStatus: 'connecting' | 'connected' | 'disconnected';
  rttMs: number | null;
  rxBytesPerS: number;
  linkKind: LinkKind;
  token: string;
  onTokenChange: (t: string) => void;
  /** The car uses password login: show Log out instead of the token field. */
  passwordLogin?: boolean;
  onLogout?: () => void;
  recordingActive: boolean;
  onRecToggle: () => void;
  onBookmark: () => void;
  onEstop: () => void;
  /** Race lock on/off (only E-STOP works while on). */
  onLockToggle?: () => void;
  replayLabel: string | null;
  onExitReplay: () => void;
}

export function Header(props: HeaderProps) {
  const {
    staticInfo,
    lite,
    activeTab,
    onTab,
    wsStatus,
    rttMs,
    rxBytesPerS,
    linkKind,
    token,
    onTokenChange,
    passwordLogin,
    onLogout,
    recordingActive,
    onRecToggle,
    onBookmark,
    onEstop,
    onLockToggle,
    replayLabel,
    onExitReplay,
  } = props;

  const mode = (staticInfo?.mode || 'sim').toLowerCase() === 'real' ? 'real' : 'sim';
  const driveOk = lite ? lite.mo.ok : true;
  const brokenCount = lite?.mo.br.length ?? 0;

  return (
    <header className="header">
      <div className="brand">
        <img src="/logo.png" alt="UNICORN" />
        <div>
          <span className="brand-kicker">UNICORN RACING · UR-PIT</span>
          <div className="brand-title">{staticInfo?.board || 'Offline Replay Mode'}</div>
        </div>
      </div>

      <span className={`mode-badge ${mode}`}>{mode.toUpperCase()}</span>

      <nav className="nav-tabs" aria-label="Main sections">
        {(
          [
            ['race', 'RACE'],
            ['board', 'CONTROL BOARD'],
            ['bridge', 'BRIDGE'],
            ['tune', 'TUNE & MAPS'],
            ['planner', 'PLANNER'],
            ['ros', 'ROS'],
            ['term', 'TERMINAL'],
          ] as [TabId, string][]
        ).map(([id, label]) => (
          <button
            key={id}
            className={`nav-tab ${activeTab === id ? 'active' : ''}`}
            onClick={() => onTab(id)}
          >
            {label}
          </button>
        ))}
      </nav>

      {replayLabel && (
        <div className="pill" style={{ borderColor: 'var(--warn)', color: 'var(--warn)' }}>
          <span>REPLAY: <b>{replayLabel}</b></span>
          <button className="btn" style={{ padding: '2px 7px', fontSize: 11 }} onClick={onExitReplay}>
            Live
          </button>
        </div>
      )}

      <div className="spacer" />

      <button
        className={`pill drive-pill ${driveOk ? 'ok' : 'bad'}`}
        onClick={() => onTab('board')}
        title={brokenCount ? `Broken chain: ${lite?.mo.br.join(', ')}` : 'All driving modules healthy'}
      >
        <span className={`dot ${driveOk ? 'ok' : 'bad'}`} />
        <span>
          CHAIN: <b>{driveOk ? 'OK' : `FAIL (${brokenCount})`}</b>
        </span>
      </button>

      {lite?.vit && (
        <div
          className="pill mono"
          title={`Battery (thresholds in the car's config) · free space on the recording disk${lite.vit.disk ? ` (of ${lite.vit.disk.total_gb} GB)` : ''}`}
          style={{ color: lite.vit.bat?.lvl === 'low' ? '#ff5d6c' : lite.vit.bat?.lvl === 'warn' || lite.vit.disk?.lvl === 'warn' ? '#ffb15c' : undefined }}
        >
          {lite.vit.bat && (
            <>
              <span className={`dot ${lite.vit.bat.lvl === 'ok' ? 'ok' : lite.vit.bat.lvl === 'warn' ? 'warn' : lite.vit.bat.lvl === 'low' ? 'bad' : ''}`} />
              <b>{lite.vit.bat.v === null ? 'BAT --' : `${lite.vit.bat.v.toFixed(1)} V`}</b>
            </>
          )}
          {lite.vit.bat && lite.vit.disk && <span>·</span>}
          {lite.vit.disk && <span>{lite.vit.disk.free_gb} GB</span>}
        </div>
      )}
      <div className="pill mono" title={`Network path ${linkKind}, telemetry ${wsStatus}, latency, ${(rxBytesPerS / 1024).toFixed(1)} kB/s`}>
        <span className={`dot ${wsStatus === 'connected' ? 'ok' : wsStatus === 'connecting' ? 'warn' : 'bad'}`} />
        <span>{linkKind}</span>
        <b>{rttMs !== null ? `${rttMs.toFixed(0)}ms` : '--'}</b>
      </div>

      <div className="pill" style={{ padding: '3px 6px', gap: 5 }}>
        <button
          className={`btn ${recordingActive ? 'active' : ''}`}
          style={{ padding: '3px 8px', fontSize: 11 }}
          onClick={onRecToggle}
          title="Start/Stop on-car .urtel recording"
        >
          <span style={{ color: recordingActive ? '#ff5d6c' : undefined }}>●</span> REC
        </button>
        <button
          className="btn"
          style={{ padding: '3px 7px', fontSize: 11 }}
          onClick={onBookmark}
          title="Insert bookmark event in telemetry stream"
        >
          M
        </button>
      </div>

      {passwordLogin ? (
        <button className="btn" style={{ padding: '3px 8px', fontSize: 11 }} onClick={onLogout} title="End this session on the car">
          {token ? 'LOG OUT' : 'LOG IN'}
        </button>
      ) : (
      <label className="pill" style={{ padding: '2px 8px' }} title="Shared control token">
        <span style={{ fontSize: 11 }}>KEY</span>
        <input
          type="password"
          className="input mono"
          style={{ width: 78, padding: '2px 6px', border: 'none', background: 'transparent' }}
          value={token}
          onChange={(e) => onTokenChange(e.target.value)}
          placeholder="token"
        />
      </label>
      )}

      {onLockToggle && token && (
        <button
          className={`btn ${lite?.locked ? 'active' : ''}`}
          style={{ padding: '3px 8px', fontSize: 11, borderColor: lite?.locked ? '#ffb15c' : undefined, color: lite?.locked ? '#ffb15c' : undefined }}
          onClick={onLockToggle}
          title={lite?.locked ? 'Race lock is ON: every command is refused except E-STOP. Click to unlock.' : 'Race lock: refuse every command except E-STOP (for the race)'}
        >
          {lite?.locked ? 'LOCKED' : 'LOCK'}
        </button>
      )}
      <button className="estop-btn" onClick={onEstop} title="Immediate Emergency Stop (Zero Velocity)">
        E-STOP
      </button>
    </header>
  );
}
