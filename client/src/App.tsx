import { useCallback, useEffect, useState } from 'react';

interface HealthPayload {
  status: string;
  db?: string;
}

type LoadState =
  | { kind: 'loading' }
  | { kind: 'ok'; data: HealthPayload }
  | { kind: 'error'; message: string };

export function App() {
  const [state, setState] = useState<LoadState>({ kind: 'loading' });

  const checkHealth = useCallback(async () => {
    setState({ kind: 'loading' });
    try {
      const response = await fetch('/api/health');
      const data = (await response.json()) as HealthPayload;
      if (!response.ok) {
        setState({
          kind: 'error',
          message: `Health check failed (${response.status}): ${data.status}`,
        });
        return;
      }
      setState({ kind: 'ok', data });
    } catch (err) {
      setState({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Unable to reach /api/health',
      });
    }
  }, []);

  useEffect(() => {
    void checkHealth();
  }, [checkHealth]);

  return (
    <main style={{ fontFamily: 'system-ui, sans-serif', maxWidth: 640, margin: '3rem auto', padding: '0 1rem' }}>
      <h1>Study Platform</h1>
      <p>Walking skeleton (Slice S0)</p>
      <section aria-label="System health">
        <h2>API Health</h2>
        {state.kind === 'loading' && <p>Checking /api/health...</p>}
        {state.kind === 'ok' && (
          <p>
            Status: <strong>{state.data.status}</strong> (database: <strong>{state.data.db ?? 'ok'}</strong>)
          </p>
        )}
        {state.kind === 'error' && (
          <p style={{ color: '#b91c1c' }}>
            Error: <strong>{state.message}</strong>
          </p>
        )}
        <button type="button" onClick={() => void checkHealth()}>
          Re-check health
        </button>
      </section>
    </main>
  );
}
