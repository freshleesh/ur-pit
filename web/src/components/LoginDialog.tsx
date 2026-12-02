import { useState } from 'react';

/** Asks for the car's password (set on the car with `ur-pit password set`). */
export function LoginDialog(props: { carName: string; onLogin: (password: string, remember: boolean) => Promise<void> }) {
  const [pw, setPw] = useState('');
  const [remember, setRemember] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = async () => {
    setBusy(true);
    setErr(null);
    try {
      await props.onLogin(pw, remember);
      setPw('');
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,8,30,0.78)', display: 'grid', placeItems: 'center', zIndex: 50 }}>
      <form className="panel" style={{ width: 340, display: 'grid', gap: 12, padding: 22 }} onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <div style={{ fontWeight: 800, letterSpacing: 0.6 }}>{props.carName}</div>
        <div style={{ fontSize: 13, opacity: 0.8 }}>Password of this car (set on the car with <code>ur-pit password set</code>).</div>
        <input className="input" type="password" autoFocus value={pw} onChange={(e) => setPw(e.target.value)} placeholder="password" autoComplete="current-password" />
        <label style={{ fontSize: 13, display: 'flex', gap: 8, alignItems: 'center' }}>
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} /> Remember this device (12 h)
        </label>
        {err && <div style={{ color: 'var(--bad, #ff5c6c)', fontSize: 13 }}>{err}</div>}
        <button className="btn primary" type="submit" disabled={busy || !pw}>{busy ? 'Checking…' : 'Log in'}</button>
        <div style={{ fontSize: 11, opacity: 0.6 }}>The password is not sent: the browser answers a one-time challenge with it.</div>
      </form>
    </div>
  );
}
