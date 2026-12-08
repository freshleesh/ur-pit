import { useEffect, useMemo, useRef, useState } from 'react';
import type { TelemetryRun } from '../protocol/store';

interface PlotsPanelProps {
  run: TelemetryRun;
  t: number; // absolute current time
  tick: number; // render pulse
}

const SERIES_COLORS = ['#3ee0ff', '#3ddc97', '#ffb547', '#ff5d6c', '#b48cff', '#8fa8ff'];

function stateColor(st: string): string {
  const s = st.toUpperCase();
  if (s.includes('OVERTAKE')) return '#ffb547';
  if (s.includes('RECOV') || s.includes('STOP')) return '#ff5d6c';
  if (s.includes('TRAIL')) return '#8fa8ff';
  return '#3ddc97';
}

export function PlotsPanel({ run, t, tick }: PlotsPanelProps) {
  const primary = run.primaryCarName();
  const series = run.cars.get(primary);
  const car = series?.carAt(t) ?? null;
  const stack = series?.stackAt(t) ?? null;

  const speedCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const ggCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const metricsCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const [metricQuery, setMetricQuery] = useState('');
  const [selectedMetrics, setSelectedMetrics] = useState<string[]>(['pid_err', 'mu_est']);
  const [cursorRel, setCursorRel] = useState<number | null>(null);

  const availableMetrics = useMemo(() => run.allMetricNames(primary), [run, primary, tick]);

  const activeMetricList = useMemo(() => {
    const valid = selectedMetrics.filter((k) => availableMetrics.includes(k));
    if (valid.length > 0) return valid;
    return availableMetrics.slice(0, 2);
  }, [selectedMetrics, availableMetrics]);

  const filteredMetricChips = useMemo(() => {
    const q = metricQuery.trim().toLowerCase();
    return q ? availableMetrics.filter((m) => m.toLowerCase().includes(q)) : availableMetrics;
  }, [availableMetrics, metricQuery]);

  const toggleMetric = (name: string) => {
    setSelectedMetrics((prev) =>
      prev.includes(name) ? prev.filter((x) => x !== name) : [...prev, name].slice(0, 6),
    );
  };

  const t0 = run.t0 ?? t;
  const winSec = 14.0;
  const tMax = t;
  const tMin = t - winSec;

  // Draw Speed + Steer Chart + State Strip
  useEffect(() => {
    const canvas = speedCanvasRef.current;
    if (!canvas || !series) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (w === 0 || h === 0) return;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#080d18';
    ctx.fillRect(0, 0, w, h);

    const frames = series.windowFrames(tMin, tMax);
    const xOf = (ft: number) => ((ft - tMin) / winSec) * w;

    // Gridlines
    ctx.strokeStyle = 'rgba(39, 51, 77, 0.5)';
    ctx.lineWidth = 1;
    for (let k = 1; k <= 3; k++) {
      const y = (h - 22) * (k / 4);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }

    if (frames.length > 1) {
      let maxSpd = 5.0;
      for (const f of frames) {
        const sp = Math.hypot(f.vx, f.vy);
        if (sp > maxSpd) maxSpd = sp;
        if (Number.isFinite(f.target_speed) && f.target_speed > maxSpd) maxSpd = f.target_speed;
      }
      maxSpd = Math.ceil(maxSpd);
      const ySpd = (v: number) => h - 24 - (Math.max(0, v) / maxSpd) * (h - 32);

      // Target speed dashed
      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = '#ffb547';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      let started = false;
      for (const f of frames) {
        if (!Number.isFinite(f.target_speed)) continue;
        const x = xOf(f.t);
        const y = ySpd(f.target_speed);
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.restore();

      // Actual speed
      ctx.strokeStyle = '#3ee0ff';
      ctx.lineWidth = 2;
      ctx.beginPath();
      frames.forEach((f, i) => {
        const x = xOf(f.t);
        const y = ySpd(Math.hypot(f.vx, f.vy));
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();

      // Steer trace (mapped [-0.5, 0.5] rad across plot height)
      ctx.strokeStyle = 'rgba(180, 140, 255, 0.7)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      frames.forEach((f, i) => {
        const x = xOf(f.t);
        const y = (h - 22) * 0.5 - (f.steer / 0.5) * ((h - 32) * 0.4);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();

      ctx.fillStyle = '#8d9bb5';
      ctx.font = '10px monospace';
      ctx.fillText(`0..${maxSpd} m/s`, 6, 12);
      ctx.fillStyle = '#3ee0ff';
      ctx.fillText('speed', w - 135, 12);
      ctx.fillStyle = '#ffb547';
      ctx.fillText('target', w - 90, 12);
      ctx.fillStyle = '#b48cff';
      ctx.fillText('steer', w - 42, 12);
    }

    // State strip along bottom 16px
    const stripY = h - 16;
    ctx.fillStyle = '#111829';
    ctx.fillRect(0, stripY, w, 16);
    for (let i = 0; i < series.stack.length; i++) {
      const st = series.stack[i];
      const stNext = series.stack[i + 1];
      const a = Math.max(tMin, st.t);
      const b = Math.min(tMax, stNext ? stNext.t : tMax);
      if (b <= a) continue;
      ctx.fillStyle = stateColor(st.state);
      ctx.fillRect(xOf(a), stripY + 2, Math.max(2, xOf(b) - xOf(a)), 12);
    }

    // Event markers
    for (const ev of run.events) {
      if (ev.t < tMin || ev.t > tMax) continue;
      const ex = xOf(ev.t);
      ctx.strokeStyle = ev.kind === 'lap' ? '#3ddc97' : ev.kind === 'error' || ev.kind === 'crash' ? '#ff5d6c' : '#ffb547';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(ex, 0);
      ctx.lineTo(ex, stripY);
      ctx.stroke();
    }

    if (cursorRel !== null) {
      const cx = cursorRel * w;
      ctx.strokeStyle = 'rgba(255,255,255,0.45)';
      ctx.beginPath();
      ctx.moveTo(cx, 0);
      ctx.lineTo(cx, h);
      ctx.stroke();
    }
  }, [series, run.events, tMin, tMax, tick, cursorRel]);

  // Draw G-G Friction Circle
  useEffect(() => {
    const canvas = ggCanvasRef.current;
    if (!canvas || !series) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (w === 0 || h === 0) return;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#080d18';
    ctx.fillRect(0, 0, w, h);

    const cx = w / 2;
    const cy = h / 2;
    const g = 9.81;
    const rad = Math.min(w, h) * 0.42;

    ctx.strokeStyle = 'rgba(54, 69, 102, 0.7)';
    ctx.lineWidth = 1;
    for (const frac of [0.5, 1.0]) {
      ctx.beginPath();
      ctx.arc(cx, cy, rad * frac, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.moveTo(cx - rad, cy);
    ctx.lineTo(cx + rad, cy);
    ctx.moveTo(cx, cy - rad);
    ctx.lineTo(cx, cy + rad);
    ctx.stroke();

    const trail = series.windowFrames(t - 4.0, t);
    for (let i = 0; i < trail.length; i++) {
      const f = trail[i];
      const alpha = 0.15 + 0.7 * (i / Math.max(1, trail.length));
      const px = cx + (f.ay / g) * rad;
      const py = cy - (f.ax / g) * rad;
      ctx.fillStyle = `rgba(62, 224, 255, ${alpha.toFixed(2)})`;
      ctx.fillRect(px - 1.5, py - 1.5, 3, 3);
    }
    if (car) {
      const px = cx + (car.ay / g) * rad;
      const py = cy - (car.ax / g) * rad;
      ctx.fillStyle = '#ffb547';
      ctx.beginPath();
      ctx.arc(px, py, 4.5, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.fillStyle = '#8d9bb5';
    ctx.font = '10px monospace';
    ctx.fillText('1.0g', cx + rad - 22, cy - 4);
    ctx.fillText('G-G', 6, 12);
  }, [series, car, t, tick]);

  // Draw Multi-Series Metrics Plotter
  useEffect(() => {
    const canvas = metricsCanvasRef.current;
    if (!canvas || !series) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (w === 0 || h === 0) return;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#080d18';
    ctx.fillRect(0, 0, w, h);

    if (activeMetricList.length === 0) {
      ctx.fillStyle = '#5d6b85';
      ctx.font = '12px sans-serif';
      ctx.fillText('No Msg::Metrics channels received in this stream', 12, h / 2);
      return;
    }

    const datasets = activeMetricList.map((name, idx) => ({
      name,
      color: SERIES_COLORS[idx % SERIES_COLORS.length],
      pts: series.metricWindow(name, tMin, tMax, t0),
    }));

    const xOfRel = (relT: number) => ((relT - (tMin - t0)) / winSec) * w;

    datasets.forEach((ds, idx) => {
      if (ds.pts.length < 2) return;
      let vMin = Infinity;
      let vMax = -Infinity;
      for (const [, v] of ds.pts) {
        if (v < vMin) vMin = v;
        if (v > vMax) vMax = v;
      }
      if (Math.abs(vMax - vMin) < 1e-4) {
        vMin -= 0.5;
        vMax += 0.5;
      }
      ctx.strokeStyle = ds.color;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ds.pts.forEach(([rt, v], i) => {
        const x = xOfRel(rt);
        const y = h - 10 - ((v - vMin) / (vMax - vMin)) * (h - 24);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();

      const lastVal = ds.pts.at(-1)?.[1];
      ctx.fillStyle = ds.color;
      ctx.font = '10px monospace';
      ctx.fillText(`${ds.name}:${lastVal !== undefined ? lastVal.toFixed(2) : '--'}`, 6 + idx * 105, 12);
    });

    if (cursorRel !== null) {
      const cx = cursorRel * w;
      ctx.strokeStyle = 'rgba(255,255,255,0.45)';
      ctx.beginPath();
      ctx.moveTo(cx, 0);
      ctx.lineTo(cx, h);
      ctx.stroke();
    }
  }, [series, activeMetricList, tMin, tMax, t0, tick, cursorRel]);

  const laps = run.laps(primary, t);
  const bestLap = laps.length ? Math.min(...laps.map((l) => l.lapTime)) : null;

  return (
    <div className="side-stack">
      <div className="panel">
        <div className="panel-head">
          <span>Vehicle Telemetry ({primary.toUpperCase()})</span>
          <span
            className="tag"
            style={{
              borderColor: stack ? stateColor(stack.state) : undefined,
              color: stack ? stateColor(stack.state) : undefined,
            }}
          >
            {stack?.state || 'UNKNOWN'}
          </span>
        </div>
        <div className="kpi-grid">
          <div className="kpi">
            <div className="kpi-lbl">Speed</div>
            <div className="kpi-val mono">
              {car ? Math.hypot(car.vx, car.vy).toFixed(2) : '--'} <small style={{ fontSize: 10 }}>m/s</small>
            </div>
            <div className="kpi-sub mono">
              tgt {car && Number.isFinite(car.target_speed) ? car.target_speed.toFixed(2) : '--'}
            </div>
          </div>
          <div className="kpi">
            <div className="kpi-lbl">Steer</div>
            <div className="kpi-val mono">
              {car ? ((car.steer * 180) / Math.PI).toFixed(1) : '--'}°
            </div>
            <div className="kpi-sub mono">
              cmd {car ? ((car.cmd_steer * 180) / Math.PI).toFixed(1) : '--'}°
            </div>
          </div>
          <div className="kpi">
            <div className="kpi-lbl">Lat Accel</div>
            <div className="kpi-val mono">
              {car ? (car.ay / 9.81).toFixed(2) : '--'} <small style={{ fontSize: 10 }}>g</small>
            </div>
            <div className="kpi-sub mono">
              ax {car ? (car.ax / 9.81).toFixed(2) : '--'}g
            </div>
          </div>
          <div className="kpi">
            <div className="kpi-lbl">Frenet (s, d)</div>
            <div className="kpi-val mono">{car ? car.s.toFixed(1) : '--'}m</div>
            <div className="kpi-sub mono">d {car ? car.d.toFixed(2) : '--'}m</div>
          </div>
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <span>Speed, Steer & State Timeline</span>
          <span className="mono">{(t - t0).toFixed(1)} s</span>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 122px', gap: 8 }}>
          <canvas
            ref={speedCanvasRef}
            className="chart-canvas"
            onMouseMove={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setCursorRel((e.clientX - r.left) / Math.max(1, r.width));
            }}
            onMouseLeave={() => setCursorRel(null)}
          />
          <canvas ref={ggCanvasRef} className="chart-canvas" />
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <span>Metrics Plotter</span>
          <input
            type="search"
            className="input mono"
            style={{ width: 130, padding: '2px 7px', fontSize: 11 }}
            placeholder="filter metrics..."
            value={metricQuery}
            onChange={(e) => setMetricQuery(e.target.value)}
          />
        </div>
        <div className="metric-chips">
          {filteredMetricChips.map((name) => (
            <button
              key={name}
              className={`chip mono ${activeMetricList.includes(name) ? 'on' : ''}`}
              onClick={() => toggleMetric(name)}
            >
              {name}
            </button>
          ))}
        </div>
        <canvas
          ref={metricsCanvasRef}
          className="chart-canvas"
          style={{ height: 110 }}
          onMouseMove={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            setCursorRel((e.clientX - r.left) / Math.max(1, r.width));
          }}
          onMouseLeave={() => setCursorRel(null)}
        />
      </div>

      <div className="panel">
        <div className="panel-head">
          <span>Laps & Recent Events</span>
          {bestLap !== null && <span className="tag ok mono">BEST {bestLap.toFixed(2)}s</span>}
        </div>
        {laps.length > 0 && (
          <table className="tbl mono" style={{ marginBottom: 8 }}>
            <thead>
              <tr>
                <th>Lap</th>
                <th>Time</th>
                <th>Δ Best</th>
                <th title="mean |lateral error| to the raceline over the lap">e avg</th>
                <th title="max |lateral error| to the raceline over the lap">e max</th>
                <th title="integral of |lateral error| to the raceline over the lap time (IAE)">∫|e|dt</th>
              </tr>
            </thead>
            <tbody>
              {laps.slice(-4).reverse().map((l) => (
                <tr key={l.index}>
                  <td>#{l.index}</td>
                  <td>{l.lapTime.toFixed(3)}s</td>
                  <td style={{ color: bestLap !== null && l.lapTime <= bestLap + 0.001 ? 'var(--ok)' : 'var(--dim)' }}>
                    +{bestLap !== null ? (l.lapTime - bestLap).toFixed(3) : '0.000'}s
                  </td>
                  <td>{l.errAvgCm !== null ? `${l.errAvgCm.toFixed(1)}cm` : '–'}</td>
                  <td>{l.errMaxCm !== null ? `${l.errMaxCm.toFixed(1)}cm` : '–'}</td>
                  <td>{l.iaeCmS !== null ? `${l.iaeCmS.toFixed(1)}cm·s` : '–'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <div style={{ maxHeight: 110, overflowY: 'auto', fontSize: 11 }} className="mono">
          {run.events.slice(-6).reverse().map((ev, i) => (
            <div key={i} style={{ padding: '2px 0', color: ev.kind === 'lap' ? 'var(--ok)' : 'var(--dim)' }}>
              [{(ev.t - t0).toFixed(1)}s] {ev.kind}: {ev.text}
            </div>
          ))}
          {run.events.length === 0 && <div style={{ color: 'var(--dim2)' }}>No events recorded yet</div>}
        </div>
      </div>
    </div>
  );
}
