import { useEffect, useState } from 'react';

interface LeaderboardRow {
  rank: number;
  displayName: string;
  totalPoints: number;
}

interface LeaderboardPayload {
  rows: LeaderboardRow[];
}

function isLeaderboardRow(value: unknown): value is LeaderboardRow {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const row = value as Record<string, unknown>;
  return (
    typeof row.rank === 'number' &&
    typeof row.displayName === 'string' &&
    typeof row.totalPoints === 'number'
  );
}

function parsePayload(data: string): LeaderboardPayload {
  const parsed: unknown = JSON.parse(data);
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('rows' in parsed) ||
    !Array.isArray(parsed.rows) ||
    !parsed.rows.every(isLeaderboardRow)
  ) {
    throw new Error('Invalid leaderboard snapshot');
  }
  return { rows: parsed.rows };
}

export function LeaderboardPage() {
  const [rows, setRows] = useState<LeaderboardRow[]>([]);
  const [status, setStatus] = useState('Connecting…');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let disposed = false;
    let refreshing = false;
    let source: EventSource | null = null;

    const connect = () => {
      if (disposed) {
        return;
      }

      source = new EventSource('/api/leaderboard');
      source.onopen = () => {
        setStatus('Live');
        setError(null);
      };
      source.onmessage = (event) => {
        try {
          setRows(parsePayload(event.data).rows);
        } catch (parseError) {
          setError(parseError instanceof Error ? parseError.message : 'Invalid leaderboard data');
        }
      };
      source.onerror = () => {
        setStatus('Reconnecting…');
      };
      source.addEventListener('auth-expired', () => {
        if (refreshing || disposed) {
          return;
        }
        refreshing = true;
        source?.close();

        void fetch('/api/auth/refresh', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        })
          .then((response) => {
            if (!response.ok) {
              throw new Error('Your session expired. Please sign in again.');
            }
            if (!disposed) {
              connect();
            }
          })
          .catch((refreshError: unknown) => {
            if (!disposed) {
              setError(
                refreshError instanceof Error
                  ? refreshError.message
                  : 'Unable to refresh your session',
              );
              setStatus('Disconnected');
            }
          })
          .finally(() => {
            refreshing = false;
          });
      });
    };

    connect();
    return () => {
      disposed = true;
      source?.close();
    };
  }, []);

  return (
    <section aria-live="polite">
      <h2>Leaderboard</h2>
      <p>{status}</p>
      {error && <p role="alert">{error}</p>}
      <table>
        <thead>
          <tr>
            <th scope="col">Rank</th>
            <th scope="col">Student</th>
            <th scope="col">Total Points</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.displayName}>
              <td>{row.rank}</td>
              <td>{row.displayName}</td>
              <td>{row.totalPoints}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
