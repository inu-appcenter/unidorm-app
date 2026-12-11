import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import {
  ERP_MAX_CONCURRENCY,
  ERP_STOPPED_MESSAGE,
  buildHermesSafeErpQueryScript,
  buildHermesSafeLoginScript,
  HERMES_SAFE_PORTAL_READY_SCRIPT,
  HERMES_SAFE_SESSION_CAPTURE_SCRIPT,
} from '../hermesSafeScraperScripts';

describe('hermesSafeScraperScripts', () => {
  it('모든 스크립트에 Hermes [bytecode]나 [native code]가 포함되지 않고 JS 문법 오류가 없다', () => {
    const scripts = [
      HERMES_SAFE_SESSION_CAPTURE_SCRIPT,
      buildHermesSafeLoginScript('202001518', 'p@ss"word\'!\\123'),
      HERMES_SAFE_PORTAL_READY_SCRIPT,
      buildHermesSafeErpQueryScript({
        actionId: 'PORTAL_GET_FULL_ACADEMIC_RECORD',
        studentId: '202001518',
        target: {
          batchRequests: [
            {
              key: 'mainInfo',
              url: '/aff/dmty/Dmsm0120Ctr/findDmty209List.do',
              menuId: 'M001035',
              pgmId: 'P000886',
              body: 'Dataset:DS_COND',
            },
          ],
        },
      }),
    ];

    for (const script of scripts) {
      expect(script).not.toContain('[bytecode]');
      expect(script).not.toContain('[native code]');
      expect(script.trim().endsWith('true;')).toBe(true);
      expect(() => new Function(script)).not.toThrow();
    }
  });

  it('특수문자가 포함된 학번/비밀번호도 JSON.stringify로 안전하게 직렬화된다', () => {
    const script = buildHermesSafeLoginScript('202001518', 'pw\n"quote"\\slash');
    expect(script).toContain('"202001518"');
    expect(script).toContain('"pw\\n\\"quote\\"\\\\slash"');
    expect(() => new Function(script)).not.toThrow();
  });

  it('ERP 조회 스크립트에 batchRequests와 actionId가 정상 포함된다', () => {
    const script = buildHermesSafeErpQueryScript({
      actionId: 'PORTAL_GET_FULL_ACADEMIC_RECORD',
      studentId: '202001518',
      target: {
        batchRequests: [{ key: 'mainInfo', url: '/aff/dmty/Dmsm0120Ctr/findDmty209List.do' }],
      },
    });
    expect(script).toContain('PORTAL_GET_FULL_ACADEMIC_RECORD');
    expect(script).toContain('/aff/dmty/Dmsm0120Ctr/findDmty209List.do');
    expect(() => new Function(script)).not.toThrow();
  });
});

type FakeResponse = { status: number; body: string; delayMs?: number; hang?: boolean };

/**
 * 주입 스크립트를 가짜 WebView 페이지(window, document, fetch)에서 실행하고
 * 페이지가 보낸 메시지와 요청 기록을 돌려준다.
 */
async function runErpScriptInFakePage(
  script: string,
  respond: (url: string) => FakeResponse
): Promise<{ message: any; requested: string[]; maxInFlight: number }> {
  const requested: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let resolveMessage!: (msg: any) => void;
  const messagePromise = new Promise<any>((resolve) => {
    resolveMessage = resolve;
  });

  const fakeFetch = (url: string, opts: { signal?: AbortSignal } = {}) => {
    requested.push(url);
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    const res = respond(url);
    return new Promise((resolve, reject) => {
      const finish = () => {
        inFlight -= 1;
      };
      if (res.hang) {
        opts.signal?.addEventListener('abort', () => {
          finish();
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
        return;
      }
      setTimeout(() => {
        finish();
        resolve({ status: res.status, ok: res.status < 400, text: async () => res.body });
      }, res.delayMs ?? 0);
    });
  };

  const fakeWindow = {
    __erpMetadata: {},
    ReactNativeWebView: { postMessage: (raw: string) => resolveMessage(JSON.parse(raw)) },
  };
  const fakeStorage = { getItem: () => null };
  const run = new Function(
    'window',
    'document',
    'fetch',
    'sessionStorage',
    'localStorage',
    script
  );
  run(fakeWindow, { cookie: '' }, fakeFetch, fakeStorage, fakeStorage);

  let message: any;
  messagePromise.then((m) => {
    message = m;
  });
  for (let i = 0; i < 200 && message === undefined; i += 1) {
    await jest.advanceTimersByTimeAsync(100);
  }
  return { message, requested, maxInFlight };
}

const SSV_OK = 'SSV:utf-8\u001eErrorCode:int=0\u001e';

function buildBatchScript(keys: string[]) {
  return buildHermesSafeErpQueryScript({
    actionId: 'PORTAL_GET_FULL_ACADEMIC_RECORD',
    studentId: '202001518',
    target: {
      batchRequests: keys.map((key) => ({ key, url: `/erp/${key}.do`, body: 'Dataset:DS_COND' })),
    },
  });
}

describe('ERP 순차 실행기', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('배치 요청을 한꺼번에 보내지 않고 앞 응답이 온 뒤 다음 요청을 웹이 보낸 순서대로 보낸다', async () => {
    const keys = ['mainInfo', 'academicInfo', 'tab01Addr', 'tab02Reward'];
    const { message, requested, maxInFlight } = await runErpScriptInFakePage(
      buildBatchScript(keys),
      () => ({ status: 200, body: SSV_OK, delayMs: 300 })
    );

    expect(ERP_MAX_CONCURRENCY).toBe(1);
    expect(maxInFlight).toBe(1);
    expect(requested.filter((url) => url.startsWith('/erp/')).map((url) => url.split('?')[0])).toEqual(
      keys.map((key) => `/erp/${key}.do`)
    );
    expect(message.type).toBe('ACADEMIC_RESULT');
    const data = JSON.parse(message.data);
    expect(data.mainInfo).toBe(SSV_OK);
    expect(data.tab02Reward).toBe(SSV_OK);
    expect(data.timings.requests.map((r: any) => r.key)).toEqual(keys);
    expect(data.timings.stoppedEarly).toBeUndefined();
  });

  it.each([
    ['5xx', { status: 503, body: 'Service Unavailable' }],
    ['세션이 끊겨 로그인 화면이 돌아온 경우', { status: 200, body: '<!DOCTYPE html><html>login</html>' }],
    ['응답이 10초를 넘는 경우', { status: 0, body: '', hang: true }],
  ])('%s에는 남은 요청을 보내지 않고, 받은 결과만 돌려준다', async (_label, failure) => {
    const { message, requested } = await runErpScriptInFakePage(
      buildBatchScript(['mainInfo', 'academicInfo', 'tab01Addr', 'tab02Reward']),
      (url) => (url.startsWith('/erp/academicInfo') ? (failure as FakeResponse) : { status: 200, body: SSV_OK })
    );

    expect(requested.some((url) => url.startsWith('/erp/tab01Addr'))).toBe(false);
    expect(requested.some((url) => url.startsWith('/erp/tab02Reward'))).toBe(false);
    expect(message.type).toBe('ACADEMIC_RESULT');
    const data = JSON.parse(message.data);
    expect(data.mainInfo).toBe(SSV_OK);
    expect(data.academicInfo).toBe('');
    expect(data.timings.stoppedEarly).toMatch(/^academicInfo:/);
    expect(data.timings.skipped).toEqual(['academicInfo', 'tab01Addr', 'tab02Reward']);
  });

  it('첫 요청(사생 기본 정보)부터 멈추면 실패로 끝낸다', async () => {
    const { message, requested } = await runErpScriptInFakePage(
      buildBatchScript(['mainInfo', 'academicInfo']),
      () => ({ status: 500, body: 'error' })
    );
    expect(requested.filter((url) => url.startsWith('/erp/'))).toHaveLength(1);
    expect(message).toEqual({ type: 'ERROR', message: ERP_STOPPED_MESSAGE });
  });

  it('데이터가 없는 정상 응답이나 4xx 응답에서는 멈추지 않는다', async () => {
    const { message, requested } = await runErpScriptInFakePage(
      buildBatchScript(['mainInfo', 'tab03InOut', 'tab04Apply']),
      (url) =>
        url.startsWith('/erp/tab03InOut')
          ? { status: 404, body: 'not found' }
          : { status: 200, body: 'SSV:utf-8\u001eErrorCode:int=0\u001eDataset:DS_LIST\u001e' }
    );
    expect(requested.some((url) => url.startsWith('/erp/tab04Apply'))).toBe(true);
    expect(JSON.parse(message.data).timings.stoppedEarly).toBeUndefined();
  });

  it('시간표·성적 조회도 동시에 하나씩만 보낸다', async () => {
    const { message, maxInFlight, requested } = await runErpScriptInFakePage(
      buildHermesSafeErpQueryScript({ actionId: 'PORTAL_GET_GRADE_REPORT', studentId: '202001518', target: {} }),
      () => ({ status: 200, body: SSV_OK, delayMs: 50 })
    );
    expect(maxInFlight).toBe(1);
    expect(requested.filter((url) => url.startsWith('/uni/sreg/TsimCtr/'))).toHaveLength(7);
    expect(JSON.parse(message.data).courseGradesSsv).toBe(SSV_OK);
  });
});
