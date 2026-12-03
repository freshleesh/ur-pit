import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';

/** A shell on the car (the board's /api/term): HTTPS only, after login, one at a time. */
export function TerminalView(props: { token: string; enabled: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState('');
  const [session, setSession] = useState(0);
  const https = window.location.protocol === 'https:';

  useEffect(() => {
    if (!props.enabled || !https || !props.token || !host.current) return;
    const term = new Terminal({ fontSize: 13, cursorBlink: true, theme: { background: '#050b1e' } });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host.current);
    fit.fit();
    const ws = new WebSocket(`wss://${window.location.host}/api/term`);
    ws.binaryType = 'arraybuffer';
    const enc = new TextEncoder();
    setStatus('connecting…');
    ws.onopen = () => {
      ws.send(JSON.stringify({ token: props.token, cols: term.cols, rows: term.rows }));
      setStatus('connected');
      term.focus();
    };
    ws.onmessage = (e) => {
      if (e.data instanceof ArrayBuffer) term.write(new Uint8Array(e.data));
    };
    ws.onclose = (e) => setStatus(`closed${e.reason ? `: ${e.reason}` : ''}`);
    const input = term.onData((d) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(enc.encode(d));
    });
    const resize = term.onResize(({ cols, rows }) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ resize: [cols, rows] }));
    });
    const onWin = () => fit.fit();
    window.addEventListener('resize', onWin);
    return () => {
      window.removeEventListener('resize', onWin);
      input.dispose();
      resize.dispose();
      ws.close();
      term.dispose();
    };
  }, [props.enabled, props.token, https, session]);

  if (!props.enabled) return <div className="panel" style={{ margin: 16, padding: 16 }}>The terminal is not enabled on this car.</div>;
  if (!https) {
    return (
      <div className="panel" style={{ margin: 16, padding: 16 }}>
        The terminal opens only over HTTPS: <a href={`https://${window.location.hostname}/`}>https://{window.location.hostname}/</a>
      </div>
    );
  }
  if (!props.token) return <div className="panel" style={{ margin: 16, padding: 16 }}>Log in first.</div>;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', padding: 12, gap: 8 }}>
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', fontSize: 13 }}>
        <span className="mono">{status}</span>
        <button className="btn" onClick={() => setSession((s) => s + 1)}>Reconnect</button>
        <span style={{ opacity: 0.7 }}>A login shell on the car (ROS sourced). One at a time; closes after 30 min without input.</span>
      </div>
      <div ref={host} style={{ flex: 1, minHeight: 300, background: '#050b1e', borderRadius: 6, padding: 6 }} />
    </div>
  );
}
