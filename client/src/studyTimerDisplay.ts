/**
 * Pure client-side timer display helpers (FR-004, NFR-003, BR-019).
 * Elapsed time is derived from server timestamps + local monotonic/wall offset
 * so backgrounded/throttled browser tabs stay accurate.
 */

export interface ElapsedDisplayParams {
  state: 'ACTIVE' | 'PAUSED' | 'STOPPED' | 'INTERRUPTED';
  countedSeconds: number;
  syncedAtMs: number;
  clientNowMs: number;
}

export function computeDisplayedElapsedSeconds(params: ElapsedDisplayParams): number {
  const base = Math.max(0, Math.floor(params.countedSeconds));
  if (params.state !== 'ACTIVE') {
    return base;
  }
  const deltaSeconds = Math.max(0, Math.floor((params.clientNowMs - params.syncedAtMs) / 1000));
  return base + deltaSeconds;
}

export function computeConfirmationRemainingSeconds(params: {
  deadlineAtIso: string;
  serverNowIso: string;
  syncedAtMs: number;
  clientNowMs: number;
}): number {
  const deadlineMs = Date.parse(params.deadlineAtIso);
  const serverNowMs = Date.parse(params.serverNowIso);
  if (Number.isNaN(deadlineMs) || Number.isNaN(serverNowMs)) {
    return 0;
  }
  const estimatedServerNowMs = serverNowMs + Math.max(0, params.clientNowMs - params.syncedAtMs);
  return Math.max(0, Math.ceil((deadlineMs - estimatedServerNowMs) / 1000));
}

export function formatDurationHms(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(clamped / 3600);
  const minutes = Math.floor((clamped % 3600) / 60);
  const seconds = clamped % 60;
  return [hours, minutes, seconds].map((n) => String(n).padStart(2, '0')).join(':');
}
