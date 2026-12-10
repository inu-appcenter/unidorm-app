/**
 * OTA(EAS Update) 자동 적용.
 *
 * 사용자에게 묻지 않고 새 번들을 받아 적용한다. 적용 시점만 고른다.
 *  - 실행 직후, 스플래시가 떠 있는 동안 받아지면 스플래시에 진행 문구를 띄우고 바로 다시 시작한다.
 *  - 늦게 받아지면 사용 중에는 건드리지 않고, 앱이 백그라운드에 오래(RESUME_APPLY_MIN_BACKGROUND_MS)
 *    있다가 돌아올 때 다시 시작한다. 짧은 이탈은 건드리지 않는다: Android는 파일 선택 창·카메라·
 *    권한 요청 창이 떠도 background가 되므로, 사진을 첨부하고 돌아온 순간 쓰던 글이 날아갈 수 있다.
 *    그 전에 앱을 완전히 끄면 expo-updates 기본 동작대로 다음 실행 때 적용된다.
 *  - 사생증 동기화(포털 스크레이핑)처럼 끊기면 안 되는 작업 중에는 다시 시작을 미룬다.
 *
 * 다시 시작하면 JS 메모리가 모두 사라지므로, 적용 직전 상태를 SecureStore에 남겼다가
 * 다음 실행에서 성공 여부를 판정한다. 결과는 브리지(`appUpdateEvent`)로 웹에 넘겨
 * Mixpanel에 기록하고, 적용된 실행에서는 완료 토스트를 띄운다.
 */
import Constants from 'expo-constants';
import * as SecureStore from 'expo-secure-store';
import * as Updates from 'expo-updates';
import { useSyncExternalStore } from 'react';
import { AppState, Platform, type AppStateStatus } from 'react-native';

import type {
  AppBuildInfoPayload,
  AppUpdateEventPayload,
  AppUpdateEventType,
} from '../../packages/unidorm-bridge/src/messages';
import { SPLASH_BACKGROUND } from '../theme';

/** 실행 후 이 시간 안에 업데이트를 찾아야 스플래시를 붙잡고 바로 적용한다. */
export const LAUNCH_HOLD_WINDOW_MS = 3000;
/** 스플래시를 붙잡고 다운로드를 기다리는 최대 시간. 넘기면 스플래시를 풀고 다음 복귀 때 적용한다. */
export const LAUNCH_DOWNLOAD_BUDGET_MS = 8000;
/**
 * 받아 둔 업데이트를 복귀 시 적용하려면 이 시간 이상 백그라운드에 있어야 한다.
 * 다른 앱에 잠깐 다녀오거나 파일 선택 창·카메라에서 돌아온 경우(Android)는 사용 흐름이
 * 이어지므로 다시 시작하지 않는다.
 */
export const RESUME_APPLY_MIN_BACKGROUND_MS = 5 * 60 * 1000;
/** 앱 복귀 시 업데이트를 다시 확인하는 최소 간격. */
export const RESUME_CHECK_INTERVAL_MS = 30 * 60 * 1000;

const PENDING_APPLY_KEY = 'unidorm.ota.pendingApply';
const LAST_UPDATE_ID_KEY = 'unidorm.ota.lastUpdateId';

export type OtaPhase = 'idle' | 'checking' | 'downloading' | 'applying';
export type ApplyTrigger = 'launch' | 'resume' | 'cold_start';

export type OtaSnapshot = {
  phase: OtaPhase;
  /** 실행 직후 받은 업데이트를 바로 적용하려고 스플래시를 붙잡아 두는 중. */
  holdingSplash: boolean;
  /** 실행 화면(스플래시)이 걷혔다. */
  launchRevealed: boolean;
  /** 이번 실행이 방금 적용된 새 번들이다. 완료 토스트를 한 번 띄운다. */
  justUpdated: boolean;
};

type EventProperties = AppUpdateEventPayload['properties'];

type ReadyUpdate = {
  toUpdateId: string | null;
  rollBackToEmbedded: boolean;
  downloadMs: number;
};

type PendingApplyRecord = {
  fromUpdateId: string | null;
  toUpdateId: string | null;
  rollBackToEmbedded: boolean;
  trigger: ApplyTrigger;
  downloadMs: number;
  /** 다시 시작하면 사라질, 아직 웹에 못 보낸 이벤트. */
  queued: AppUpdateEventPayload[];
};

const INITIAL_SNAPSHOT: OtaSnapshot = {
  phase: 'idle',
  holdingSplash: false,
  launchRevealed: false,
  justUpdated: false,
};

let snapshot: OtaSnapshot = INITIAL_SNAPSHOT;
const listeners = new Set<() => void>();

let started = false;
let launchedAt = 0;
let lastCheckAt = 0;
let readyUpdate: ReadyUpdate | null = null;
let releaseSplashTimer: ReturnType<typeof setTimeout> | null = null;
/** 마지막으로 background가 된 시각. 포그라운드에 있으면 null. */
let backgroundedAt: number | null = null;
let appStateSub: { remove: () => void } | null = null;
let reloadBlocker: (() => boolean) | null = null;

let eventQueue: AppUpdateEventPayload[] = [];
let eventSink: ((event: AppUpdateEventPayload) => boolean) | null = null;

// ---------------------------------------------------------------------------
// 상태 구독 (UI)
// ---------------------------------------------------------------------------

function setSnapshot(patch: Partial<OtaSnapshot>): void {
  const next = { ...snapshot, ...patch };
  if (
    next.phase === snapshot.phase &&
    next.holdingSplash === snapshot.holdingSplash &&
    next.launchRevealed === snapshot.launchRevealed &&
    next.justUpdated === snapshot.justUpdated
  ) {
    return;
  }
  snapshot = next;
  listeners.forEach((listener) => listener());
}

export function getOtaSnapshot(): OtaSnapshot {
  return snapshot;
}

export function subscribeOta(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useOtaSnapshot(): OtaSnapshot {
  return useSyncExternalStore(subscribeOta, getOtaSnapshot, getOtaSnapshot);
}

/** 실행 화면이 걷혔다. 붙잡고 있던 스플래시도 놓는다. */
export function markLaunchRevealed(): void {
  setSnapshot({ launchRevealed: true, holdingSplash: false });
}

/** 완료 토스트를 띄웠다. */
export function consumeJustUpdated(): void {
  setSnapshot({ justUpdated: false });
}

/** true를 돌려주는 동안에는 다시 시작하지 않는다(예: 포털 스크레이핑 진행 중). */
export function setOtaReloadBlocker(blocker: (() => boolean) | null): void {
  reloadBlocker = blocker;
}

// ---------------------------------------------------------------------------
// 분석 이벤트 (웹 Mixpanel로 전달)
// ---------------------------------------------------------------------------

/**
 * 웹으로 이벤트를 보내는 함수를 연결한다. 보내지 못하면 false를 돌려주고,
 * 그 이벤트는 다음 연결 때 다시 보낸다.
 */
export function setAppUpdateEventSink(
  sink: ((event: AppUpdateEventPayload) => boolean) | null,
): void {
  eventSink = sink;
  flushEvents();
}

function flushEvents(): void {
  if (!eventSink || eventQueue.length === 0) return;
  const pending = eventQueue;
  eventQueue = [];
  for (const event of pending) {
    if (!eventSink(event)) eventQueue.push(event);
  }
}

function emitEvent(type: AppUpdateEventType, properties: EventProperties): void {
  eventQueue.push({ type, properties });
  flushEvents();
}

/** 웹이 Mixpanel 공통 속성으로 등록할 실행 중 번들 정보. */
export function getAppBuildInfo(): AppBuildInfoPayload {
  return {
    appVersion: Constants.expoConfig?.version ?? 'unknown',
    updateId: Updates.updateId ?? null,
    channel: Updates.channel ?? null,
    runtimeVersion: Updates.runtimeVersion ?? null,
    isEmbeddedLaunch: Updates.isEmbeddedLaunch,
  };
}

// ---------------------------------------------------------------------------
// 업데이트 흐름
// ---------------------------------------------------------------------------

function isOtaSupported(): boolean {
  return Platform.OS !== 'web' && !__DEV__ && Updates.isEnabled;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error ?? 'unknown');
}

function manifestId(manifest: unknown): string | null {
  const id = (manifest as { id?: unknown } | undefined)?.id;
  return typeof id === 'string' ? id : null;
}

function clearReleaseSplashTimer(): void {
  if (releaseSplashTimer) {
    clearTimeout(releaseSplashTimer);
    releaseSplashTimer = null;
  }
}

async function readPendingApply(): Promise<PendingApplyRecord | null> {
  try {
    const raw = await SecureStore.getItemAsync(PENDING_APPLY_KEY);
    if (!raw) return null;
    await SecureStore.deleteItemAsync(PENDING_APPLY_KEY);
    const parsed = JSON.parse(raw) as PendingApplyRecord;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (error) {
    console.warn('[ota] pending apply read failed', error);
    return null;
  }
}

/** 직전 실행에서 적용을 걸었는지, 또는 기본 동작으로 새 번들이 실행됐는지 판정한다. */
async function reconcileLaunch(): Promise<void> {
  const current = Updates.updateId ?? null;
  const pending = await readPendingApply();

  let lastUpdateId: string | null = null;
  try {
    lastUpdateId = await SecureStore.getItemAsync(LAST_UPDATE_ID_KEY);
    if (current) await SecureStore.setItemAsync(LAST_UPDATE_ID_KEY, current);
  } catch (error) {
    console.warn('[ota] last update id access failed', error);
  }

  if (pending) {
    eventQueue = [...(pending.queued ?? []), ...eventQueue];
    const applied = pending.rollBackToEmbedded
      ? Updates.isEmbeddedLaunch
      : current !== null && current === pending.toUpdateId;
    if (applied) {
      emitEvent('applied', {
        from_update_id: pending.fromUpdateId,
        to_update_id: current,
        apply_trigger: pending.trigger,
        download_ms: pending.downloadMs,
        roll_back_to_embedded: pending.rollBackToEmbedded,
      });
      setSnapshot({ justUpdated: true });
    } else {
      emitEvent('apply_failed', {
        from_update_id: pending.fromUpdateId,
        to_update_id: pending.toUpdateId,
        running_update_id: current,
        apply_trigger: pending.trigger,
        emergency_launch: Updates.isEmergencyLaunch,
        error_message: Updates.emergencyLaunchReason ?? '다시 시작 후 새 번들이 실행되지 않음',
      });
    }
    return;
  }

  // 적용을 걸지 않았는데 번들이 바뀌었다: 이전 실행에서 expo-updates가 받아 두었다가
  // 이번 콜드 스타트에 적용한 경우. 스토어 업데이트(내장 번들 실행)는 OTA가 아니므로 제외한다.
  if (
    lastUpdateId &&
    current &&
    lastUpdateId !== current &&
    !Updates.isEmbeddedLaunch &&
    !Updates.isEmergencyLaunch
  ) {
    emitEvent('applied', {
      from_update_id: lastUpdateId,
      to_update_id: current,
      apply_trigger: 'cold_start',
      download_ms: null,
      roll_back_to_embedded: false,
    });
    setSnapshot({ justUpdated: true });
  }
}

async function checkAndDownload(trigger: 'launch' | 'resume'): Promise<void> {
  if (snapshot.phase !== 'idle' || readyUpdate) return;
  lastCheckAt = Date.now();
  setSnapshot({ phase: 'checking' });

  let check: Updates.UpdateCheckResult;
  try {
    check = await Updates.checkForUpdateAsync();
  } catch (error) {
    // 오프라인 등 확인 실패는 흔하고 사용자 영향이 없어 기록하지 않는다.
    console.warn('[ota] check failed', error);
    setSnapshot({ phase: 'idle' });
    return;
  }

  if (!check.isAvailable && !check.isRollBackToEmbedded) {
    setSnapshot({ phase: 'idle' });
    return;
  }

  const targetId = check.isAvailable ? manifestId(check.manifest) : null;
  emitEvent('available', {
    update_id: targetId,
    current_update_id: Updates.updateId ?? null,
    trigger,
    roll_back_to_embedded: check.isRollBackToEmbedded,
  });

  const holdSplash =
    trigger === 'launch' &&
    !snapshot.launchRevealed &&
    Date.now() - launchedAt < LAUNCH_HOLD_WINDOW_MS;
  setSnapshot({ phase: 'downloading', holdingSplash: holdSplash });
  if (holdSplash) {
    releaseSplashTimer = setTimeout(() => {
      releaseSplashTimer = null;
      setSnapshot({ holdingSplash: false });
    }, LAUNCH_DOWNLOAD_BUDGET_MS);
  }

  const downloadStartedAt = Date.now();
  let fetched: Updates.UpdateFetchResult;
  try {
    fetched = await Updates.fetchUpdateAsync();
  } catch (error) {
    clearReleaseSplashTimer();
    emitEvent('download_failed', {
      update_id: targetId,
      trigger,
      duration_ms: Date.now() - downloadStartedAt,
      error_message: errorMessage(error),
    });
    setSnapshot({ phase: 'idle', holdingSplash: false });
    return;
  }
  clearReleaseSplashTimer();

  if (!fetched.isNew && !fetched.isRollBackToEmbedded) {
    setSnapshot({ phase: 'idle', holdingSplash: false });
    return;
  }

  readyUpdate = {
    toUpdateId: fetched.isRollBackToEmbedded ? null : manifestId(fetched.manifest) ?? targetId,
    rollBackToEmbedded: fetched.isRollBackToEmbedded,
    downloadMs: Date.now() - downloadStartedAt,
  };

  if (snapshot.holdingSplash) {
    await applyReadyUpdate('launch');
  } else {
    // 이미 사용 중이다. 다음에 앱으로 돌아올 때 적용한다.
    setSnapshot({ phase: 'idle' });
  }
}

async function applyReadyUpdate(trigger: 'launch' | 'resume'): Promise<void> {
  const ready = readyUpdate;
  if (!ready) return;

  if (reloadBlocker?.()) {
    // 끊기면 안 되는 작업 중이다. 다음 복귀 때 다시 시도한다.
    setSnapshot({ phase: 'idle', holdingSplash: false });
    return;
  }

  setSnapshot({ phase: 'applying' });
  const record: PendingApplyRecord = {
    fromUpdateId: Updates.updateId ?? null,
    toUpdateId: ready.toUpdateId,
    rollBackToEmbedded: ready.rollBackToEmbedded,
    trigger,
    downloadMs: ready.downloadMs,
    queued: [...eventQueue],
  };

  try {
    await SecureStore.setItemAsync(PENDING_APPLY_KEY, JSON.stringify(record));
    await Updates.reloadAsync({
      reloadScreenOptions: {
        backgroundColor: SPLASH_BACKGROUND,
        fade: true,
        spinner: { enabled: true, color: '#FFFFFF', size: 'medium' },
      },
    });
  } catch (error) {
    readyUpdate = null;
    try {
      await SecureStore.deleteItemAsync(PENDING_APPLY_KEY);
    } catch {}
    emitEvent('apply_failed', {
      from_update_id: record.fromUpdateId,
      to_update_id: record.toUpdateId,
      running_update_id: Updates.updateId ?? null,
      apply_trigger: trigger,
      emergency_launch: false,
      error_message: errorMessage(error),
    });
    setSnapshot({ phase: 'idle', holdingSplash: false });
  }
}

function handleAppStateChange(next: AppStateStatus): void {
  if (next === 'background') {
    backgroundedAt ??= Date.now();
    return;
  }
  // iOS의 inactive(알림 센터, 권한 알림 등)는 이탈로 보지 않는다.
  if (next !== 'active' || backgroundedAt === null) return;
  const awayMs = Date.now() - backgroundedAt;
  backgroundedAt = null;

  if (readyUpdate) {
    if (awayMs >= RESUME_APPLY_MIN_BACKGROUND_MS) void applyReadyUpdate('resume');
  } else if (Date.now() - lastCheckAt >= RESUME_CHECK_INTERVAL_MS) {
    void checkAndDownload('resume');
  }
}

/** 앱 실행 시 한 번 호출한다. */
export function startOtaUpdates(): void {
  if (started) return;
  started = true;
  if (!isOtaSupported()) return;

  launchedAt = Date.now();
  appStateSub = AppState.addEventListener('change', handleAppStateChange);
  void (async () => {
    await reconcileLaunch();
    await checkAndDownload('launch');
  })();
}

/** 테스트 전용: 모듈 상태를 처음으로 되돌린다. */
export function __resetOtaForTests(): void {
  appStateSub?.remove();
  appStateSub = null;
  clearReleaseSplashTimer();
  snapshot = INITIAL_SNAPSHOT;
  listeners.clear();
  started = false;
  launchedAt = 0;
  lastCheckAt = 0;
  readyUpdate = null;
  backgroundedAt = null;
  reloadBlocker = null;
  eventQueue = [];
  eventSink = null;
}
