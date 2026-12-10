import React, { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import type { ShouldStartLoadRequest } from 'react-native-webview/lib/WebViewTypes';
import {
  buildWebViewErpQueryScript,
  buildWebViewLoginScript,
  buildWebViewPortalReadyScript,
  ERP_SSO_URL,
  isAllowedScraperUrl,
  isPortalLoginAlertMessage,
  isPortalLoginUrl,
  isPortalReadyUrl,
  PORTAL_LOGIN_URL,
  SCRAPE_TIMEOUT_MS,
  SESSION_CAPTURE_SCRIPT,
  type ErpActionOptions,
} from '@inu-appcenter/inu-action-core';
import { PortalCredentials } from './secureStore';
import {
  buildScraperTimeoutMessage,
  isExtraPortalLoginAlert,
  isReadyHttpsErpDocument,
  type ScraperStep,
} from './scraperStateHelper';

export type { ErpActionOptions };

const MIN_SCRAPER_VIEW_SIZE = 1;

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
let triggerComponentScrape: ((options: ErpActionOptions) => void) | null = null;
let abortComponentScrape: (() => void) | null = null;
let getComponentDiagnostics: (() => { step: ScraperStep; lastUrl: string; lastAlert: string }) | null = null;
let resolveScraperMount: (() => void) | null = null;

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

    // 다른 요청인 경우 이전 작업 정리
    if (activeResolvers.length > 0) {
      activeResolvers.forEach((r) => r.reject(new Error('새로운 ERP 조회 요청으로 이전 작업이 취소되었습니다.')));
      activeResolvers = [];
      if (activeTimeoutTimer) {
        clearTimeout(activeTimeoutTimer);
        activeTimeoutTimer = null;
      }
      abortComponentScrape?.();
    }

    activeCreds = creds;
    activeOptions = options;
    activeScrapePromise = new Promise<string>((resolve, reject) => {
      activeResolvers.push({ resolve, reject });

      waitForScraperMount()
        .then(() => {
          if (activeCreds?.studentId !== creds.studentId) return;
          triggerComponentScrape?.(options);

          if (activeTimeoutTimer) clearTimeout(activeTimeoutTimer);
          activeTimeoutTimer = setTimeout(() => {
            if (activeCreds?.studentId === creds.studentId && activeResolvers.length > 0) {
              const diagnostics = getComponentDiagnostics?.() ?? {
                step: 'IDLE' as ScraperStep,
                lastUrl: '',
                lastAlert: '',
              };
              const err = new Error(buildScraperTimeoutMessage(diagnostics));
              activeResolvers.forEach((r) => r.reject(err));
              activeResolvers = [];
              activeScrapePromise = null;
              activeCreds = null;
              activeOptions = null;
              abortComponentScrape?.();
            }
          }, SCRAPE_TIMEOUT_MS);
        })
        .catch((error: Error) => {
          if (activeCreds?.studentId === creds.studentId) {
            activeResolvers.forEach((r) => r.reject(error));
            activeResolvers = [];
            activeScrapePromise = null;
            activeCreds = null;
            activeOptions = null;
          }
        });
    });

    return activeScrapePromise;
  },
};

export const AcademicScraperWebView: React.FC = () => {
  const webViewRef = useRef<WebView>(null);
  // `IDLE_SOURCE` = idle; see comment above.
  const [targetSource, setTargetSource] = useState<{ uri: string } | typeof IDLE_SOURCE>(IDLE_SOURCE);
  const credsRef = useRef<PortalCredentials | null>(null);
  const optionsRef = useRef<ErpActionOptions | null>(null);
  const stepRef = useRef<ScraperStep>('IDLE');
  const loginScriptInjectedRef = useRef(false);
  const portalReadyInjectedRef = useRef(false);
  const queryInjectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastUrlRef = useRef('');
  const lastAlertRef = useRef('');

  const resetScraperState = useCallback(() => {
    if (queryInjectTimerRef.current) {
      clearTimeout(queryInjectTimerRef.current);
      queryInjectTimerRef.current = null;
    }
    stepRef.current = 'IDLE';
    credsRef.current = null;
    optionsRef.current = null;
    loginScriptInjectedRef.current = false;
    portalReadyInjectedRef.current = false;
    lastUrlRef.current = '';
    lastAlertRef.current = '';
    setTargetSource(IDLE_SOURCE);
  }, []);

  const finishScrapeSuccess = useCallback((result: string) => {
    if (activeTimeoutTimer) {
      clearTimeout(activeTimeoutTimer);
      activeTimeoutTimer = null;
    }
    const resolvers = [...activeResolvers];
    activeResolvers = [];
    activeScrapePromise = null;
    activeCreds = null;
    activeOptions = null;
    resolvers.forEach((r) => r.resolve(result));

    resetScraperState();
  }, [resetScraperState]);

  const finishScrapeError = useCallback((err: Error) => {
    if (activeTimeoutTimer) {
      clearTimeout(activeTimeoutTimer);
      activeTimeoutTimer = null;
    }
    const resolvers = [...activeResolvers];
    activeResolvers = [];
    activeScrapePromise = null;
    activeCreds = null;
    activeOptions = null;
    resolvers.forEach((r) => r.reject(err));

    resetScraperState();
  }, [resetScraperState]);

  useLayoutEffect(() => {
    triggerComponentScrape = (options: ErpActionOptions) => {
      if (queryInjectTimerRef.current) {
        clearTimeout(queryInjectTimerRef.current);
        queryInjectTimerRef.current = null;
      }
      credsRef.current = options.creds;
      optionsRef.current = options;
      stepRef.current = 'LOGIN';
      loginScriptInjectedRef.current = false;
      portalReadyInjectedRef.current = false;
      lastUrlRef.current = PORTAL_LOGIN_URL;
      lastAlertRef.current = '';
      console.log('[AcademicScraper] Starting scraper for student:', options.creds?.studentId, 'action:', options.actionId || 'DEFAULT');
      setTargetSource({ uri: PORTAL_LOGIN_URL });
    };
    abortComponentScrape = () => {
      resetScraperState();
    };
    getComponentDiagnostics = () => ({
      step: stepRef.current,
      lastUrl: lastUrlRef.current,
      lastAlert: lastAlertRef.current,
    });
    resolveScraperMount?.();
    resolveScraperMount = null;

    return () => {
      triggerComponentScrape = null;
      abortComponentScrape = null;
      getComponentDiagnostics = null;
      if (queryInjectTimerRef.current) {
        clearTimeout(queryInjectTimerRef.current);
        queryInjectTimerRef.current = null;
      }
      if (activeTimeoutTimer) {
        clearTimeout(activeTimeoutTimer);
        activeTimeoutTimer = null;
      }
      if (activeResolvers.length > 0) {
        activeResolvers.forEach((r) => r.reject(new Error('스크레이퍼 언마운트됨')));
        activeResolvers = [];
        activeScrapePromise = null;
        activeCreds = null;
        activeOptions = null;
      }
    };
  }, [resetScraperState]);

  const handleMessage = useCallback((event: WebViewMessageEvent) => {
    const raw = event.nativeEvent.data;
    try {
      const msg = JSON.parse(raw);
      console.log('[AcademicScraper] Received message type:', msg?.type);

      if (msg.type === 'PORTAL_READY') {
        if (stepRef.current !== 'LOGIN' || !credsRef.current) return;
        if (typeof msg.studentId === 'string' && msg.studentId) {
          credsRef.current = { ...credsRef.current, studentId: msg.studentId };
        }
        stepRef.current = 'ERP_REDIRECT';
        lastUrlRef.current = ERP_SSO_URL;
        setTargetSource({ uri: ERP_SSO_URL });
      } else if (msg.type === 'ALERT') {
        const text = String(msg.message || '');
        lastAlertRef.current = text;
        console.warn('[AcademicScraper] Web alert detected:', text);
        if (
          isPortalLoginAlertMessage(text) ||
          (stepRef.current === 'LOGIN' && isExtraPortalLoginAlert(text))
        ) {
          finishScrapeError(new Error(text || '포털 로그인에 실패했습니다.'));
        }
      } else if (msg.type === 'ACADEMIC_RESULT') {
        console.log('[AcademicScraper] Academic data successfully extracted, length:', msg.data?.length);
        finishScrapeSuccess(msg.data);
      } else if (msg.type === 'ERROR') {
        console.warn('[AcademicScraper] Scraper execution error:', msg.message);
        finishScrapeError(new Error(msg.message || 'ERP 조회 중 오류 발생'));
      }
    } catch {
      // Ignored non-json message
    }
  }, [finishScrapeError, finishScrapeSuccess]);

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
      if (portalReadyInjectedRef.current) return;
      portalReadyInjectedRef.current = true;
      console.log('[AcademicScraper] Portal login succeeded. Navigating to ERP SSO...');
      webViewRef.current?.injectJavaScript(buildWebViewPortalReadyScript());
      return;
    }

    // 2단계 -> 3단계: 최종 HTTPS ERP 문서 도달 감지 (HTTP :8881 SSO 중간 페이지 제외)
    if (stepRef.current === 'ERP_REDIRECT' && isReadyHttpsErpDocument(url)) {
      console.log('[AcademicScraper] ERP session reached. Injecting ERP query script...');
      stepRef.current = 'ERP_QUERY';
      const studentId = credsRef.current?.studentId || '';
      const queryScript = buildWebViewErpQueryScript({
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
        webViewRef.current?.injectJavaScript(queryScript);
      }, 1500);
    }
  }, []);

  const handleLoadEnd = useCallback((syntheticEvent?: any) => {
    if (stepRef.current === 'IDLE' || !credsRef.current) return;

    const currentUrl =
      syntheticEvent?.nativeEvent?.url ||
      ('uri' in targetSource ? targetSource.uri : '');
    if (currentUrl) {
      lastUrlRef.current = currentUrl;
    }

    if (stepRef.current === 'LOGIN' && isPortalLoginUrl(currentUrl)) {
      if (loginScriptInjectedRef.current) return;
      loginScriptInjectedRef.current = true;
      const { studentId, password } = credsRef.current;
      console.log('[AcademicScraper] Injecting login script at:', currentUrl);

      webViewRef.current?.injectJavaScript(buildWebViewLoginScript(studentId, password));
      return;
    }

    tryAdvanceStepForUrl(currentUrl);
  }, [targetSource, tryAdvanceStepForUrl]);

  const handleNavigationStateChange = useCallback((navState: { url: string; loading: boolean }) => {
    const { url, loading } = navState;
    if (stepRef.current === 'IDLE') return;
    if (url) {
      lastUrlRef.current = url;
    }

    console.log('[AcademicScraper] Nav state change:', url, 'loading:', loading);

    if (!loading) {
      tryAdvanceStepForUrl(url);
    }
  }, [tryAdvanceStepForUrl]);

  return (
    <View style={styles.hiddenContainer} pointerEvents="none">
      <WebView
        ref={webViewRef}
        injectedJavaScriptBeforeContentLoaded={SESSION_CAPTURE_SCRIPT}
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
