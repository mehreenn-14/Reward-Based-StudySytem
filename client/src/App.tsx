import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  AccountDeletionFlow,
  type AccountDeletionState,
} from './accountDeletionFlow';
import {
  ApiError,
  changeTimezone,
  completeProfileSetup,
  consumeReminderNotices,
  deleteAccount,
  fetchMe,
  fetchWallet,
  requestPasswordRecovery,
  signIn,
  signOut,
  signUp,
  updatePasswordWithRecovery,
  type ProfileData,
  type ReminderFailureNoticeData,
  type WalletBalancesData,
} from './api';
import { GoalsPage } from './GoalsPage';
import { HomeGoalsCluster } from './HomeGoalsCluster';
import { LeaderboardPage } from './LeaderboardPage';
import { RemindersPage } from './RemindersPage';
import { RewardsPage } from './RewardsPage';
import { StudyPage } from './StudyPage';
import { TasksPage } from './TasksPage';

type UnauthView = 'sign-in' | 'sign-up' | 'forgot-password';
type SignedInView =
  | 'home'
  | 'study'
  | 'tasks'
  | 'rewards'
  | 'goals'
  | 'leaderboard'
  | 'reminders'
  | 'profile';

// Deduplicates the one-time notice fetch across React StrictMode double-mounts per signed-in session.
const noticeFetchCache = new Map<string, Promise<ReminderFailureNoticeData[]>>();

interface RecoveryLinkParams {
  recoveryToken?: string;
  refreshToken?: string;
  tokenHash?: string;
  linkError?: string;
}

function getAvailableTimezones(): string[] {
  const zones = new Set<string>(['UTC']);
  if (typeof Intl.supportedValuesOf === 'function') {
    for (const tz of Intl.supportedValuesOf('timeZone')) {
      zones.add(tz);
    }
  }
  return Array.from(zones).sort();
}

function detectBrowserTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function extractRecoveryParams(): RecoveryLinkParams {
  const hash = window.location.hash.startsWith('#')
    ? window.location.hash.slice(1)
    : window.location.hash;
  const hashParams = new URLSearchParams(hash);
  const queryParams = new URLSearchParams(window.location.search);

  const errorDescription =
    hashParams.get('error_description') ?? queryParams.get('error_description') ?? undefined;
  const recoveryToken = hashParams.get('access_token') ?? undefined;
  const refreshToken = hashParams.get('refresh_token') ?? undefined;
  const tokenHash = queryParams.get('token_hash') ?? hashParams.get('token_hash') ?? undefined;

  // Remove tokens from URL bar after reading them into component state
  if (window.location.hash || window.location.search) {
    window.history.replaceState(null, '', window.location.pathname);
  }

  return {
    recoveryToken,
    refreshToken,
    tokenHash,
    linkError: errorDescription,
  };
}

function errorMessageOf(err: unknown): string {
  if (err instanceof ApiError) {
    return err.message;
  }
  if (err instanceof Error) {
    return err.message;
  }
  return 'Something went wrong';
}

function ResetPasswordPage({ onDone }: { onDone: () => void }) {
  const [params] = useState<RecoveryLinkParams>(() => extractRecoveryParams());
  const [newPassword, setNewPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(params.linkError ?? null);
  const [updated, setUpdated] = useState(false);

  const hasToken = Boolean(params.recoveryToken || params.tokenHash);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await updatePasswordWithRecovery({
        recoveryToken: params.recoveryToken,
        refreshToken: params.refreshToken,
        tokenHash: params.tokenHash,
        newPassword,
      });
      setUpdated(true);
      setNewPassword('');
    } catch (err) {
      setError(errorMessageOf(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="auth-shell">
      <div className="glass-panel auth-card">
        <h1 className="auth-card__brand">Quill Quest</h1>
        <h2 className="auth-card__subtitle">Reset Password</h2>

        {updated ? (
          <div>
            <p className="feedback feedback--success">
              Your password has been updated. You can now sign in with your new password.
            </p>
            <button type="button" className="btn btn--primary" onClick={onDone}>
              Back to Sign In
            </button>
          </div>
        ) : !hasToken ? (
          <div>
            <p role="alert" className="feedback feedback--error">
              {error ?? 'Missing or invalid password recovery link. Please request a new one.'}
            </p>
            <button type="button" className="btn btn--primary" onClick={onDone}>
              Back to Sign In
            </button>
          </div>
        ) : (
          <form onSubmit={(e) => void handleSubmit(e)}>
            {error && (
              <p role="alert" className="feedback feedback--error">
                {error}
              </p>
            )}
            <label className="field">
              New password
              <input
                type="password"
                required
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                className="input"
                autoComplete="new-password"
              />
            </label>
            <div className="auth-card__actions">
              <button
                type="submit"
                disabled={submitting}
                className={`btn btn--primary${submitting ? ' btn--loading' : ''}`}
              >
                {submitting ? 'Updating...' : 'Update password'}
              </button>
              <button type="button" className="btn btn--soft" onClick={onDone}>
                Cancel
              </button>
            </div>
          </form>
        )}
      </div>
    </main>
  );
}

function UnauthenticatedPages({
  onAuthenticated,
  initialNotice,
}: {
  onAuthenticated: () => Promise<void>;
  initialNotice?: string | null;
}) {
  const [view, setView] = useState<UnauthView>('sign-in');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(initialNotice ?? null);

  useEffect(() => {
    if (initialNotice) {
      setNotice(initialNotice);
      setView('sign-in');
    }
  }, [initialNotice]);

  function switchView(next: UnauthView) {
    setView(next);
    setError(null);
    setNotice(null);
    setPassword('');
  }

  async function handleSignIn(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await signIn(email, password);
      await onAuthenticated();
    } catch (err) {
      setError(errorMessageOf(err));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSignUp(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res = await signUp(email, password);
      if (res.authenticated) {
        await onAuthenticated();
      } else {
        setNotice('Account created. Check your email to confirm your account, then sign in.');
      }
    } catch (err) {
      setError(errorMessageOf(err));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleRecover(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setSubmitting(true);
    try {
      await requestPasswordRecovery(email);
      setNotice('If an account exists for that email, a password reset link has been sent.');
    } catch (err) {
      setError(errorMessageOf(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="auth-shell">
      <div className="glass-panel auth-card">
        <h1 className="auth-card__brand">Quill Quest</h1>

        {view === 'sign-in' && (
          <section>
            <h2 className="auth-card__subtitle">Sign In</h2>
            {error && (
              <p role="alert" className="feedback feedback--error">
                {error}
              </p>
            )}
            {notice && (
              <p role="status" className="feedback feedback--success">
                {notice}
              </p>
            )}
            <form onSubmit={(e) => void handleSignIn(e)}>
              <label className="field">
                Email
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="input"
                  autoComplete="email"
                />
              </label>
              <label className="field">
                Password
                <input
                  type="password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="input"
                  autoComplete="current-password"
                />
              </label>
              <div className="auth-card__actions">
                <button
                  type="submit"
                  disabled={submitting}
                  className={`btn btn--primary${submitting ? ' btn--loading' : ''}`}
                >
                  {submitting ? 'Signing in...' : 'Sign In'}
                </button>
              </div>
            </form>
            <div className="auth-card__links">
              <button
                type="button"
                className="btn btn--link"
                onClick={() => switchView('sign-up')}
              >
                Create an account
              </button>
              <button
                type="button"
                className="btn btn--link"
                onClick={() => switchView('forgot-password')}
              >
                Forgot password?
              </button>
            </div>
          </section>
        )}

        {view === 'sign-up' && (
          <section>
            <h2 className="auth-card__subtitle">Sign Up</h2>
            {error && (
              <p role="alert" className="feedback feedback--error">
                {error}
              </p>
            )}
            {notice && (
              <p role="status" className="feedback feedback--success">
                {notice}
              </p>
            )}
            <form onSubmit={(e) => void handleSignUp(e)}>
              <label className="field">
                Email
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="input"
                  autoComplete="email"
                />
              </label>
              <label className="field">
                Password
                <input
                  type="password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="input"
                  autoComplete="new-password"
                />
              </label>
              <div className="auth-card__actions">
                <button
                  type="submit"
                  disabled={submitting}
                  className={`btn btn--primary${submitting ? ' btn--loading' : ''}`}
                >
                  {submitting ? 'Creating account...' : 'Sign Up'}
                </button>
              </div>
            </form>
            <div className="auth-card__links">
              <button
                type="button"
                className="btn btn--link"
                onClick={() => switchView('sign-in')}
              >
                Already have an account? Sign In
              </button>
            </div>
          </section>
        )}

        {view === 'forgot-password' && (
          <section>
            <h2 className="auth-card__subtitle">Forgot Password</h2>
            {error && (
              <p role="alert" className="feedback feedback--error">
                {error}
              </p>
            )}
            {notice && (
              <p role="status" className="feedback feedback--success">
                {notice}
              </p>
            )}
            <form onSubmit={(e) => void handleRecover(e)}>
              <label className="field">
                Email
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="input"
                  autoComplete="email"
                />
              </label>
              <div className="auth-card__actions">
                <button
                  type="submit"
                  disabled={submitting}
                  className={`btn btn--primary${submitting ? ' btn--loading' : ''}`}
                >
                  {submitting ? 'Sending...' : 'Send recovery link'}
                </button>
              </div>
            </form>
            <div className="auth-card__links">
              <button
                type="button"
                className="btn btn--link"
                onClick={() => switchView('sign-in')}
              >
                Back to Sign In
              </button>
            </div>
          </section>
        )}
      </div>
    </main>
  );
}

function ProfileSetupPage({
  profile,
  timezones,
  onCompleted,
  onSignOut,
}: {
  profile: ProfileData;
  timezones: string[];
  onCompleted: (updated: ProfileData) => void;
  onSignOut: () => Promise<void>;
}) {
  const [displayName, setDisplayName] = useState('');
  const [timezone, setTimezone] = useState(() => detectBrowserTimezone());
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const updated = await completeProfileSetup(displayName, timezone);
      onCompleted(updated);
    } catch (err) {
      setError(errorMessageOf(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="auth-shell">
      <div className="glass-panel auth-card">
        <h1 className="auth-card__brand">Quill Quest</h1>
        <h2 className="auth-card__subtitle">Profile Setup</h2>
        <p className="page-panel__intro">
          Signed in as <strong>{profile.email}</strong>. Choose your display name and confirm your
          timezone.
        </p>
        {error && (
          <p role="alert" className="feedback feedback--error">
            {error}
          </p>
        )}
        <form onSubmit={(e) => void handleSubmit(e)}>
          <label className="field">
            Display name (3–20 characters)
            <input
              type="text"
              required
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              className="input"
            />
          </label>
          <label className="field">
            Timezone
            <select
              value={timezone}
              onChange={(e) => setTimezone(e.target.value)}
              className="select"
            >
              {timezones.map((tz) => (
                <option key={tz} value={tz}>
                  {tz}
                </option>
              ))}
            </select>
          </label>
          <div className="auth-card__actions">
            <button
              type="submit"
              disabled={submitting}
              className={`btn btn--primary${submitting ? ' btn--loading' : ''}`}
            >
              {submitting ? 'Saving...' : 'Complete setup'}
            </button>
            <button type="button" className="btn btn--soft" onClick={() => void onSignOut()}>
              Log out
            </button>
          </div>
        </form>
      </div>
    </main>
  );
}

function SignedInHomePage({
  profile,
  timezones,
  onUpdated,
  onSignOut,
  onAccountDeleted,
}: {
  profile: ProfileData;
  timezones: string[];
  onUpdated: (updated: ProfileData) => void;
  onSignOut: () => Promise<void>;
  onAccountDeleted: () => void;
}) {
  const [view, setView] = useState<SignedInView>('home');
  const [menuOpen, setMenuOpen] = useState(false);
  const avatarWrapRef = useRef<HTMLDivElement | null>(null);
  const [timezone, setTimezone] = useState(profile.userTimezone);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [failureNotices, setFailureNotices] = useState<ReminderFailureNoticeData[]>([]);
  const [wallet, setWallet] = useState<WalletBalancesData | null>(null);
  const deletionFlowRef = useRef(new AccountDeletionFlow());
  const [deletionState, setDeletionState] = useState<AccountDeletionState>(() =>
    deletionFlowRef.current.getState(),
  );

  const refreshWallet = useCallback(async () => {
    try {
      const data = await fetchWallet();
      setWallet(data);
    } catch {
      // Preserve last loaded balances if a background refresh fails
    }
  }, []);

  useEffect(() => {
    setTimezone(profile.userTimezone);
  }, [profile.userTimezone]);

  useEffect(() => {
    void refreshWallet();
  }, [profile.id, refreshWallet]);

  useEffect(() => {
    if (!menuOpen) {
      return;
    }
    function handleOutsideClick(event: MouseEvent) {
      if (avatarWrapRef.current && !avatarWrapRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    }
    function handleEscape(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setMenuOpen(false);
      }
    }
    document.addEventListener('mousedown', handleOutsideClick);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleOutsideClick);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [menuOpen]);

  useEffect(() => {
    let cancelled = false;
    let pending = noticeFetchCache.get(profile.id);
    if (!pending) {
      pending = consumeReminderNotices().catch(() => []);
      noticeFetchCache.set(profile.id, pending);
    }
    void pending.then((items) => {
      if (!cancelled && items.length > 0) {
        setFailureNotices(items);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [profile.id]);

  async function handleTimezoneChange(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setSubmitting(true);
    try {
      const updated = await changeTimezone(timezone);
      onUpdated(updated);
      setNotice(`Timezone updated to ${updated.userTimezone}.`);
    } catch (err) {
      setError(errorMessageOf(err));
    } finally {
      setSubmitting(false);
    }
  }

  function navigateTo(next: SignedInView) {
    setView(next);
    setMenuOpen(false);
  }

  const avatarInitial = (profile.displayName?.trim().charAt(0) || 'S').toUpperCase();

  return (
    <div className="app-shell">
      <a href="#main-content" className="skip-link">
        Skip to main content
      </a>
      <header className="topbar glass-dark">
        <div className="topbar__inner">
          <h1 className="topbar__brand">Quill Quest</h1>

          <nav className="topbar__nav" aria-label="Primary navigation">
            <button
              type="button"
              className="topbar__tab"
              aria-current={view === 'home' ? 'page' : undefined}
              onClick={() => navigateTo('home')}
            >
              Home
            </button>
            <button
              type="button"
              className="topbar__tab"
              aria-current={view === 'leaderboard' ? 'page' : undefined}
              onClick={() => navigateTo('leaderboard')}
            >
              Leaderboard
            </button>
            <button
              type="button"
              className="topbar__tab"
              aria-current={view === 'rewards' ? 'page' : undefined}
              onClick={() => navigateTo('rewards')}
            >
              Store
            </button>
          </nav>

          <div className="avatar-wrap" ref={avatarWrapRef}>
            <button
              type="button"
              className="avatar-btn"
              aria-label={`Account menu for ${profile.displayName ?? 'Student'}`}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((prev) => !prev)}
            >
              {avatarInitial}
            </button>

            {menuOpen && (
              <div className="avatar-menu glass-dark" role="menu" aria-label="More pages and account">
                <div className="avatar-menu__header">
                  <span className="avatar-menu__name">{profile.displayName}</span>
                  {profile.email && <span className="avatar-menu__email">{profile.email}</span>}
                </div>

                <button
                  type="button"
                  role="menuitem"
                  className="avatar-menu__item"
                  aria-current={view === 'goals' ? 'page' : undefined}
                  onClick={() => navigateTo('goals')}
                >
                  Goals
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="avatar-menu__item"
                  aria-current={view === 'reminders' ? 'page' : undefined}
                  onClick={() => navigateTo('reminders')}
                >
                  Reminders
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="avatar-menu__item"
                  aria-current={view === 'tasks' ? 'page' : undefined}
                  onClick={() => navigateTo('tasks')}
                >
                  Tasks
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="avatar-menu__item"
                  aria-current={view === 'study' ? 'page' : undefined}
                  onClick={() => navigateTo('study')}
                >
                  Study
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="avatar-menu__item"
                  aria-current={view === 'profile' ? 'page' : undefined}
                  onClick={() => navigateTo('profile')}
                >
                  Profile
                </button>

                <div className="avatar-menu__mobile-section">
                  <button
                    type="button"
                    role="menuitem"
                    className="avatar-menu__item"
                    aria-current={view === 'profile' ? 'page' : undefined}
                    onClick={() => navigateTo('profile')}
                  >
                    Settings
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="avatar-menu__item"
                    onClick={() => {
                      setMenuOpen(false);
                      void onSignOut();
                    }}
                  >
                    Log out
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </header>

      <div className="app-body">
        <aside className="app-sidebar glass-dark" aria-label="Account shortcuts">
          <div className="app-sidebar__actions">
            <button
              type="button"
              className="sidebar-btn"
              onClick={() => void onSignOut()}
            >
              <svg
                className="sidebar-btn__icon"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
                <polyline points="16 17 21 12 16 7" />
                <line x1="21" y1="12" x2="9" y2="12" />
              </svg>
              <span>Log out</span>
            </button>

            <button
              type="button"
              className="sidebar-btn"
              aria-current={view === 'profile' ? 'page' : undefined}
              onClick={() => navigateTo('profile')}
            >
              <svg
                className="sidebar-btn__icon"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <circle cx="12" cy="12" r="3" />
                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
              </svg>
              <span>Settings</span>
            </button>
          </div>
        </aside>

        <div className="app-content">
          <div className="wallet-bar" aria-label="Wallet balances">
            <div className="pill-capsule" aria-label={`Coins: ${wallet ? wallet.coins : 'loading'}`}>
              <span className="pill-capsule__badge pill-capsule__badge--coins" aria-hidden="true">
                C
              </span>
              <span className="pill-capsule__divider" aria-hidden="true" />
              <span className="pill-capsule__value">{wallet ? wallet.coins : '—'}</span>
            </div>

            <div
              className="pill-capsule"
              aria-label={`Points: ${wallet ? wallet.points : 'loading'}, Staked: ${wallet ? wallet.stakedPoints : 'loading'}`}
            >
              <span className="pill-capsule__badge pill-capsule__badge--points" aria-hidden="true">
                P
              </span>
              <span className="pill-capsule__divider" aria-hidden="true" />
              <span className="pill-capsule__value">{wallet ? wallet.points : '—'}</span>
              <span className="pill-capsule__sub">
                Staked: {wallet ? wallet.stakedPoints : '—'}
              </span>
            </div>
          </div>

          {failureNotices.length > 0 && (
            <div role="alert" className="glass-panel feedback feedback--error failure-banner">
              <p className="failure-banner__title">
                {failureNotices.length === 1
                  ? 'A reminder email could not be delivered:'
                  : `${failureNotices.length} reminder emails could not be delivered:`}
              </p>
              <ul className="failure-banner__list">
                {failureNotices.map((item) => (
                  <li key={item.id}>{item.message}</li>
                ))}
              </ul>
              <button
                type="button"
                className="btn btn--soft btn--sm"
                onClick={() => setFailureNotices([])}
              >
                Dismiss
              </button>
            </div>
          )}

          <main id="main-content" className="app-main">
            {view === 'home' ? (
              <div className="home-dashboard">
                <HomeGoalsCluster onOpenGoals={() => navigateTo('goals')} />

                <div className="home-cards">
                  <div className="glass-panel dashboard-card">
                    <div className="dashboard-card__header">
                      <h2 className="dashboard-card__title">To-Do List</h2>
                    </div>
                    <div className="dashboard-card__body">
                      <TasksPage
                        embedded
                        userTimezone={profile.userTimezone}
                        onTaskCompleted={refreshWallet}
                      />
                    </div>
                  </div>

                  <div className="glass-panel dashboard-card">
                    <div className="dashboard-card__header">
                      <h2 className="dashboard-card__title">Time Tracking</h2>
                    </div>
                    <div className="dashboard-card__body">
                      <StudyPage
                        embedded
                        userTimezone={profile.userTimezone}
                        onStudyPaid={refreshWallet}
                      />
                    </div>
                  </div>
                </div>
              </div>
            ) : view === 'study' ? (
        <StudyPage userTimezone={profile.userTimezone} onStudyPaid={refreshWallet} />
      ) : view === 'tasks' ? (
        <TasksPage userTimezone={profile.userTimezone} onTaskCompleted={refreshWallet} />
      ) : view === 'rewards' ? (
        <RewardsPage onRewardPurchased={refreshWallet} />
      ) : view === 'goals' ? (
        <GoalsPage />
      ) : view === 'leaderboard' ? (
        <LeaderboardPage currentDisplayName={profile.displayName} />
      ) : view === 'reminders' ? (
        <RemindersPage userTimezone={profile.userTimezone} userEmail={profile.email} />
      ) : (
        <div className="profile-stack">
          <section className="glass-panel">
            <div className="page-panel__header">
              <h2>Profile</h2>
            </div>
            <div className="profile-details">
              <p>
                Display name: <strong>{profile.displayName}</strong>
              </p>
              <p>
                Email: <strong>{profile.email}</strong>
              </p>
              <p>
                Current timezone: <strong>{profile.userTimezone}</strong>
              </p>
              {profile.timezoneChangedAt && (
                <p>Last timezone change (UTC): {profile.timezoneChangedAt}</p>
              )}
            </div>
          </section>

          <section className="glass-panel">
            <h3>Change Timezone</h3>
            <p className="page-panel__intro">
              Timezone can be changed at most once every 24 hours.
            </p>
            {error && (
              <p role="alert" className="feedback feedback--error">
                {error}
              </p>
            )}
            {notice && (
              <p role="status" className="feedback feedback--success">
                {notice}
              </p>
            )}
            <form onSubmit={(e) => void handleTimezoneChange(e)}>
              <label className="field">
                New timezone
                <select
                  value={timezone}
                  onChange={(e) => setTimezone(e.target.value)}
                  className="select"
                >
                  {timezones.map((tz) => (
                    <option key={tz} value={tz}>
                      {tz}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="submit"
                disabled={submitting}
                className={`btn btn--primary${submitting ? ' btn--loading' : ''}`}
              >
                {submitting ? 'Updating...' : 'Update timezone'}
              </button>
            </form>
          </section>

          <section className="glass-panel danger-zone">
            <h3 className="danger-zone__title">Delete my account</h3>
            <p>
              Permanently delete your account and remove your personal data. This action cannot be
              undone.
            </p>
            {deletionState.error && (
              <p role="alert" className="feedback feedback--error">
                {deletionState.error}
              </p>
            )}
            <button
              type="button"
              className="btn btn--danger"
              onClick={() => setDeletionState(deletionFlowRef.current.openConfirmation())}
            >
              Delete my account
            </button>

            {deletionState.confirming && (
              <div
                className="modal-backdrop"
                role="dialog"
                aria-modal="true"
                aria-label="Confirm account deletion"
              >
                <div className="modal-panel">
                  <div className="modal-panel__header">
                    <h3>Confirm account deletion</h3>
                  </div>
                  <div className="modal-panel__body">
                    <p className="feedback feedback--error">
                      Are you sure? This action cannot be undone.
                    </p>
                    <p>Deleting your account will permanently remove:</p>
                    <ul className="danger-list">
                      <li>Your email address and display name (your profile will be anonymised)</li>
                      <li>All Tasks</li>
                      <li>All Study sessions, study segments, and study records</li>
                      <li>All Long-Term Goals and Reward Store items</li>
                      <li>All Reminder schedules and queued reminders</li>
                      <li>
                        Open Challenges will be cancelled and staked Points wagers will be returned
                      </li>
                      <li>Your login account (you will no longer be able to sign in)</li>
                    </ul>
                    <p className="danger-note">
                      Anonymised Points and Coins ledger records remain without personal data for
                      balance integrity.
                    </p>
                    <div className="modal-panel__actions">
                      <button
                        type="button"
                        disabled={deletionState.inFlight}
                        className={`btn btn--danger${deletionState.inFlight ? ' btn--loading' : ''}`}
                        onClick={() => {
                          void deletionFlowRef.current.confirmDelete(
                            deleteAccount,
                            onAccountDeleted,
                            setDeletionState,
                          );
                        }}
                      >
                        {deletionState.inFlight ? 'Deleting...' : 'Confirm delete'}
                      </button>
                      <button
                        type="button"
                        disabled={deletionState.inFlight}
                        className="btn btn--soft"
                        onClick={() => setDeletionState(deletionFlowRef.current.cancelConfirmation())}
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </section>
        </div>
      )}
          </main>
        </div>
      </div>
    </div>
  );
}

export function App() {
  const [pathname, setPathname] = useState(() => window.location.pathname);
  const [loading, setLoading] = useState(true);
  const [profile, setProfile] = useState<ProfileData | null>(null);
  const [signInNotice, setSignInNotice] = useState<string | null>(null);
  const timezones = useMemo(() => getAvailableTimezones(), []);

  useEffect(() => {
    function handlePopState() {
      setPathname(window.location.pathname);
    }
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  const loadProfile = useCallback(async () => {
    setLoading(true);
    try {
      const data = await fetchMe();
      setProfile(data);
    } catch {
      setProfile(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (pathname !== '/reset-password') {
      void loadProfile();
    } else {
      setLoading(false);
    }
  }, [pathname, loadProfile]);

  async function handleSignOut() {
    await signOut();
    noticeFetchCache.clear();
    setSignInNotice(null);
    setProfile(null);
  }

  function handleAccountDeleted() {
    noticeFetchCache.clear();
    setSignInNotice('Your account has been deleted.');
    setProfile(null);
  }

  function navigateHome() {
    window.history.pushState(null, '', '/');
    setPathname('/');
  }

  if (pathname === '/reset-password') {
    return <ResetPasswordPage onDone={navigateHome} />;
  }

  if (loading) {
    return (
      <main className="auth-shell">
        <div className="glass-panel auth-card">
          <h1 className="auth-card__brand">Quill Quest</h1>
          <p className="state-box">Loading...</p>
        </div>
      </main>
    );
  }

  if (!profile) {
    return (
      <UnauthenticatedPages
        initialNotice={signInNotice}
        onAuthenticated={async () => {
          setSignInNotice(null);
          await loadProfile();
        }}
      />
    );
  }

  if (!profile.profileComplete) {
    return (
      <ProfileSetupPage
        profile={profile}
        timezones={timezones}
        onCompleted={setProfile}
        onSignOut={handleSignOut}
      />
    );
  }

  return (
    <SignedInHomePage
      profile={profile}
      timezones={timezones}
      onUpdated={setProfile}
      onSignOut={handleSignOut}
      onAccountDeleted={handleAccountDeleted}
    />
  );
}
