import { drawLayer, drawTfAxes, layerHz, SUPPORTED_TYPES, TfBuffer, type RosLayer } from '../render/RosLayers';
import { useEffect, useRef, useState } from 'react';
import { PlotsPanel } from '../components/PlotsPanel';
import { decodeUrtelBuffer } from '../protocol/codec';
import { TelemetryRun } from '../protocol/store';
import { RaceCanvas2D, type Camera2D, type LayerVisibility } from '../render/Canvas2D';
import { PointCloud3DGL, type Camera3D } from '../render/PointCloud3DGL';

interface RaceViewProps {
  /** Login session, for the ROS display layers (live topics from the car). */
  token?: string;
  run: TelemetryRun;
  compareRun: TelemetryRun | null;
  isReplay: boolean;
  playing: boolean;
  playSpeed: number;
  replayTimeRel: number;
  view3D: boolean;
  scanEnabled: boolean;
  tick: number;
  onToggle3D: (on: boolean) => void;
  onToggleScan: (on: boolean) => void;
  onSetPlaying: (p: boolean) => void;
  onSetPlaySpeed: (s: number) => void;
  onSeekRel: (rel: number) => void;
  onLoadReplayFile: (run: TelemetryRun) => void;
  onLoadCompareFile: (run: TelemetryRun | null) => void;
  onSendInitialPose: (x: number, y: number, yaw: number, currentSpeed: number) => void;
  onToast: (msg: string) => void;
}

export function RaceView(props: RaceViewProps) {
  const {
    run,
    compareRun,
    isReplay,
    playing,
    playSpeed,
    replayTimeRel,
    view3D,
    scanEnabled,
    tick,
    onToggle3D,
    onToggleScan,
    onSetPlaying,
    onSetPlaySpeed,
    onSeekRel,
    onLoadReplayFile,
    onLoadCompareFile,
    onSendInitialPose,
    onToast,
  } = props;

  const canvas2dRef = useRef<HTMLCanvasElement | null>(null);
  const canvas3dRef = useRef<HTMLCanvasElement | null>(null);
  const renderer2d = useRef(new RaceCanvas2D());
  const renderer3d = useRef(new PointCloud3DGL());
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const compareInputRef = useRef<HTMLInputElement | null>(null);

  const [cam2d, setCam2d] = useState<Camera2D>({ x: 0, y: 0, scale: 36, follow: true });
  const [cam3d, setCam3d] = useState<Camera3D>({ yaw: -0.6, pitch: 0.52, dist: 9.5, chase: true });
  // ROS display layers (any Path / Pose / Odometry / LaserScan / Marker topic) and TF axes, RViz-style.
  const [layers, setLayers] = useState<RosLayer[]>([]);
  const [showTf, setShowTf] = useState(false);
  const [pickOpen, setPickOpen] = useState(false);
  const [candidates, setCandidates] = useState<{ name: string; type: string }[]>([]);
  const tf = useRef(new TfBuffer());
  const LAYER_COLORS = ['#ff9f43', '#54a0ff', '#5cf0e0', '#ff6b9d', '#c39bff', '#f5e663'];
  const openPicker = async () => {
    setPickOpen((o) => !o);
    try {
      const j = await (await fetch(`/api/ros/graph?token=${encodeURIComponent(props.token ?? '')}`)).json();
      setCandidates((j.topics ?? []).flatMap((t: { name: string; types: string[] }) => (SUPPORTED_TYPES.includes(t.types[0]) ? [{ name: t.name, type: t.types[0] }] : [])));
    } catch {
      setCandidates([]);
    }
  };
  const addLayer = (name: string, type: string) => {
    setLayers((cur) => (cur.some((l) => l.topic === name) ? cur : [...cur, { topic: name, type, color: LAYER_COLORS[cur.length % LAYER_COLORS.length], visible: true, msg: null, trail: [] }]));
    setPickOpen(false);
  };
  const drawExtra = (ctx: CanvasRenderingContext2D, X: (v: number) => number, Y: (v: number) => number, sc: number) => {
    for (const l of layers) drawLayer(ctx, X, Y, sc, l, tf.current);
    if (showTf) drawTfAxes(ctx, X, Y, tf.current);
  };
  const [initialPoseMode, setInitialPoseMode] = useState(false);
  const [poseDrag, setPoseDrag] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [vis, setVis] = useState<LayerVisibility>(() => ({
    map: true,
    raceline: true,
    sectors: true,
    scan: true,
    paths: true,
    trails: true,
    compare: true,
    hiddenOverlays: new Set(),
  }));

  const dragState = useRef<{
    active: boolean;
    mode?: 'pan' | 'rotate';
    lastX: number;
    lastY: number;
    poseStart?: { wx: number; wy: number };
  }>({ active: false, lastX: 0, lastY: 0 });

  const absT =
    isReplay && run.t0 !== null ? run.t0 + replayTimeRel : run.latestT;

  useEffect(() => {
    if (!view3D && canvas2dRef.current) {
      renderer2d.current.draw(canvas2dRef.current, {
        run,
        compareRun,
        t: absT,
        cam: cam2d,
        vis: { ...vis, scan: vis.scan && (scanEnabled || isReplay) },
        poseDrag,
        extra: layers.length || showTf ? drawExtra : undefined,
      });
    } else if (view3D && canvas3dRef.current) {
      renderer3d.current.draw(canvas3dRef.current, run, absT, cam3d);
    }
  }, [run, compareRun, absT, cam2d, cam3d, vis, poseDrag, view3D, scanEnabled, isReplay, tick]);

  useEffect(() => {
    if (!view3D) renderer3d.current.dispose();
  }, [view3D]);

  const screenToWorld2D = (clientX: number, clientY: number): [number, number] => {
    const c = canvas2dRef.current;
    if (!c) return [0, 0];
    const rect = c.getBoundingClientRect();
    const ego = run.cars.get(run.primaryCarName())?.carAt(absT) ?? null;
    const cx = cam2d.follow && ego ? ego.x : cam2d.x;
    const cy = cam2d.follow && ego ? ego.y : cam2d.y;
    const r = cam2d.rot ?? 0;
    const sx = clientX - rect.left - rect.width / 2;
    const sy = clientY - rect.top - rect.height / 2;
    const lx = sx * Math.cos(r) - sy * Math.sin(r); // undo the view rotation
    const ly = sx * Math.sin(r) + sy * Math.cos(r);
    const wx = cx + lx / cam2d.scale;
    const wy = cy - ly / cam2d.scale;
    return [wx, wy];
  };

  const handleFile = async (file: File, asCompare = false) => {
    try {
      const buf = await file.arrayBuffer();
      const parsed = decodeUrtelBuffer(buf);
      const r = new TelemetryRun(file.name, false);
      for (const m of parsed.messages) r.push(m);
      if (asCompare) {
        onLoadCompareFile(r);
        onToast(`Compare overlay loaded: ${file.name} (${parsed.messages.length} frames)`);
      } else {
        onLoadReplayFile(r);
        onToast(`Replay loaded: ${file.name} (${parsed.messages.length} frames, ${r.duration().toFixed(1)}s)`);
      }
    } catch (err) {
      onToast(`Failed to parse .urtel: ${(err as Error).message}`);
    }
  };

  const toggleOverlayLayer = (layer: string) => {
    setVis((prev) => {
      const nextHidden = new Set(prev.hiddenOverlays);
      if (nextHidden.has(layer)) nextHidden.delete(layer);
      else nextHidden.add(layer);
      return { ...prev, hiddenOverlays: nextHidden };
    });
  };

  const duration = run.duration();
  const primaryCar = run.cars.get(run.primaryCarName())?.carAt(absT) ?? null;

  return (
    <div
      className="race-layout"
      onDragOver={(e) => {
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        const f = e.dataTransfer.files[0];
        if (f) void handleFile(f, false);
      }}
    >
      <div className="viewport-card" style={{ outline: dragOver ? '2px dashed var(--cyan)' : undefined }}>
        <div className="toolbar">
          <div className="nav-tabs" style={{ padding: 2 }}>
            <button className={`nav-tab ${!view3D ? 'active' : ''}`} onClick={() => onToggle3D(false)}>
              2D MAP
            </button>
            <button className={`nav-tab ${view3D ? 'active' : ''}`} onClick={() => onToggle3D(true)}>
              3D CLOUD
            </button>
          </div>

          {!view3D && (
            <>
              <button
                className={`btn ${cam2d.follow ? 'active' : ''}`}
                onClick={() => setCam2d((c) => ({ ...c, follow: !c.follow }))}
              >
                Follow
              </button>
              <button
                className={`btn ${initialPoseMode ? 'active' : ''}`}
                onClick={() => setInitialPoseMode((v) => !v)}
                disabled={isReplay}
                title="Click and drag on map to publish /initialpose (when speed <= 0.3 m/s)"
              >
                Initial Pose
              </button>
              <button className="btn" onClick={() => setCam2d({ x: 0, y: 0, scale: 36, follow: true, rot: 0 })}>
                Reset
              </button>
              <button
                className={`chip ${vis.map ? 'on' : ''}`}
                onClick={() => setVis((v) => ({ ...v, map: !v.map }))}
              >
                Map
              </button>
              <button
                className={`chip ${vis.raceline ? 'on' : ''}`}
                onClick={() => setVis((v) => ({ ...v, raceline: !v.raceline }))}
              >
                Raceline
              </button>
              <button
                className={`chip ${vis.paths ? 'on' : ''}`}
                onClick={() => setVis((v) => ({ ...v, paths: !v.paths }))}
              >
                Paths
              </button>
              <button
                className={`chip ${scanEnabled ? 'on' : ''}`}
                onClick={() => onToggleScan(!scanEnabled)}
                title="Turns 2D LaserScan ROS subscription ON/OFF on the car"
              >
                Scan {scanEnabled ? 'ON' : 'OFF'}
              </button>
              {Array.from(run.overlayLayers).map((layer) => (
                <button
                  key={layer}
                  className={`chip ${!vis.hiddenOverlays.has(layer) ? 'on' : ''}`}
                  onClick={() => toggleOverlayLayer(layer)}
                >
                  {layer}
                </button>
              ))}
              <button className={`chip ${showTf ? 'on' : ''}`} onClick={() => setShowTf((v) => !v)} title="TF frames as axes (x red, y green)">TF</button>
              {layers.map((l) => (
                <span key={l.topic} className={`chip ${l.visible ? 'on' : ''}`} style={{ borderColor: l.color, display: 'inline-flex', gap: 4, alignItems: 'center' }} title={l.missingFrame !== undefined ? `no TF from ${l.missingFrame || '(empty frame)'} to the map` : l.type}>
                  <span style={{ color: l.color, cursor: 'pointer' }} onClick={() => setLayers((cur) => cur.map((x) => (x.topic === l.topic ? { ...x, visible: !x.visible } : x)))}>● {l.topic}{l.missingFrame !== undefined ? ' ⚠' : ''}</span>
                  <span style={{ cursor: 'pointer', opacity: 0.7 }} onClick={() => setLayers((cur) => cur.filter((x) => x.topic !== l.topic))}>×</span>
                </span>
              ))}
              <span style={{ position: 'relative' }}>
                <button className="chip" onClick={() => void openPicker()}>+ Display</button>
                {pickOpen && (
                  <div className="panel" style={{ position: 'absolute', zIndex: 20, top: 26, left: 0, minWidth: 320, maxHeight: 320, overflow: 'auto', padding: 6 }}>
                    {!candidates.length && <div style={{ fontSize: 12, opacity: 0.7 }}>no displayable topics (log in; Path, Pose, Odometry, LaserScan, Marker)</div>}
                    {candidates.map((c) => (
                      <div key={c.name} className="mono" style={{ fontSize: 12, padding: '3px 4px', cursor: 'pointer' }} onClick={() => addLayer(c.name, c.type)}>
                        {c.name} <span style={{ opacity: 0.5 }}>{c.type.split('/').pop()}</span>
                      </div>
                    ))}
                  </div>
                )}
              </span>
            </>
          )}

          {view3D && (
            <>
              <button
                className={`btn ${cam3d.chase ? 'active' : ''}`}
                onClick={() => setCam3d((c) => ({ ...c, chase: !c.chase }))}
              >
                Chase Cam
              </button>
              <button
                className="btn"
                onClick={() => setCam3d({ yaw: -0.6, pitch: 0.52, dist: 9.5, chase: true, panR: 0, panF: 0 })}
              >
                Reset Orbit
              </button>
              <span className="tag ok">pointcloud3d channel active (BestEffort · i16 mm)</span>
            </>
          )}

          <div className="spacer" />

          <input
            ref={fileInputRef}
            type="file"
            accept=".urtel"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handleFile(f, false);
              e.target.value = '';
            }}
          />
          <input
            ref={compareInputRef}
            type="file"
            accept=".urtel"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handleFile(f, true);
              e.target.value = '';
            }}
          />
          <button className="btn" onClick={() => fileInputRef.current?.click()}>
            Open .urtel
          </button>
          <button className="btn" onClick={() => compareInputRef.current?.click()}>
            {compareRun ? 'Change Compare' : '+ Compare'}
          </button>
          {compareRun && (
            <button className="btn danger" onClick={() => onLoadCompareFile(null)}>
              × Clear
            </button>
          )}
        </div>

        {(layers.length > 0 || showTf) && <TopicFeed token={props.token ?? ''} topic="/tf" hz={30} onMsg={(m, t) => tf.current.add(m, false, t)} />}
        {(layers.length > 0 || showTf) && <TopicFeed token={props.token ?? ''} topic="/tf_static" hz={0} onMsg={(m, t) => tf.current.add(m, true, t)} />}
        {layers.map((l) => (
          <TopicFeed key={l.topic} token={props.token ?? ''} topic={l.topic} hz={layerHz(l.type)} onMsg={(m) => { l.msg = m; }} />
        ))}
        <div className="canvas-wrap">
          {!view3D ? (
            <canvas
              key="canvas-2d"
              ref={canvas2dRef}
              onPointerDown={(e) => {
                e.currentTarget.setPointerCapture(e.pointerId);
                if (e.button === 1) e.preventDefault(); // no auto-scroll on middle click
                if (initialPoseMode && e.button === 0) {
                  const [wx, wy] = screenToWorld2D(e.clientX, e.clientY);
                  dragState.current = { active: true, lastX: e.clientX, lastY: e.clientY, poseStart: { wx, wy } };
                  setPoseDrag({ x0: wx, y0: wy, x1: wx, y1: wy });
                } else {
                  // left / middle: pan, right: rotate the view
                  dragState.current = { active: true, lastX: e.clientX, lastY: e.clientY, mode: e.button === 2 ? 'rotate' : 'pan' };
                }
              }}
              onContextMenu={(e) => e.preventDefault()}
              onPointerMove={(e) => {
                if (!dragState.current.active) return;
                if (dragState.current.poseStart) {
                  const [wx, wy] = screenToWorld2D(e.clientX, e.clientY);
                  const ps = dragState.current.poseStart;
                  setPoseDrag({ x0: ps.wx, y0: ps.wy, x1: wx, y1: wy });
                } else {
                  const dx = e.clientX - dragState.current.lastX;
                  const dy = e.clientY - dragState.current.lastY;
                  dragState.current.lastX = e.clientX;
                  dragState.current.lastY = e.clientY;
                  if (dragState.current.mode === 'rotate') {
                    setCam2d((c) => ({ ...c, rot: (c.rot ?? 0) + dx * 0.006 }));
                  } else {
                    setCam2d((c) => {
                      const r = c.rot ?? 0;
                      const lx = dx * Math.cos(r) - dy * Math.sin(r);
                      const ly = dx * Math.sin(r) + dy * Math.cos(r);
                      return { ...c, follow: false, x: c.x - lx / c.scale, y: c.y + ly / c.scale };
                    });
                  }
                }
              }}
              onPointerUp={(e) => {
                if (!dragState.current.active) return;
                if (dragState.current.poseStart) {
                  const [wx, wy] = screenToWorld2D(e.clientX, e.clientY);
                  const ps = dragState.current.poseStart;
                  const yaw = Math.atan2(wy - ps.wy, wx - ps.wx);
                  const spd = primaryCar ? Math.hypot(primaryCar.vx, primaryCar.vy) : 0;
                  onSendInitialPose(ps.wx, ps.wy, yaw, spd);
                  setInitialPoseMode(false);
                }
                dragState.current.active = false;
                dragState.current.poseStart = undefined;
                setPoseDrag(null);
              }}
              onWheel={(e) => {
                e.preventDefault();
                const factor = e.deltaY < 0 ? 1.12 : 0.89;
                setCam2d((c) => ({ ...c, scale: Math.max(8, Math.min(200, c.scale * factor)) }));
              }}
            />
          ) : (
            <canvas
              key="canvas-3d"
              ref={canvas3dRef}
              onPointerDown={(e) => {
                e.currentTarget.setPointerCapture(e.pointerId);
                if (e.button === 1) e.preventDefault();
                // middle: pan, left / right: orbit
                dragState.current = { active: true, lastX: e.clientX, lastY: e.clientY, mode: e.button === 1 ? 'pan' : 'rotate' };
              }}
              onContextMenu={(e) => e.preventDefault()}
              onPointerMove={(e) => {
                if (!dragState.current.active) return;
                const dx = e.clientX - dragState.current.lastX;
                const dy = e.clientY - dragState.current.lastY;
                dragState.current.lastX = e.clientX;
                dragState.current.lastY = e.clientY;
                if (dragState.current.mode === 'pan') {
                  setCam3d((c) => {
                    const k = c.dist * 0.0018;
                    return { ...c, panR: (c.panR ?? 0) - dx * k, panF: (c.panF ?? 0) + dy * k };
                  });
                  return;
                }
                setCam3d((c) => ({
                  ...c,
                  yaw: c.yaw - dx * 0.008,
                  pitch: Math.max(0.1, Math.min(1.48, c.pitch + dy * 0.008)),
                }));
              }}
              onPointerUp={() => {
                dragState.current.active = false;
              }}
              onWheel={(e) => {
                e.preventDefault();
                const factor = e.deltaY < 0 ? 0.9 : 1.1;
                setCam3d((c) => ({ ...c, dist: Math.max(2, Math.min(45, c.dist * factor)) }));
              }}
            />
          )}

          <div className="hud-overlay mono">
            <div className="hud-chip">
              {run.label} · {run.cars.size} car(s)
              {run.track ? ` · ${run.track.name} (${run.track.length.toFixed(1)}m)` : ''}
            </div>
            {view3D && run.cloud3d && (
              <div className="hud-chip">
                Cloud3D: {run.cloud3d.x_mm.length} pts · frame={run.cloud3d.frame}
              </div>
            )}
            {initialPoseMode && (
              <div className="hud-chip" style={{ borderColor: 'var(--ok)', color: 'var(--ok)' }}>
                Click & drag pose heading on map
              </div>
            )}
          </div>
        </div>

        {isReplay && (
          <div className="scrubber-bar mono">
            <button className="btn" onClick={() => onSetPlaying(!playing)}>
              {playing ? 'Pause' : 'Play'}
            </button>
            <input
              type="range"
              min={0}
              max={Math.max(0.01, duration)}
              step={0.02}
              value={replayTimeRel}
              onChange={(e) => onSeekRel(Number(e.target.value))}
            />
            <span>
              {replayTimeRel.toFixed(1)} / {duration.toFixed(1)}s
            </span>
            <select
              className="input"
              value={playSpeed}
              onChange={(e) => onSetPlaySpeed(Number(e.target.value))}
            >
              <option value={0.25}>0.25x</option>
              <option value={0.5}>0.5x</option>
              <option value={1}>1x</option>
              <option value={2}>2x</option>
              <option value={4}>4x</option>
            </select>
          </div>
        )}
      </div>

      <PlotsPanel run={run} t={absT} tick={tick} />
    </div>
  );
}

/** Subscribes one topic while mounted (the car's subscription ends with it) and hands messages to onMsg. */
function TopicFeed(props: { token: string; topic: string; hz: number; onMsg: (msg: unknown, t: number) => void }) {
  const cb = useRef(props.onMsg);
  cb.current = props.onMsg;
  useEffect(() => {
    let es: EventSource | null = null;
    let timer = 0;
    let alive = true;
    const open = () => {
      es = new EventSource(`/api/ros/watch?topic=${encodeURIComponent(props.topic)}&hz=${props.hz}&arrays=0&token=${encodeURIComponent(props.token)}`);
      es.onmessage = (e) => {
        try {
          const v = JSON.parse(e.data);
          cb.current(v.msg, v.t);
        } catch {
          /* ignore */
        }
      };
      es.onerror = () => {
        es?.close();
        if (alive) timer = window.setTimeout(open, 3000);
      };
    };
    open();
    return () => {
      alive = false;
      window.clearTimeout(timer);
      es?.close();
    };
  }, [props.token, props.topic, props.hz]);
  return null;
}
