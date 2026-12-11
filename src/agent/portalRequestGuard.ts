/**
 * 학교 포털·ERP에 보내는 요청을 보호하는 규칙.
 *
 * - 포털이 로그인을 거부하면 같은 비밀번호로 다시 시도하지 않는다(계정 잠금 방지).
 *   저장된 계정을 지우고, 유니돔에 다시 로그인해야 새 비밀번호가 저장된다.
 * - 조회가 실패하면 잠시 기다린 뒤에만 다시 조회한다. 시간 초과는 학교 서버가 아직
 *   처리 중일 수 있어서 처음부터 더 오래 기다린다.
 * - 조회가 진행 중이면 다른 조회는 시작하지 않는다(진행 중인 로그인을 버리지 않는다).
 */

export type PortalGuardErrorCode =
  | 'PORTAL_CREDENTIALS_REJECTED'
  | 'PORTAL_COOLDOWN'
  | 'PORTAL_BUSY';

export class PortalGuardError extends Error {
  readonly code: PortalGuardErrorCode;
  readonly retryAfterSec?: number;

  constructor(code: PortalGuardErrorCode, message: string, retryAfterSec?: number) {
    super(message);
    this.name = 'PortalGuardError';
    this.code = code;
    if (retryAfterSec !== undefined) this.retryAfterSec = retryAfterSec;
  }
}

export function isPortalGuardError(err: unknown): err is PortalGuardError {
  return err instanceof PortalGuardError;
}

export function createCredentialsRejectedError(): PortalGuardError {
  return new PortalGuardError(
    'PORTAL_CREDENTIALS_REJECTED',
    '포털 비밀번호가 맞지 않아요. 유니돔에 다시 로그인해 주세요.'
  );
}

export function createBusyError(): PortalGuardError {
  return new PortalGuardError(
    'PORTAL_BUSY',
    '다른 포털 조회가 진행 중이에요. 끝나면 다시 시도해 주세요.'
  );
}

export function createCooldownError(remainingMs: number): PortalGuardError {
  const retryAfterSec = Math.max(1, Math.ceil(remainingMs / 1000));
  return new PortalGuardError(
    'PORTAL_COOLDOWN',
    `잠시 후 다시 시도해 주세요 (${retryAfterSec}초).`,
    retryAfterSec
  );
}

/** 연속 실패 횟수별 대기 시간. 마지막 값이 최대다. */
export const COOLDOWN_STEPS_MS = [30_000, 60_000, 120_000] as const;
/** 시간 초과로 끝났을 때의 최소 대기 시간. */
export const TIMEOUT_MIN_COOLDOWN_MS = 60_000;

export type ScrapeFailureKind = 'timeout' | 'error';

let consecutiveFailures = 0;
let cooldownUntil = 0;

export function getCooldownRemainingMs(now: number = Date.now()): number {
  return Math.max(0, cooldownUntil - now);
}

export function recordScrapeSuccess(): void {
  consecutiveFailures = 0;
  cooldownUntil = 0;
}

export function recordScrapeFailure(kind: ScrapeFailureKind, now: number = Date.now()): void {
  consecutiveFailures += 1;
  const stepIndex = Math.min(consecutiveFailures, COOLDOWN_STEPS_MS.length) - 1;
  let waitMs: number = COOLDOWN_STEPS_MS[stepIndex];
  if (kind === 'timeout') waitMs = Math.max(waitMs, TIMEOUT_MIN_COOLDOWN_MS);
  cooldownUntil = Math.max(cooldownUntil, now + waitMs);
}

export function __resetPortalRequestGuardForTests(): void {
  consecutiveFailures = 0;
  cooldownUntil = 0;
}
