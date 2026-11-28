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
import { ChallengesPage } from './ChallengesPage';
import { GoalsPage } from './GoalsPage';
import { LeaderboardPage } from './LeaderboardPage';
import { RemindersPage } from './RemindersPage';
import { RewardsPage } from './RewardsPage';
import { StudyPage } from './StudyPage';
import { TasksPage } from './TasksPage';

type UnauthView = 'sign-in' | 'sign-up' | 'forgot-password';
type SignedInView = 'study' | 'tasks' | 'rewards' | 'goals' | 'challenges' | 'leaderboard' | 'reminders' | 'profile';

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

const pageStyle = {
  fontFamily: 'system-ui, sans-serif',
  maxWidth: 460,
  margin: '3rem auto',
  padding: '0 1rem',
  lineHeight: 1.5,
} as const;

const fieldStyle = {
  display: 'block',
  marginBottom: '0.75rem',
} as const;

const inputStyle = {
  display: 'block',
  width: '100%',
  padding: '0.4rem',
  marginTop: '0.25rem',
  boxSizing: 'border-box',
} as const;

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
    <main style={pageStyle}>
      <h1>Study Platform</h1>
      <h2>Reset Password</h2>

      {updated ? (
        <div>
          <p>Your password has been updated. You can now sign in with your new password.</p>
          <button type="button" onClick={onDone}>
            Back to Sign In
          </button>
        </div>
      ) : !hasToken ? (
        <div>
          <p style={{ color: '#b91c1c' }}>
            {error ?? 'Missing or invalid password recovery link. Please request a new one.'}
          </p>
          <button type="button" onClick={onDone}>
            Back to Sign In
          </button>
        </div>
      ) : (
        <form onSubmit={(e) => void handleSubmit(e)}>
          {error && <p style={{ color: '#b91c1c' }}>{error}</p>}
          <label style={fieldStyle}>
            New password
            <input
              type="password"
              required
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              style={inputStyle}
              autoComplete="new-password"
            />
          </label>
          <button type="submit" disabled={submitting}>
            {submitting ? 'Updating...' : 'Update password'}
          </button>{' '}
          <button type="button" onClick={onDone}>
            Cancel
          </button>
        </form>
      )}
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
    <main style={pageStyle}>
      <h1>Study Platform</h1>

      {view === 'sign-in' && (
        <section>
          <h2>Sign In</h2>
          {error && <p style={{ color: '#b91c1c' }}>{error}</p>}
          {notice && <p style={{ color: '#15803d' }}>{notice}</p>}
          <form onSubmit={(e) => void handleSignIn(e)}>
            <label style={fieldStyle}>
              Email
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                style={inputStyle}
                autoComplete="email"
              />
            </label>
            <label style={fieldStyle}>
              Password
              <input
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                style={inputStyle}
                autoComplete="current-password"
              />
            </label>
            <button type="submit" disabled={submitting}>
              {submitting ? 'Signing in...' : 'Sign In'}
            </button>
          </form>
          <p>
            <button type="button" onClick={() => switchView('sign-up')}>
              Create an account
            </button>{' '}
            <button type="button" onClick={() => switchView('forgot-password')}>
              Forgot password?
            </button>
          </p>
        </section>
      )}

      {view === 'sign-up' && (
        <section>
          <h2>Sign Up</h2>
          {error && <p style={{ color: '#b91c1c' }}>{error}</p>}
          {notice && <p style={{ color: '#15803d' }}>{notice}</p>}
          <form onSubmit={(e) => void handleSignUp(e)}>
            <label style={fieldStyle}>
              Email
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                style={inputStyle}
                autoComplete="email"
              />
            </label>
            <label style={fieldStyle}>
              Password
              <input
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                style={inputStyle}
                autoComplete="new-password"
              />
            </label>
            <button type="submit" disabled={submitting}>
              {submitting ? 'Creating account...' : 'Sign Up'}
            </button>
          </form>
          <p>
            <button type="button" onClick={() => switchView('sign-in')}>
              Already have an account? Sign In
            </button>
          </p>
        </section>
      )}

      {view === 'forgot-password' && (
        <section>
          <h2>Forgot Password</h2>
          {error && <p style={{ color: '#b91c1c' }}>{error}</p>}
          {notice && <p style={{ color: '#15803d' }}>{notice}</p>}
          <form onSubmit={(e) => void handleRecover(e)}>
            <label style={fieldStyle}>
              Email
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                style={inputStyle}
                autoComplete="email"
              />
            </label>
            <button type="submit" disabled={submitting}>
              {submitting ? 'Sending...' : 'Send recovery link'}
            </button>
          </form>
          <p>
            <button type="button" onClick={() => switchView('sign-in')}>
              Back to Sign In
            </button>
          </p>
        </section>
      )}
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
    <main style={pageStyle}>
      <h1>Study Platform</h1>
      <h2>Profile Setup</h2>
      <p>Signed in as {profile.email}. Choose your display name and confirm your timezone.</p>
      {error && <p style={{ color: '#b91c1c' }}>{error}</p>}
      <form onSubmit={(e) => void handleSubmit(e)}>
        <label style={fieldStyle}>
          Display name (3–20 characters)
          <input
            type="text"
            required
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            style={inputStyle}
          />
        </label>
        <label style={fieldStyle}>
          Timezone
          <select
            value={timezone}
            onChange={(e) => setTimezone(e.target.value)}
            style={inputStyle}
          >
            {timezones.map((tz) => (
              <option key={tz} value={tz}>
                {tz}
              </option>
            ))}
          </select>
        </label>
        <button type="submit" disabled={submitting}>
          {submitting ? 'Saving...' : 'Complete setup'}
        </button>{' '}
        <button type="button" onClick={() => void onSignOut()}>
          Sign Out
        </button>
      </form>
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
  const [view, setView] = useState<SignedInView>('study');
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

  return (
    <main style={pageStyle}>
      <header style={{ marginBottom: '0.75rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <h1 style={{ marginBottom: '0.25rem' }}>Study Platform</h1>
          <button type="button" onClick={() => void onSignOut()}>
            Sign Out
          </button>
        </div>
        <div
          aria-label="Wallet balances"
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: '0.75rem',
            fontSize: '0.9rem',
            padding: '0.4rem 0.6rem',
            background: '#f3f4f6',
            border: '1px solid #e5e7eb',
            borderRadius: '4px',
          }}
        >
          <span>
            Points: <strong>{wallet ? wallet.points : '—'}</strong>
          </span>
          <span>
            Staked: <strong>{wallet ? wallet.stakedPoints : '—'}</strong>
          </span>
          <span>
            Coins: <strong>{wallet ? wallet.coins : '—'}</strong>
          </span>
        </div>
      </header>

      <nav style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', marginBottom: '1rem' }}>
        <button
          type="button"
          onClick={() => setView('study')}
          disabled={view === 'study'}
        >
          Study
        </button>
        <button
          type="button"
          onClick={() => setView('tasks')}
          disabled={view === 'tasks'}
        >
          Tasks
        </button>
        <button
          type="button"
          onClick={() => setView('rewards')}
          disabled={view === 'rewards'}
        >
          Reward Store
        </button>
        <button
          type="button"
          onClick={() => setView('goals')}
          disabled={view === 'goals'}
        >
          Goals
        </button>
        <button
          type="button"
          onClick={() => setView('challenges')}
          disabled={view === 'challenges'}
        >
          Challenges
        </button>
        <button
          type="button"
          onClick={() => setView('leaderboard')}
          disabled={view === 'leaderboard'}
        >
          Leaderboard
        </button>
        <button
          type="button"
          onClick={() => setView('reminders')}
          disabled={view === 'reminders'}
        >
          Reminders
        </button>
        <button
          type="button"
          onClick={() => setView('profile')}
          disabled={view === 'profile'}
        >
          Profile
        </button>
      </nav>

      {failureNotices.length > 0 && (
        <div
          role="alert"
          style={{
            background: '#fef2f2',
            border: '1px solid #fecaca',
            color: '#991b1b',
            padding: '0.75rem',
            marginBottom: '1rem',
          }}
        >
          <p style={{ margin: '0 0 0.5rem 0', fontWeight: 600 }}>
            {failureNotices.length === 1
              ? 'A reminder email could not be delivered:'
              : `${failureNotices.length} reminder emails could not be delivered:`}
          </p>
          <ul style={{ margin: '0 0 0.5rem 0', paddingLeft: '1.25rem' }}>
            {failureNotices.map((item) => (
              <li key={item.id}>{item.message}</li>
            ))}
          </ul>
          <button type="button" onClick={() => setFailureNotices([])}>
            Dismiss
          </button>
        </div>
      )}

      {view === 'study' ? (
        <StudyPage userTimezone={profile.userTimezone} onStudyPaid={refreshWallet} />
      ) : view === 'tasks' ? (
        <TasksPage userTimezone={profile.userTimezone} onTaskCompleted={refreshWallet} />
      ) : view === 'rewards' ? (
        <RewardsPage onRewardPurchased={refreshWallet} />
      ) : view === 'goals' ? (
        <GoalsPage />
      ) : view === 'challenges' ? (
        <ChallengesPage userTimezone={profile.userTimezone} />
      ) : view === 'leaderboard' ? (
        <LeaderboardPage />
      ) : view === 'reminders' ? (
        <RemindersPage userTimezone={profile.userTimezone} userEmail={profile.email} />
      ) : (
        <>
          <section>
            <h2>Profile</h2>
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
          </section>

          <section>
            <h3>Change Timezone</h3>
            <p>Timezone can be changed at most once every 24 hours.</p>
            {error && <p style={{ color: '#b91c1c' }}>{error}</p>}
            {notice && <p style={{ color: '#15803d' }}>{notice}</p>}
            <form onSubmit={(e) => void handleTimezoneChange(e)}>
              <label style={fieldStyle}>
                New timezone
                <select
                  value={timezone}
                  onChange={(e) => setTimezone(e.target.value)}
                  style={inputStyle}
                >
                  {timezones.map((tz) => (
                    <option key={tz} value={tz}>
                      {tz}
                    </option>
                  ))}
                </select>
              </label>
              <button type="submit" disabled={submitting}>
                {submitting ? 'Updating...' : 'Update timezone'}
              </button>
            </form>
          </section>

          <section
            style={{
              marginTop: '2rem',
              padding: '1rem',
              border: '1px solid #fecaca',
              background: '#fef2f2',
              borderRadius: '4px',
            }}
          >
            <h3 style={{ marginTop: 0, color: '#991b1b' }}>Delete my account</h3>
            <p>
              Permanently delete your account and remove your personal data. This action cannot be
              undone.
            </p>
            {deletionState.error && (
              <p role="alert" style={{ color: '#b91c1c' }}>
                {deletionState.error}
              </p>
            )}
            {!deletionState.confirming ? (
              <button
                type="button"
                onClick={() => setDeletionState(deletionFlowRef.current.openConfirmation())}
                style={{
                  background: '#b91c1c',
                  color: '#ffffff',
                  border: '1px solid #991b1b',
                  padding: '0.45rem 0.85rem',
                  cursor: 'pointer',
                }}
              >
                Delete my account
              </button>
            ) : (
              <div
                role="dialog"
                aria-label="Confirm account deletion"
                style={{
                  marginTop: '0.75rem',
                  padding: '0.75rem',
                  background: '#ffffff',
                  border: '1px solid #f87171',
                  borderRadius: '4px',
                }}
              >
                <p style={{ marginTop: 0, fontWeight: 600, color: '#991b1b' }}>
                  Are you sure? This action cannot be undone.
                </p>
                <p style={{ marginBottom: '0.4rem' }}>
                  Deleting your account will permanently remove:
                </p>
                <ul style={{ marginTop: 0, paddingLeft: '1.25rem' }}>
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
                <p style={{ fontSize: '0.9rem', color: '#4b5563' }}>
                  Anonymised Points and Coins ledger records remain without personal data for
                  balance integrity.
                </p>
                <div style={{ display: 'flex', gap: '0.5rem' }}>
                  <button
                    type="button"
                    disabled={deletionState.inFlight}
                    onClick={() => {
                      void deletionFlowRef.current.confirmDelete(
                        deleteAccount,
                        onAccountDeleted,
                        setDeletionState,
                      );
                    }}
                    style={{
                      background: '#b91c1c',
                      color: '#ffffff',
                      border: '1px solid #991b1b',
                      padding: '0.45rem 0.85rem',
                      cursor: deletionState.inFlight ? 'not-allowed' : 'pointer',
                    }}
                  >
                    {deletionState.inFlight ? 'Deleting...' : 'Confirm delete'}
                  </button>
                  <button
                    type="button"
                    disabled={deletionState.inFlight}
                    onClick={() => setDeletionState(deletionFlowRef.current.cancelConfirmation())}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </section>
        </>
      )}
    </main>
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
      <main style={pageStyle}>
        <h1>Study Platform</h1>
        <p>Loading...</p>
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
