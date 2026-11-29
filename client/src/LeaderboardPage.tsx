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

export function LeaderboardPage({
  currentDisplayName,
}: {
  currentDisplayName?: string | null;
} = {}) {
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

  const normalizedViewer = currentDisplayName?.trim().toLowerCase() ?? null;
  const statusClass =
    status === 'Live'
      ? 'lb-status lb-status--live'
      : status === 'Disconnected'
        ? 'lb-status lb-status--error'
        : 'lb-status lb-status--connecting';

  return (
    <section className="glass-panel imperial-board" aria-live="polite">
      <div className="imperial-board__crest">
        <div className="imperial-board__ornament" aria-hidden="true">
          <svg viewBox="0 0 220 26" width="200" height="24" fill="none">
            <path d="M8 13 H78 M142 13 H212" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            <path
              d="M86 13 C92 4, 102 4, 110 13 C118 4, 128 4, 134 13 C128 22, 118 22, 110 13 C102 22, 92 22, 86 13 Z"
              stroke="currentColor"
              strokeWidth="1.5"
              fill="rgba(225, 169, 72, 0.3)"
            />
            <circle cx="110" cy="13" r="3.5" fill="currentColor" />
          </svg>
        </div>

        <div className="imperial-board__title-row">
          <h2 className="imperial-board__title">Leaderboard</h2>
          <span className={statusClass}>{status}</span>
        </div>
      </div>

      <div className="imperial-board__body">
        {error && (
          <p role="alert" className="feedback feedback--error">
            {error}
          </p>
        )}

        {rows.length === 0 ? (
          <p className="state-box">
            {status === 'Connecting…' ? 'Loading leaderboard...' : 'No students ranked yet.'}
          </p>
        ) : (
          <ol className="lb-list">
            {rows.map((row, index) => {
              const isViewer =
                normalizedViewer !== null &&
                row.displayName.trim().toLowerCase() === normalizedViewer;
              const isBelowTopTen = index === 10;
              const rankTierClass =
                row.rank === 1
                  ? ' lb-row--rank-1'
                  : row.rank === 2
                    ? ' lb-row--rank-2'
                    : row.rank === 3
                      ? ' lb-row--rank-3'
                      : '';
              const sealTierClass =
                row.rank === 1
                  ? ' lb-rank--gold'
                  : row.rank === 2
                    ? ' lb-rank--silver'
                    : row.rank === 3
                      ? ' lb-rank--bronze'
                      : '';

              return (
                <li key={row.displayName} className="lb-item">
                  {isBelowTopTen && (
                    <div className="lb-gap" aria-hidden="true">
                      <span>•</span>
                      <span>•</span>
                      <span>•</span>
                    </div>
                  )}
                  <div className={`lb-row${rankTierClass}${isViewer ? ' lb-row--self' : ''}`}>
                    <span
                      className={`lb-rank${sealTierClass}`}
                      aria-label={`Rank ${row.rank}`}
                    >
                      {row.rank === 1 && (
                        <svg
                          className="lb-rank__crown"
                          viewBox="0 0 24 16"
                          width="14"
                          height="10"
                          fill="currentColor"
                          aria-hidden="true"
                        >
                          <path d="M2 14 L4 4 L9 9 L12 2 L15 9 L20 4 L22 14 Z" />
                        </svg>
                      )}
                      <span>{row.rank}</span>
                    </span>

                    <div className="lb-name-wrap">
                      <span className="lb-name">{row.displayName}</span>
                      {isViewer && <span className="lb-you-badge">You</span>}
                    </div>

                    <span className="lb-points-pill">{row.totalPoints} P</span>
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </div>
    </section>
  );
}
