import { useEffect, useState } from 'react';
import { ApiError, fetchGoals, type GoalData } from './api';

function errorMessageOf(err: unknown): string {
  if (err instanceof ApiError) {
    return err.message;
  }
  if (err instanceof Error) {
    return err.message;
  }
  return 'Could not load your goals.';
}

export function HomeGoalsCluster({ onOpenGoals }: { onOpenGoals: () => void }) {
  const [goals, setGoals] = useState<GoalData[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      setLoading(true);
      setError(null);
      try {
        const list = await fetchGoals();
        if (!cancelled) {
          setGoals(list);
        }
      } catch (err) {
        if (!cancelled) {
          setError(errorMessageOf(err));
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, []);

  const topThree = goals.slice(0, 3);

  return (
    <section className="home-goals" aria-labelledby="home-goals-heading">
      <div className="home-goals__header">
        <div className="home-goals__title-pill glass-panel">
          <h2 id="home-goals-heading" className="home-goals__heading">
            Remember your goals!
          </h2>
        </div>
      </div>

      {error && (
        <p role="alert" className="feedback feedback--error">
          {error}
        </p>
      )}

      {loading ? (
        <div className="goal-ovals goal-ovals--single">
          <div className="goal-oval glass-panel glass-panel--soft">
            <p className="goal-oval__text goal-oval__muted">Loading your goals...</p>
          </div>
        </div>
      ) : topThree.length === 0 ? (
        <div className="goal-ovals goal-ovals--single">
          <button
            type="button"
            className="goal-oval goal-oval--empty glass-panel glass-panel--soft"
            onClick={onOpenGoals}
          >
            <span className="goal-oval__empty-text">Add your first long-term goal</span>
          </button>
        </div>
      ) : (
        <>
          <div className="goal-ovals">
            {topThree.map((goal, index) => (
              <article
                key={goal.id}
                className={`goal-oval goal-oval--pos-${index + 1} glass-panel glass-panel--soft`}
                tabIndex={0}
                title={goal.text}
                aria-label={goal.text}
              >
                <p className="goal-oval__text">{goal.text}</p>
              </article>
            ))}
          </div>

          {goals.length > 3 && (
            <div className="home-goals__more">
              <button type="button" className="btn btn--secondary" onClick={onOpenGoals}>
                See all goals
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
