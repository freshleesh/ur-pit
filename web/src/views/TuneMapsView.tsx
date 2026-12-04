import { useEffect, useState } from 'react';
import type { BoardClient } from '../protocol/clients';
import { decodeUrtelBuffer } from '../protocol/codec';
import { TelemetryRun } from '../protocol/store';
import type { BoardStatic, MapCatalog, MapTool, RecordingEntry, TfHealth, TunableParam } from '../protocol/types';

interface TuneMapsViewProps {
  board: BoardClient;
  staticInfo: BoardStatic | null;
  token: string;
  carSpeed: number;
  tfHealth: TfHealth | null;
  onRefreshStatic: () => void;
  onLoadReplayRun: (run: TelemetryRun) => void;
  onToast: (msg: string) => void;
  /** Tuning lock (board POST /api/tune_lock): parameters cannot change. */
  tuneLocked?: boolean;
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
  tuneLocked,
}: TuneMapsViewProps) {
  const [presets, setPresets] = useState<string[]>([]);
  const [presetSel, setPresetSel] = useState('');
  const [presetName, setPresetName] = useState('');
  const loadPresets = async () => {
    try {
      const r = await fetch(`/api/presets?token=${encodeURIComponent(token)}`);
      const j = await r.json();
      if (r.ok) {
        setPresets(j.presets ?? []);
        setPresetSel((cur) => (cur && (j.presets ?? []).includes(cur) ? cur : (j.presets ?? [])[0] ?? ''));
      }
    } catch {
      /* offline */
    }
  };
  useEffect(() => {
    void loadPresets();
  }, [token]);
  const post = async (url: string, body: object) => {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, ...body }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.ok === false) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  };
  const savePresetAs = async () => {
    const name = presetName.trim();
    if (!/^[A-Za-z0-9_.-]+$/.test(name)) return onToast('Preset names use letters, digits, - _ .');
    // The current values of the tuning list, grouped by node (ros2 param load format on the car).
    const byNode: Record<string, Record<string, number | boolean | string>> = {};
    for (const p of params) {
      if (p.value === undefined || p.value === null) continue;
      (byNode[p.node] ??= {})[p.param] = p.value as number | boolean | string;
    }
    if (!Object.keys(byNode).length) return onToast('No values to save: start the tuned nodes first');
    if (presets.includes(name) && !window.confirm(`Replace preset ${name}?`)) return;
    try {
      await post(`/api/presets/${encodeURIComponent(name)}`, { params: byNode });
      onToast(`Preset ${name} saved`);
      setPresetName('');
      setPresetSel(name);
      void loadPresets();
    } catch (e) {
      onToast(`Save failed: ${(e as Error).message}`);
    }
  };
  const loadPreset = async () => {
    if (!presetSel) return;
    try {
      await post(`/api/presets/${encodeURIComponent(presetSel)}/apply`, {});
      onToast(`Preset ${presetSel} loaded`);
      void loadAll();
    } catch (e) {
      onToast(`Load failed: ${(e as Error).message}`);
    }
  };
  const deletePreset = async () => {
    if (!presetSel || !window.confirm(`Delete preset ${presetSel}?`)) return;
    try {
      await post(`/api/presets/${encodeURIComponent(presetSel)}/delete`, {});
      onToast(`Preset ${presetSel} deleted`);
      void loadPresets();
    } catch (e) {
      onToast(`Delete failed: ${(e as Error).message}`);
    }
  };
  const toggleTuneLock = async () => {
    try {
      await post('/api/tune_lock', { on: !tuneLocked });
      onToast(tuneLocked ? 'Tuning unlocked' : 'Tuning locked');
    } catch (e) {
      onToast(`Lock failed: ${(e as Error).message}`);
    }
  };
  const [maps, setMaps] = useState<MapCatalog | null>(null);
  const [vars, setVars] = useState<Record<string, string>>(() => staticInfo?.vars ?? {});
  const [restartAffected, setRestartAffected] = useState(true);
  const [params, setParams] = useState<TunableParam[]>(() => staticInfo?.tunable_params ?? []);
  const [drafts, setDrafts] = useState<Record<string, number | boolean | string>>({});
  const [recordings, setRecordings] = useState<RecordingEntry[]>([]);

  const loadAll = async () => {
    // Maps first: they answer at once, the parameters may wait for nodes that are not running.
    board.getMaps().then(setMaps, () => undefined);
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
                      ...('raceline' in vars ? { raceline: m?.racelines[0] || vars.raceline } : {}),
                      ...('ot_sectors' in vars ? { ot_sectors: m?.ot_sectors[0] || vars.ot_sectors } : {}),
                    });
                  }}
                >
                  {maps.maps.map((m) => (
                    <option key={m.name} value={m.name}>
                      {m.name}
                      {m.drive === false ? ' (no raceline yet)' : ''}
                      {m.localize === false ? ' (no SLAM map)' : ''}
                    </option>
                  ))}
                </select>
              </label>

              {Object.entries(vars).filter(([k]) => !['map', 'raceline', 'ot_sectors'].includes(k)).map(([k, v]) => (
                <label key={k} style={{ display: 'grid', gridTemplateColumns: '110px 1fr', alignItems: 'center', gap: 8 }}>
                  <span style={{ color: 'var(--dim)' }} className="mono">{k}</span>
                  <input className="input mono" value={v} onChange={(e) => setVars({ ...vars, [k]: e.target.value })} />
                </label>
              ))}

              {'raceline' in vars && <label style={{ display: 'grid', gridTemplateColumns: '110px 1fr', alignItems: 'center', gap: 8 }}>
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
              </label>}

              {'ot_sectors' in vars && <label style={{ display: 'grid', gridTemplateColumns: '110px 1fr', alignItems: 'center', gap: 8 }}>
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
              </label>}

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

        {(staticInfo?.map_tools?.length ?? 0) > 0 && (
          <MapToolsPanel tools={staticInfo!.map_tools!} maps={maps} token={token} onDone={() => void loadAll()} onToast={onToast} />
        )}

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
              <button className="btn" disabled={!!tuneLocked} onClick={() => void resetAllParams()}>
                Reset Defaults
              </button>
              <button
                className={`btn ${tuneLocked ? 'active' : ''}`}
                style={{ borderColor: tuneLocked ? '#ffb15c' : undefined, color: tuneLocked ? '#ffb15c' : undefined }}
                title={tuneLocked ? 'Tuning is locked: no parameter can change (also not from presets or the ROS tab). Click to unlock.' : 'Lock tuning so nothing changes by accident'}
                onClick={() => void toggleTuneLock()}
              >
                {tuneLocked ? 'LOCKED' : 'Lock'}
              </button>
            </div>
          </div>

          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', margin: '0 0 8px' }}>
            <span style={{ color: 'var(--dim)', fontSize: 12 }}>Preset</span>
            <select className="input mono" value={presetSel} onChange={(e) => setPresetSel(e.target.value)} style={{ minWidth: 140 }}>
              {presets.length ? presets.map((n) => <option key={n} value={n}>{n}</option>) : <option value="">(none saved)</option>}
            </select>
            <button className="btn primary" disabled={!presetSel || !!tuneLocked} onClick={() => void loadPreset()} title="Set every parameter of the preset (the car stopped, except live ones)">
              Load
            </button>
            <button className="btn" disabled={!presetSel} onClick={() => void deletePreset()}>
              Delete
            </button>
            <span style={{ flex: 1 }} />
            <input className="input mono" placeholder="name, e.g. mode1" value={presetName} onChange={(e) => setPresetName(e.target.value)} style={{ width: 150 }} />
            <button className="btn" disabled={!presetName.trim()} onClick={() => void savePresetAs()} title="Save the current values of this list under a name">
              Save as
            </button>
          </div>
          {tuneLocked && (
            <div style={{ color: '#ffb15c', fontSize: 12, marginBottom: 6 }}>Tuning is locked: values cannot change until unlocked.</div>
          )}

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
                            disabled={!!tuneLocked}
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
                          disabled={!!tuneLocked}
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
                        disabled={locked || !!tuneLocked}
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

/** Manifest map_tools: e.g. "Save SLAM map as" and "Clean map + raceline", run on the car. */
function MapToolsPanel(props: { tools: MapTool[]; maps: MapCatalog | null; token: string; onDone: () => void; onToast: (m: string) => void }) {
  const [vals, setVals] = useState<Record<string, Record<string, string>>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [out, setOut] = useState<{ tool: string; ok: boolean; text: string } | null>(null);
  const val = (t: MapTool, id: string, def?: number | string | null) => vals[t.id]?.[id] ?? (def !== undefined && def !== null ? String(def) : '');
  const set = (t: MapTool, id: string, v: string) => setVals((cur) => ({ ...cur, [t.id]: { ...(cur[t.id] ?? {}), [id]: v } }));
  const run = async (t: MapTool) => {
    const inputs: Record<string, string | number> = {};
    for (const i of t.inputs) {
      const v = val(t, i.id, i.kind === 'map' ? props.maps?.maps[0]?.name : i.default);
      inputs[i.id] = i.kind === 'float' ? Number(v) : v;
    }
    setBusy(t.id);
    setOut(null);
    try {
      const r = await fetch(`/api/tools/${encodeURIComponent(t.id)}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: props.token, inputs }) });
      const j = await r.json();
      setOut({ tool: t.name, ok: Boolean(j.ok), text: [j.error, j.output].filter(Boolean).join('\n') || (j.ok ? 'done' : 'failed') });
      props.onToast(`${t.name}: ${j.ok ? 'done' : 'failed'}`);
      props.onDone();
    } catch (e) {
      setOut({ tool: t.name, ok: false, text: (e as Error).message });
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="panel">
      <div className="panel-head">
        <span>Map tools</span>
        <span className="tag">run on the car</span>
      </div>
      <div style={{ display: 'grid', gap: 10 }}>
        {props.tools.map((t) => (
          <div key={t.id} style={{ display: 'grid', gap: 6, borderTop: '1px solid rgba(39,51,77,0.5)', paddingTop: 8 }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <b style={{ minWidth: 170 }}>{t.name}</b>
              {t.inputs.map((i) => (
                <label key={i.id} style={{ display: 'flex', gap: 4, alignItems: 'center', fontSize: 12 }}>
                  <span style={{ color: 'var(--dim)' }}>{i.label || i.id}</span>
                  {i.kind === 'map' ? (
                    <select className="input mono" value={val(t, i.id, props.maps?.maps[0]?.name)} onChange={(e) => set(t, i.id, e.target.value)}>
                      {(props.maps?.maps ?? []).map((m) => <option key={m.name} value={m.name}>{m.name}</option>)}
                    </select>
                  ) : (
                    <input
                      className="input mono"
                      style={{ width: i.kind === 'float' ? 70 : 160 }}
                      type={i.kind === 'float' ? 'number' : 'text'}
                      step={i.kind === 'float' ? 0.05 : undefined}
                      min={i.min}
                      max={i.max}
                      placeholder={i.kind === 'name' ? 'e.g. hall_0312' : undefined}
                      value={val(t, i.id, i.default)}
                      onChange={(e) => set(t, i.id, e.target.value)}
                    />
                  )}
                </label>
              ))}
              <button className="btn primary" disabled={busy !== null} onClick={() => void run(t)}>
                {busy === t.id ? 'Running…' : 'Run'}
              </button>
            </div>
            {t.description && <div style={{ fontSize: 11, color: 'var(--dim)' }}>{t.description}</div>}
          </div>
        ))}
        {out && (
          <pre className="mono" style={{ margin: 0, maxHeight: 220, overflow: 'auto', fontSize: 11, whiteSpace: 'pre-wrap', color: out.ok ? undefined : '#ff9a9a' }}>
            {out.tool}: {out.ok ? 'done' : 'failed'}
            {'\n'}
            {out.text}
          </pre>
        )}
      </div>
    </div>
  );
}
