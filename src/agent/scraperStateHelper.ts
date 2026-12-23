import { isHttpsErpDocument } from '@inu-appcenter/inu-action-core';

export type ScraperStep = 'IDLE' | 'LOGIN' | 'ERP_REDIRECT' | 'ERP_QUERY';

export type ScraperSubstep =
  | 'INIT'
  | 'WAIT_LOGIN_PAGE'
  | 'LOGIN_INJECTED'
  | 'LOGIN_BOUNCED'
  | 'PORTAL_READY_SENT'
  | 'ERP_PAGE_REACHED'
  | 'QUERY_INJECTED';

/**
 * login.face 재로드 시 window.onload(initEnview)가 호출하는 alert()를
 * onLoadEnd 이전 시점부터 가로채 ReactNativeWebView로 전달합니다.
 */
export const BEFORE_LOAD_ALERT_CAPTURE_SCRIPT = `(function(){
  if (window.__unidormAlertHooked) return;
  window.__unidormAlertHooked = true;
  var origAlert = window.alert;
  window.alert = function(msg) {
    var text = String(msg == null ? '' : msg);
    window.__unidormPortalLastAlert = text;
    try {
      if (window.ReactNativeWebView && typeof window.ReactNativeWebView.postMessage === 'function') {
        window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'ALERT', message: text }));
      }
    } catch (e) {}
    if (typeof origAlert === 'function' && !window.ReactNativeWebView) {
      return origAlert.call(window, msg);
    }
  };
})(); true;`;

const BASE_TIMEOUT_MESSAGE = '포털 ERP 정보 조회 시간 초과 (35초)';

const EXTRA_PORTAL_LOGIN_ALERT_KEYWORDS = [
  '잠금',
  '잠겼',
  '만료',
  '변경',
  '인증',
  '차단',
  '실패',
  '존재하지',
  '일치하지',
  'password',
  'invalid',
  'locked',
  'expired',
  'failed',
];

/**
 * ERP 쿼리 스크립트를 주입할 수 있는 최종 HTTPS ERP 문서인지 검증합니다.
 * HTTP(:8881) SSO 중간 리다이렉트 페이지에서 조기 주입되는 레이스 컨디션을 차단합니다.
 */
export function isReadyHttpsErpDocument(url: string): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') {
      return false;
    }
  } catch {
    return false;
  }
  return isHttpsErpDocument(url);
}

/**
 * 진단 로그에 포함할 URL에서 쿼리스트링·해시·인증 정보를 제거하고 origin+pathname만 반환합니다.
 */
export function sanitizeUrlForDiagnostic(url: string): string {
  if (!url) return 'unknown';
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return 'unknown';
  }
}

/**
 * 기존 에러 분류(ERP 포함)를 유지하면서 타임아웃 시점의 단계·경로·알림을 함께 기록합니다.
 */
export function buildScraperTimeoutMessage(params: {
  step: ScraperStep;
  substep?: ScraperSubstep;
  lastUrl?: string;
  lastAlert?: string;
}): string {
  const safePath = sanitizeUrlForDiagnostic(params.lastUrl || '');
  const parts = [`step=${params.step}`];
  if (params.substep) {
    parts.push(`substep=${params.substep}`);
  }
  parts.push(`url=${safePath}`);

  const cleanAlert = (params.lastAlert || '').replace(/\s+/g, ' ').trim();
  if (cleanAlert) {
    parts.push(`alert=${cleanAlert.slice(0, 80)}`);
  }

  return `${BASE_TIMEOUT_MESSAGE} [${parts.join(', ')}]`;
}

/**
 * 포털이 저장된 학번·비밀번호 자체를 거부했다고 볼 수 있는 알림 문구.
 * "비밀번호 변경 안내"나 "인증서 만료"처럼 같은 비밀번호로 다시 로그인하면 되는
 * 알림은 넣지 않는다. 이 문구가 보이면 저장된 계정을 지우고 다시 시도하지 않는다.
 */
const PORTAL_CREDENTIAL_REJECTION_KEYWORDS = [
  '일치하지',
  '틀렸',
  '틀립',
  '잘못',
  '존재하지',
  '등록되지',
  '유효하지 않은 사용자',
  '유효하지 않은 비밀번호',
  '유효하지 않은 계정',
  '유효하지 않은 아이디',
  '잠금',
  '잠겼',
  '잠김',
  '휴면',
  '횟수',
  'incorrect',
  'invalid',
  'locked',
];

/**
 * 로그인 단계 알림이 저장된 계정 거부(비밀번호 오류, 계정 잠금 등)를 뜻하는지 판별합니다.
 */
export function isPortalCredentialRejectionAlert(message: string): boolean {
  const normalized = (message || '').toLowerCase();
  if (!normalized) return false;
  return PORTAL_CREDENTIAL_REJECTION_KEYWORDS.some((kw) => normalized.includes(kw));
}

/**
 * 공용 isPortalLoginAlertMessage 외에 포털 로그인 단계에서 차단/실패를 뜻하는 알림을 추가 판별합니다.
 */
export function isExtraPortalLoginAlert(message: string): boolean {
  const normalized = (message || '').toLowerCase();
  if (!normalized) return false;
  return EXTRA_PORTAL_LOGIN_ALERT_KEYWORDS.some((kw) => normalized.includes(kw));
}
