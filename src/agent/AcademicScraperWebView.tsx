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
  isHttpsErpDocument,
  isPortalLoginAlertMessage,
  isPortalLoginUrl,
  isPortalReadyUrl,
  PORTAL_LOGIN_URL,
  SCRAPE_TIMEOUT_MS,
  SESSION_CAPTURE_SCRIPT,
  type ErpActionOptions,
} from '@inu-appcenter/inu-action-core';
import { PortalCredentials } from './secureStore';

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
              const err = new Error('포털 ERP 정보 조회 시간 초과 (35초)');
              activeResolvers.forEach((r) => r.reject(err));
              activeResolvers = [];
              activeScrapePromise = null;
              activeCreds = null;
              activeOptions = null;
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
  // `null` = idle; see `IDLE_SOURCE`.
  const [targetUrl, setTargetUrl] = useState<string | null>(null);
  const credsRef = useRef<PortalCredentials | null>(null);
  const optionsRef = useRef<ErpActionOptions | null>(null);
  const stepRef = useRef<'IDLE' | 'LOGIN' | 'ERP_REDIRECT' | 'ERP_QUERY'>('IDLE');
  const loginScriptInjectedRef = useRef(false);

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

    stepRef.current = 'IDLE';
    credsRef.current = null;
    optionsRef.current = null;
    setTargetUrl(null);
  }, []);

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

    stepRef.current = 'IDLE';
    credsRef.current = null;
    optionsRef.current = null;
    setTargetUrl(null);
  }, []);

  useLayoutEffect(() => {
    triggerComponentScrape = (options: ErpActionOptions) => {
      credsRef.current = options.creds;
      optionsRef.current = options;
      stepRef.current = 'LOGIN';
      loginScriptInjectedRef.current = false;
      console.log('[AcademicScraper] Starting scraper for student:', options.creds?.studentId, 'action:', options.actionId || 'DEFAULT');
      setTargetUrl(PORTAL_LOGIN_URL);
    };
    resolveScraperMount?.();
    resolveScraperMount = null;

    return () => {
      triggerComponentScrape = null;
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
  }, []);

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
        setTargetUrl(ERP_SSO_URL);
      } else if (msg.type === 'ALERT') {
        const text = String(msg.message || '');
        console.warn('[AcademicScraper] Web alert detected:', text);
        if (isPortalLoginAlertMessage(text)) {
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

  const handleLoadEnd = useCallback((syntheticEvent?: any) => {
    if (stepRef.current === 'IDLE' || !credsRef.current) return;

    if (stepRef.current === 'LOGIN') {
      const currentUrl = syntheticEvent?.nativeEvent?.url || targetUrl || '';
      if (!isPortalLoginUrl(currentUrl)) {
        return;
      }

      if (loginScriptInjectedRef.current) return;
      loginScriptInjectedRef.current = true;
      const { studentId, password } = credsRef.current;
      console.log('[AcademicScraper] Injecting login script at:', currentUrl);

      webViewRef.current?.injectJavaScript(buildWebViewLoginScript(studentId, password));
    }
  }, [targetUrl]);

  const handleNavigationStateChange = useCallback((navState: { url: string; loading: boolean }) => {
    const { url, loading } = navState;
    if (stepRef.current === 'IDLE') return;

    console.log('[AcademicScraper] Nav state change:', url, 'loading:', loading);

    // 1단계 -> 2단계: 포털 로그인 후 메인 또는 enpass 리다이렉트 완료 감지
    if (stepRef.current === 'LOGIN' && isPortalReadyUrl(url) && !loading) {
      console.log('[AcademicScraper] Portal login succeeded. Navigating to ERP SSO...');
      webViewRef.current?.injectJavaScript(buildWebViewPortalReadyScript());
    }

    // 2단계 -> 3단계: ERP 메인 도달 감지
    if (stepRef.current === 'ERP_REDIRECT' && isHttpsErpDocument(url) && !loading) {
      console.log('[AcademicScraper] ERP session reached. Injecting ERP query script...');
      stepRef.current = 'ERP_QUERY';
      const studentId = credsRef.current?.studentId || '';
      const queryScript = buildWebViewErpQueryScript({
        actionId: optionsRef.current?.actionId || 'PORTAL_GET_ACADEMIC_RECORD',
        studentId,
        target: optionsRef.current?.target || {},
      });

      setTimeout(() => {
        webViewRef.current?.injectJavaScript(queryScript);
      }, 1500);
    }
  }, []);

  return (
    <View style={styles.hiddenContainer} pointerEvents="none">
      <WebView
        ref={webViewRef}
        injectedJavaScriptBeforeContentLoaded={SESSION_CAPTURE_SCRIPT}
        source={targetUrl ? { uri: targetUrl } : IDLE_SOURCE}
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
