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

type Sub = 'topics' | 'plot' | 'logs' | 'params' | 'nodes' | 'tf' | 'camera' | 'bags';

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
            ['tf', 'TF tree'],
            ['camera', 'Camera'],
            ['bags', 'Bags'],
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
        {sub === 'params' && <ParamsPanel token={props.token} />}
        {sub === 'nodes' && <NodesPanel token={props.token} />}
        {sub === 'tf' && <TfTreePanel token={props.token} />}
        {sub === 'camera' && <CameraPanel token={props.token} />}
        {sub === 'bags' && <BagsPanel token={props.token} />}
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

/** Numeric fields of a message as plot paths (`a.b`, `c[2]`), at most `max`. */
function numericPaths(v: unknown, path = '', out: string[] = [], max = 300): string[] {
  if (out.length >= max) return out;
  if (typeof v === 'number') out.push(path);
  else if (Array.isArray(v)) v.slice(0, 16).forEach((x, i) => numericPaths(x, `${path}[${i}]`, out, max));
  else if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if ('_len' in o && '_head' in o) numericPaths(o._head, path, out, max);
    else for (const [k, x] of Object.entries(o)) numericPaths(x, path ? `${path}.${k}` : k, out, max);
  }
  return out;
}

/** Pick a topic, then one of its numbers, without going through Topics. */
function PlotAdder(props: { token: string; onAdd: (topic: string, path: string) => void }) {
  const { topics } = useGraph(props.token);
  const [topic, setTopic] = useState('');
  const known = topics.some((t) => t.name === topic);
  const { ev, err } = useWatch(props.token, known ? topic : null, 2, 16);
  const paths = useMemo(() => (ev ? numericPaths(ev.msg) : []), [ev]);
  const [path, setPath] = useState('');
  useEffect(() => setPath(''), [topic]);
  return (
    <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
      <span style={{ fontSize: 12, opacity: 0.8 }}>add</span>
      <input className="input mono" list="plot-topics" placeholder="topic, e.g. /imu/data" value={topic} onChange={(e) => setTopic(e.target.value.trim())} style={{ width: 240 }} />
      <datalist id="plot-topics">{topics.map((t) => <option key={t.name} value={t.name} />)}</datalist>
      <select className="input mono" style={{ padding: '2px 4px', minWidth: 220 }} value={path} onChange={(e) => setPath(e.target.value)} disabled={!paths.length}>
        <option value="">{!known ? 'field (pick a topic)' : err ? 'no messages' : paths.length ? 'field' : 'waiting for a message…'}</option>
        {paths.map((p) => <option key={p} value={p}>{p}</option>)}
      </select>
      <button className="btn" disabled={!known || !path} onClick={() => { props.onAdd(topic, path); setPath(''); }}>Add</button>
    </div>
  );
}

function PlotPanel(props: { token: string; series: PlotSeries[]; setSeries: (f: (s: PlotSeries[]) => PlotSeries[]) => void }) {
  const add = useCallback((topic: string, path: string) => props.setSeries((cur) => (cur.some((x) => x.topic === topic && x.path === path) ? cur : [...cur, { topic, path }])), [props]);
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
  if (!series.length)
    return (
      <div className="panel" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 10 }}>
        <PlotAdder token={props.token} onAdd={add} />
        <div style={{ fontSize: 12, opacity: 0.7 }}>Or open Topics, pick a topic and click a number in its message.</div>
      </div>
    );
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
      <PlotAdder token={props.token} onAdd={add} />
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

// ---------------------------------------------------------------- parameters

interface PV {
  type: number;
  bool_value?: boolean;
  integer_value?: number;
  double_value?: number;
  string_value?: string;
  bool_array_value?: boolean[];
  integer_array_value?: number[];
  double_array_value?: number[];
  string_array_value?: string[];
}
const PTYPES = ['unset', 'bool', 'int', 'double', 'string', 'bytes', 'bool[]', 'int[]', 'double[]', 'string[]'];

function pvToJs(v: PV): unknown {
  switch (v.type) {
    case 1: return v.bool_value;
    case 2: return v.integer_value;
    case 3: return v.double_value;
    case 4: return v.string_value;
    case 6: return v.bool_array_value;
    case 7: return v.integer_array_value;
    case 8: return v.double_array_value;
    case 9: return v.string_array_value;
    default: return null;
  }
}

function jsToPv(type: number, text: string): PV | string {
  try {
    switch (type) {
      case 1: return { type, bool_value: text === 'true' };
      case 2: { const n = Number(text); if (!Number.isInteger(n)) return 'expected an integer'; return { type, integer_value: n }; }
      case 3: { const n = Number(text); if (!Number.isFinite(n)) return 'expected a number'; return { type, double_value: n }; }
      case 4: return { type, string_value: text };
      case 6: return { type, bool_array_value: JSON.parse(text) };
      case 7: return { type, integer_array_value: JSON.parse(text) };
      case 8: return { type, double_array_value: JSON.parse(text) };
      case 9: return { type, string_array_value: JSON.parse(text) };
      default: return 'this type cannot be set here';
    }
  } catch {
    return 'not valid JSON for an array';
  }
}

async function rosCall(token: string, service: string, type: string, request: unknown): Promise<Record<string, unknown>> {
  const r = await fetch('/api/ros/call', { method: 'POST', body: JSON.stringify({ token, service, type, request }) });
  const j = await r.json();
  if (!r.ok || !j.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j.response;
}

interface ParamRow {
  name: string;
  value: PV;
  readOnly: boolean;
  description: string;
  range: string;
}

function ParamsPanel(props: { token: string }) {
  const { token } = props;
  const { topics } = useGraph(token);
  const nodes = useMemo(() => [...new Set((topics.find((t) => t.name === '/rosout')?.publishers ?? []).map((p) => p.node.replace(/^\/\//, '/')))].filter((n) => !n.includes('/_ros2cli')).sort(), [topics]);
  const [node, setNode] = useState('');
  const [rows, setRows] = useState<ParamRow[]>([]);
  const [edit, setEdit] = useState<Record<string, string>>({});
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [msg, setMsg] = useState<string>('');
  const [filter, setFilter] = useState('');
  const [presets, setPresets] = useState<string[]>([]);
  const [presetDir, setPresetDir] = useState('');
  const [presetName, setPresetName] = useState('');
  const loadPresets = useCallback(async () => {
    const r = await fetch(`/api/presets?token=${encodeURIComponent(token)}`);
    const j = await r.json();
    if (r.ok) { setPresets(j.presets); setPresetDir(j.dir); }
  }, [token]);
  useEffect(() => { void loadPresets(); }, [loadPresets]);
  const load = useCallback(async (n: string) => {
    setMsg('loading…');
    setRows([]);
    setEdit({});
    setChecked(new Set());
    try {
      const list = await rosCall(token, `${n}/list_parameters`, 'rcl_interfaces/srv/ListParameters', { prefixes: [], depth: 0 });
      const names = ((list.result as { names: string[] }).names ?? []).slice().sort();
      const got = await rosCall(token, `${n}/get_parameters`, 'rcl_interfaces/srv/GetParameters', { names });
      const desc = await rosCall(token, `${n}/describe_parameters`, 'rcl_interfaces/srv/DescribeParameters', { names }).catch(() => ({ descriptors: [] }));
      const ds = (desc.descriptors as { read_only: boolean; description: string; floating_point_range: { from_value: number; to_value: number }[]; integer_range: { from_value: number; to_value: number }[] }[]) ?? [];
      setRows(names.map((name, i) => {
        const d = ds[i];
        const r = d?.floating_point_range?.[0] ?? d?.integer_range?.[0];
        return { name, value: (got.values as PV[])[i], readOnly: Boolean(d?.read_only), description: d?.description ?? '', range: r ? `[${r.from_value}, ${r.to_value}]` : '' };
      }));
      setMsg('');
    } catch (e) {
      setMsg(`${n}: ${(e as Error).message}`);
    }
  }, [token]);
  const set = async (row: ParamRow) => {
    const pv = jsToPv(row.value.type, edit[row.name]);
    if (typeof pv === 'string') { setMsg(`${row.name}: ${pv}`); return; }
    try {
      const r = await rosCall(token, `${node}/set_parameters`, 'rcl_interfaces/srv/SetParameters', { parameters: [{ name: row.name, value: pv }] });
      const res = (r.results as { successful: boolean; reason: string }[])[0];
      setMsg(res.successful ? `${row.name} set` : `${row.name}: refused by the node: ${res.reason}`);
      await load(node);
    } catch (e) {
      setMsg(`${row.name}: ${(e as Error).message}`);
    }
  };
  const savePreset = async () => {
    if (!presetName || !checked.size) { setMsg('name the preset and check the parameters to save'); return; }
    const cur = await fetch(`/api/presets/${encodeURIComponent(presetName)}?token=${encodeURIComponent(token)}`).then((r) => (r.ok ? r.json() : { params: {} }));
    const params: Record<string, Record<string, unknown>> = cur.params ?? {};
    params[node] = { ...(params[node] ?? {}) };
    for (const r of rows) if (checked.has(r.name)) params[node][r.name] = pvToJs(r.value);
    const res = await fetch(`/api/presets/${encodeURIComponent(presetName)}`, { method: 'POST', body: JSON.stringify({ token, params }) });
    const j = await res.json();
    setMsg(j.ok ? `saved ${checked.size} parameters of ${node} to ${presetName}` : `save: ${j.error}`);
    void loadPresets();
  };
  const applyPreset = async (name: string) => {
    const res = await fetch(`/api/presets/${encodeURIComponent(name)}/apply`, { method: 'POST', body: JSON.stringify({ token }) });
    const j = await res.json();
    setMsg(j.ok ? `preset ${name} applied` : `apply ${name}: ${j.error}`);
    if (node) void load(node);
  };
  const shown = rows.filter((r) => r.name.includes(filter));
  return (
    <div style={{ display: 'grid', gridTemplateColumns: '220px 1fr 260px', gap: 12, height: '100%' }}>
      <div className="panel" style={{ padding: 10, overflow: 'auto' }}>
        <b>Nodes</b>
        {nodes.map((n) => (
          <div key={n} className="mono" onClick={() => { setNode(n); void load(n); }} style={{ fontSize: 12, padding: '3px 4px', cursor: 'pointer', background: node === n ? 'rgba(110,139,255,0.18)' : undefined }}>{n}</div>
        ))}
      </div>
      <div className="panel" style={{ padding: 10, overflow: 'auto' }}>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8 }}>
          <b className="mono">{node || 'pick a node'}</b>
          <input className="input" placeholder="filter" value={filter} onChange={(e) => setFilter(e.target.value)} style={{ width: 160 }} />
          <span style={{ fontSize: 12, opacity: 0.8 }}>{msg}</span>
        </div>
        <table className="mono" style={{ width: '100%', fontSize: 12, borderCollapse: 'collapse' }}>
          <tbody>
            {shown.map((r) => {
              const v = pvToJs(r.value);
              const text = edit[r.name] ?? (typeof v === 'object' ? JSON.stringify(v) : String(v));
              const changed = edit[r.name] !== undefined;
              return (
                <tr key={r.name} title={r.description}>
                  <td><input type="checkbox" checked={checked.has(r.name)} onChange={(e) => setChecked((c) => { const x = new Set(c); if (e.target.checked) x.add(r.name); else x.delete(r.name); return x; })} /></td>
                  <td>{r.name}</td>
                  <td style={{ opacity: 0.6 }}>{PTYPES[r.value.type] ?? r.value.type}</td>
                  <td>
                    {r.value.type === 1 ? (
                      <select className="input" style={{ padding: '1px 4px' }} disabled={r.readOnly} value={text} onChange={(e) => setEdit((x) => ({ ...x, [r.name]: e.target.value }))}>
                        <option value="true">true</option><option value="false">false</option>
                      </select>
                    ) : (
                      <input className="input mono" style={{ padding: '1px 6px', width: 220 }} disabled={r.readOnly} value={text} onChange={(e) => setEdit((x) => ({ ...x, [r.name]: e.target.value }))} />
                    )}
                  </td>
                  <td style={{ opacity: 0.6 }}>{r.readOnly ? 'read-only' : r.range}</td>
                  <td>{changed && !r.readOnly && <button className="btn" style={{ padding: '0 8px' }} onClick={() => void set(r)}>Set</button>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {node && <div style={{ fontSize: 11, opacity: 0.6, marginTop: 6 }}>Changes need the car stopped, except parameters the car's config marks as tunable while moving.</div>}
      </div>
      <div className="panel" style={{ padding: 10, overflow: 'auto' }}>
        <b>Presets</b>
        <div style={{ fontSize: 11, opacity: 0.6, wordBreak: 'break-all' }}>{presetDir}</div>
        <div style={{ display: 'flex', gap: 6, margin: '8px 0' }}>
          <input className="input" placeholder="preset name" value={presetName} onChange={(e) => setPresetName(e.target.value)} style={{ flex: 1 }} />
          <button className="btn" onClick={() => void savePreset()}>Save checked</button>
        </div>
        {presets.map((p) => (
          <div key={p} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12, padding: '3px 0' }}>
            <span className="mono">{p}</span>
            <button className="btn" style={{ padding: '0 8px' }} onClick={() => void applyPreset(p)}>Apply</button>
          </div>
        ))}
        {!presets.length && <div style={{ fontSize: 12, opacity: 0.6 }}>none yet: check parameters, name a preset, Save checked</div>}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- nodes and services

async function cli(token: string, cmd: string, arg = ''): Promise<string> {
  const r = await fetch(`/api/ros/cli?cmd=${cmd}&arg=${encodeURIComponent(arg)}&token=${encodeURIComponent(token)}`);
  const j = await r.json();
  if (!r.ok || !j.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j.out as string;
}

/** `ros2 node info` → {section: ["/topic: type", ...]} */
function parseNodeInfo(text: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  let cur = '';
  for (const line of text.split('\n')) {
    const m = line.match(/^\s{2}(\w[\w ]*):\s*$/);
    if (m) { cur = m[1]; out[cur] = []; continue; }
    if (cur && line.trim()) out[cur].push(line.trim());
  }
  return out;
}

/** A JSON starting point from `ros2 interface proto` ("a: 0.0\nb: ''" etc.). */
function protoToJson(proto: string): string {
  const o: Record<string, unknown> = {};
  for (const line of proto.replace(/^"|"$/g, '').split('\n')) {
    const m = line.match(/^([a-z_][\w]*):\s*(.*)$/);
    if (!m) continue;
    const v = m[2].trim();
    o[m[1]] = v === "''" ? '' : v === 'false' || v === 'true' ? v === 'true' : v === '[]' ? [] : Number.isFinite(Number(v)) && v !== '' ? Number(v) : v.startsWith('{') || v === '' ? {} : v;
  }
  return JSON.stringify(o, null, 2);
}

function NodesPanel(props: { token: string }) {
  const { token } = props;
  const [nodes, setNodes] = useState<string[]>([]);
  const [node, setNode] = useState('');
  const [info, setInfo] = useState<Record<string, string[]>>({});
  const [services, setServices] = useState<{ name: string; type: string }[]>([]);
  const [svc, setSvc] = useState<{ name: string; type: string } | null>(null);
  const [req, setReq] = useState('{}');
  const [resp, setResp] = useState('');
  const [msg, setMsg] = useState('');
  const [filter, setFilter] = useState('');
  const refresh = useCallback(async () => {
    setMsg('asking ros2…');
    try {
      setNodes((await cli(token, 'nodes')).split('\n').map((x) => x.trim()).filter((x) => x && !x.includes('/_ros2cli')).sort());
      setServices((await cli(token, 'services')).split('\n').map((l) => l.match(/^(\S+) \[(.+)\]$/)).filter(Boolean).map((m) => ({ name: m![1], type: m![2] })));
      setMsg('');
    } catch (e) {
      setMsg((e as Error).message);
    }
  }, [token]);
  useEffect(() => { void refresh(); }, [refresh]);
  const pickNode = async (n: string) => {
    setNode(n);
    setInfo({});
    try { setInfo(parseNodeInfo(await cli(token, 'node_info', n))); } catch (e) { setMsg((e as Error).message); }
  };
  const pickSvc = async (x: { name: string; type: string }) => {
    setSvc(x);
    setResp('');
    try { setReq(protoToJson(await cli(token, 'proto', x.type))); } catch { setReq('{}'); }
  };
  const call = async () => {
    if (!svc) return;
    let body: unknown;
    try { body = JSON.parse(req); } catch { setResp('request is not valid JSON'); return; }
    try { setResp(JSON.stringify(await rosCall(token, svc.name, svc.type, body), null, 2)); } catch (e) { setResp((e as Error).message); }
  };
  const shownSvc = services.filter((x) => x.name.includes(filter) || x.type.includes(filter));
  return (
    <div style={{ display: 'grid', gridTemplateColumns: '220px 1fr 1fr', gap: 12, height: '100%' }}>
      <div className="panel" style={{ padding: 10, overflow: 'auto' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}><b>Nodes</b><button className="btn" style={{ padding: '0 8px' }} onClick={() => void refresh()}>Refresh</button></div>
        <div style={{ fontSize: 11, opacity: 0.7 }}>{msg}</div>
        {nodes.map((n) => (
          <div key={n} className="mono" onClick={() => void pickNode(n)} style={{ fontSize: 12, padding: '3px 4px', cursor: 'pointer', background: node === n ? 'rgba(110,139,255,0.18)' : undefined }}>{n}</div>
        ))}
      </div>
      <div className="panel" style={{ padding: 10, overflow: 'auto' }}>
        <b className="mono">{node || 'pick a node'}</b>
        {Object.entries(info).map(([sec, items]) => (
          <div key={sec} style={{ marginTop: 8 }}>
            <div style={{ fontSize: 12, opacity: 0.7 }}>{sec} ({items.length})</div>
            {items.map((it) => <div key={it} className="mono" style={{ fontSize: 12, paddingLeft: 8 }}>{it}</div>)}
          </div>
        ))}
      </div>
      <div className="panel" style={{ padding: 10, display: 'flex', flexDirection: 'column', gap: 6, minHeight: 0 }}>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <b>Services</b>
          <input className="input" placeholder="filter" value={filter} onChange={(e) => setFilter(e.target.value)} style={{ flex: 1 }} />
        </div>
        <div style={{ maxHeight: 220, overflow: 'auto' }}>
          {shownSvc.map((x) => (
            <div key={x.name} className="mono" onClick={() => void pickSvc(x)} title={x.type} style={{ fontSize: 12, padding: '2px 4px', cursor: 'pointer', background: svc?.name === x.name ? 'rgba(110,139,255,0.18)' : undefined }}>
              {x.name} <span style={{ opacity: 0.5 }}>{x.type.replace('/srv/', '/')}</span>
            </div>
          ))}
        </div>
        {svc && (
          <>
            <div className="mono" style={{ fontSize: 12 }}>call <b>{svc.name}</b> ({svc.type})</div>
            <textarea className="input mono" value={req} onChange={(e) => setReq(e.target.value)} style={{ minHeight: 110, fontSize: 12 }} />
            <button className="btn" onClick={() => void call()}>Call</button>
            <pre className="mono" style={{ flex: 1, overflow: 'auto', margin: 0, fontSize: 12, background: 'rgba(0,0,0,0.25)', padding: 8, borderRadius: 6 }}>{resp}</pre>
          </>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- camera

function CameraPanel(props: { token: string }) {
  const { topics, refresh } = useGraph(props.token);
  const cams = topics.filter((t) => t.types[0] === 'sensor_msgs/msg/Image' || t.types[0] === 'sensor_msgs/msg/CompressedImage');
  const [sel, setSel] = useState<string | null>(null);
  const [hz, setHz] = useState(5);
  return (
    <div style={{ display: 'grid', gridTemplateColumns: '260px 1fr', gap: 12, height: '100%' }}>
      <div className="panel" style={{ padding: 10, overflow: 'auto' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}><b>Image topics</b><button className="btn" style={{ padding: '0 8px' }} onClick={() => void refresh()}>Refresh</button></div>
        {cams.map((t) => (
          <div key={t.name} className="mono" onClick={() => setSel(t.name)} style={{ fontSize: 12, padding: '3px 4px', cursor: 'pointer', background: sel === t.name ? 'rgba(110,139,255,0.18)' : undefined }}>
            {t.name} <span style={{ opacity: 0.5 }}>{t.types[0].split('/').pop()}</span>
          </div>
        ))}
        {!cams.length && <div style={{ fontSize: 12, opacity: 0.7, marginTop: 6 }}>no Image / CompressedImage topics on the car</div>}
        <label style={{ fontSize: 12, display: 'block', marginTop: 10 }}>
          rate{' '}
          <select className="input" style={{ padding: '2px 4px' }} value={hz} onChange={(e) => setHz(Number(e.target.value))}>
            {[1, 2, 5, 10, 15].map((v) => <option key={v} value={v}>{v} Hz</option>)}
          </select>
        </label>
        <div style={{ fontSize: 11, opacity: 0.6, marginTop: 6 }}>JPEG from the car, raw images scaled to 640 px wide; subscribed only while shown.</div>
      </div>
      <div className="panel" style={{ padding: 10, display: 'grid', placeItems: 'center', minHeight: 0 }}>
        {sel ? (
          <img key={`${sel}-${hz}`} src={`/api/ros/image?topic=${encodeURIComponent(sel)}&hz=${hz}&token=${encodeURIComponent(props.token)}`} alt={sel} style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain', borderRadius: 6 }} />
        ) : (
          <div style={{ opacity: 0.7 }}>Pick an image topic.</div>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- ROS bags

interface BagInfo {
  name: string;
  bytes: number;
  seconds: number | null;
  messages: number | null;
  topics: number | null;
  recording: boolean;
}

const HEAVY = ['sensor_msgs/msg/PointCloud2', 'sensor_msgs/msg/Image', 'sensor_msgs/msg/CompressedImage'];

function BagsPanel(props: { token: string }) {
  const { token } = props;
  const { topics } = useGraph(token);
  const [sel, setSel] = useState<Set<string> | null>(null);
  // 2026-12-08: every topic by default (ros2 bag record -a: topics that appear later are recorded too)
  const [all, setAll] = useState(true);
  const [name, setName] = useState('');
  const [list, setList] = useState<{ dir: string; recording: string | null; bags: BagInfo[] } | null>(null);
  const [msg, setMsg] = useState('');
  const chosen = sel ?? new Set(topics.filter((t) => !HEAVY.includes(t.types[0]) && t.name !== '/rosout' && t.name !== '/parameter_events').map((t) => t.name));
  const load = useCallback(async () => {
    const r = await fetch(`/api/bags?token=${encodeURIComponent(token)}`);
    if (r.ok) setList(await r.json());
  }, [token]);
  useEffect(() => {
    void load();
    const id = setInterval(() => void load(), 2000);
    return () => clearInterval(id);
  }, [load]);
  const post = async (path: string, body: unknown) => {
    const r = await fetch(path, { method: 'POST', body: JSON.stringify({ token, ...(body as object) }) });
    const j = await r.json();
    setMsg(j.ok ? 'ok' : j.error);
    void load();
  };
  const mb = (b: number) => (b / 1e6).toFixed(1);
  return (
    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1.2fr', gap: 12, height: '100%' }}>
      <div className="panel" style={{ padding: 10, overflow: 'auto' }}>
        <b>Record</b> <span style={{ fontSize: 12, opacity: 0.7 }}>ros2 bag record (mcap) on the car</span>
        <div style={{ display: 'flex', gap: 6, margin: '8px 0' }}>
          <input className="input" placeholder="name (optional)" value={name} onChange={(e) => setName(e.target.value)} style={{ flex: 1 }} />
          {list?.recording ? (
            <button className="btn" onClick={() => void post('/api/bags/stop', {})}>■ Stop {list.recording}</button>
          ) : (
            <button className="btn" onClick={() => void post('/api/bags/start', all ? { name: name || undefined, all: true } : { name: name || undefined, all: false, topics: [...chosen] })}>● Record {all ? 'all topics' : `${chosen.size} topics`}</button>
          )}
        </div>
        <div style={{ fontSize: 12, opacity: 0.8 }}>{msg}</div>
        <label style={{ display: 'flex', gap: 6, fontSize: 12, padding: '4px 0' }}>
          <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />
          All topics (also those that appear later)
        </label>
        {!all && <div style={{ fontSize: 11, opacity: 0.6 }}>Point clouds and images are left out unless checked (disk and CPU on the car).</div>}
        {!all && topics.map((t) => (
          <label key={t.name} className="mono" style={{ display: 'flex', gap: 6, fontSize: 12, padding: '1px 0' }}>
            <input type="checkbox" checked={chosen.has(t.name)} onChange={(e) => { const x = new Set(chosen); if (e.target.checked) x.add(t.name); else x.delete(t.name); setSel(x); }} />
            {t.name} <span style={{ opacity: 0.5 }}>{t.types[0]?.split('/').pop()}</span>
          </label>
        ))}
      </div>
      <div className="panel" style={{ padding: 10, overflow: 'auto' }}>
        <b>Bags</b> <span style={{ fontSize: 11, opacity: 0.6 }}>{list?.dir}</span>
        <table className="mono" style={{ width: '100%', fontSize: 12, marginTop: 8 }}>
          <tbody>
            {list?.bags.map((b) => (
              <tr key={b.name}>
                <td>{b.recording ? '● ' : ''}{b.name}</td>
                <td>{mb(b.bytes)} MB</td>
                <td>{b.seconds !== null ? `${b.seconds.toFixed(1)} s` : b.recording ? 'recording' : '—'}</td>
                <td>{b.messages ?? '—'} msgs</td>
                <td>
                  {!b.recording && (
                    <>
                      <a className="btn" style={{ padding: '0 6px' }} href={`/api/bags/${encodeURIComponent(b.name)}/download?token=${encodeURIComponent(token)}`}>Download</a>{' '}
                      <button className="btn" style={{ padding: '0 6px' }} onClick={() => { if (window.confirm(`Delete ${b.name}?`)) void post(`/api/bags/${encodeURIComponent(b.name)}/delete`, {}); }}>Delete</button>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {!list?.bags.length && <div style={{ fontSize: 12, opacity: 0.6 }}>no bags yet</div>}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- TF tree (rqt_tf_tree / view_frames)

interface TfLink {
  parent: string;
  child: string;
  isStatic: boolean;
  x: number; y: number; z: number;
  yawDeg: number;
  last: number; // car time of the last message
  stampAge: number | null; // receive time - header stamp
  times: number[]; // receive times for the rate (last 5 s)
}

/** The TF tree from /tf and /tf_static: parent -> child, static or dynamic, rate, age, offset. */
function TfTreePanel(props: { token: string }) {
  const links = useRef(new Map<string, TfLink>());
  const [now, setNow] = useState(0);
  const [, setTick] = useState(0);
  const onMsg = useCallback((isStatic: boolean) => (ev: WatchEvent) => {
    type Tr = { header: { frame_id: string; stamp?: { sec: number; nanosec: number } }; child_frame_id: string; transform: { translation: { x: number; y: number; z: number }; rotation: { x: number; y: number; z: number; w: number } } };
    const raw = (ev.msg as { transforms?: Tr[] | { _head?: Tr[] } }).transforms;
    const trs: Tr[] = Array.isArray(raw) ? raw : raw?._head ?? [];
    for (const tr of trs) {
      const child = tr.child_frame_id.replace(/^\//, '');
      const parent = tr.header.frame_id.replace(/^\//, '');
      const q = tr.transform.rotation;
      const yaw = Math.atan2(2 * (q.w * q.z + q.x * q.y), 1 - 2 * (q.y * q.y + q.z * q.z));
      const st = tr.header.stamp;
      const old = links.current.get(child);
      const times = old && !isStatic ? [...old.times.filter((t) => t > ev.t - 5), ev.t] : [ev.t];
      links.current.set(child, {
        parent, child, isStatic,
        x: tr.transform.translation.x, y: tr.transform.translation.y, z: tr.transform.translation.z,
        yawDeg: (yaw * 180) / Math.PI,
        last: ev.t,
        stampAge: st && (st.sec || st.nanosec) ? ev.t - (st.sec + st.nanosec * 1e-9) : null,
        times,
      });
    }
    setNow((n) => Math.max(n, ev.t));
  }, []);
  const onStatic = useMemo(() => onMsg(true), [onMsg]);
  const onDynamic = useMemo(() => onMsg(false), [onMsg]);
  const errS = useWatchEach(props.token, '/tf_static', onStatic);
  const errD = useWatchEach(props.token, '/tf', onDynamic);
  useEffect(() => {
    const id = setInterval(() => setTick((x) => x + 1), 1000);
    return () => clearInterval(id);
  }, []);

  const all = [...links.current.values()];
  const children = new Map<string, TfLink[]>();
  for (const l of all) children.set(l.parent, [...(children.get(l.parent) ?? []), l]);
  const childSet = new Set(all.map((l) => l.child));
  const roots = [...new Set(all.map((l) => l.parent))].filter((f) => !childSet.has(f)).sort();
  // A frame with two parents cannot happen in this map (keyed by child); a cycle leaves frames unreachable.
  const shown = new Set<string>();
  const rows: { frame: string; depth: number; link?: TfLink }[] = [];
  const walk = (f: string, depth: number, link?: TfLink) => {
    if (shown.has(f) || depth > 32) return;
    shown.add(f);
    rows.push({ frame: f, depth, link });
    for (const c of (children.get(f) ?? []).sort((a, b) => a.child.localeCompare(b.child))) walk(c.child, depth + 1, c);
  };
  roots.forEach((r) => walk(r, 0));
  const cyclic = all.filter((l) => !shown.has(l.child));
  const rate = (l: TfLink) => (l.times.length > 1 ? (l.times.length - 1) / Math.max(1e-3, l.times[l.times.length - 1] - l.times[0]) : 0);
  const stale = (l: TfLink) => !l.isStatic && now - l.last > 1.0;

  return (
    <div className="panel" style={{ padding: 12, height: '100%', overflow: 'auto' }}>
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', marginBottom: 8, fontSize: 12 }}>
        <b>{all.length} transforms · {roots.length} tree{roots.length === 1 ? '' : 's'}</b>
        {roots.length > 1 && <span style={{ color: '#ffb15c' }}>more than one root: these frames are not connected ({roots.join(', ')})</span>}
        {cyclic.length > 0 && <span style={{ color: '#ff7a7a' }}>cycle: {cyclic.map((l) => l.child).join(', ')}</span>}
        <span style={{ opacity: 0.6 }}>/tf and /tf_static, every message, only while this page is open</span>
        <button className="btn" onClick={() => { links.current.clear(); setNow(0); }}>Clear</button>
      </div>
      {(errS || errD) && <div style={{ color: '#ffb15c', fontSize: 12 }}>{errS ? `/tf_static: ${errS}` : ''} {errD ? `/tf: ${errD}` : ''}</div>}
      {!all.length ? (
        <div style={{ opacity: 0.7 }}>No transforms yet (start the drivers or the static TF module).</div>
      ) : (
        <table className="mono" style={{ width: '100%', fontSize: 12, borderCollapse: 'collapse' }}>
          <thead>
            <tr style={{ textAlign: 'left', opacity: 0.7 }}>
              <th>frame</th><th>kind</th><th>rate</th><th>last</th><th>stamp age</th><th>x, y, z (m)</th><th>yaw</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ frame, depth, link }) => (
              <tr key={frame} style={{ borderTop: '1px solid rgba(39,51,77,0.5)', color: link && stale(link) ? '#ffb15c' : undefined }}>
                <td style={{ paddingLeft: 6 + depth * 18 }}>{depth ? '└ ' : ''}<b>{frame}</b></td>
                <td>{link ? (link.isStatic ? 'static' : 'dynamic') : 'root'}</td>
                <td>{link && !link.isStatic ? `${rate(link).toFixed(1)} Hz` : ''}</td>
                <td>{link && !link.isStatic ? `${(now - link.last).toFixed(1)} s ago` : ''}</td>
                <td>{link?.stampAge != null && !link.isStatic ? `${(link.stampAge * 1e3).toFixed(0)} ms` : ''}</td>
                <td>{link ? `${link.x.toFixed(3)}, ${link.y.toFixed(3)}, ${link.z.toFixed(3)}` : ''}</td>
                <td>{link ? `${link.yawDeg.toFixed(1)}°` : ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
