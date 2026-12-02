import { useEffect, useState } from 'react';
import type { BoardClient } from '../protocol/clients';
import type {
  BoardLite,
  BoardSnapshot,
  BoardStatic,
  ImpactResponse,
  ModuleSpec,
} from '../protocol/types';

interface ControlBoardViewProps {
  board: BoardClient;
  staticInfo: BoardStatic | null;
  lite: BoardLite | null;
  token: string;
  onRefreshStatic: () => void;
  onToast: (msg: string) => void;
}

function dotClass(h: string): string {
  if (h === 'running') return 'ok';
  if (h === 'external') return 'ext';
  if (h === 'starting' || h === 'degraded' || h === 'blocked' || h === 'stopping') return 'warn';
  return 'bad';
}

export function ControlBoardView({ board, staticInfo, lite, token, onRefreshStatic, onToast }: ControlBoardViewProps) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [logLines, setLogLines] = useState<string[]>([]);
  const [impactModal, setImpactModal] = useState<{
    action: 'start' | 'stop' | 'restart' | 'slot';
    id: string;
    variant?: string;
    impact: ImpactResponse;
  } | null>(null);
  const [snapshotJson, setSnapshotJson] = useState<BoardSnapshot | null>(null);

  // On-demand log polling strictly ONLY while inline drawer is open
  useEffect(() => {
    if (!selectedId) {
      setLogLines([]);
      return;
    }
    let alive = true;
    const pull = async () => {
      try {
        const res = await board.getLog(selectedId, 160);
        if (alive) setLogLines(res.lines);
      } catch {
        // ignore transient offline errors
      }
    };
    void pull();
    const timer = window.setInterval(() => void pull(), 1500);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [selectedId, board]);

  if (!staticInfo) {
    return (
      <div className="panel">
        <div className="panel-head">Control Board Offline</div>
        <p style={{ color: 'var(--dim)' }}>
          No `ur-pit-board` HTTP API detected on this origin. Start `ur-pit-board` or `npm run mock` to control modules.
        </p>
      </div>
    );
  }

  const liteById = new Map(lite?.m.map((m) => [m.id, m]) ?? []);
  const slotById = new Map(staticInfo.slots?.map((s) => [s.id, s]) ?? []);
  const mainLayers = staticInfo.layers.filter((l) => !l.aside);
  const asideLayers = staticInfo.layers.filter((l) => l.aside);
  const orderedLayers = [...mainLayers, ...asideLayers];
  const selectedMod: ModuleSpec | undefined = staticInfo.modules.find((m) => m.id === selectedId);

  const requestModuleOp = async (id: string, op: 'start' | 'stop' | 'restart') => {
    if (op === 'stop') {
      try {
        const impact = await board.getImpact('stop', id);
        if ((impact.affected && impact.affected.length > 0) || impact.stops_car) {
          setImpactModal({ action: op, id, impact });
          return;
        }
      } catch {
        // proceed directly if impact endpoint unavailable
      }
    }
    try {
      await board.moduleOp(id, op, token);
      onToast(`${id}: ${op} sent`);
    } catch (err) {
      onToast(`Error: ${(err as Error).message}`);
    }
  };

  const requestSlotSwap = async (slotId: string, variantId: string) => {
    try {
      await board.selectSlot(slotId, variantId, token);
      onRefreshStatic();
      onToast(`Slot ${slotId} switched to ${variantId}`);
    } catch (err) {
      onToast(`Slot swap failed: ${(err as Error).message}`);
    }
  };

  const confirmImpactOp = async (cascadeOrDeps: boolean) => {
    if (!impactModal) return;
    const { action, id } = impactModal;
    setImpactModal(null);
    try {
      if (action === 'start' || action === 'stop' || action === 'restart') {
        await board.moduleOp(id, action, token, {
          cascade: action === 'stop' ? cascadeOrDeps : false,
          with_deps: action === 'start' ? cascadeOrDeps : false,
        });
        onToast(`${id}: ${action} executed`);
      }
    } catch (err) {
      onToast(`Error: ${(err as Error).message}`);
    }
  };

  const triggerSnapshot = async () => {
    try {
      const snap = await board.getSnapshot();
      setSnapshotJson(snap);
    } catch (err) {
      onToast(`Snapshot failed: ${(err as Error).message}`);
    }
  };

  return (
    <div className="board-layout">
      <div className="panel" style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <span style={{ fontWeight: 800, color: 'var(--brand)', letterSpacing: 0.7 }}>ACTIONS</span>
        {staticInfo.actions
          .filter((a) => !a.bypass_confirm)
          .map((act) => (
            <button
              key={act.id}
              className="btn"
              onClick={async () => {
                try {
                  await board.runAction(act.id, token);
                  onToast(`Action triggered: ${act.name}`);
                } catch (err) {
                  onToast(`Action refused: ${(err as Error).message}`);
                }
              }}
              title={act.description}
            >
              {act.name}
            </button>
          ))}
        <div className="spacer" />
        <button className="btn primary" onClick={() => void triggerSnapshot()}>
          AI Snapshot (/api/snapshot)
        </button>
      </div>

      <div className="dag-scroll">
        <div className="dag-columns">
          {orderedLayers.map((layer) => {
            const mods = staticInfo.modules.filter((m) => m.layer === layer.id);
            return (
              <div key={layer.id} className={`dag-col ${layer.aside ? 'aside' : ''}`}>
                <div className="dag-col-title">{layer.name}</div>
                {mods.map((m) => {
                  const lm = liteById.get(m.id);
                  const health = lm?.h || 'stopped';
                  const slot = slotById.get(m.slot || m.id);
                  const activeVar = slot ? (lite?.slots?.[slot.id] ?? lite?.active_slots?.[slot.id] ?? slot.active) : undefined;

                  return (
                    <div
                      key={m.id}
                      className={`mod-card h-${health} ${selectedId === m.id ? 'sel' : ''}`}
                      onClick={() => setSelectedId((prev) => (prev === m.id ? null : m.id))}
                    >
                      <div className="mod-head">
                        <span className={`dot ${dotClass(health)}`} />
                        <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {m.name}
                        </span>
                        {m.drives_car && <span className="tag ok">CAR</span>}
                      </div>

                      <div className="mod-sub mono">
                        <span>{health}</span>
                        <span>
                          {m.provides
                            .map((p, idx) => `${lm?.pr[idx] ?? 0}/${p.hz || 1}Hz`)
                            .join(' ')}
                        </span>
                      </div>

                      {slot && (
                        <div className="slot-pills" onClick={(e) => e.stopPropagation()}>
                          {slot.variants.map((v) => (
                            <button
                              key={v.id}
                              className={`slot-pill ${activeVar === v.id ? 'active' : ''}`}
                              onClick={() => void requestSlotSwap(slot.id, v.id)}
                              title={v.description || v.name}
                            >
                              {v.id.toUpperCase()}
                            </button>
                          ))}
                        </div>
                      )}

                      {m.managed && (
                        <div
                          style={{ display: 'flex', gap: 4, marginTop: 8 }}
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            className="btn"
                            style={{ flex: 1, padding: '3px 6px', fontSize: 11 }}
                            onClick={() => void requestModuleOp(m.id, 'start')}
                          >
                            Start
                          </button>
                          <button
                            className="btn danger"
                            style={{ flex: 1, padding: '3px 6px', fontSize: 11 }}
                            onClick={() => void requestModuleOp(m.id, 'stop')}
                          >
                            Stop
                          </button>
                          <button
                            className="btn"
                            style={{ flex: 1, padding: '3px 6px', fontSize: 11 }}
                            onClick={() => void requestModuleOp(m.id, 'restart')}
                          >
                            Restart
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>

      {selectedMod && (
        <div className="drawer">
          <div className="panel-head">
            <span>
              Module Detail: {selectedMod.name} ({selectedMod.id})
            </span>
            <button className="btn" onClick={() => setSelectedId(null)}>
              Close Drawer (stops log poll)
            </button>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1.4fr', gap: 12 }}>
            <div>
              <div style={{ color: 'var(--dim)', marginBottom: 8 }}>
                {selectedMod.description || 'Managed module'}
              </div>
              <table className="tbl mono">
                <thead>
                  <tr>
                    <th>Provides</th>
                    <th>Measured / Target</th>
                  </tr>
                </thead>
                <tbody>
                  {selectedMod.provides.map((p, idx) => (
                    <tr key={p.topic}>
                      <td>{p.topic}</td>
                      <td>
                        {liteById.get(selectedMod.id)?.pr[idx] ?? 0} / {p.hz || 1} Hz
                      </td>
                    </tr>
                  ))}
                  {selectedMod.provides.length === 0 && (
                    <tr>
                      <td colSpan={2} style={{ color: 'var(--dim2)' }}>No declared output topics</td>
                    </tr>
                  )}
                </tbody>
              </table>
              {selectedMod.requires.length > 0 && (
                <div style={{ marginTop: 8, fontSize: 11 }} className="mono">
                  <span style={{ color: 'var(--dim)' }}>Requires: </span>
                  {selectedMod.requires.join(', ')}
                </div>
              )}
            </div>
            <div>
              <div style={{ fontSize: 11, color: 'var(--dim)', marginBottom: 4 }}>
                Tail Log (on-demand `/api/log/{selectedMod.id}`)
              </div>
              <div className="log-box">{logLines.length ? logLines.join('\n') : 'Loading logs...'}</div>
            </div>
          </div>
        </div>
      )}

      {impactModal && (
        <div className="modal-backdrop">
          <div className="modal-box">
            <h3 style={{ marginTop: 0 }}>Confirm Stop: {impactModal.impact.name}</h3>
            {impactModal.impact.stops_car && (
              <div className="pill" style={{ borderColor: 'var(--bad)', color: 'var(--bad)', marginBottom: 10 }}>
                Stopping this module breaks the driving chain ({impactModal.impact.motion_topic}).
              </div>
            )}
            <p style={{ color: 'var(--dim)' }}>Downstream modules depending on its topics:</p>
            <ul className="mono" style={{ fontSize: 12 }}>
              {(impactModal.impact.affected || []).map((a) => (
                <li key={a.id}>
                  {a.name} ({a.topics.join(', ')})
                </li>
              ))}
            </ul>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 14 }}>
              <button className="btn" onClick={() => setImpactModal(null)}>
                Cancel
              </button>
              <button className="btn danger" onClick={() => void confirmImpactOp(false)}>
                Stop Only {impactModal.impact.id}
              </button>
              <button className="btn primary" onClick={() => void confirmImpactOp(true)}>
                Stop + Cascade
              </button>
            </div>
          </div>
        </div>
      )}

      {snapshotJson && (
        <div className="modal-backdrop" onClick={() => setSnapshotJson(null)}>
          <div className="modal-box" onClick={(e) => e.stopPropagation()}>
            <div className="panel-head">
              <span>AI Diagnostic Snapshot (`/api/snapshot`)</span>
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  className="btn primary"
                  onClick={() => {
                    void navigator.clipboard?.writeText(JSON.stringify(snapshotJson, null, 2));
                    onToast('Snapshot JSON copied');
                  }}
                >
                  Copy JSON
                </button>
                <button className="btn" onClick={() => setSnapshotJson(null)}>
                  Close
                </button>
              </div>
            </div>
            <pre className="log-box" style={{ maxHeight: '60vh' }}>
              {JSON.stringify(snapshotJson, null, 2)}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
}
