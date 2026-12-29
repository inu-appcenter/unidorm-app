import React, { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { AppState, StyleSheet, View } from 'react-native';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import type { ShouldStartLoadRequest } from 'react-native-webview/lib/WebViewTypes';
import {
  ERP_SSO_URL,
  isAllowedScraperUrl,
  isPortalLoginAlertMessage,
  isPortalLoginUrl,
  isPortalReadyUrl,
  PORTAL_LOGIN_URL,
  SCRAPE_TIMEOUT_MS,
  type ErpActionOptions,
} from '@inu-appcenter/inu-action-core';
import { setOtaReloadBlocker } from '../native/otaUpdate';
import { PortalCredentials, PortalSecureStore } from './secureStore';
import {
  createBusyError,
  createCooldownError,
  createCredentialsRejectedError,
  getCooldownRemainingMs,
  isPortalGuardError,
  recordScrapeFailure,
  recordScrapeSuccess,
} from './portalRequestGuard';
import {
  buildHermesSafeErpQueryScript,
  buildHermesSafeLoginScript,
  HERMES_SAFE_PORTAL_READY_SCRIPT,
  HERMES_SAFE_SESSION_CAPTURE_SCRIPT,
} from './hermesSafeScraperScripts';
import {
  BEFORE_LOAD_ALERT_CAPTURE_SCRIPT,
  buildScraperTimeoutMessage,
  isExtraPortalLoginAlert,
  isPortalCredentialRejectionAlert,
  isReadyHttpsErpDocument,
  type ScraperStep,
  type ScraperSubstep,
} from './scraperStateHelper';

const COMBINED_BEFORE_LOAD_SCRIPT = `${BEFORE_LOAD_ALERT_CAPTURE_SCRIPT}\n${HERMES_SAFE_SESSION_CAPTURE_SCRIPT}`;

export type { ErpActionOptions };

const MIN_SCRAPER_VIEW_SIZE = 1;
export const PORTAL_READY_FALLBACK_DELAY_MS = 2500;

/**
 * The idle (nothing-to-scrape) source.
 *
 * NOT `{ uri: 'about:blank' }`: react-native-webview's iOS `visitSource` picks
 * `loadRequest` vs `loadFileURL` by whether the URL has a *host*, and
 * `about:blank` has none — so it calls `loadFileURL:` with a non-file URL and
 * WebKit raises `NSInvalidArgumentException: about:blank is not a file URL`,
 * which is an uncaught ObjC exception and takes the whole app down. An empty
 * `html` source hits the static-HTML branch instead (which itself uses
 * `about:blank` as the base URL), and leaves the WebView just as blank.
 */
const IDLE_SOURCE = { html: '' } as const;

type ScrapeResolver = {
  resolve: (data: string) => void;
  reject: (err: Error) => void;
};

let activeScrapePromise: Promise<string> | null = null;
let activeResolvers: ScrapeResolver[] = [];
let activeCreds: PortalCredentials | null = null;
let activeOptions: ErpActionOptions | null = null;
let activeTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
let activeScrapeStartedAt = 0;
let backgroundedDuringActiveScrape = false;
let triggerComponentScrape: ((options: ErpActionOptions) => void) | null = null;
let abortComponentScrape: (() => void) | null = null;
let getComponentDiagnostics: (() => { step: ScraperStep; substep: ScraperSubstep; lastUrl: string; lastAlert: string }) | null = null;
let resolveScraperMount: (() => void) | null = null;

const BACKGROUND_ABORT_MESSAGE =
  '앱이 백그라운드로 전환되어 포털 조회가 중단되었습니다. 화면을 유지한 채 다시 시도해 주세요.';

function clearActiveScrapeTracking() {
  if (activeTimeoutTimer) {
    clearTimeout(activeTimeoutTimer);
    activeTimeoutTimer = null;
  }
  activeScrapeStartedAt = 0;
  backgroundedDuringActiveScrape = false;
}

function expireActiveScrape() {
  if (!activeScrapePromise || activeResolvers.length === 0) return;

  const wasBackgrounded = backgroundedDuringActiveScrape;
  const diagnostics = getComponentDiagnostics?.() ?? {
    step: 'IDLE' as ScraperStep,
    substep: 'INIT' as ScraperSubstep,
    lastUrl: '',
    lastAlert: '',
  };
  const err = new Error(
    wasBackgrounded ? BACKGROUND_ABORT_MESSAGE : buildScraperTimeoutMessage(diagnostics),
  );
  // 백그라운드 전환으로 중단된 경우는 학교 서버 장애가 아니므로 60초 쿨다운을 걸지 않는다.
  if (!wasBackgrounded) {
    recordScrapeFailure('timeout');
  }

  const resolvers = [...activeResolvers];
  activeResolvers = [];
  activeScrapePromise = null;
  activeCreds = null;
  activeOptions = null;
  clearActiveScrapeTracking();
  abortComponentScrape?.();
  resolvers.forEach((r) => r.reject(err));
}

function scheduleActiveTimeout(remainingMs: number) {
  if (activeTimeoutTimer) clearTimeout(activeTimeoutTimer);
  activeTimeoutTimer = setTimeout(() => {
    expireActiveScrape();
  }, Math.max(0, remainingMs));
}

function waitForScraperMount(timeoutMs = 15000): Promise<void> {
  if (triggerComponentScrape) return Promise.resolve();

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      if (resolveScraperMount === onMounted) resolveScraperMount = null;
      reject(new Error('포털 시스템 조회 준비 시간이 초과되었습니다.'));
    }, timeoutMs);

    const onMounted = () => {
      clearTimeout(timeout);
      resolve();
    };
    resolveScraperMount = onMounted;
  });
}

/**
 * ERP 조회 결과(JSON 문자열)의 timings에 포털 로그인·SSO에 걸린 시간을 더한다.
 * JSON이 아니면 그대로 돌려준다.
 */
export function attachLoginTiming(data: unknown, loginSsoMs: number | undefined): string {
  const raw = typeof data === 'string' ? data : String(data ?? '');
  if (loginSsoMs === undefined) return raw;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return raw;
    const timings = parsed.timings && typeof parsed.timings === 'object' ? parsed.timings : {};
    parsed.timings = { ...timings, loginSsoMs };
    return JSON.stringify(parsed);
  } catch {
    return raw;
  }
}

export const AcademicScraperManager = {
  executeScrape(creds: PortalCredentials): Promise<string> {
    return this.executeErpAction({ creds, actionId: 'PORTAL_GET_ACADEMIC_RECORD' });
  },

  executeErpAction(options: ErpActionOptions): Promise<string> {
    const { creds, actionId } = options;
    if (!creds) {
      return Promise.reject(new Error('포털 로그인이 필요합니다.'));
    }

    // 동일한 학번 및 액션에 대해 이미 진행 중인 Promise가 있으면 재사용
    if (activeScrapePromise && activeCreds?.studentId === creds.studentId && activeOptions?.actionId === actionId) {
      console.log('[AcademicScraper] Reusing in-flight scrape promise for student:', creds.studentId, 'action:', actionId);
      return activeScrapePromise;
    }

    // 다른 조회가 진행 중이면 취소하지 않고 새 요청을 거절한다. 취소하면 이미 한 로그인이 버려진다.
    if (activeScrapePromise) {
      return Promise.reject(createBusyError());
    }

    // 직전 조회가 실패했으면 대기 시간이 지날 때까지 학교 서버에 접속하지 않는다.
    const cooldownRemainingMs = getCooldownRemainingMs();
    if (cooldownRemainingMs > 0) {
      return Promise.reject(createCooldownError(cooldownRemainingMs));
    }

    activeCreds = creds;
    activeOptions = options;
    activeScrapeStartedAt = Date.now();
    backgroundedDuringActiveScrape = false;
    activeScrapePromise = new Promise<string>((resolve, reject) => {
      activeResolvers.push({ resolve, reject });

      waitForScraperMount()
        .then(() => {
          if (activeCreds?.studentId !== creds.studentId) return;
          triggerComponentScrape?.(options);
          activeScrapeStartedAt = Date.now();
          scheduleActiveTimeout(SCRAPE_TIMEOUT_MS);
        })
        .catch((error: Error) => {
          if (activeCreds?.studentId === creds.studentId) {
            const resolvers = [...activeResolvers];
            activeResolvers = [];
            activeScrapePromise = null;
            activeCreds = null;
            activeOptions = null;
            clearActiveScrapeTracking();
            resolvers.forEach((r) => r.reject(error));
          }
        });
    });

    return activeScrapePromise;
  },
};

export const AcademicScraperWebView: React.FC = () => {
  // react-native-webview@14.0.1 기본 제네릭(P = undefined)의 교차 타입 버그를 우회한다.
  const webViewRef = useRef<WebView<object>>(null);
  // `IDLE_SOURCE` = idle; see comment above.
  const [targetSource, setTargetSource] = useState<{ uri: string } | typeof IDLE_SOURCE>(IDLE_SOURCE);
  // 조회를 시작할 때마다 올려서 WebView를 새로 마운트한다.
  // react-native-webview는 source가 같으면 다시 로드하지 않는다(iOS는 source 내용 비교,
  // Android는 현재 URL 비교). 이전 시도를 취소하고 곧바로 새로 시작하면 IDLE_SOURCE 전환과
  // 로그인 URL 지정이 한 번에 렌더되어, 로그인 페이지에 멈춰 있던 WebView가 재로드되지 않고
  // 35초 타임아웃(substep=WAIT_LOGIN_PAGE)까지 기다리게 된다. 새 인스턴스는 항상 처음부터
  // 로드하고, 이전 시도의 늦은 로드·메시지 이벤트도 받지 않는다. 쿠키는 공유 저장소를 쓰므로 유지된다.
  const [webViewKey, setWebViewKey] = useState(0);
  const credsRef = useRef<PortalCredentials | null>(null);
  const optionsRef = useRef<ErpActionOptions | null>(null);
  const stepRef = useRef<ScraperStep>('IDLE');
  const substepRef = useRef<ScraperSubstep>('INIT');
  const loginScriptInjectedRef = useRef(false);
  const loginInjectedAtRef = useRef(0);
  const portalReadyInjectedRef = useRef(false);
  const queryInjectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loginBounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const portalReadyFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastUrlRef = useRef('');
  const lastAlertRef = useRef('');
  const scrapeStartedAtRef = useRef(0);
  const erpReachedAtRef = useRef(0);

  const resetScraperState = useCallback(() => {
    if (queryInjectTimerRef.current) {
      clearTimeout(queryInjectTimerRef.current);
      queryInjectTimerRef.current = null;
    }
    if (loginBounceTimerRef.current) {
      clearTimeout(loginBounceTimerRef.current);
      loginBounceTimerRef.current = null;
    }
    if (portalReadyFallbackTimerRef.current) {
      clearTimeout(portalReadyFallbackTimerRef.current);
      portalReadyFallbackTimerRef.current = null;
    }
    stepRef.current = 'IDLE';
    substepRef.current = 'INIT';
    credsRef.current = null;
    optionsRef.current = null;
    loginScriptInjectedRef.current = false;
    loginInjectedAtRef.current = 0;
    portalReadyInjectedRef.current = false;
    lastUrlRef.current = '';
    lastAlertRef.current = '';
    scrapeStartedAtRef.current = 0;
    erpReachedAtRef.current = 0;
    setTargetSource(IDLE_SOURCE);
  }, []);

  const finishScrapeSuccess = useCallback((result: string) => {
    clearActiveScrapeTracking();
    const resolvers = [...activeResolvers];
    activeResolvers = [];
    activeScrapePromise = null;
    activeCreds = null;
    activeOptions = null;
    recordScrapeSuccess();
    resolvers.forEach((r) => r.resolve(result));

    resetScraperState();
  }, [resetScraperState]);

  const finishScrapeError = useCallback((err: Error) => {
    clearActiveScrapeTracking();
    const resolvers = [...activeResolvers];
    activeResolvers = [];
    activeScrapePromise = null;
    activeCreds = null;
    activeOptions = null;
    // 계정 거부는 대기 시간이 아니라 계정 삭제로 막는다.
    if (!isPortalGuardError(err)) recordScrapeFailure('error');
    resolvers.forEach((r) => r.reject(err));

    resetScraperState();
  }, [resetScraperState]);

  // 포털이 저장된 계정을 거부하면 같은 비밀번호로 다시 로그인하지 않도록 계정을 지운다.
  // 다음 조회는 계정이 없어서 학교 서버에 접속하지 않고, 유니돔에 다시 로그인해야 새로 저장된다.
  const finishWithRejectedCredentials = useCallback((reason: string) => {
    console.warn('[AcademicScraper] Portal rejected stored credentials:', reason);
    stepRef.current = 'IDLE';
    PortalSecureStore.clearCredentials()
      .catch((e) => console.warn('[AcademicScraper] Failed to clear rejected credentials:', e))
      .finally(() => finishScrapeError(createCredentialsRejectedError()));
  }, [finishScrapeError]);

  useLayoutEffect(() => {
    triggerComponentScrape = (options: ErpActionOptions) => {
      if (queryInjectTimerRef.current) {
        clearTimeout(queryInjectTimerRef.current);
        queryInjectTimerRef.current = null;
      }
      if (loginBounceTimerRef.current) {
        clearTimeout(loginBounceTimerRef.current);
        loginBounceTimerRef.current = null;
      }
      if (portalReadyFallbackTimerRef.current) {
        clearTimeout(portalReadyFallbackTimerRef.current);
        portalReadyFallbackTimerRef.current = null;
      }
      credsRef.current = options.creds;
      optionsRef.current = options;
      stepRef.current = 'LOGIN';
      substepRef.current = 'WAIT_LOGIN_PAGE';
      loginScriptInjectedRef.current = false;
      loginInjectedAtRef.current = 0;
      portalReadyInjectedRef.current = false;
      lastUrlRef.current = PORTAL_LOGIN_URL;
      lastAlertRef.current = '';
      scrapeStartedAtRef.current = Date.now();
      erpReachedAtRef.current = 0;
      console.log('[AcademicScraper] Starting scraper for student:', options.creds?.studentId, 'action:', options.actionId || 'DEFAULT');
      setWebViewKey((key) => key + 1);
      setTargetSource({ uri: PORTAL_LOGIN_URL });
    };
    abortComponentScrape = () => {
      resetScraperState();
    };
    getComponentDiagnostics = () => ({
      step: stepRef.current,
      substep: substepRef.current,
      lastUrl: lastUrlRef.current,
      lastAlert: lastAlertRef.current,
    });
    resolveScraperMount?.();
    resolveScraperMount = null;
    // OTA 적용(앱 다시 시작)은 진행 중인 포털 조회가 끝날 때까지 미룬다.
    setOtaReloadBlocker(() => activeScrapePromise !== null);

    // OS 홈 화면 이동 등 백그라운드 전환 시 JS 타이머가 밀리는 문제를 벽시계 기준으로 보정한다.
    const appStateSubscription = AppState.addEventListener('change', (nextState) => {
      if (!activeScrapePromise) return;
      if (nextState === 'background') {
        backgroundedDuringActiveScrape = true;
        return;
      }
      if (nextState === 'active' && activeScrapeStartedAt > 0) {
        const elapsed = Date.now() - activeScrapeStartedAt;
        if (elapsed >= SCRAPE_TIMEOUT_MS) {
          expireActiveScrape();
        } else {
          scheduleActiveTimeout(SCRAPE_TIMEOUT_MS - elapsed);
        }
      }
    });

    return () => {
      appStateSubscription.remove();
      setOtaReloadBlocker(null);
      triggerComponentScrape = null;
      abortComponentScrape = null;
      getComponentDiagnostics = null;
      if (queryInjectTimerRef.current) {
        clearTimeout(queryInjectTimerRef.current);
        queryInjectTimerRef.current = null;
      }
      if (loginBounceTimerRef.current) {
        clearTimeout(loginBounceTimerRef.current);
        loginBounceTimerRef.current = null;
      }
      if (portalReadyFallbackTimerRef.current) {
        clearTimeout(portalReadyFallbackTimerRef.current);
        portalReadyFallbackTimerRef.current = null;
      }
      clearActiveScrapeTracking();
      if (activeResolvers.length > 0) {
        const resolvers = [...activeResolvers];
        activeResolvers = [];
        activeScrapePromise = null;
        activeCreds = null;
        activeOptions = null;
        resolvers.forEach((r) => r.reject(new Error('스크레이퍼 언마운트됨')));
      }
    };
  }, [resetScraperState]);

  const advanceToErpRedirect = useCallback((studentIdOverride?: string) => {
    if (portalReadyFallbackTimerRef.current) {
      clearTimeout(portalReadyFallbackTimerRef.current);
      portalReadyFallbackTimerRef.current = null;
    }
    if (stepRef.current !== 'LOGIN' || !credsRef.current) return;
    if (typeof studentIdOverride === 'string' && studentIdOverride) {
      credsRef.current = { ...credsRef.current, studentId: studentIdOverride };
    }
    stepRef.current = 'ERP_REDIRECT';
    substepRef.current = 'PORTAL_READY_SENT';
    // 인천대 레거시 ERP SSO 경유지(:8881)는 학교 서버가 HTTPS를 지원하지 않아 평문 HTTP를 사용합니다.
    // plugins/withErpSsoCleartext.js에 의도적으로 허용된 제약이므로 보안 위협으로 재분류하거나 임의로 차단하지 마세요.
    lastUrlRef.current = ERP_SSO_URL;
    setTargetSource({ uri: ERP_SSO_URL });
  }, []);

  const schedulePortalReadyFallback = useCallback((url: string) => {
    if (stepRef.current !== 'LOGIN' || !credsRef.current || !isPortalReadyUrl(url)) return;
    if (portalReadyFallbackTimerRef.current) return;
    portalReadyFallbackTimerRef.current = setTimeout(() => {
      portalReadyFallbackTimerRef.current = null;
      if (stepRef.current !== 'LOGIN' || !credsRef.current) return;
      console.log('[AcademicScraper] PORTAL_READY fallback triggered after delay; advancing to ERP SSO');
      advanceToErpRedirect();
    }, PORTAL_READY_FALLBACK_DELAY_MS);
  }, [advanceToErpRedirect]);

  const handleMessage = useCallback((event: WebViewMessageEvent) => {
    const raw = event.nativeEvent.data;
    try {
      const msg = JSON.parse(raw);
      console.log('[AcademicScraper] Received message type:', msg?.type);

      if (msg.type === 'PORTAL_READY') {
        advanceToErpRedirect(msg.studentId);
      } else if (msg.type === 'ALERT') {
        const text = String(msg.message || '');
        lastAlertRef.current = text;
        console.warn('[AcademicScraper] Web alert detected:', text);
        if (stepRef.current === 'LOGIN' && isPortalCredentialRejectionAlert(text)) {
          finishWithRejectedCredentials(text);
        } else if (
          isPortalLoginAlertMessage(text) ||
          (stepRef.current === 'LOGIN' && isExtraPortalLoginAlert(text))
        ) {
          finishScrapeError(new Error(text || '포털 로그인에 실패했습니다.'));
        }
      } else if (msg.type === 'ACADEMIC_RESULT') {
        console.log('[AcademicScraper] Academic data successfully extracted, length:', msg.data?.length);
        const loginSsoMs =
          scrapeStartedAtRef.current && erpReachedAtRef.current
            ? erpReachedAtRef.current - scrapeStartedAtRef.current
            : undefined;
        finishScrapeSuccess(attachLoginTiming(msg.data, loginSsoMs));
      } else if (msg.type === 'ERROR') {
        console.warn('[AcademicScraper] Scraper execution error:', msg.message);
        finishScrapeError(new Error(msg.message || 'ERP 조회 중 오류 발생'));
      }
    } catch {
      // Ignored non-json message
    }
  }, [advanceToErpRedirect, finishScrapeError, finishScrapeSuccess, finishWithRejectedCredentials]);

  const onShouldStartLoadWithRequest = useCallback((request: ShouldStartLoadRequest) => {
    const target = request?.url || '';
    if (isAllowedScraperUrl(target)) {
      return true;
    }

    console.warn('[AcademicScraper] Blocked navigation to unauthorized host:', target);
    return false;
  }, []);

  const tryAdvanceStepForUrl = useCallback((url: string) => {
    if (!url || stepRef.current === 'IDLE') return;

    // 1단계 -> 2단계: 포털 로그인 후 메인 또는 enpass 리다이렉트 완료 감지
    if (stepRef.current === 'LOGIN' && isPortalReadyUrl(url)) {
      schedulePortalReadyFallback(url);
      if (portalReadyInjectedRef.current) return;
      portalReadyInjectedRef.current = true;
      console.log('[AcademicScraper] Portal login succeeded. Navigating to ERP SSO...');
      webViewRef.current?.injectJavaScript(HERMES_SAFE_PORTAL_READY_SCRIPT);
      return;
    }

    // 2단계 -> 3단계: 최종 HTTPS ERP 문서 도달 감지 (HTTP :8881 SSO 중간 페이지 제외)
    if (stepRef.current === 'ERP_REDIRECT' && isReadyHttpsErpDocument(url)) {
      console.log('[AcademicScraper] ERP session reached. Injecting ERP query script...');
      stepRef.current = 'ERP_QUERY';
      substepRef.current = 'ERP_PAGE_REACHED';
      erpReachedAtRef.current = Date.now();
      const studentId = credsRef.current?.studentId || '';
      const queryScript = buildHermesSafeErpQueryScript({
        actionId: optionsRef.current?.actionId || 'PORTAL_GET_ACADEMIC_RECORD',
        studentId,
        target: optionsRef.current?.target || {},
      });

      if (queryInjectTimerRef.current) {
        clearTimeout(queryInjectTimerRef.current);
      }
      queryInjectTimerRef.current = setTimeout(() => {
        queryInjectTimerRef.current = null;
        if (stepRef.current !== 'ERP_QUERY') return;
        substepRef.current = 'QUERY_INJECTED';
        webViewRef.current?.injectJavaScript(queryScript);
      }, 1500);
    }
  }, [schedulePortalReadyFallback]);

  const tryInjectLoginScript = useCallback((url: string) => {
    if (stepRef.current !== 'LOGIN' || !credsRef.current) return false;
    if (!url || url.startsWith('about:') || !isPortalLoginUrl(url)) return false;

    if (!loginScriptInjectedRef.current) {
      loginScriptInjectedRef.current = true;
      loginInjectedAtRef.current = Date.now();
      substepRef.current = 'LOGIN_INJECTED';
      const { studentId, password } = credsRef.current;
      console.log('[AcademicScraper] Injecting login script at:', url);
      webViewRef.current?.injectJavaScript(buildHermesSafeLoginScript(studentId, password));
      return true;
    }

    // 로그인 스크립트 주입 후 1초 이상 지나 login.face가 다시 로드 완료되면 로그인 실패로 되돌아온 상태
    if (Date.now() - loginInjectedAtRef.current >= 1000) {
      substepRef.current = 'LOGIN_BOUNCED';
      if (!loginBounceTimerRef.current) {
        loginBounceTimerRef.current = setTimeout(() => {
          loginBounceTimerRef.current = null;
          if (stepRef.current !== 'LOGIN') return;
          // 알림 없이 로그인 페이지로 되돌아오면 포털이 학번·비밀번호를 받아들이지 않은 것이다.
          if (!lastAlertRef.current || isPortalCredentialRejectionAlert(lastAlertRef.current)) {
            finishWithRejectedCredentials(lastAlertRef.current || 'LOGIN_BOUNCED');
            return;
          }
          finishScrapeError(new Error(lastAlertRef.current));
        }, 1200);
      }
    }
    return true;
  }, [finishScrapeError, finishWithRejectedCredentials]);

  const handleLoadEnd = useCallback((syntheticEvent?: any) => {
    if (stepRef.current === 'IDLE' || !credsRef.current) return;

    const currentUrl = syntheticEvent?.nativeEvent?.url || '';
    if (!currentUrl || currentUrl.startsWith('about:')) return;
    lastUrlRef.current = currentUrl;

    if (tryInjectLoginScript(currentUrl)) {
      return;
    }

    tryAdvanceStepForUrl(currentUrl);
  }, [tryAdvanceStepForUrl, tryInjectLoginScript]);

  const handleNavigationStateChange = useCallback((navState: { url: string; loading: boolean }) => {
    const { url, loading } = navState;
    if (stepRef.current === 'IDLE') return;
    if (url && !url.startsWith('about:')) {
      lastUrlRef.current = url;
    }

    console.log('[AcademicScraper] Nav state change:', url, 'loading:', loading);

    if (stepRef.current === 'LOGIN' && isPortalReadyUrl(url)) {
      schedulePortalReadyFallback(url);
    }

    if (!loading) {
      if (tryInjectLoginScript(url)) {
        return;
      }
      tryAdvanceStepForUrl(url);
    }
  }, [schedulePortalReadyFallback, tryAdvanceStepForUrl, tryInjectLoginScript]);

  const handleWebViewError = useCallback((syntheticEvent: any) => {
    if (stepRef.current === 'IDLE') return;
    const desc = syntheticEvent?.nativeEvent?.description || '포털 페이지 로드 중 네트워크 오류가 발생했습니다.';
    console.warn('[AcademicScraper] WebView load error:', desc);
    finishScrapeError(new Error(String(desc)));
  }, [finishScrapeError]);

  const handleWebViewHttpError = useCallback((syntheticEvent: any) => {
    if (stepRef.current === 'IDLE') return;
    const statusCode = Number(syntheticEvent?.nativeEvent?.statusCode || 0);
    const errUrl = String(syntheticEvent?.nativeEvent?.url || '');
    if (
      statusCode >= 400 &&
      (isPortalLoginUrl(errUrl) || isReadyHttpsErpDocument(errUrl) || errUrl.includes('erp.inu.ac.kr'))
    ) {
      console.warn('[AcademicScraper] WebView HTTP error:', statusCode, errUrl);
      finishScrapeError(new Error(`포털 시스템 HTTP 오류 (${statusCode})`));
    }
  }, [finishScrapeError]);

  return (
    <View style={styles.hiddenContainer} pointerEvents="none">
      <WebView<object>
        key={webViewKey}
        ref={webViewRef}
        injectedJavaScriptBeforeContentLoaded={COMBINED_BEFORE_LOAD_SCRIPT}
        source={targetSource}
        style={styles.hiddenWebView}
        javaScriptEnabled={true}
        domStorageEnabled={true}
        sharedCookiesEnabled={true}
        thirdPartyCookiesEnabled={true}
        cacheEnabled={true}
        onMessage={handleMessage}
        onShouldStartLoadWithRequest={onShouldStartLoadWithRequest}
        onLoadEnd={handleLoadEnd}
        onNavigationStateChange={handleNavigationStateChange}
        onError={handleWebViewError}
        onHttpError={handleWebViewHttpError}
        userAgent="Mozilla/5.0 (Linux; Android 10; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36"
      />
    </View>
  );
};

const styles = StyleSheet.create({
  hiddenContainer: {
    width: MIN_SCRAPER_VIEW_SIZE,
    height: MIN_SCRAPER_VIEW_SIZE,
    position: 'absolute',
    top: -1000,
    left: -1000,
    opacity: 0,
  },
  hiddenWebView: {
    width: 1,
    height: 1,
  },
});
