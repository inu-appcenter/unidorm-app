import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { PORTAL_LOGIN_URL, SCRAPE_TIMEOUT_MS } from '@inu-appcenter/inu-action-core';

type MockWebViewProps = { source: { uri?: string; html?: string } };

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

// eslint-disable-next-line import/first
import { AcademicScraperManager, AcademicScraperWebView } from '../AcademicScraperWebView';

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

describe('AcademicScraperWebView', () => {
  let renderer: ReactTestRenderer;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    act(() => renderer?.unmount());
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('조회를 시작할 때마다 WebView를 새로 마운트해 같은 로그인 URL이라도 다시 로드한다', async () => {
    await act(async () => {
      renderer = create(React.createElement(AcademicScraperWebView));
    });
    expect(webViewState.mounts).toBe(1);
    expect(webViewState.latestProps?.source).toEqual({ html: '' });

    // 1) 첫 조회: 새 WebView가 로그인 페이지를 로드한다.
    const { pending: first } = await startScrape('PORTAL_GET_FULL_ACADEMIC_RECORD');
    expect(webViewState.mounts).toBe(2);
    expect(webViewState.latestProps?.source).toEqual({ uri: PORTAL_LOGIN_URL });

    // 2) 진행 중인 조회를 다른 요청이 취소하고 곧바로 시작해도 WebView가 새로 마운트된다.
    //    (IDLE 전환과 로그인 URL 지정이 한 번에 렌더되어 source가 그대로인 경우)
    const { pending: second } = await startScrape('PORTAL_GET_STUDENT_TIMETABLE');
    await expect(first).rejects.toThrow('새로운 ERP 조회 요청으로 이전 작업이 취소되었습니다.');
    expect(webViewState.mounts).toBe(3);
    expect(webViewState.latestProps?.source).toEqual({ uri: PORTAL_LOGIN_URL });

    // 3) 35초 타임아웃 후 재시도해도 새 WebView로 처음부터 로드한다.
    await act(async () => {
      jest.advanceTimersByTime(SCRAPE_TIMEOUT_MS);
    });
    await expect(second).rejects.toThrow('포털 ERP 정보 조회 시간 초과 (35초)');
    expect(webViewState.latestProps?.source).toEqual({ html: '' });

    await startScrape('PORTAL_GET_STUDENT_TIMETABLE');
    expect(webViewState.mounts).toBe(4);
    expect(webViewState.latestProps?.source).toEqual({ uri: PORTAL_LOGIN_URL });
  });
});
