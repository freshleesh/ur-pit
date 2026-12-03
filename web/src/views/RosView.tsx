import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

/** One topic of GET /api/ros/graph. */
interface GraphTopic {
  name: string;
  types: string[];
  publishers: { node: string; reliability: string; durability: string }[];
}

/** One event of GET /api/ros/watch: the car's receive time, measured rate and size, and the message. */
export interface WatchEvent {
  t: number;
  hz: number;
  bps: number;
  gap_max_s: number;
  size: number;
  msg: Record<string, unknown>;
}

type Sub = 'topics' | 'plot' | 'logs' | 'params' | 'nodes';

/** The car's ROS graph in the browser (rqt-style tools); everything subscribes only while it is open. */
export function RosView(props: { token: string }) {
  const [sub, setSub] = useState<Sub>('topics');
  const [series, setSeries] = useState<PlotSeries[]>([]);
  const addSeries = useCallback((topic: string, path: string) => {
    setSeries((cur) => (cur.some((x) => x.topic === topic && x.path === path) ? cur : [...cur, { topic, path }]));
    setSub('plot');
  }, []);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', padding: 12, gap: 10 }}>
      <div style={{ display: 'flex', gap: 6 }}>
        {(
          [
            ['topics', 'Topics'],
            ['plot', 'Plot'],
            ['logs', 'Logs'],
            ['params', 'Params'],
            ['nodes', 'Nodes & services'],
          ] as [Sub, string][]
        ).map(([id, label]) => (
          <button key={id} className={`btn ${sub === id ? 'active' : ''}`} onClick={() => setSub(id)}>
            {label}
          </button>
        ))}
      </div>
      <div style={{ flex: 1, minHeight: 0 }}>
        {sub === 'topics' && <TopicsPanel token={props.token} onPlot={addSeries} />}
        {sub === 'plot' && <PlotPanel token={props.token} series={series} setSeries={setSeries} />}
        {sub === 'logs' && <LogsPanel token={props.token} />}
        {sub !== 'topics' && sub !== 'plot' && sub !== 'logs' && <div className="panel" style={{ padding: 16 }}>Coming next.</div>}
      </div>
    </div>
  );
}

export function useGraph(token: string) {
  const [topics, setTopics] = useState<GraphTopic[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    try {
      const r = await fetch(`/api/ros/graph?token=${encodeURIComponent(token)}`);
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
      setTopics(j.topics);
      setErr(null);
    } catch (e) {
      setErr((e as Error).message);
    }
  }, [token]);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  return { topics, err, refresh };
}

/** Live messages of one topic while `topic` is set (an EventSource: closing it ends the car's subscription). */
export function useWatch(token: string, topic: string | null, hz: number, arrays = 64, paused = false) {
  const [ev, setEv] = useState<WatchEvent | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    setEv(null);
    setErr(null);
    if (!topic || paused) return;
    const es = new EventSource(`/api/ros/watch?topic=${encodeURIComponent(topic)}&hz=${hz}&arrays=${arrays}&token=${encodeURIComponent(token)}`);
    es.onmessage = (m) => {
      try {
        setEv(JSON.parse(m.data));
      } catch {
        /* ignore */
      }
    };
    es.onerror = () => setErr('stream closed (topic gone, not logged in, or too many watches)');
    return () => es.close();
  }, [token, topic, hz, arrays, paused]);
  return { ev, err };
}

function stampAge(ev: WatchEvent): number | null {
  const h = ev.msg.header as { stamp?: { sec: number; nanosec: number } } | undefined;
  if (!h?.stamp || (h.stamp.sec === 0 && h.stamp.nanosec === 0)) return null;
  return ev.t - (h.stamp.sec + h.stamp.nanosec * 1e-9);
}

/** A message as an indented tree; arrays of plain values on one line; numbers clickable (to plot them). */
function MsgTree(props: { value: unknown; path: string; onPick?: (path: string) => void; depth?: number }) {
  const { value, path, onPick } = props;
  const depth = props.depth ?? 0;
  const pad = { paddingLeft: depth ? 14 : 0 };
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && onPick) {
      return (
        <span title={`plot ${path}`} onClick={() => onPick(path)} style={{ color: '#7fd1ff', cursor: 'pointer', textDecoration: 'underline dotted' }}>
          {Number.isInteger(value) ? value : value.toPrecision(6)}
        </span>
      );
    }
    return <span style={{ color: typeof value === 'string' ? '#ffd08a' : '#c8d3f5' }}>{JSON.stringify(value)}</span>;
  }
  if (Array.isArray(value)) {
    if (value.every((x) => x === null || typeof x !== 'object')) {
      const shown = value.length > 40 ? value.slice(0, 40) : value;
      return (
        <span>
          [
          {shown.map((x, i) => (
            <span key={i}>
              {i ? ', ' : ''}
              <MsgTree value={x} path={`${path}[${i}]`} onPick={onPick} />
            </span>
          ))}
          {value.length > 40 ? `, … (${value.length})` : ''}]
        </span>
      );
    }
    return (
      <div style={pad}>
        {value.map((x, i) => (
          <div key={i}>
            <span style={{ opacity: 0.6 }}>[{i}] </span>
            <MsgTree value={x} path={`${path}[${i}]`} onPick={onPick} depth={depth + 1} />
          </div>
        ))}
      </div>
    );
  }
  const o = value as Record<string, unknown>;
  if ('_len' in o && '_head' in o) {
    return (
      <span>
        <MsgTree value={o._head} path={path} /> <span style={{ opacity: 0.6 }}>… {String(o._len)} items</span>
      </span>
    );
  }
  return (
    <div style={pad}>
      {Object.entries(o).map(([k, v]) => (
        <div key={k}>
          <span style={{ opacity: 0.75 }}>{k}: </span>
          <MsgTree value={v} path={path ? `${path}.${k}` : k} onPick={onPick} depth={depth + 1} />
        </div>
      ))}
    </div>
  );
}

function TopicsPanel(props: { token: string; onPlot?: (topic: string, path: string) => void }) {
  const { topics, err, refresh } = useGraph(props.token);
  const [filter, setFilter] = useState('');
  const [sel, setSel] = useState<string | null>(null);
  const [hz, setHz] = useState(5);
  const [paused, setPaused] = useState(false);
  const { ev, err: werr } = useWatch(props.token, sel, hz, 64, paused);
  const shown = useMemo(() => topics.filter((t) => t.name.includes(filter) || t.types.join().includes(filter)), [topics, filter]);
  const age = ev ? stampAge(ev) : null;
  const selT = topics.find((t) => t.name === sel);
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(360px, 1fr) 1.2fr', gap: 12, height: '100%' }}>
      <div className="panel" style={{ padding: 10, overflow: 'auto' }}>
        <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
          <input className="input" placeholder="filter topics / types" value={filter} onChange={(e) => setFilter(e.target.value)} style={{ flex: 1 }} />
          <button className="btn" onClick={() => void refresh()}>Refresh</button>
        </div>
        {err && <div style={{ color: 'var(--bad, #ff5c6c)' }}>{err}</div>}
        <table className="mono" style={{ width: '100%', fontSize: 12, borderCollapse: 'collapse' }}>
          <thead>
            <tr style={{ textAlign: 'left', opacity: 0.7 }}>
              <th>topic</th>
              <th>type</th>
              <th>pub</th>
              <th>QoS</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((t) => {
              const p = t.publishers[0];
              const qos = p ? `${p.reliability === 'Reliable' ? 'R' : 'BE'}${p.durability === 'TransientLocal' ? ' · latched' : ''}` : '—';
              return (
                <tr key={t.name} onClick={() => setSel(t.name)} style={{ cursor: 'pointer', background: sel === t.name ? 'rgba(110,139,255,0.18)' : undefined }}>
                  <td>{t.name}</td>
                  <td style={{ opacity: 0.8 }}>{t.types[0]?.replace('/msg/', '/')}</td>
                  <td title={t.publishers.map((x) => x.node).join('\n')}>{t.publishers.length}</td>
                  <td>{qos}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <div style={{ opacity: 0.6, fontSize: 12, marginTop: 6 }}>{shown.length} of {topics.length} topics</div>
      </div>
      <div className="panel" style={{ padding: 10, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
        {!sel && <div style={{ opacity: 0.7 }}>Pick a topic. The car subscribes to it only while it is shown here.</div>}
        {sel && (
          <>
            <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
              <b className="mono">{sel}</b>
              <span className="mono" style={{ opacity: 0.7 }}>{selT?.types[0]}</span>
              <span style={{ flex: 1 }} />
              <label style={{ fontSize: 12 }}>
                show{' '}
                <select className="input" style={{ padding: "2px 4px" }} value={hz} onChange={(e) => setHz(Number(e.target.value))}>
                  {[1, 2, 5, 10, 20].map((v) => (
                    <option key={v} value={v}>
                      {v} Hz
                    </option>
                  ))}
                </select>
              </label>
              <button className="btn" onClick={() => setPaused((p) => !p)}>{paused ? 'Resume' : 'Pause'}</button>
            </div>
            <div className="mono" style={{ display: 'flex', gap: 16, fontSize: 12, margin: '8px 0' }}>
              <span>rate {ev ? ev.hz.toFixed(1) : '—'} Hz</span>
              <span>bw {ev ? (ev.bps / 1024).toFixed(1) : '—'} kB/s</span>
              <span>size {ev ? ev.size : '—'} B</span>
              <span>max gap {ev ? (ev.gap_max_s * 1000).toFixed(0) : '—'} ms</span>
              <span title="car receive time - header.stamp">age {age === null ? '—' : `${(age * 1000).toFixed(1)} ms`}</span>
            </div>
            {werr && <div style={{ color: 'var(--bad, #ff5c6c)', fontSize: 12 }}>{werr}</div>}
            <div className="mono" style={{ flex: 1, overflow: 'auto', fontSize: 12, background: 'rgba(0,0,0,0.25)', padding: 8, borderRadius: 6, lineHeight: 1.5 }}>
              {ev ? <MsgTree value={ev.msg} path="" onPick={props.onPlot && sel ? (p) => props.onPlot!(sel, p) : undefined} /> : paused ? 'paused' : 'waiting for a message…'}
            </div>
            {props.onPlot && <div style={{ fontSize: 11, opacity: 0.6, marginTop: 4 }}>Click a number to plot it.</div>}
          </>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- plot

export interface PlotSeries {
  topic: string;
  path: string;
}

const COLORS = ['#7fd1ff', '#ffb15c', '#8ef0a0', '#ff7aa8', '#c39bff', '#f5e663', '#5cf0e0', '#ff8f6b'];

/** Value at a path like `twist.twist.linear.x` or `ranges[5]`. */
export function valueAt(msg: unknown, path: string): number | null {
  let cur: unknown = msg;
  for (const part of path.split('.')) {
    const m = part.match(/^([^[\]]*)((?:\[\d+\])*)$/);
    if (!m) return null;
    if (m[1]) cur = (cur as Record<string, unknown> | null)?.[m[1]];
    for (const idx of m[2].match(/\d+/g) ?? []) {
      const arr = cur as unknown[] | { _head?: unknown[] } | null;
      cur = Array.isArray(arr) ? arr[Number(idx)] : (arr as { _head?: unknown[] } | null)?._head?.[Number(idx)];
    }
  }
  return typeof cur === 'number' ? cur : typeof cur === 'boolean' ? Number(cur) : null;
}

/** Subscribes one topic for the plot and hands every message to `onEvent`. */
function PlotFeed(props: { token: string; topic: string; paused: boolean; onEvent: (topic: string, ev: WatchEvent) => void }) {
  const { ev } = useWatch(props.token, props.topic, 20, 256, props.paused);
  const { onEvent, topic } = props;
  useEffect(() => {
    if (ev) onEvent(topic, ev);
  }, [ev, onEvent, topic]);
  return null;
}

function PlotPanel(props: { token: string; series: PlotSeries[]; setSeries: (f: (s: PlotSeries[]) => PlotSeries[]) => void }) {
  const { series } = props;
  const [win, setWin] = useState(30);
  const [paused, setPaused] = useState(false);
  const data = useRef(new Map<string, { t: number; v: number }[]>());
  const canvas = useRef<HTMLCanvasElement>(null);
  const [, setTick] = useState(0);
  const topics = useMemo(() => [...new Set(series.map((x) => x.topic))], [series]);
  const onEvent = useCallback(
    (topic: string, ev: WatchEvent) => {
      for (const sr of series) {
        if (sr.topic !== topic) continue;
        const v = valueAt(ev.msg, sr.path);
        if (v === null) continue;
        const key = `${sr.topic}|${sr.path}`;
        const arr = data.current.get(key) ?? [];
        arr.push({ t: ev.t, v });
        while (arr.length && arr[0].t < ev.t - 120) arr.shift();
        data.current.set(key, arr);
      }
    },
    [series],
  );
  useEffect(() => {
    let raf = 0;
    const draw = () => {
      raf = requestAnimationFrame(draw);
      const c = canvas.current;
      if (!c) return;
      const w = c.clientWidth, h = c.clientHeight;
      if (c.width !== w || c.height !== h) {
        c.width = w;
        c.height = h;
      }
      const g = c.getContext('2d');
      if (!g) return;
      g.fillStyle = '#060911';
      g.fillRect(0, 0, w, h);
      let tMax = 0, vMin = Infinity, vMax = -Infinity;
      for (const arr of data.current.values()) if (arr.length) tMax = Math.max(tMax, arr[arr.length - 1].t);
      const t0 = tMax - win;
      for (const arr of data.current.values()) for (const p of arr) if (p.t >= t0) { vMin = Math.min(vMin, p.v); vMax = Math.max(vMax, p.v); }
      if (!Number.isFinite(vMin)) return;
      if (vMax - vMin < 1e-9) { vMax += 0.5; vMin -= 0.5; }
      const padY = (vMax - vMin) * 0.08;
      vMin -= padY; vMax += padY;
      const X = (t: number) => 50 + ((t - t0) / win) * (w - 60);
      const Y = (v: number) => h - 22 - ((v - vMin) / (vMax - vMin)) * (h - 32);
      g.strokeStyle = 'rgba(39,51,77,0.6)';
      g.fillStyle = 'rgba(200,211,245,0.7)';
      g.font = '11px monospace';
      for (let k = 0; k <= 4; k++) {
        const v = vMin + ((vMax - vMin) * k) / 4;
        g.beginPath(); g.moveTo(50, Y(v)); g.lineTo(w - 10, Y(v)); g.stroke();
        g.fillText(v.toPrecision(3), 2, Y(v) + 4);
      }
      g.fillText(`-${win} s`, 50, h - 6);
      g.fillText('now', w - 34, h - 6);
      series.forEach((sr, i) => {
        const arr = data.current.get(`${sr.topic}|${sr.path}`) ?? [];
        g.strokeStyle = COLORS[i % COLORS.length];
        g.lineWidth = 1.6;
        g.beginPath();
        let started = false;
        for (const p of arr) {
          if (p.t < t0) continue;
          if (!started) { g.moveTo(X(p.t), Y(p.v)); started = true; } else g.lineTo(X(p.t), Y(p.v));
        }
        g.stroke();
      });
    };
    draw();
    const legend = setInterval(() => setTick((x) => x + 1), 500);
    return () => { cancelAnimationFrame(raf); clearInterval(legend); };
  }, [series, win]);
  if (!series.length) return <div className="panel" style={{ padding: 16 }}>Nothing plotted yet: open Topics, pick a topic and click a number in its message.</div>;
  return (
    <div className="panel" style={{ padding: 10, height: '100%', display: 'flex', flexDirection: 'column', gap: 8 }}>
      {topics.map((t) => <PlotFeed key={t} token={props.token} topic={t} paused={paused} onEvent={onEvent} />)}
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <label style={{ fontSize: 12 }}>window{' '}
          <select className="input" style={{ padding: '2px 4px' }} value={win} onChange={(e) => setWin(Number(e.target.value))}>
            {[10, 30, 60, 120].map((v) => <option key={v} value={v}>{v} s</option>)}
          </select>
        </label>
        <button className="btn" onClick={() => setPaused((p) => !p)}>{paused ? 'Resume' : 'Pause'}</button>
        <button className="btn" onClick={() => { data.current.clear(); }}>Clear</button>
        <span style={{ fontSize: 11, opacity: 0.6 }}>one subscription per topic, up to 20 Hz, only while this page is open</span>
      </div>
      <canvas ref={canvas} style={{ flex: 1, minHeight: 240, width: '100%', borderRadius: 6 }} />
      <div className="mono" style={{ display: 'flex', flexWrap: 'wrap', gap: 14, fontSize: 12 }}>
        {series.map((sr, i) => {
          const arr = (data.current.get(`${sr.topic}|${sr.path}`) ?? []).slice(-600);
          const last = arr[arr.length - 1]?.v;
          const vals = arr.map((p) => p.v);
          return (
            <span key={`${sr.topic}|${sr.path}`} style={{ color: COLORS[i % COLORS.length] }}>
              ● {sr.topic} · {sr.path} = {last === undefined ? '—' : last.toPrecision(5)}
              {vals.length ? ` (min ${Math.min(...vals).toPrecision(4)}, max ${Math.max(...vals).toPrecision(4)})` : ''}{' '}
              <button className="btn" style={{ padding: '0 6px' }} onClick={() => props.setSeries((cur) => cur.filter((x) => !(x.topic === sr.topic && x.path === sr.path)))}>×</button>
            </span>
          );
        })}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- logs and diagnostics

/** Every message of a topic (hz 0), handed to `onEvent` as it arrives (no React batching losses). */
export function useWatchEach(token: string, topic: string | null, onEvent: (ev: WatchEvent) => void, paused = false) {
  const cb = useRef(onEvent);
  cb.current = onEvent;
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    setErr(null);
    if (!topic || paused) return;
    // A topic that does not exist yet (a driver not started) is retried every 3 s.
    let es: EventSource | null = null;
    let timer = 0;
    let alive = true;
    const open = () => {
      es = new EventSource(`/api/ros/watch?topic=${encodeURIComponent(topic)}&hz=0&arrays=64&token=${encodeURIComponent(token)}`);
      es.onopen = () => setErr(null);
      es.onmessage = (m) => {
        try {
          cb.current(JSON.parse(m.data));
        } catch {
          /* ignore */
        }
      };
      es.onerror = () => {
        setErr(`${topic}: not available (no publisher yet, or not logged in); retrying`);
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
  }, [token, topic, paused]);
  return err;
}

interface LogEntry {
  t: number;
  level: number;
  name: string;
  msg: string;
  where: string;
}

const LEVELS: [number, string, string][] = [
  [10, 'DEBUG', '#8a93b0'],
  [20, 'INFO', '#c8d3f5'],
  [30, 'WARN', '#ffb15c'],
  [40, 'ERROR', '#ff5c6c'],
  [50, 'FATAL', '#ff2d55'],
];
const levelOf = (l: number) => LEVELS.find(([v]) => v >= l) ?? LEVELS[LEVELS.length - 1];

interface DiagStatus {
  level: number;
  name: string;
  message: string;
  hardware_id: string;
  values: { key: string; value: string }[];
  t: number;
}

function LogsPanel(props: { token: string }) {
  const logs = useRef<LogEntry[]>([]);
  const diags = useRef(new Map<string, DiagStatus>());
  const [, setTick] = useState(0);
  const [paused, setPaused] = useState(false);
  const [minLevel, setMinLevel] = useState(20);
  const [node, setNode] = useState('');
  const [text, setText] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const logErr = useWatchEach(props.token, '/rosout', (ev) => {
    const m = ev.msg as { stamp?: { sec: number; nanosec: number }; level: number; name: string; msg: string; file: string; function: string; line: number };
    const t = m.stamp ? m.stamp.sec + m.stamp.nanosec * 1e-9 : ev.t;
    logs.current.push({ t, level: m.level, name: m.name, msg: m.msg, where: `${m.file}:${m.line} ${m.function}` });
    if (logs.current.length > 3000) logs.current.splice(0, logs.current.length - 3000);
  }, paused);
  const diagErr = useWatchEach(props.token, '/diagnostics', (ev) => {
    const m = ev.msg as { status?: Omit<DiagStatus, 't'>[] };
    for (const st of m.status ?? []) diags.current.set(st.name, { ...st, t: ev.t });
  });
  useEffect(() => {
    const id = setInterval(() => setTick((x) => x + 1), 400);
    return () => clearInterval(id);
  }, []);
  const names = [...new Set(logs.current.map((l) => l.name))].sort();
  const shown = logs.current.filter((l) => l.level >= minLevel && (!node || l.name === node) && (!text || l.msg.toLowerCase().includes(text.toLowerCase()))).slice(-500);
  const now = Date.now() / 1000;
  const diagList = [...diags.current.values()].sort((a, b) => b.level - a.level || a.name.localeCompare(b.name));
  const diagColor = (l: number) => ['#8ef0a0', '#ffb15c', '#ff5c6c', '#8a93b0'][l] ?? '#c8d3f5';
  return (
    <div style={{ display: 'grid', gridTemplateColumns: '1.6fr 1fr', gap: 12, height: '100%' }}>
      <div className="panel" style={{ padding: 10, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8 }}>
          <b>Logs</b> <span style={{ opacity: 0.6, fontSize: 12 }}>/rosout</span>
          <select className="input" style={{ padding: '2px 4px' }} value={minLevel} onChange={(e) => setMinLevel(Number(e.target.value))}>
            {LEVELS.map(([v, n]) => <option key={v} value={v}>{n}+</option>)}
          </select>
          <select className="input" style={{ padding: '2px 4px', maxWidth: 220 }} value={node} onChange={(e) => setNode(e.target.value)}>
            <option value="">all nodes</option>
            {names.map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
          <input className="input" placeholder="search" value={text} onChange={(e) => setText(e.target.value)} style={{ width: 160 }} />
          <button className="btn" onClick={() => setPaused((p) => !p)}>{paused ? 'Resume' : 'Pause'}</button>
          <button className="btn" onClick={() => { logs.current = []; }}>Clear</button>
          <span style={{ fontSize: 11, opacity: 0.6 }}>{shown.length} shown · {logs.current.length} kept</span>
        </div>
        {logErr && <div style={{ color: 'var(--bad, #ff5c6c)', fontSize: 12 }}>{logErr}</div>}
        <div className="mono" style={{ flex: 1, overflow: 'auto', fontSize: 12, lineHeight: 1.45, background: 'rgba(0,0,0,0.25)', borderRadius: 6, padding: 6 }}>
          {shown.map((l, i) => {
            const [, ln, col] = levelOf(l.level);
            return (
              <div key={i} title={l.where} style={{ color: col }}>
                <span style={{ opacity: 0.6 }}>{new Date(l.t * 1000).toLocaleTimeString()} </span>
                <b>{ln.padEnd(5)}</b> <span style={{ opacity: 0.8 }}>[{l.name}]</span> {l.msg}
              </div>
            );
          })}
          {!shown.length && <div style={{ opacity: 0.6 }}>no log lines yet</div>}
        </div>
      </div>
      <div className="panel" style={{ padding: 10, overflow: 'auto' }}>
        <b>Diagnostics</b> <span style={{ opacity: 0.6, fontSize: 12 }}>/diagnostics</span>
        {diagErr && !diagList.length && <div style={{ opacity: 0.7, fontSize: 12, marginTop: 6 }}>No /diagnostics on this car (drivers that publish it show up here).</div>}
        {diagList.map((d) => (
          <div key={d.name} style={{ marginTop: 8, borderLeft: `3px solid ${diagColor(d.level)}`, paddingLeft: 8, cursor: 'pointer' }} onClick={() => setOpen(open === d.name ? null : d.name)}>
            <div className="mono" style={{ fontSize: 12 }}>
              <b style={{ color: diagColor(d.level) }}>{['OK', 'WARN', 'ERROR', 'STALE'][d.level] ?? d.level}</b> {d.name}
              <span style={{ opacity: 0.6 }}> · {(now - d.t).toFixed(0)} s ago</span>
            </div>
            <div style={{ fontSize: 12, opacity: 0.85 }}>{d.message}</div>
            {open === d.name && (
              <table className="mono" style={{ fontSize: 11, marginTop: 4 }}>
                <tbody>
                  {d.values.map((v) => <tr key={v.key}><td style={{ opacity: 0.7, paddingRight: 8 }}>{v.key}</td><td>{v.value}</td></tr>)}
                </tbody>
              </table>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
