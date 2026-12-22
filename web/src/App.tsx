import { login, logout } from './protocol/auth';
import { LoginDialog } from './components/LoginDialog';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Header, type TabId } from './components/Header';
import { BoardClient, TelemetryClient } from './protocol/clients';
import { TelemetryRun } from './protocol/store';
import type {
  BoardLite,
  BoardStatic,
  ChannelConfig,
  LinkStats,
  Msg,
} from './protocol/types';
import { BridgeView } from './views/BridgeView';
import { ControlBoardView } from './views/ControlBoardView';
import { RaceView } from './views/RaceView';
import { TuneMapsView } from './views/TuneMapsView';
import { lazy, Suspense } from 'react';
const PlannerView = lazy(() => import('./views/PlannerView').then((m) => ({ default: m.PlannerView })));
const RosView = lazy(() => import('./views/RosView').then((m) => ({ default: m.RosView })));
const TerminalView = lazy(() => import('./views/TerminalView').then((m) => ({ default: m.TerminalView })));

const DEFAULT_CHANNELS: ChannelConfig = {
  core: { enabled: true, max_hz: 50 },
  scan: { enabled: false, max_hz: 10, max_beams: 360 },
  pointcloud3d: { enabled: false, max_hz: 5, max_points: 4000, voxel_m: 0.05 },
  overlays: { enabled: true, max_hz: 10 },
  metrics: { enabled: true, max_hz: 20 },
  tf: { enabled: true, max_hz: 5 },
  map: { enabled: true },
};

function normalizeChannels(raw?: Partial<ChannelConfig> | null): ChannelConfig {
  if (!raw) return DEFAULT_CHANNELS;
  return {
    core: { ...DEFAULT_CHANNELS.core, ...(raw.core || {}) },
    scan: { ...DEFAULT_CHANNELS.scan, ...(raw.scan || {}) },
    pointcloud3d: { ...DEFAULT_CHANNELS.pointcloud3d, ...(raw.pointcloud3d || {}) },
    overlays: { ...DEFAULT_CHANNELS.overlays, ...(raw.overlays || {}) },
    metrics: { ...DEFAULT_CHANNELS.metrics, ...(raw.metrics || {}) },
    tf: { ...DEFAULT_CHANNELS.tf, ...(raw.tf || {}) },
    map: { ...DEFAULT_CHANNELS.map, ...(raw.map || {}) },
  };
}

function initialToken(): string {
  // Legacy shared token in the URL (?token=): taken once, then removed from the address bar so it
  // does not end up in the history or in shared links.
  const params = new URLSearchParams(window.location.search);
  const q = params.get('token');
  if (q) {
    params.delete('token');
    const rest = params.toString();
    window.history.replaceState(null, '', window.location.pathname + (rest ? `?${rest}` : '') + window.location.hash);
    return q;
  }
  try {
    return window.sessionStorage.getItem('ur_pit_token') || window.localStorage.getItem('ur_pit_token') || '';
  } catch {
    return '';
  }
}

export function App() {
  const boardRef = useRef(new BoardClient(''));
  const liveRunRef = useRef(new TelemetryRun('Live Stream', true));
  const telemetryRef = useRef<TelemetryClient | null>(null);
  const dirtyRef = useRef(false);
  const rxBytesAccumRef = useRef(0);

  const [activeTab, setActiveTab] = useState<TabId>('race');
  const [staticInfo, setStaticInfo] = useState<BoardStatic | null>(null);
  const [lite, setLite] = useState<BoardLite | null>(null);
  const [wsStatus, setWsStatus] = useState<'connecting' | 'connected' | 'disconnected'>('disconnected');
  const [rttMs, setRttMs] = useState<number | null>(null);
  const [rxBytesPerS, setRxBytesPerS] = useState(0);
  const [linkStats, setLinkStats] = useState<LinkStats | null>(null);
  const [token, setToken] = useState<string>(initialToken);
  const [channels, setChannels] = useState<ChannelConfig>(DEFAULT_CHANNELS);
  const [view3D, setView3D] = useState(false);

  const [replayRun, setReplayRun] = useState<TelemetryRun | null>(null);
  const [compareRun, setCompareRun] = useState<TelemetryRun | null>(null);
  const [playing, setPlaying] = useState(true);
  const [playSpeed, setPlaySpeed] = useState(1);
  const [replayTimeRel, setReplayTimeRel] = useState(0);

  const [tick, setTick] = useState(0);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const refreshStatic = useCallback(async () => {
    try {
      const st = await boardRef.current.getStatic();
      setStaticInfo(st);
    } catch {
      // ignore if board offline
    }
  }, []);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 3500);
  }, []);

  const updateToken = useCallback((next: string, remember = true) => {
    setToken(next);
    try {
      window.localStorage.removeItem('ur_pit_token');
      window.sessionStorage.removeItem('ur_pit_token');
      if (next) (remember ? window.localStorage : window.sessionStorage).setItem('ur_pit_token', next);
    } catch {
      // ignore storage failure
    }
    telemetryRef.current?.updateToken(next);
  }, []);

  // Password login (board auth): ask when the car has a password and we hold no session, or when
  // the car refuses ours (expired, password changed).
  const [needLogin, setNeedLogin] = useState(false);
  const passwordLogin = Boolean(staticInfo?.password_login);
  const passwordLoginRef = useRef(false);
  passwordLoginRef.current = passwordLogin;
  useEffect(() => {
    if (passwordLogin && !token) setNeedLogin(true);
  }, [passwordLogin, token]);
  useEffect(() => {
    const onAuth = () => setNeedLogin(true);
    window.addEventListener('ur-pit-auth', onAuth);
    return () => window.removeEventListener('ur-pit-auth', onAuth);
  }, []);
  const doLogin = useCallback(async (password: string, remember: boolean) => {
    const session = await login('', password);
    updateToken(session, remember);
    setNeedLogin(false);
    showToast('Logged in');
  }, [updateToken, showToast]);
  const doLogout = useCallback(() => {
    void logout('', token).catch(() => {});
    updateToken('');
    setNeedLogin(true);
  }, [token, updateToken]);

  const pushChannels = useCallback(
    (next: ChannelConfig) => {
      setChannels(next);
      telemetryRef.current?.setChannels(next);
      void boardRef.current.setBridgeChannels(next, token).catch(() => {});
    },
    [token],
  );

  // Connect to ur-pit-board + ur-pit-bridge
  useEffect(() => {
    const board = boardRef.current;
    let closeLite: (() => void) | null = null;
    let alive = true;

    const tel = new TelemetryClient({
      onStatus: (st) => {
        if (alive) setWsStatus(st);
      },
      onRtt: (rtt) => {
        if (alive) setRttMs(rtt);
      },
      onMessage: (msg: Msg, rawBytes: number) => {
        rxBytesAccumRef.current += rawBytes;
        // The car refuses a viewer without the token or beyond its viewer limit: say why.
        if (msg.tag === 'Hello' && !msg.data.accepted) {
          // A missing or expired session: the login dialog says it (when the car has a password).
          if (/token/i.test(msg.data.reason)) setNeedLogin(true);
          if (!(passwordLoginRef.current && /token/i.test(msg.data.reason))) showToast(`Telemetry refused by the car: ${msg.data.reason || 'no reason given'}`);
        }
        if (msg.tag === 'Stats') setLinkStats(msg.data);
        if (msg.tag === 'Ack' && (!msg.data.ok || msg.data.id > 0)) {
          showToast(`${msg.data.ok ? 'OK' : 'Refused'}: ${msg.data.message}`);
        }
        liveRunRef.current.push(msg);
        dirtyRef.current = true;
      },
    });
    telemetryRef.current = tel;

    const init = async () => {
      try {
        const st = await board.getStatic();
        if (!alive) return;
        setStaticInfo(st);
        let hydratedChannels = st.bridge_channels;
        try {
          const chRes = await board.getBridgeChannels();
          if (chRes.channels) hydratedChannels = chRes.channels;
        } catch {
          // /api/bridge/channels optional if board is older
        }
        if (!alive) return;
        const initCh = normalizeChannels(hydratedChannels);
        setChannels(initCh);
        closeLite = board.subscribeLite(
          (nextLite) => {
            if (alive) setLite(nextLite);
          },
          () => {},
        );
        // Over HTTPS everything goes through the one TLS front end (Caddy): telemetry at wss://<host>/telemetry.
        // Over plain HTTP the bridge's own port.
        const wsPort = st.ws_port || 7400;
        const telUrl = window.location.protocol === 'https:'
          ? `wss://${window.location.host}/telemetry`
          : `ws://${window.location.hostname}:${wsPort}`;
        tel.connect(telUrl, token, initCh);
      } catch {
        const wsOverride = new URLSearchParams(window.location.search).get('ws');
        if (wsOverride) {
          tel.connect(wsOverride, token, DEFAULT_CHANNELS);
        }
      }
    };
    void init();

    const bwTimer = window.setInterval(() => {
      setRxBytesPerS(rxBytesAccumRef.current);
      rxBytesAccumRef.current = 0;
    }, 1000);

    return () => {
      alive = false;
      window.clearInterval(bwTimer);
      closeLite?.();
      tel.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Render & replay clock loop
  useEffect(() => {
    let raf = 0;
    let last = performance.now();
    let lastUiTick = 0;

    const loop = (now: number) => {
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;

      if (replayRun && playing) {
        const dur = replayRun.duration();
        setReplayTimeRel((prev) => {
          if (dur <= 0) return 0;
          const next = prev + dt * playSpeed;
          return next > dur ? 0 : next;
        });
        dirtyRef.current = true;
      }

      if (dirtyRef.current && now - lastUiTick >= 30) {
        dirtyRef.current = false;
        lastUiTick = now;
        setTick((v) => v + 1);
      }

      raf = window.requestAnimationFrame(loop);
    };
    raf = window.requestAnimationFrame(loop);
    return () => window.cancelAnimationFrame(raf);
  }, [replayRun, playing, playSpeed]);

  const handleToggle3D = (on: boolean) => {
    setView3D(on);
    pushChannels({
      ...channels,
      pointcloud3d: { ...channels.pointcloud3d, enabled: on },
    });
  };

  const handleToggleScan = (on: boolean) => {
    pushChannels({
      ...channels,
      scan: { ...channels.scan, enabled: on },
    });
  };

  // Global keyboard shortcuts (Space: replay play/pause, M: bookmark, 2/3: 2D/3D view)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.code === 'Space' && replayRun) {
        e.preventDefault();
        setPlaying((p) => !p);
      } else if (e.key === 'm' || e.key === 'M') {
        telemetryRef.current?.recordControl('bookmark', 'hotkey_M');
        showToast('Bookmark marker sent (M)');
      } else if (activeTab === 'race' && e.key === '2') {
        setView3D(false);
        pushChannels({
          ...channels,
          pointcloud3d: { ...channels.pointcloud3d, enabled: false },
        });
      } else if (activeTab === 'race' && e.key === '3') {
        setView3D(true);
        pushChannels({
          ...channels,
          pointcloud3d: { ...channels.pointcloud3d, enabled: true },
        });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [replayRun, activeTab, channels, pushChannels, showToast]);

  const activeRun = replayRun ?? liveRunRef.current;
  const activeCar = activeRun.cars.get(activeRun.primaryCarName())?.carAt(
    replayRun && activeRun.t0 !== null ? activeRun.t0 + replayTimeRel : activeRun.latestT,
  );
  const currentSpeed = activeCar ? Math.hypot(activeCar.vx, activeCar.vy) : 0;

  return (
    <div className="app-shell">
      {staticInfo?.https_port && window.location.protocol === 'http:' && (
        <div style={{ padding: '6px 14px', fontSize: 13, background: 'rgba(255,170,60,0.14)', borderBottom: '1px solid rgba(255,170,60,0.4)' }}>
          This connection is not encrypted.{' '}
          <a href={`https://${window.location.hostname}${staticInfo.https_port === 443 ? '' : `:${staticInfo.https_port}`}/`} style={{ color: 'inherit', fontWeight: 700 }}>Open over HTTPS</a>
          {staticInfo.ca_cert && (<>
            {' '}· first time on this laptop: <a href="/ca.crt" style={{ color: 'inherit', fontWeight: 700 }}>install this car's certificate</a> (see docs/ACCESS.md)
          </>)}
        </div>
      )}
      {lite?.locked && (
        <div style={{ background: '#5a3a08', color: '#ffd9a0', padding: '4px 12px', fontSize: 13, fontWeight: 700 }}>
          RACE LOCK: the car refuses every command except E-STOP. Unlock with the LOCKED button.
        </div>
      )}
      {needLogin && passwordLogin && <LoginDialog carName={staticInfo?.board ?? 'ur-pit'} onLogin={doLogin} />}
      <Header
        staticInfo={staticInfo}
        lite={lite}
        activeTab={activeTab}
        onTab={setActiveTab}
        wsStatus={wsStatus}
        rttMs={rttMs}
        rxBytesPerS={rxBytesPerS}
        linkKind={lite?.link_kind ?? staticInfo?.link_kind ?? 'LOCAL'}
        token={token}
        onTokenChange={updateToken}
        passwordLogin={passwordLogin}
        onLogout={doLogout}
        recordingActive={Boolean(lite?.rec)}
        onRecToggle={() => {
          const nextAction = lite?.rec ? 'stop' : 'start';
          telemetryRef.current?.recordControl(nextAction, '');
          showToast(`Recording ${nextAction} requested`);
        }}
        onBookmark={() => {
          telemetryRef.current?.recordControl('bookmark', 'manual_marker');
          showToast('Bookmark marker sent');
        }}
        onEstop={async () => {
          try {
            const res = await boardRef.current.estop(token);
            const stoppedTxt = res.stopped && res.stopped.length > 0 ? `stopped ${res.stopped.join(', ')}` : 'ok';
            showToast(`E-STOP: ${stoppedTxt}`);
          } catch (err) {
            showToast(`E-STOP error: ${(err as Error).message}`);
          }
        }}
        onLockToggle={async () => {
          const on = !lite?.locked;
          if (on && !window.confirm('Race lock: every command (start/stop, params, buttons, terminal) is refused until unlocked. E-STOP still works. Lock?')) return;
          try {
            const r = await fetch('/api/lock', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, on }) });
            const j = await r.json();
            showToast(j.ok ? (j.locked ? 'Race lock ON' : 'Race lock off') : `Lock: ${j.error}`);
          } catch (err) {
            showToast(`Lock error: ${(err as Error).message}`);
          }
        }}
        replayLabel={replayRun ? replayRun.label : null}
        onExitReplay={() => {
          setReplayRun(null);
          setReplayTimeRel(0);
        }}
      />

      <main className="view-body">
        {activeTab === 'race' && (
          <RaceView
            token={token}
            run={activeRun}
            compareRun={compareRun}
            isReplay={Boolean(replayRun)}
            playing={playing}
            playSpeed={playSpeed}
            replayTimeRel={replayTimeRel}
            view3D={view3D}
            scanEnabled={channels.scan.enabled}
            tick={tick}
            onToggle3D={handleToggle3D}
            onToggleScan={handleToggleScan}
            onSetPlaying={setPlaying}
            onSetPlaySpeed={setPlaySpeed}
            onSeekRel={(rel) => {
              setReplayTimeRel(rel);
              dirtyRef.current = true;
            }}
            onLoadReplayFile={(r) => {
              setReplayRun(r);
              setReplayTimeRel(0);
              setPlaying(true);
            }}
            onLoadCompareFile={setCompareRun}
            onSendInitialPose={(x, y, yaw, spd) => {
              if (spd > 0.3) {
                showToast(`Refused Initial Pose: car moving (${spd.toFixed(2)} m/s > 0.30 m/s)`);
                return;
              }
              telemetryRef.current?.sendInitialPose(x, y, yaw);
              showToast(`Initial Pose sent (${x.toFixed(2)}, ${y.toFixed(2)})`);
            }}
            onToast={showToast}
          />
        )}

        {activeTab === 'board' && (
          <ControlBoardView
            board={boardRef.current}
            staticInfo={staticInfo}
            lite={lite}
            token={token}
            onRefreshStatic={() => void refreshStatic()}
            onToast={showToast}
          />
        )}

        {activeTab === 'bridge' && (
          <BridgeView
            board={boardRef.current}
            staticInfo={staticInfo}
            channels={channels}
            stats={linkStats}
            rxBytesPerS={rxBytesPerS}
            rttMs={rttMs}
            token={token}
            onUpdateChannels={pushChannels}
            onToast={showToast}
          />
        )}

        {activeTab === 'planner' && (<Suspense fallback={<div>플래너 불러오는 중…</div>}><PlannerView token={token} activeMap={staticInfo?.vars?.map} /></Suspense>)}

        {activeTab === 'ros' && (
          <Suspense fallback={<div style={{ padding: 16 }}>loading…</div>}>
            <RosView token={token} />
          </Suspense>
        )}

        {activeTab === 'term' && (
          <Suspense fallback={<div style={{ padding: 16 }}>loading…</div>}>
            <TerminalView token={token} enabled={Boolean(staticInfo?.terminal)} />
          </Suspense>
        )}

        {activeTab === 'tune' && (
          <TuneMapsView
            board={boardRef.current}
            staticInfo={staticInfo}
            token={token}
            carSpeed={currentSpeed}
            tfHealth={activeRun.tfHealth}
            tuneLocked={Boolean(lite?.tune_locked)}
            onRefreshStatic={() => void refreshStatic()}
            onLoadReplayRun={(r) => {
              setReplayRun(r);
              setReplayTimeRel(0);
              setPlaying(true);
              setActiveTab('race');
            }}
            onToast={showToast}
          />
        )}
      </main>

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
