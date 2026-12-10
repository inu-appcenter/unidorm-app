import * as SecureStore from 'expo-secure-store';
import { AppState, type AppStateStatus } from 'react-native';

import type { AppUpdateEventPayload } from '../../../packages/unidorm-bridge/src/messages';

type MockUpdates = {
  isEnabled: boolean;
  updateId: string | null;
  channel: string;
  runtimeVersion: string;
  isEmbeddedLaunch: boolean;
  isEmergencyLaunch: boolean;
  emergencyLaunchReason: string | null;
  checkForUpdateAsync: jest.Mock;
  fetchUpdateAsync: jest.Mock;
  reloadAsync: jest.Mock;
};

// `__esModule` keeps `import * as Updates` pointing at this same object, so the
// tests can change launch state (updateId 등) after the module is imported.
jest.mock('expo-updates', () => ({
  __esModule: true,
  isEnabled: true,
  updateId: 'bundle-old',
  channel: 'production',
  runtimeVersion: '4.0.1',
  isEmbeddedLaunch: false,
  isEmergencyLaunch: false,
  emergencyLaunchReason: null,
  checkForUpdateAsync: jest.fn(),
  fetchUpdateAsync: jest.fn(),
  reloadAsync: jest.fn(),
}));
const mockUpdates = jest.requireMock('expo-updates') as MockUpdates;

// eslint-disable-next-line import/first
import {
  __resetOtaForTests,
  getAppBuildInfo,
  getOtaSnapshot,
  LAUNCH_DOWNLOAD_BUDGET_MS,
  markLaunchRevealed,
  RESUME_APPLY_MIN_BACKGROUND_MS,
  RESUME_CHECK_INTERVAL_MS,
  setAppUpdateEventSink,
  setOtaReloadBlocker,
  startOtaUpdates,
} from '../otaUpdate';

const PENDING_KEY = 'unidorm.ota.pendingApply';
const LAST_KEY = 'unidorm.ota.lastUpdateId';

let store: Map<string, string>;
let appStateHandler: ((state: AppStateStatus) => void) | null;
let sent: AppUpdateEventPayload[];

async function flush() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** 백그라운드에 awayMs 동안 있다가 돌아온다. 타이머는 돌리지 않고 시계만 옮긴다. */
function goBackgroundAndReturn(awayMs = RESUME_APPLY_MIN_BACKGROUND_MS) {
  appStateHandler?.('background');
  jest.setSystemTime(Date.now() + awayMs);
  appStateHandler?.('active');
}

const available = (id: string) => ({ isAvailable: true, isRollBackToEmbedded: false, manifest: { id } });
const fetched = (id: string) => ({ isNew: true, isRollBackToEmbedded: false, manifest: { id } });

beforeEach(() => {
  __resetOtaForTests();
  (globalThis as { __DEV__?: boolean }).__DEV__ = false;
  jest.useFakeTimers();
  jest.spyOn(console, 'warn').mockImplementation(() => {});

  store = new Map();
  (SecureStore.getItemAsync as jest.Mock).mockImplementation(async (key: string) => store.get(key) ?? null);
  (SecureStore.setItemAsync as jest.Mock).mockImplementation(async (key: string, value: string) => {
    store.set(key, value);
  });
  (SecureStore.deleteItemAsync as jest.Mock).mockImplementation(async (key: string) => {
    store.delete(key);
  });

  appStateHandler = null;
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, handler) => {
    appStateHandler = handler as (state: AppStateStatus) => void;
    return { remove: jest.fn() } as unknown as ReturnType<typeof AppState.addEventListener>;
  });

  Object.assign(mockUpdates, {
    updateId: 'bundle-old',
    isEmbeddedLaunch: false,
    isEmergencyLaunch: false,
    emergencyLaunchReason: null,
  });
  mockUpdates.checkForUpdateAsync.mockReset().mockResolvedValue({ isAvailable: false, isRollBackToEmbedded: false });
  mockUpdates.fetchUpdateAsync.mockReset();
  mockUpdates.reloadAsync.mockReset().mockResolvedValue(undefined);

  sent = [];
  setAppUpdateEventSink((event) => {
    sent.push(event);
    return true;
  });
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  (globalThis as { __DEV__?: boolean }).__DEV__ = true;
});

describe('otaUpdate', () => {
  it('실행 직후 받은 업데이트는 스플래시를 붙잡은 채 받고 곧바로 다시 시작한다', async () => {
    mockUpdates.checkForUpdateAsync.mockResolvedValue(available('bundle-new'));
    const download = deferred<ReturnType<typeof fetched>>();
    mockUpdates.fetchUpdateAsync.mockReturnValue(download.promise);

    startOtaUpdates();
    await flush();

    expect(getOtaSnapshot()).toMatchObject({ phase: 'downloading', holdingSplash: true });
    expect(sent).toEqual([
      {
        type: 'available',
        properties: {
          update_id: 'bundle-new',
          current_update_id: 'bundle-old',
          trigger: 'launch',
          roll_back_to_embedded: false,
        },
      },
    ]);

    download.resolve(fetched('bundle-new'));
    await flush();

    expect(getOtaSnapshot()).toMatchObject({ phase: 'applying', holdingSplash: true });
    expect(mockUpdates.reloadAsync).toHaveBeenCalledWith({
      reloadScreenOptions: expect.objectContaining({ backgroundColor: expect.any(String) }),
    });
    expect(JSON.parse(store.get(PENDING_KEY)!)).toMatchObject({
      fromUpdateId: 'bundle-old',
      toUpdateId: 'bundle-new',
      trigger: 'launch',
    });
  });

  it('다시 시작한 다음 실행에서 새 번들이면 적용 완료를 기록하고 완료 안내 대상으로 표시한다', async () => {
    const queued: AppUpdateEventPayload = { type: 'available', properties: { update_id: 'bundle-new' } };
    store.set(
      PENDING_KEY,
      JSON.stringify({
        fromUpdateId: 'bundle-old',
        toUpdateId: 'bundle-new',
        rollBackToEmbedded: false,
        trigger: 'launch',
        downloadMs: 1200,
        queued: [queued],
      }),
    );
    mockUpdates.updateId = 'bundle-new';

    startOtaUpdates();
    await flush();

    expect(sent).toEqual([
      queued,
      {
        type: 'applied',
        properties: {
          from_update_id: 'bundle-old',
          to_update_id: 'bundle-new',
          apply_trigger: 'launch',
          download_ms: 1200,
          roll_back_to_embedded: false,
        },
      },
    ]);
    expect(getOtaSnapshot().justUpdated).toBe(true);
    expect(store.has(PENDING_KEY)).toBe(false);
    expect(store.get(LAST_KEY)).toBe('bundle-new');
  });

  it('다시 시작했는데 새 번들이 실행되지 않았으면 적용 실패를 기록한다', async () => {
    store.set(
      PENDING_KEY,
      JSON.stringify({
        fromUpdateId: 'bundle-old',
        toUpdateId: 'bundle-new',
        rollBackToEmbedded: false,
        trigger: 'resume',
        downloadMs: 900,
        queued: [],
      }),
    );
    Object.assign(mockUpdates, { updateId: 'bundle-old', isEmergencyLaunch: true, emergencyLaunchReason: 'crash' });

    startOtaUpdates();
    await flush();

    expect(sent[0]).toEqual({
      type: 'apply_failed',
      properties: {
        from_update_id: 'bundle-old',
        to_update_id: 'bundle-new',
        running_update_id: 'bundle-old',
        apply_trigger: 'resume',
        emergency_launch: true,
        error_message: 'crash',
      },
    });
    expect(getOtaSnapshot().justUpdated).toBe(false);
  });

  it('expo-updates 기본 동작으로 콜드 스타트에 바뀐 번들도 적용 완료로 기록한다', async () => {
    store.set(LAST_KEY, 'bundle-old');
    mockUpdates.updateId = 'bundle-new';

    startOtaUpdates();
    await flush();

    expect(sent[0]).toMatchObject({
      type: 'applied',
      properties: { from_update_id: 'bundle-old', to_update_id: 'bundle-new', apply_trigger: 'cold_start' },
    });
    expect(getOtaSnapshot().justUpdated).toBe(true);
  });

  it('스토어 업데이트로 내장 번들이 실행되면 OTA 적용으로 보지 않는다', async () => {
    store.set(LAST_KEY, 'bundle-old');
    Object.assign(mockUpdates, { updateId: 'embedded-new', isEmbeddedLaunch: true });

    startOtaUpdates();
    await flush();

    expect(sent).toEqual([]);
    expect(getOtaSnapshot().justUpdated).toBe(false);
  });

  it('다운로드가 예산을 넘기면 스플래시를 풀고, 앱에 다시 돌아올 때 적용한다', async () => {
    mockUpdates.checkForUpdateAsync.mockResolvedValue(available('bundle-new'));
    const download = deferred<ReturnType<typeof fetched>>();
    mockUpdates.fetchUpdateAsync.mockReturnValue(download.promise);

    startOtaUpdates();
    await flush();
    expect(getOtaSnapshot().holdingSplash).toBe(true);

    jest.advanceTimersByTime(LAUNCH_DOWNLOAD_BUDGET_MS);
    expect(getOtaSnapshot().holdingSplash).toBe(false);
    markLaunchRevealed();

    download.resolve(fetched('bundle-new'));
    await flush();
    expect(mockUpdates.reloadAsync).not.toHaveBeenCalled();
    expect(getOtaSnapshot().phase).toBe('idle');

    goBackgroundAndReturn();
    await flush();
    expect(mockUpdates.reloadAsync).toHaveBeenCalledTimes(1);
    expect(JSON.parse(store.get(PENDING_KEY)!)).toMatchObject({ trigger: 'resume', toUpdateId: 'bundle-new' });
  });

  it('포털 조회 중에는 다시 시작하지 않고 다음 복귀 때 적용한다', async () => {
    mockUpdates.checkForUpdateAsync.mockResolvedValue(available('bundle-new'));
    mockUpdates.fetchUpdateAsync.mockResolvedValue(fetched('bundle-new'));
    markLaunchRevealed();

    startOtaUpdates();
    await flush();
    expect(getOtaSnapshot().holdingSplash).toBe(false);

    let scraping = true;
    setOtaReloadBlocker(() => scraping);
    goBackgroundAndReturn();
    await flush();
    expect(mockUpdates.reloadAsync).not.toHaveBeenCalled();

    scraping = false;
    goBackgroundAndReturn();
    await flush();
    expect(mockUpdates.reloadAsync).toHaveBeenCalledTimes(1);
  });

  it('파일 선택 창·다른 앱에 잠깐 다녀온 정도로는 다시 시작하지 않는다', async () => {
    mockUpdates.checkForUpdateAsync.mockResolvedValue(available('bundle-new'));
    mockUpdates.fetchUpdateAsync.mockResolvedValue(fetched('bundle-new'));
    markLaunchRevealed();

    startOtaUpdates();
    await flush();

    // Android는 파일 선택 창·카메라·권한 요청 창에서도 background가 된다.
    goBackgroundAndReturn(30 * 1000);
    await flush();
    goBackgroundAndReturn(RESUME_APPLY_MIN_BACKGROUND_MS - 1);
    await flush();
    expect(mockUpdates.reloadAsync).not.toHaveBeenCalled();

    // iOS의 inactive(알림 센터 등)는 이탈로 치지 않는다.
    appStateHandler?.('inactive');
    jest.setSystemTime(Date.now() + RESUME_APPLY_MIN_BACKGROUND_MS);
    appStateHandler?.('active');
    await flush();
    expect(mockUpdates.reloadAsync).not.toHaveBeenCalled();

    goBackgroundAndReturn();
    await flush();
    expect(mockUpdates.reloadAsync).toHaveBeenCalledTimes(1);
  });

  it('복귀 때 새로 찾은 업데이트는 받아만 두고 그 자리에서 다시 시작하지 않는다', async () => {
    markLaunchRevealed();
    startOtaUpdates();
    await flush();
    expect(mockUpdates.checkForUpdateAsync).toHaveBeenCalledTimes(1);

    mockUpdates.checkForUpdateAsync.mockResolvedValue(available('bundle-new'));
    mockUpdates.fetchUpdateAsync.mockResolvedValue(fetched('bundle-new'));
    goBackgroundAndReturn(RESUME_CHECK_INTERVAL_MS);
    await flush();

    expect(mockUpdates.checkForUpdateAsync).toHaveBeenCalledTimes(2);
    expect(mockUpdates.fetchUpdateAsync).toHaveBeenCalledTimes(1);
    expect(mockUpdates.reloadAsync).not.toHaveBeenCalled();
    expect(getOtaSnapshot()).toMatchObject({ phase: 'idle', holdingSplash: false });

    goBackgroundAndReturn();
    await flush();
    expect(mockUpdates.reloadAsync).toHaveBeenCalledTimes(1);
  });

  it('다운로드 실패를 기록하고 스플래시를 놓는다', async () => {
    mockUpdates.checkForUpdateAsync.mockResolvedValue(available('bundle-new'));
    mockUpdates.fetchUpdateAsync.mockRejectedValue(new Error('network down'));

    startOtaUpdates();
    await flush();

    expect(sent.map((event) => event.type)).toEqual(['available', 'download_failed']);
    expect(sent[1].properties).toMatchObject({ update_id: 'bundle-new', trigger: 'launch', error_message: 'network down' });
    expect(getOtaSnapshot()).toMatchObject({ phase: 'idle', holdingSplash: false });
    expect(mockUpdates.reloadAsync).not.toHaveBeenCalled();
  });

  it('다시 시작 호출이 실패하면 적용 실패를 기록하고 저장해 둔 적용 기록을 지운다', async () => {
    mockUpdates.checkForUpdateAsync.mockResolvedValue(available('bundle-new'));
    mockUpdates.fetchUpdateAsync.mockResolvedValue(fetched('bundle-new'));
    mockUpdates.reloadAsync.mockRejectedValue(new Error('no runtime'));

    startOtaUpdates();
    await flush();

    expect(sent.map((event) => event.type)).toEqual(['available', 'apply_failed']);
    expect(store.has(PENDING_KEY)).toBe(false);
    expect(getOtaSnapshot()).toMatchObject({ phase: 'idle', holdingSplash: false });
  });

  it('웹 브리지가 준비되기 전 이벤트는 모았다가 연결되면 순서대로 보낸다', async () => {
    const delivered: AppUpdateEventPayload[] = [];
    setAppUpdateEventSink(() => false);
    store.set(LAST_KEY, 'bundle-old');
    mockUpdates.updateId = 'bundle-new';

    startOtaUpdates();
    await flush();
    expect(delivered).toEqual([]);

    setAppUpdateEventSink((event) => {
      delivered.push(event);
      return true;
    });
    expect(delivered.map((event) => event.type)).toEqual(['applied']);
  });

  it('개발 모드에서는 아무것도 하지 않는다', async () => {
    (globalThis as { __DEV__?: boolean }).__DEV__ = true;
    startOtaUpdates();
    await flush();
    expect(mockUpdates.checkForUpdateAsync).not.toHaveBeenCalled();
  });

  it('웹 공통 속성용 번들 정보를 만든다', () => {
    expect(getAppBuildInfo()).toEqual({
      appVersion: '0.0.0-test',
      updateId: 'bundle-old',
      channel: 'production',
      runtimeVersion: '4.0.1',
      isEmbeddedLaunch: false,
    });
  });
});
