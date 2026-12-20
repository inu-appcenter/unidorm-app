import * as SecureStore from 'expo-secure-store';
import { AppState, type AppStateStatus } from 'react-native';

import type { AppUpdateEventPayload } from '../../../packages/unidorm-bridge/src/messages';

type NativeContext = {
  isStartupProcedureRunning: boolean;
  isUpdateAvailable: boolean;
  isUpdatePending: boolean;
  latestManifest?: { id: string };
  downloadedManifest?: { id: string };
  rollback?: { commitTime: string };
  downloadError?: { message: string };
};

type MockUpdates = {
  latestContext: NativeContext;
  addUpdatesStateChangeListener: jest.Mock;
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
  latestContext: {},
  addUpdatesStateChangeListener: jest.fn(),
  checkForUpdateAsync: jest.fn(),
  fetchUpdateAsync: jest.fn(),
  reloadAsync: jest.fn(),
}));
const mockUpdates = jest.requireMock('expo-updates') as MockUpdates;

// eslint-disable-next-line import/first
import {
  __resetOtaForTests,
  deferLaunchApply,
  getAppBuildInfo,
  getOtaSnapshot,
  LAUNCH_DOWNLOAD_BUDGET_MS,
  LAUNCH_HOLD_WINDOW_MS,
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
let nativeListeners: Set<(event: { context: NativeContext }) => void>;

const NATIVE_IDLE: NativeContext = {
  isStartupProcedureRunning: false,
  isUpdateAvailable: false,
  isUpdatePending: false,
};
/** 네이티브가 실행 직후 스스로 확인하는 중. JS가 건 확인은 이게 끝날 때까지 시작되지 않는다. */
const NATIVE_CHECKING: NativeContext = { ...NATIVE_IDLE, isStartupProcedureRunning: true };
const nativeDownloading = (id: string): NativeContext => ({
  ...NATIVE_CHECKING,
  isUpdateAvailable: true,
  latestManifest: { id },
});
const nativeDownloaded = (id: string): NativeContext => ({
  ...nativeDownloading(id),
  isUpdatePending: true,
  downloadedManifest: { id },
});

function emitNative(context: NativeContext) {
  mockUpdates.latestContext = context;
  [...nativeListeners].forEach((listener) => listener({ context }));
}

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
    latestContext: NATIVE_IDLE,
  });
  nativeListeners = new Set();
  mockUpdates.addUpdatesStateChangeListener.mockReset().mockImplementation((listener) => {
    nativeListeners.add(listener);
    return { remove: () => nativeListeners.delete(listener) };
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
          elapsed_ms: 0,
          holding_splash: true,
          launch_revealed: false,
          launch_deferred: false,
          source: 'js_check',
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

  describe('네이티브가 실행 직후 스스로 받는 업데이트', () => {
    it('첫 실행에서 스플래시를 붙잡고 다운로드가 끝나면 바로 다시 시작한다', async () => {
      mockUpdates.latestContext = NATIVE_CHECKING;
      startOtaUpdates();
      await flush();
      expect(getOtaSnapshot()).toMatchObject({ phase: 'checking', holdingSplash: true });

      emitNative(nativeDownloading('bundle-new'));
      expect(getOtaSnapshot()).toMatchObject({ phase: 'downloading', holdingSplash: true });

      // 확인을 기다리는 시간(3초)이 지나도 받는 중이면 계속 붙잡는다.
      jest.advanceTimersByTime(LAUNCH_HOLD_WINDOW_MS + 1000);
      expect(getOtaSnapshot().holdingSplash).toBe(true);

      emitNative(nativeDownloaded('bundle-new'));
      await flush();

      expect(mockUpdates.reloadAsync).toHaveBeenCalledTimes(1);
      expect(mockUpdates.checkForUpdateAsync).not.toHaveBeenCalled();
      expect(JSON.parse(store.get(PENDING_KEY)!)).toMatchObject({
        fromUpdateId: 'bundle-old',
        toUpdateId: 'bundle-new',
        trigger: 'launch',
        downloadMs: LAUNCH_HOLD_WINDOW_MS + 1000,
      });
      expect(sent).toEqual([
        expect.objectContaining({
          type: 'available',
          properties: expect.objectContaining({
            source: 'native_startup',
            holding_splash: true,
            launch_revealed: false,
            launch_deferred: false,
            elapsed_ms: expect.any(Number),
          }),
        }),
      ]);
      expect(nativeListeners.size).toBe(0);
    });

    it('JS가 시작되기 전에 다운로드가 끝나 있어도 바로 적용한다', async () => {
      mockUpdates.latestContext = { ...nativeDownloaded('bundle-new'), isStartupProcedureRunning: false };
      startOtaUpdates();
      await flush();
      expect(mockUpdates.reloadAsync).toHaveBeenCalledTimes(1);
    });

    it('새 업데이트가 없으면 스플래시를 바로 놓는다', async () => {
      mockUpdates.latestContext = NATIVE_CHECKING;
      startOtaUpdates();
      await flush();
      emitNative(NATIVE_IDLE);

      expect(getOtaSnapshot()).toMatchObject({ phase: 'idle', holdingSplash: false });
      expect(sent).toEqual([]);
      expect(mockUpdates.checkForUpdateAsync).not.toHaveBeenCalled();
    });

    it('확인이 늦어지면 3초 뒤 스플래시를 놓고, 나중에 받아진 것은 복귀 때 적용한다', async () => {
      mockUpdates.latestContext = NATIVE_CHECKING;
      startOtaUpdates();
      await flush();
      jest.advanceTimersByTime(LAUNCH_HOLD_WINDOW_MS);
      expect(getOtaSnapshot().holdingSplash).toBe(false);
      markLaunchRevealed();

      emitNative(nativeDownloading('bundle-new'));
      expect(getOtaSnapshot().holdingSplash).toBe(false);
      emitNative(nativeDownloaded('bundle-new'));
      await flush();
      expect(mockUpdates.reloadAsync).not.toHaveBeenCalled();

      goBackgroundAndReturn();
      await flush();
      expect(mockUpdates.reloadAsync).toHaveBeenCalledTimes(1);
    });

    it('다운로드에 실패하면 기록하고 스플래시를 놓는다', async () => {
      mockUpdates.latestContext = nativeDownloading('bundle-new');
      startOtaUpdates();
      await flush();
      emitNative({
        ...nativeDownloading('bundle-new'),
        isStartupProcedureRunning: false,
        downloadError: { message: 'network down' },
      });

      expect(sent.map((event) => event.type)).toEqual(['available', 'download_failed']);
      expect(sent[1].properties).toMatchObject({ update_id: 'bundle-new', error_message: 'network down' });
      expect(getOtaSnapshot()).toMatchObject({ phase: 'idle', holdingSplash: false });
    });

    it('알림·공유로 켠 실행에서는 바로 다시 시작하지 않고 복귀 때 적용한다', async () => {
      mockUpdates.latestContext = NATIVE_CHECKING;
      startOtaUpdates();
      await flush();
      deferLaunchApply();
      expect(getOtaSnapshot().holdingSplash).toBe(false);

      emitNative(nativeDownloading('bundle-new'));
      emitNative(nativeDownloaded('bundle-new'));
      await flush();
      expect(getOtaSnapshot().holdingSplash).toBe(false);
      expect(mockUpdates.reloadAsync).not.toHaveBeenCalled();

      goBackgroundAndReturn();
      await flush();
      expect(mockUpdates.reloadAsync).toHaveBeenCalledTimes(1);
    });

    it('직전에 적용하지 못한 업데이트는 실행 직후 다시 걸지 않는다(재시작 반복 방지)', async () => {
      store.set(
        PENDING_KEY,
        JSON.stringify({
          fromUpdateId: 'bundle-old',
          toUpdateId: 'bundle-new',
          rollBackToEmbedded: false,
          trigger: 'launch',
          downloadMs: 100,
          queued: [],
        }),
      );
      mockUpdates.latestContext = nativeDownloaded('bundle-new');
      startOtaUpdates();
      await flush();

      expect(sent[0].type).toBe('apply_failed');
      expect(getOtaSnapshot().holdingSplash).toBe(false);
      expect(mockUpdates.reloadAsync).not.toHaveBeenCalled();
    });

    it('내장 번들로 되돌리는 지시는 네이티브 절차가 끝난 뒤 직접 확인해 적용한다', async () => {
      mockUpdates.latestContext = NATIVE_CHECKING;
      startOtaUpdates();
      await flush();
      const rollback = { ...NATIVE_CHECKING, isUpdateAvailable: true, rollback: { commitTime: 'now' } };
      emitNative(rollback);
      await flush();
      expect(mockUpdates.checkForUpdateAsync).not.toHaveBeenCalled();

      mockUpdates.checkForUpdateAsync.mockResolvedValue({ isAvailable: false, isRollBackToEmbedded: true });
      mockUpdates.fetchUpdateAsync.mockResolvedValue({ isNew: false, isRollBackToEmbedded: true });
      emitNative({ ...rollback, isStartupProcedureRunning: false });
      await flush();
      expect(mockUpdates.reloadAsync).toHaveBeenCalledTimes(1);
      expect(JSON.parse(store.get(PENDING_KEY)!)).toMatchObject({ rollBackToEmbedded: true });
    });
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

  it('startOtaUpdates 직후 동기적으로 스플래시를 붙잡고, 업데이트 확인이 끝날 때까지 유지한 뒤 첫 실행에 적용한다', async () => {
    const check = deferred<ReturnType<typeof available>>();
    const download = deferred<ReturnType<typeof fetched>>();
    mockUpdates.checkForUpdateAsync.mockReturnValue(check.promise);
    mockUpdates.fetchUpdateAsync.mockReturnValue(download.promise);

    startOtaUpdates();
    // await reconcileLaunch() 이전 동기 시점에도 holdingSplash가 true여야 웹뷰 bridgeReady가 먼저 걷지 못한다.
    expect(getOtaSnapshot().holdingSplash).toBe(true);

    await flush();
    expect(getOtaSnapshot()).toMatchObject({ phase: 'checking', holdingSplash: true });

    check.resolve(available('bundle-new'));
    await flush();
    expect(getOtaSnapshot()).toMatchObject({ phase: 'downloading', holdingSplash: true });

    download.resolve(fetched('bundle-new'));
    await flush();
    expect(mockUpdates.reloadAsync).toHaveBeenCalledTimes(1);
  });

  it('실행 직후 확인에서 업데이트가 없거나 실패하면 붙잡았던 스플래시를 바로 푼다', async () => {
    mockUpdates.checkForUpdateAsync.mockResolvedValue({ isAvailable: false, isRollBackToEmbedded: false });
    startOtaUpdates();
    expect(getOtaSnapshot().holdingSplash).toBe(true);
    await flush();
    expect(getOtaSnapshot()).toMatchObject({ phase: 'idle', holdingSplash: false });

    __resetOtaForTests();
    mockUpdates.checkForUpdateAsync.mockRejectedValue(new Error('offline'));
    startOtaUpdates();
    expect(getOtaSnapshot().holdingSplash).toBe(true);
    await flush();
    expect(getOtaSnapshot()).toMatchObject({ phase: 'idle', holdingSplash: false });
  });
});
