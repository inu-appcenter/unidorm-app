import React from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { ERP_SSO_URL, PORTAL_LOGIN_URL, SCRAPE_TIMEOUT_MS } from '@inu-appcenter/inu-action-core';

type MockWebViewProps = {
  source: { uri?: string; html?: string };
  onMessage?: (event: { nativeEvent: { data: string } }) => void;
  onNavigationStateChange?: (navState: { url: string; loading: boolean }) => void;
  onLoadEnd?: (event?: { nativeEvent?: { url?: string } }) => void;
};

const webViewState: { mounts: number; latestProps: MockWebViewProps | null } = {
  mounts: 0,
  latestProps: null,
};

jest.mock('react-native-webview', () => {
  const ReactActual = jest.requireActual<typeof import('react')>('react');
  const WebView = ReactActual.forwardRef((props: MockWebViewProps, ref) => {
    webViewState.latestProps = props;
    ReactActual.useEffect(() => {
      webViewState.mounts += 1;
    }, []);
    ReactActual.useImperativeHandle(ref, () => ({ injectJavaScript: jest.fn() }));
    return null;
  });
  return { WebView };
});

const mockClearCredentials = jest.fn(async () => {});
jest.mock('../secureStore', () => ({
  PortalSecureStore: {
    clearCredentials: () => mockClearCredentials(),
  },
}));

jest.mock('../../native/otaUpdate', () => ({
  setOtaReloadBlocker: jest.fn(),
}));

// eslint-disable-next-line import/first
import {
  AcademicScraperManager,
  AcademicScraperWebView,
  attachLoginTiming,
  PORTAL_READY_FALLBACK_DELAY_MS,
} from '../AcademicScraperWebView';
// eslint-disable-next-line import/first
import {
  __resetPortalRequestGuardForTests,
  COOLDOWN_STEPS_MS,
  TIMEOUT_MIN_COOLDOWN_MS,
} from '../portalRequestGuard';

const creds = { studentId: '202412345', password: 'pw' };

// async 함수에서 Promise를 그대로 반환하면 조회가 끝날 때까지 기다리므로 객체로 감싼다.
async function startScrape(actionId: string): Promise<{ pending: Promise<string> }> {
  let pending!: Promise<string>;
  await act(async () => {
    pending = AcademicScraperManager.executeErpAction({ creds, actionId });
    pending.catch(() => {});
    await Promise.resolve();
  });
  return { pending };
}

async function sendPageMessage(message: Record<string, unknown>) {
  await act(async () => {
    webViewState.latestProps?.onMessage?.({ nativeEvent: { data: JSON.stringify(message) } });
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function advance(ms: number) {
  await act(async () => {
    jest.advanceTimersByTime(ms);
  });
}

describe('AcademicScraperWebView', () => {
  let renderer: ReactTestRenderer;
  let appStateListener: ((state: AppStateStatus) => void) | null = null;

  beforeEach(async () => {
    jest.useFakeTimers();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    appStateListener = null;
    jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, listener) => {
      appStateListener = listener as (state: AppStateStatus) => void;
      return { remove: jest.fn() } as any;
    });
    __resetPortalRequestGuardForTests();
    mockClearCredentials.mockClear();
    webViewState.mounts = 0;
    await act(async () => {
      renderer = create(React.createElement(AcademicScraperWebView));
    });
  });

  afterEach(() => {
    act(() => renderer?.unmount());
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('조회를 시작할 때마다 WebView를 새로 마운트해 같은 로그인 URL이라도 다시 로드한다', async () => {
    expect(webViewState.mounts).toBe(1);
    expect(webViewState.latestProps?.source).toEqual({ html: '' });

    const { pending: first } = await startScrape('PORTAL_GET_FULL_ACADEMIC_RECORD');
    expect(webViewState.mounts).toBe(2);
    expect(webViewState.latestProps?.source).toEqual({ uri: PORTAL_LOGIN_URL });

    // 35초 타임아웃 후에는 대기 시간이 지난 뒤 다시 조회해야 새 WebView로 처음부터 로드한다.
    await advance(SCRAPE_TIMEOUT_MS);
    await expect(first).rejects.toThrow('포털 ERP 정보 조회 시간 초과 (35초)');
    expect(webViewState.latestProps?.source).toEqual({ html: '' });

    await advance(TIMEOUT_MIN_COOLDOWN_MS);
    await startScrape('PORTAL_GET_STUDENT_TIMETABLE');
    expect(webViewState.mounts).toBe(3);
    expect(webViewState.latestProps?.source).toEqual({ uri: PORTAL_LOGIN_URL });
  });

  it('조회 중에 다른 조회가 오면 진행 중인 조회는 그대로 두고 새 요청만 PORTAL_BUSY로 거절한다', async () => {
    const { pending: first } = await startScrape('PORTAL_GET_FULL_ACADEMIC_RECORD');
    const { pending: second } = await startScrape('PORTAL_GET_STUDENT_TIMETABLE');

    await expect(second).rejects.toMatchObject({ code: 'PORTAL_BUSY' });
    expect(webViewState.mounts).toBe(2);

    // 같은 액션은 진행 중인 조회를 함께 기다린다.
    const { pending: same } = await startScrape('PORTAL_GET_FULL_ACADEMIC_RECORD');
    await sendPageMessage({ type: 'ACADEMIC_RESULT', data: '{"ssv":"ok"}' });
    await expect(first).resolves.toBe('{"ssv":"ok"}');
    await expect(same).resolves.toBe('{"ssv":"ok"}');
  });

  it('실패하면 대기 시간 동안 WebView를 띄우지 않고 PORTAL_COOLDOWN으로 거절하며, 대기 시간은 30·60·120초로 늘어난다', async () => {
    for (const waitMs of COOLDOWN_STEPS_MS) {
      const { pending } = await startScrape('PORTAL_GET_ACADEMIC_RECORD');
      await sendPageMessage({ type: 'ERROR', message: 'ERP 조회 중 오류 발생' });
      await expect(pending).rejects.toThrow('ERP 조회 중 오류 발생');

      const mountsBefore = webViewState.mounts;
      const { pending: blocked } = await startScrape('PORTAL_GET_ACADEMIC_RECORD');
      await expect(blocked).rejects.toMatchObject({
        code: 'PORTAL_COOLDOWN',
        retryAfterSec: waitMs / 1000,
      });
      expect(webViewState.mounts).toBe(mountsBefore);

      await advance(waitMs - 1000);
      const { pending: stillBlocked } = await startScrape('PORTAL_GET_ACADEMIC_RECORD');
      await expect(stillBlocked).rejects.toMatchObject({ code: 'PORTAL_COOLDOWN', retryAfterSec: 1 });
      await advance(1000);
    }

    // 최대 120초에서 더 늘지 않고, 성공하면 처음으로 돌아간다.
    const { pending: fourth } = await startScrape('PORTAL_GET_ACADEMIC_RECORD');
    await sendPageMessage({ type: 'ERROR', message: 'ERP 조회 중 오류 발생' });
    await expect(fourth).rejects.toThrow();
    const { pending: capped } = await startScrape('PORTAL_GET_ACADEMIC_RECORD');
    await expect(capped).rejects.toMatchObject({ retryAfterSec: 120 });
    await advance(120_000);

    const { pending: ok } = await startScrape('PORTAL_GET_ACADEMIC_RECORD');
    await sendPageMessage({ type: 'ACADEMIC_RESULT', data: 'x' });
    await expect(ok).resolves.toBe('x');
    const { pending: next } = await startScrape('PORTAL_GET_ACADEMIC_RECORD');
    await sendPageMessage({ type: 'ERROR', message: '오류' });
    await expect(next).rejects.toThrow();
    const { pending: reset } = await startScrape('PORTAL_GET_ACADEMIC_RECORD');
    await expect(reset).rejects.toMatchObject({ retryAfterSec: 30 });
  });

  it('로그인 단계에서 비밀번호 오류 알림이 오면 저장된 계정을 지우고 PORTAL_CREDENTIALS_REJECTED로 끝낸다', async () => {
    const { pending } = await startScrape('PORTAL_GET_FULL_ACADEMIC_RECORD');
    await sendPageMessage({ type: 'ALERT', message: '아이디 또는 비밀번호가 일치하지 않습니다.' });

    await expect(pending).rejects.toMatchObject({ code: 'PORTAL_CREDENTIALS_REJECTED' });
    expect(mockClearCredentials).toHaveBeenCalledTimes(1);

    // 계정 거부는 대기 시간을 만들지 않는다(다음 조회는 계정이 없어 학교 서버에 가지 않는다).
    const { pending: next } = await startScrape('PORTAL_GET_FULL_ACADEMIC_RECORD');
    expect(webViewState.latestProps?.source).toEqual({ uri: PORTAL_LOGIN_URL });
    next.catch(() => {});
  });

  it('비밀번호 변경 안내처럼 계정 거부가 아닌 로그인 알림으로는 계정을 지우지 않는다', async () => {
    const { pending } = await startScrape('PORTAL_GET_FULL_ACADEMIC_RECORD');
    await sendPageMessage({ type: 'ALERT', message: '비밀번호 변경 기간이 지났습니다. 변경해 주세요.' });
    await expect(pending).rejects.toThrow('비밀번호 변경 기간');
    expect(mockClearCredentials).not.toHaveBeenCalled();
  });

  it('로그인 시간을 결과의 timings에 더한다', () => {
    expect(attachLoginTiming('{"ssv":"a","timings":{"erpTotalMs":10}}', 1234)).toBe(
      '{"ssv":"a","timings":{"erpTotalMs":10,"loginSsoMs":1234}}'
    );
    expect(attachLoginTiming('not json', 1234)).toBe('not json');
    expect(attachLoginTiming('{"ssv":"a"}', undefined)).toBe('{"ssv":"a"}');
  });

  it('포털 메인(icu_stu/main_new)에서 loading: true 상태로 머물러도 2.5초 후 ERP SSO로 전환한다', async () => {
    const { pending } = await startScrape('PORTAL_GET_FULL_ACADEMIC_RECORD');
    const portalMainUrl = 'https://portal.inu.ac.kr:444/enview/portal/icu_stu/main_new';

    await act(async () => {
      webViewState.latestProps?.onNavigationStateChange?.({ url: portalMainUrl, loading: true });
    });
    expect(webViewState.latestProps?.source).toEqual({ uri: PORTAL_LOGIN_URL });

    await advance(PORTAL_READY_FALLBACK_DELAY_MS - 1);
    expect(webViewState.latestProps?.source).toEqual({ uri: PORTAL_LOGIN_URL });

    await advance(1);
    expect(webViewState.latestProps?.source).toEqual({ uri: ERP_SSO_URL });

    await sendPageMessage({ type: 'ACADEMIC_RESULT', data: '{"ssv":"ok"}' });
    await expect(pending).resolves.toBe('{"ssv":"ok"}');
  });

  it('폴백 시간 전에 PORTAL_READY 메시지가 오면 즉시 전환하고 이후 폴백 타이머는 중복 전환하지 않는다', async () => {
    const { pending } = await startScrape('PORTAL_GET_FULL_ACADEMIC_RECORD');
    const portalMainUrl = 'https://portal.inu.ac.kr:444/enview/portal/icu_stu/main_new';

    await act(async () => {
      webViewState.latestProps?.onNavigationStateChange?.({ url: portalMainUrl, loading: true });
    });

    await sendPageMessage({ type: 'PORTAL_READY', studentId: '202412345' });
    const erpSourceRef = webViewState.latestProps?.source;
    expect(erpSourceRef).toEqual({ uri: ERP_SSO_URL });

    await advance(PORTAL_READY_FALLBACK_DELAY_MS);
    expect(webViewState.latestProps?.source).toBe(erpSourceRef);

    await sendPageMessage({ type: 'ACADEMIC_RESULT', data: '{"ssv":"ok"}' });
    await expect(pending).resolves.toBe('{"ssv":"ok"}');
  });

  it('onLoadEnd 후 PORTAL_READY 메시지가 유실돼도 2.5초 후 ERP SSO로 전환한다', async () => {
    const { pending } = await startScrape('PORTAL_GET_FULL_ACADEMIC_RECORD');
    const portalMainUrl = 'https://portal.inu.ac.kr:444/enview/portal/icu_stu/main_new';

    await act(async () => {
      webViewState.latestProps?.onLoadEnd?.({ nativeEvent: { url: portalMainUrl } });
    });
    expect(webViewState.latestProps?.source).toEqual({ uri: PORTAL_LOGIN_URL });

    await advance(PORTAL_READY_FALLBACK_DELAY_MS);
    expect(webViewState.latestProps?.source).toEqual({ uri: ERP_SSO_URL });

    await sendPageMessage({ type: 'ACADEMIC_RESULT', data: '{"ssv":"ok"}' });
    await expect(pending).resolves.toBe('{"ssv":"ok"}');
  });

  it('폴백 대기 중 ERROR로 실패하면 타이머가 정리되어 이후에도 source가 IDLE({ html: "" })로 유지된다', async () => {
    const { pending } = await startScrape('PORTAL_GET_FULL_ACADEMIC_RECORD');
    const portalMainUrl = 'https://portal.inu.ac.kr:444/enview/portal/icu_stu/main_new';

    await act(async () => {
      webViewState.latestProps?.onNavigationStateChange?.({ url: portalMainUrl, loading: true });
    });

    await sendPageMessage({ type: 'ERROR', message: '포털 오류' });
    await expect(pending).rejects.toThrow('포털 오류');
    expect(webViewState.latestProps?.source).toEqual({ html: '' });

    await advance(PORTAL_READY_FALLBACK_DELAY_MS);
    expect(webViewState.latestProps?.source).toEqual({ html: '' });
  });

  it('background 전환 후 35초가 지난 뒤 active로 복귀하면 백그라운드 중단 안내로 종료되고 쿨다운이 걸리지 않는다', async () => {
    const baseTime = Date.now();
    jest.setSystemTime(baseTime);
    const { pending } = await startScrape('PORTAL_GET_FULL_ACADEMIC_RECORD');

    await act(async () => {
      appStateListener?.('background');
    });

    // 타이머가 밀려 35초 setTimeout이 울리지 않은 채 벽시계만 40초 경과한 상황
    jest.setSystemTime(baseTime + SCRAPE_TIMEOUT_MS + 5_000);

    await act(async () => {
      appStateListener?.('active');
    });

    await expect(pending).rejects.toThrow('앱이 백그라운드로 전환되어 포털 조회가 중단되었습니다.');

    // 쿨다운이 면제되었으므로 바로 재시도할 수 있어야 한다.
    const retry = await startScrape('PORTAL_GET_FULL_ACADEMIC_RECORD');
    await sendPageMessage({ type: 'ACADEMIC_RESULT', data: '{"ssv":"ok"}' });
    await expect(retry.pending).resolves.toBe('{"ssv":"ok"}');
  });

  it('background 전환 후 20초가 지난 뒤 active로 복귀하면 남은 15초 뒤 타임아웃된다', async () => {
    const baseTime = Date.now();
    jest.setSystemTime(baseTime);
    const { pending } = await startScrape('PORTAL_GET_FULL_ACADEMIC_RECORD');

    await act(async () => {
      appStateListener?.('background');
    });

    jest.setSystemTime(baseTime + 20_000);

    await act(async () => {
      appStateListener?.('active');
    });

    let settled = false;
    pending.catch(() => {
      settled = true;
    });

    await advance(SCRAPE_TIMEOUT_MS - 20_000 - 1);
    expect(settled).toBe(false);

    await advance(1);
    await expect(pending).rejects.toThrow('앱이 백그라운드로 전환되어 포털 조회가 중단되었습니다.');
  });

  it('background 전환 중에도 성공 응답이 오면 정상 resolve된다', async () => {
    const { pending } = await startScrape('PORTAL_GET_FULL_ACADEMIC_RECORD');

    await act(async () => {
      appStateListener?.('background');
    });

    await sendPageMessage({ type: 'ACADEMIC_RESULT', data: '{"ssv":"ok"}' });
    await expect(pending).resolves.toBe('{"ssv":"ok"}');
  });
});
