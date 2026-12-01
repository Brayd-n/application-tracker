import { useEffect, useState } from 'react';
import { api, niceDate } from './api.ts';

type Tokens = {
  personal: { id: string; name: string; created_at: string; last_used_at: string | null }[];
  connections: { client_id: string; client_name: string; connected_at: string; last_used_at: string | null }[];
};

function Copy({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button type="button" onClick={() => navigator.clipboard.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1500); })}>
      {done ? 'Copied' : 'Copy'}
    </button>
  );
}

const used = (d: string | null) => (d ? `Last used ${niceDate(d)}` : 'Not used yet');

// Settings panel: connect Claude (or another MCP client) to this account.
export function Integrations() {
  const url = `${location.origin}/mcp`;
  const [data, setData] = useState<Tokens | null>(null);
  const [name, setName] = useState('');
  const [created, setCreated] = useState<string | null>(null);
  const [error, setError] = useState('');

  const load = () => api<Tokens>('GET', '/api/tokens').then(setData, (e) => setError(e.message));
  useEffect(() => {
    load();
  }, []);

  const run = (fn: () => Promise<unknown>) => async () => {
    setError('');
    try {
      await fn();
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const create = run(async () => {
    const r = await api<{ token: string }>('POST', '/api/tokens', { name: name.trim() || 'Personal token' });
    setCreated(r.token);
    setName('');
  });

  return (
    <section className="panel">
      <h2>Claude</h2>
      <label>
        Connector URL
        <div className="copy-row">
          <input readOnly value={url} onFocus={(e) => e.target.select()} />
          <Copy text={url} />
        </div>
      </label>
      <p className="small"><a href="https://github.com/Brayd-n/application-tracker#connect-claude" target="_blank" rel="noopener noreferrer">Setup guide</a></p>

      <h3 className="sub">Connected apps</h3>
      {data?.connections.length ? (
        <ul className="token-list">
          {data.connections.map((c) => (
            <li key={c.client_id}>
              <span><strong>{c.client_name}</strong> <span className="muted small">· Connected {niceDate(c.connected_at)} · {used(c.last_used_at)}</span></span>
              <button className="danger" onClick={run(() => api('DELETE', `/api/connections/${encodeURIComponent(c.client_id)}`))}>Disconnect</button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted small">None</p>
      )}

      <h3 className="sub">Personal access tokens</h3>
      {created && (
        <div className="token-created" role="status">
          <span className="small">Copy this token now. It won't be shown again.</span>
          <div className="copy-row">
            <input readOnly value={created} onFocus={(e) => e.target.select()} aria-label="New token" />
            <Copy text={created} />
            <button type="button" onClick={() => setCreated(null)}>Done</button>
          </div>
        </div>
      )}
      {data?.personal.length ? (
        <ul className="token-list">
          {data.personal.map((t) => (
            <li key={t.id}>
              <span><strong>{t.name}</strong> <span className="muted small">· Created {niceDate(t.created_at)} · {used(t.last_used_at)}</span></span>
              <button className="danger" onClick={run(() => api('DELETE', `/api/tokens/${t.id}`))}>Revoke</button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="actions">
        <input className="token-name" placeholder="Token name" maxLength={100} value={name} onChange={(e) => setName(e.target.value)} aria-label="Token name" />
        <button onClick={create}>Create token</button>
        {error && <span className="error small">{error}</span>}
      </div>
    </section>
  );
}
