export interface ProfileData {
  id: string;
  email: string | null;
  displayName: string | null;
  userTimezone: string;
  profileComplete: boolean;
  timezoneChangedAt: string | null;
}

export interface WalletBalancesData {
  points: number;
  stakedPoints: number;
  totalPoints: number;
  coins: number;
}

export type TaskPriority = 'HIGH' | 'MEDIUM' | 'LOW';
export type TaskStatus = 'Completed' | 'Pending' | 'Overdue';

export interface TaskData {
  id: string;
  title: string;
  priority: TaskPriority;
  targetDate: string;
  isCompleted: boolean;
  status: TaskStatus;
  createdAt: string;
}

export interface RewardData {
  id: string;
  title: string;
  cost: number;
  createdAt: string;
}

export interface BuyRewardResultData {
  status: 'PURCHASED';
  requestId: string;
}

export interface GoalData {
  id: string;
  text: string;
  createdAt: string;
}

export interface WallNoteData {
  id: string;
  text: string;
  createdAt: string;
  updatedAt: string;
}

export type ReminderKind = 'ONE_OFF' | 'DAILY';

export interface ReminderScheduleData {
  id: string;
  kind: ReminderKind;
  localDate: string | null;
  localTime: string;
  timezone: string;
  message: string;
  active: boolean;
  nextDueAt: string | null;
  createdAt: string;
}

export interface ReminderFailureNoticeData {
  id: string;
  scheduleId: string;
  message: string;
  dueAt: string;
  lastError: string | null;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

interface ErrorBody {
  code?: string;
  message?: string;
}

async function parseJson<T>(res: Response): Promise<T> {
  const data = (await res.json().catch(() => ({}))) as T & ErrorBody;
  if (!res.ok) {
    throw new ApiError(
      res.status,
      data.code ?? 'REQUEST_FAILED',
      data.message ?? `Request failed (${res.status})`,
    );
  }
  return data;
}

async function jsonRequest<T>(
  url: string,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  body?: unknown,
): Promise<T> {
  const init: RequestInit = {
    method,
    credentials: 'same-origin',
  };

  if (method !== 'GET') {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(body ?? {});
  }

  const res = await fetch(url, init);
  return parseJson<T>(res);
}

export async function fetchMe(): Promise<ProfileData | null> {
  const first = await fetch('/api/me', { credentials: 'same-origin' });
  if (first.ok) {
    return (await first.json()) as ProfileData;
  }

  if (first.status !== 401) {
    await parseJson<ProfileData>(first);
  }

  // Attempt one silent cookie refresh if access token expired
  const refresh = await fetch('/api/auth/refresh', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  if (!refresh.ok) {
    return null;
  }

  const retry = await fetch('/api/me', { credentials: 'same-origin' });
  if (!retry.ok) {
    return null;
  }
  return (await retry.json()) as ProfileData;
}

export function signUp(email: string, password: string): Promise<{ authenticated: boolean }> {
  return jsonRequest('/api/auth/sign-up', 'POST', { email, password });
}

export function signIn(email: string, password: string): Promise<{ authenticated: boolean }> {
  return jsonRequest('/api/auth/sign-in', 'POST', { email, password });
}

export function signOut(): Promise<{ authenticated: boolean }> {
  return jsonRequest('/api/auth/sign-out', 'POST', {});
}

export function requestPasswordRecovery(email: string): Promise<{ sent: boolean }> {
  return jsonRequest('/api/auth/recover', 'POST', { email });
}

export function updatePasswordWithRecovery(input: {
  recoveryToken?: string;
  refreshToken?: string;
  tokenHash?: string;
  newPassword: string;
}): Promise<{ updated: boolean }> {
  return jsonRequest('/api/auth/update-password', 'POST', input);
}

export function completeProfileSetup(
  displayName: string,
  timezone: string,
): Promise<ProfileData> {
  return jsonRequest('/api/profile/setup', 'POST', { displayName, timezone });
}

export function changeTimezone(timezone: string): Promise<ProfileData> {
  return jsonRequest('/api/profile/timezone', 'PATCH', { timezone });
}

export function deleteAccount(): Promise<{ deleted: boolean }> {
  return jsonRequest('/api/profile', 'DELETE', {});
}

export function fetchWallet(): Promise<WalletBalancesData> {
  return jsonRequest('/api/wallet', 'GET');
}

export async function fetchTasks(): Promise<TaskData[]> {
  const res = await jsonRequest<{ tasks: TaskData[] }>('/api/tasks', 'GET');
  return res.tasks;
}

export function createTask(input: {
  title: string;
  targetDate: string;
  priority: TaskPriority;
}): Promise<TaskData> {
  return jsonRequest('/api/tasks', 'POST', input);
}

export function updateTaskPriority(taskId: string, priority: TaskPriority): Promise<TaskData> {
  return jsonRequest(`/api/tasks/${encodeURIComponent(taskId)}/priority`, 'PATCH', { priority });
}

export function updateTaskTargetDate(taskId: string, targetDate: string): Promise<TaskData> {
  return jsonRequest(`/api/tasks/${encodeURIComponent(taskId)}/target-date`, 'PATCH', {
    targetDate,
  });
}

export function completeTask(taskId: string): Promise<TaskData> {
  return jsonRequest(`/api/tasks/${encodeURIComponent(taskId)}/complete`, 'POST', {});
}

export async function fetchRewards(): Promise<RewardData[]> {
  const res = await jsonRequest<{ rewards: RewardData[] }>('/api/rewards', 'GET');
  return res.rewards;
}

export function createReward(input: { title: string; cost: number }): Promise<RewardData> {
  return jsonRequest('/api/rewards', 'POST', input);
}

export function updateReward(
  rewardId: string,
  input: { title?: string; cost?: number },
): Promise<RewardData> {
  return jsonRequest(`/api/rewards/${encodeURIComponent(rewardId)}`, 'PATCH', input);
}

export async function deleteReward(rewardId: string): Promise<void> {
  await jsonRequest(`/api/rewards/${encodeURIComponent(rewardId)}`, 'DELETE', {});
}

export function buyReward(rewardId: string, requestId: string): Promise<BuyRewardResultData> {
  return jsonRequest(`/api/rewards/${encodeURIComponent(rewardId)}/buy`, 'POST', { requestId });
}

export async function fetchGoals(): Promise<GoalData[]> {
  const res = await jsonRequest<{ goals: GoalData[] }>('/api/goals', 'GET');
  return res.goals;
}

export function createGoal(input: { text: string }): Promise<GoalData> {
  return jsonRequest('/api/goals', 'POST', input);
}

export function updateGoal(goalId: string, input: { text: string }): Promise<GoalData> {
  return jsonRequest(`/api/goals/${encodeURIComponent(goalId)}`, 'PATCH', input);
}

export async function deleteGoal(goalId: string): Promise<void> {
  await jsonRequest(`/api/goals/${encodeURIComponent(goalId)}`, 'DELETE', {});
}

export async function fetchWallNotes(): Promise<WallNoteData[]> {
  const res = await jsonRequest<{ notes: WallNoteData[] }>('/api/wall-notes', 'GET');
  return res.notes;
}

export function createWallNote(input: { text: string }): Promise<WallNoteData> {
  return jsonRequest('/api/wall-notes', 'POST', input);
}

export function updateWallNote(
  noteId: string,
  input: { text: string },
): Promise<WallNoteData> {
  return jsonRequest(`/api/wall-notes/${encodeURIComponent(noteId)}`, 'PATCH', input);
}

export async function deleteWallNote(noteId: string): Promise<void> {
  await jsonRequest(`/api/wall-notes/${encodeURIComponent(noteId)}`, 'DELETE', {});
}

export async function fetchReminders(): Promise<ReminderScheduleData[]> {
  const res = await jsonRequest<{ reminders: ReminderScheduleData[] }>('/api/reminders', 'GET');
  return res.reminders;
}

export function createReminder(input: {
  kind: ReminderKind;
  localDate?: string;
  localTime: string;
  message: string;
}): Promise<ReminderScheduleData> {
  const payload: Record<string, unknown> = {
    kind: input.kind,
    localTime: input.localTime,
    message: input.message,
  };
  if (input.kind === 'ONE_OFF' && input.localDate !== undefined) {
    payload.localDate = input.localDate;
  }
  return jsonRequest('/api/reminders', 'POST', payload);
}

export async function deleteReminder(scheduleId: string): Promise<void> {
  await jsonRequest(`/api/reminders/${encodeURIComponent(scheduleId)}`, 'DELETE', {});
}

export async function consumeReminderNotices(): Promise<ReminderFailureNoticeData[]> {
  const res = await jsonRequest<{ notices: ReminderFailureNoticeData[] }>(
    '/api/reminders/notices',
    'POST',
    {},
  );
  return res.notices;
}

export type StudySessionState = 'ACTIVE' | 'PAUSED' | 'STOPPED' | 'INTERRUPTED';

export interface StudyConfirmationData {
  dueAt: string;
  deadlineAt: string;
}

export interface StudySessionData {
  id: string;
  state: StudySessionState;
  startedAt: string;
  lastHeartbeatAt: string;
  confirmedUntil: string | null;
  stoppedAt: string | null;
  currentRunStartedAt: string | null;
  localDate: string;
  countedSeconds: number;
  confirmation: StudyConfirmationData | null;
}

export interface StudyInterruptedNotice {
  sessionId: string;
  endedAt: string;
  countedSeconds: number;
  countedMinutes: number;
}

export interface StudyDayEndedNotice {
  sessionId: string;
}

export interface StudyPaymentSummaryItem {
  localDate: string;
  coinsEarned: number;
  pointsEarned: number;
}

export interface StudyStateData {
  session: StudySessionData | null;
  serverNow: string;
  localDate: string;
  todayMinutes: number;
  payments?: StudyPaymentSummaryItem[];
  interruptedNotice: StudyInterruptedNotice | null;
  dayEndedNotice: StudyDayEndedNotice | null;
}

export function fetchCurrentStudySession(): Promise<StudyStateData> {
  return jsonRequest('/api/study/sessions/current', 'GET');
}

export function startStudySession(): Promise<StudyStateData> {
  return jsonRequest('/api/study/sessions', 'POST', {});
}

export function pauseStudySession(): Promise<StudyStateData> {
  return jsonRequest('/api/study/sessions/current/pause', 'POST', {});
}

export function resumeStudySession(): Promise<StudyStateData> {
  return jsonRequest('/api/study/sessions/current/resume', 'POST', {});
}

export function stopStudySession(): Promise<StudyStateData> {
  return jsonRequest('/api/study/sessions/current/stop', 'POST', {});
}

export function sendStudyHeartbeat(): Promise<StudyStateData> {
  return jsonRequest('/api/study/sessions/current/heartbeat', 'POST', {});
}

export function confirmStudySession(): Promise<StudyStateData> {
  return jsonRequest('/api/study/sessions/current/confirm', 'POST', {});
}

export interface StreakMinimumEntry {
  minutes: number;
  effectiveFrom: string;
}

export interface StreakData {
  localDate: string;
  limits: { minimumMinutes: { min: number; max: number } };
  minimum: StreakMinimumEntry | null;
  nextMinimum: StreakMinimumEntry | null;
  todayMinutes: number;
  todayMet: boolean;
  currentStreak: number;
  streakEndsOn: 'today' | 'yesterday' | null;
}

export function fetchStudyStreak(): Promise<StreakData> {
  return jsonRequest('/api/study/streak', 'GET');
}

export function updateStreakMinimum(minimumMinutes: number): Promise<StreakData> {
  return jsonRequest('/api/study/streak/minimum', 'PUT', { minimumMinutes });
}

export type ChallengeState =
  | 'PENDING'
  | 'ACCEPTED'
  | 'REJECTED'
  | 'EXPIRED'
  | 'CANCELLED'
  | 'RESOLVED';

export type ChallengeResult = 'WON' | 'LOST' | 'TIE' | null;

export interface ChallengeData {
  id: string;
  role: 'sender' | 'recipient';
  opponentId: string;
  wager: number;
  deadline: string;
  state: ChallengeState;
  displayState: ChallengeState;
  acceptedAt: string | null;
  result?: ChallengeResult;
}

export interface StudentLookupData {
  studentId: string;
  displayName: string;
}

export function lookupStudentByDisplayName(displayName: string): Promise<StudentLookupData> {
  return jsonRequest(
    `/api/students/lookup?displayName=${encodeURIComponent(displayName.trim())}`,
    'GET',
  );
}

export async function fetchStudentDisplayNames(
  ids: readonly string[],
): Promise<Record<string, string>> {
  if (ids.length === 0) {
    return {};
  }
  const res = await jsonRequest<{ names: Record<string, string> }>(
    `/api/students/display-names?ids=${encodeURIComponent(ids.join(','))}`,
    'GET',
  );
  return res.names;
}

export async function fetchChallenges(): Promise<ChallengeData[]> {
  const res = await jsonRequest<{ challenges: ChallengeData[] }>('/api/challenges', 'GET');
  return res.challenges;
}

export function sendChallenge(input: {
  recipientId: string;
  wager: number;
  deadline: string;
}): Promise<ChallengeData> {
  return jsonRequest('/api/challenges', 'POST', input);
}

export function acceptChallenge(challengeId: string): Promise<ChallengeData> {
  return jsonRequest(`/api/challenges/${encodeURIComponent(challengeId)}/accept`, 'POST', {});
}

export function rejectChallenge(challengeId: string): Promise<ChallengeData> {
  return jsonRequest(`/api/challenges/${encodeURIComponent(challengeId)}/reject`, 'POST', {});
}

export function cancelChallenge(challengeId: string): Promise<ChallengeData> {
  return jsonRequest(`/api/challenges/${encodeURIComponent(challengeId)}/cancel`, 'POST', {});
}
