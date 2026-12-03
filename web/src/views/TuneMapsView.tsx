import { useEffect, useState } from 'react';
import type { BoardClient } from '../protocol/clients';
import { decodeUrtelBuffer } from '../protocol/codec';
import { TelemetryRun } from '../protocol/store';
import type { BoardStatic, MapCatalog, RecordingEntry, TfHealth, TunableParam } from '../protocol/types';

interface TuneMapsViewProps {
  board: BoardClient;
  staticInfo: BoardStatic | null;
  token: string;
  carSpeed: number;
  tfHealth: TfHealth | null;
  onRefreshStatic: () => void;
  onLoadReplayRun: (run: TelemetryRun) => void;
  onToast: (msg: string) => void;
}

export function TuneMapsView({
  board,
  staticInfo,
  token,
  carSpeed,
  tfHealth,
  onRefreshStatic,
  onLoadReplayRun,
  onToast,
}: TuneMapsViewProps) {
  const [maps, setMaps] = useState<MapCatalog | null>(null);
  const [vars, setVars] = useState<Record<string, string>>(() => staticInfo?.vars ?? {});
  const [restartAffected, setRestartAffected] = useState(true);
  const [params, setParams] = useState<TunableParam[]>(() => staticInfo?.tunable_params ?? []);
  const [drafts, setDrafts] = useState<Record<string, number | boolean | string>>({});
  const [recordings, setRecordings] = useState<RecordingEntry[]>([]);

  const loadAll = async () => {
    const [mRes, vRes, pRes, rRes] = await Promise.allSettled([
      board.getMaps(),
      board.getVars(),
      board.getParams(),
      board.listRecordings(),
    ]);
    if (mRes.status === 'fulfilled') setMaps(mRes.value);
    const resolvedVars =
      vRes.status === 'fulfilled'
        ? vRes.value.vars
        : mRes.status === 'fulfilled'
          ? mRes.value.vars
          : staticInfo?.vars;
    if (resolvedVars) setVars(resolvedVars);

    const resolvedParams =
      pRes.status === 'fulfilled' ? pRes.value.params : staticInfo?.tunable_params;
    if (resolvedParams) {
      setParams(resolvedParams);
      const d: Record<string, number | boolean | string> = {};
      for (const p of resolvedParams) {
        if (p.value !== undefined) d[p.id] = p.value;
      }
      setDrafts(d);
    }
    if (rRes.status === 'fulfilled') setRecordings(rRes.value.recordings);
  };

  useEffect(() => {
    void loadAll();
  }, [board, staticInfo]);

  const activeMapObj = maps?.maps.find((m) => m.name === vars.map) || maps?.maps[0];

  const applyVars = async () => {
    try {
      await board.setVars(vars, token, restartAffected);
      onRefreshStatic();
      onToast(`Applied vars (${Object.entries(vars).map(([k, v]) => `${k}=${v}`).join(', ')})`);
    } catch (err) {
      onToast(`Vars update failed: ${(err as Error).message}`);
    }
  };

  const applyParam = async (id: string, val: number | boolean | string) => {
    try {
      const res = await board.setParams([{ id, value: val }], token);
      if (res.params) setParams(res.params);
      onToast(`Set ${id} = ${String(val)}`);
    } catch (err) {
      onToast(`Param error: ${(err as Error).message}`);
    }
  };

  const resetAllParams = async () => {
    const updates = params
      .filter((p) => p.default !== undefined && p.value !== p.default)
      .map((p) => ({ id: p.id, value: p.default! }));
    if (updates.length === 0) return;
    try {
      const res = await board.setParams(updates, token);
      if (res.params) {
        setParams(res.params);
        const next: Record<string, number | boolean | string> = {};
        for (const p of res.params) {
          if (p.value !== undefined) next[p.id] = p.value;
        }
        setDrafts(next);
      }
      onToast('Reset tunable parameters to defaults');
    } catch (err) {
      onToast(`Reset failed: ${(err as Error).message}`);
    }
  };

  const savePreset = async () => {
    try {
      const res = await board.saveParams(token);
      onToast(`Preset saved${res.path ? `: ${res.path}` : ''}`);
    } catch (err) {
      onToast(`Save failed: ${(err as Error).message}`);
    }
  };

  const loadCarRecording = async (recName: string) => {
    try {
      const resp = await fetch(board.recordingUrl(recName));
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const buf = await resp.arrayBuffer();
      const parsed = decodeUrtelBuffer(buf);
      const run = new TelemetryRun(recName, false);
      for (const m of parsed.messages) run.push(m);
      onLoadReplayRun(run);
      onToast(`Loaded ${recName} (${parsed.messages.length} frames) in RACE Replay`);
    } catch (err) {
      onToast(`Load failed: ${(err as Error).message}`);
    }
  };

  return (
    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="panel">
          <div className="panel-head">
            <span>Map, Raceline & Overtake Sectors</span>
            {maps && <span className="tag mono">{maps.maps_dir}</span>}
            {activeMapObj && (
              <a className="btn" href={`/api/maps/${encodeURIComponent(activeMapObj.name)}/download?token=${encodeURIComponent(token)}`} title="the map folder as a .tar (map, racelines, sectors)">
                Download {activeMapObj.name}
              </a>
            )}
          </div>
          {maps ? (
            <div style={{ display: 'grid', gap: 8 }}>
              <label style={{ display: 'grid', gridTemplateColumns: '110px 1fr', alignItems: 'center', gap: 8 }}>
                <span style={{ color: 'var(--dim)' }}>Map</span>
                <select
                  className="input mono"
                  value={vars.map || ''}
                  onChange={(e) => {
                    const m = maps.maps.find((x) => x.name === e.target.value);
                    setVars({
                      ...vars,
                      map: e.target.value,
                      raceline: m?.racelines[0] || vars.raceline,
                      ot_sectors: m?.ot_sectors[0] || vars.ot_sectors,
                    });
                  }}
                >
                  {maps.maps.map((m) => (
                    <option key={m.name} value={m.name}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </label>

              <label style={{ display: 'grid', gridTemplateColumns: '110px 1fr', alignItems: 'center', gap: 8 }}>
                <span style={{ color: 'var(--dim)' }}>Raceline</span>
                <select
                  className="input mono"
                  value={vars.raceline || ''}
                  onChange={(e) => setVars({ ...vars, raceline: e.target.value })}
                >
                  {(activeMapObj?.racelines || [vars.raceline || '']).map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
                </select>
              </label>

              <label style={{ display: 'grid', gridTemplateColumns: '110px 1fr', alignItems: 'center', gap: 8 }}>
                <span style={{ color: 'var(--dim)' }}>OT Sectors</span>
                <select
                  className="input mono"
                  value={vars.ot_sectors || ''}
                  onChange={(e) => setVars({ ...vars, ot_sectors: e.target.value })}
                >
                  {(activeMapObj?.ot_sectors || [vars.ot_sectors || '']).map((o) => (
                    <option key={o} value={o}>
                      {o}
                    </option>
                  ))}
                </select>
              </label>

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 4 }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, color: 'var(--dim)' }}>
                  <input
                    type="checkbox"
                    checked={restartAffected}
                    onChange={(e) => setRestartAffected(e.target.checked)}
                  />
                  Restart affected stack modules on apply
                </label>
                <button className="btn primary" onClick={() => void applyVars()}>
                  Apply Map Vars
                </button>
              </div>
            </div>
          ) : Object.keys(vars).length > 0 ? (
            <div style={{ display: 'grid', gap: 8 }}>
              {Object.entries(vars).map(([k, v]) => (
                <label key={k} style={{ display: 'grid', gridTemplateColumns: '110px 1fr', alignItems: 'center', gap: 8 }}>
                  <span style={{ color: 'var(--dim)' }} className="mono">{k}</span>
                  <input
                    className="input mono"
                    data-var-key={k}
                    value={v}
                    onChange={(e) => setVars({ ...vars, [k]: e.target.value })}
                  />
                </label>
              ))}
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 4 }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, color: 'var(--dim)' }}>
                  <input
                    type="checkbox"
                    checked={restartAffected}
                    onChange={(e) => setRestartAffected(e.target.checked)}
                  />
                  Restart affected stack modules on apply
                </label>
                <button className="btn primary" onClick={() => void applyVars()}>
                  Apply Vars
                </button>
              </div>
            </div>
          ) : (
            <div style={{ color: 'var(--dim)' }}>Connect to ur-pit-board to edit runtime vars and maps.</div>
          )}
        </div>

        <div className="panel">
          <div className="panel-head">
            <span>TF Chain & Header Stamp Skew</span>
            <span className="mono">{tfHealth ? `${tfHealth.links.length} links` : 'waiting'}</span>
          </div>
          <table className="tbl mono">
            <thead>
              <tr>
                <th>Transform</th>
                <th>Translation [m]</th>
                <th>Age</th>
                <th>Stamp Skew</th>
              </tr>
            </thead>
            <tbody>
              {(tfHealth?.links || []).map((l) => {
                const skewCls = Math.abs(l.stamp_skew_ms) > 25 ? 'bad' : Math.abs(l.stamp_skew_ms) > 10 ? 'warn' : 'ok';
                return (
                  <tr key={`${l.parent}->${l.child}`}>
                    <td>
                      {l.parent} → {l.child}
                    </td>
                    <td>
                      [{l.tx[0].toFixed(2)}, {l.tx[1].toFixed(2)}, {l.tx[2].toFixed(2)}]
                    </td>
                    <td>{l.age_ms.toFixed(1)} ms</td>
                    <td>
                      <span className={`tag ${skewCls}`}>{l.stamp_skew_ms.toFixed(1)} ms</span>
                    </td>
                  </tr>
                );
              })}
              {!tfHealth && (
                <tr>
                  <td colSpan={4} style={{ color: 'var(--dim2)' }}>
                    Enable `tf` channel in BRIDGE to inspect transform skew
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="panel">
          <div className="panel-head">
            <span>Live ROS 2 Parameter Tuning</span>
            <div style={{ display: 'flex', gap: 6 }}>
              <button className="btn" onClick={() => void resetAllParams()}>
                Reset Defaults
              </button>
              <button className="btn primary" onClick={() => void savePreset()}>
                Save Preset
              </button>
            </div>
          </div>

          <table className="tbl">
            <thead>
              <tr>
                <th>Parameter</th>
                <th>Value</th>
                <th>Safety</th>
                <th>Set</th>
              </tr>
            </thead>
            <tbody>
              {params.map((p) => {
                const cur = drafts[p.id] ?? p.value ?? p.default ?? 0;
                const modified = p.default !== undefined && cur !== p.default;
                const locked = p.allow_while_moving === false && carSpeed > 0.25;
                return (
                  <tr key={p.id}>
                    <td>
                      <div style={{ fontWeight: 700 }}>{p.label || p.id}</div>
                      <div className="mono" style={{ fontSize: 10.5, color: 'var(--dim)' }}>
                        {p.node}.{p.param}
                        {modified && (
                          <span className="tag warn" style={{ marginLeft: 6 }}>
                            default {String(p.default)}
                          </span>
                        )}
                      </div>
                    </td>
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        {typeof cur === 'number' && typeof p.min === 'number' && typeof p.max === 'number' && (
                          <input
                            type="range"
                            min={p.min}
                            max={p.max}
                            step={p.step ?? 0.05}
                            value={cur}
                            onChange={(e) =>
                              setDrafts((d) => ({ ...d, [p.id]: Number(e.target.value) }))
                            }
                            style={{ width: 90 }}
                          />
                        )}
                        <input
                          type="number"
                          className="input mono"
                          style={{ width: 70 }}
                          step={p.step ?? 0.05}
                          value={String(cur)}
                          onChange={(e) =>
                            setDrafts((d) => ({ ...d, [p.id]: Number(e.target.value) }))
                          }
                        />
                      </div>
                    </td>
                    <td>
                      <span className={`tag ${locked ? 'bad' : 'ok'}`}>
                        {locked ? 'STOP REQUIRED' : p.allow_while_moving ? 'live' : 'stopped'}
                      </span>
                    </td>
                    <td>
                      <button
                        className="btn"
                        disabled={locked}
                        onClick={() => void applyParam(p.id, cur)}
                      >
                        Apply
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <div className="panel">
          <div className="panel-head">
            <span>On-Car .urtel Recordings</span>
            <button className="btn" onClick={() => void loadAll()}>
              Refresh
            </button>
          </div>
          <table className="tbl mono">
            <thead>
              <tr>
                <th>File</th>
                <th>Size</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {recordings.map((r) => (
                <tr key={r.name}>
                  <td>
                    <div>{r.name}</div>
                    {r.label && <div style={{ fontSize: 10.5, color: 'var(--dim)' }}>{r.label}</div>}
                  </td>
                  <td>{(r.size_bytes / 1024).toFixed(0)} KB</td>
                  <td style={{ display: 'flex', gap: 6 }}>
                    <button className="btn primary" onClick={() => void loadCarRecording(r.name)}>
                      Open Replay
                    </button>
                    <a className="btn" href={board.recordingUrl(r.name)} download={r.name}>
                      Download
                    </a>
                  </td>
                </tr>
              ))}
              {recordings.length === 0 && (
                <tr>
                  <td colSpan={3} style={{ color: 'var(--dim2)' }}>No recordings available</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
