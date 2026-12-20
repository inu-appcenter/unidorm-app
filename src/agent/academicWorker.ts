import {
  classifyPortalError,
  type AcademicWorkerResult as CoreAcademicWorkerResult,
} from '@inu-appcenter/inu-action-core';
import { PortalSecureStore } from './secureStore';
import { AcademicScraperManager } from './AcademicScraperWebView';
import { getCooldownRemainingMs, isPortalGuardError, type PortalGuardErrorCode } from './portalRequestGuard';

export type AcademicWorkerResult = Omit<CoreAcademicWorkerResult, 'errorCode'> & {
  errorCode?: CoreAcademicWorkerResult['errorCode'] | PortalGuardErrorCode;
  retryAfterSec?: number;
};

/**
 * 포털 SSO 로그인 및 ERP 학적 정보 조회를 단말기(모바일)의 숨김 웹뷰에서 수행하는 초경량 워커.
 * 앱 내부에 비즈니스 로직이나 파서를 두지 않고, 원본 텍스트(SSV)만 웹/서버 파이프라인으로 전달합니다.
 */
export async function fetchAcademicInfoLocally(): Promise<AcademicWorkerResult> {
  const creds = await PortalSecureStore.getCredentials();
  if (!creds) {
    console.warn('[academicWorker] No credentials found in SecureStore');
    return {
      success: false,
      errorCode: 'NO_CREDENTIALS',
      errorMessage: '포털 계정 연동이 필요합니다.',
    };
  }

  try {
    console.log('[academicWorker] Executing academic scrape for student:', creds.studentId);
    const rawSsv = await AcademicScraperManager.executeScrape(creds);
    console.log('[academicWorker] Raw SSV received, length:', rawSsv.length);

    return {
      success: true,
      rawSsv,
    };
  } catch (error: any) {
    console.warn('[academicWorker] fetchAcademicInfoLocally error:', error);
    if (isPortalGuardError(error)) {
      return {
        success: false,
        errorCode: error.code,
        errorMessage: error.message,
        ...(error.retryAfterSec !== undefined ? { retryAfterSec: error.retryAfterSec } : {}),
      };
    }
    const msg = error?.message || '학적 정보 조회 중 오류가 발생했습니다.';
    const remainingMs = getCooldownRemainingMs();
    return {
      success: false,
      errorCode: classifyPortalError(msg),
      errorMessage: msg,
      ...(remainingMs > 0 ? { retryAfterSec: Math.max(1, Math.ceil(remainingMs / 1000)) } : {}),
    };
  }
}
