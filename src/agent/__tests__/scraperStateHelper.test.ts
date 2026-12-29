import { describe, it, expect } from '@jest/globals';
import {
  BEFORE_LOAD_ALERT_CAPTURE_SCRIPT,
  buildScraperTimeoutMessage,
  isExtraPortalLoginAlert,
  isPortalCredentialRejectionAlert,
  isReadyHttpsErpDocument,
  sanitizeUrlForDiagnostic,
} from '../scraperStateHelper';

describe('scraperStateHelper', () => {
  describe('isReadyHttpsErpDocument', () => {
    it('HTTP :8881 SSO 중간 리다이렉트 페이지는 거부한다', () => {
      expect(
        isReadyHttpsErpDocument(
          'http://erp.inu.ac.kr:8881/com/SsoCtr/initPageWork.do?loginGbn=sso'
        )
      ).toBe(false);
    });

    it('HTTPS :8443 ERP 문서는 허용한다', () => {
      expect(
        isReadyHttpsErpDocument('https://erp.inu.ac.kr:8443/nx/index.html')
      ).toBe(true);
      expect(
        isReadyHttpsErpDocument(
          'https://erp.inu.ac.kr:8443/com/SsoCtr/initPageWork.do?loginGbn=sso'
        )
      ).toBe(true);
    });

    it('외부 호스트나 잘못된 URL은 거부한다', () => {
      expect(isReadyHttpsErpDocument('https://evil.example.com:8443/nx/index.html')).toBe(false);
      expect(isReadyHttpsErpDocument('')).toBe(false);
      expect(isReadyHttpsErpDocument('not-a-url')).toBe(false);
    });
  });

  describe('sanitizeUrlForDiagnostic', () => {
    it('쿼리스트링과 해시를 제거하고 origin+pathname만 반환한다', () => {
      expect(
        sanitizeUrlForDiagnostic(
          'https://portal.inu.ac.kr:444/enview/user/login.face?ticket=secret123#frag'
        )
      ).toBe('https://portal.inu.ac.kr:444/enview/user/login.face');
    });

    it('빈 문자열이나 잘못된 URL이면 unknown을 반환한다', () => {
      expect(sanitizeUrlForDiagnostic('')).toBe('unknown');
      expect(sanitizeUrlForDiagnostic('invalid-url')).toBe('unknown');
    });
  });

  describe('buildScraperTimeoutMessage', () => {
    it('기존 타임아웃 접두사를 유지하고 단계·서브스텝·경로·알림을 포함한다', () => {
      const msg = buildScraperTimeoutMessage({
        step: 'LOGIN',
        substep: 'LOGIN_BOUNCED',
        lastUrl: 'https://portal.inu.ac.kr:444/enview/user/login.face?token=abc',
        lastAlert: '비밀번호 변경이 필요합니다.',
      });

      expect(msg.startsWith('포털 ERP 정보 조회 시간 초과 (35초)')).toBe(true);
      expect(msg).toContain('step=LOGIN');
      expect(msg).toContain('substep=LOGIN_BOUNCED');
      expect(msg).toContain('url=https://portal.inu.ac.kr:444/enview/user/login.face');
      expect(msg).not.toContain('token=abc');
      expect(msg).toContain('alert=비밀번호 변경이 필요합니다.');
    });
  });

  describe('BEFORE_LOAD_ALERT_CAPTURE_SCRIPT', () => {
    it('window.alert를 선제 후킹하여 ReactNativeWebView로 ALERT 메시지를 전달한다', () => {
      expect(BEFORE_LOAD_ALERT_CAPTURE_SCRIPT).toContain('window.__unidormAlertHooked');
      expect(BEFORE_LOAD_ALERT_CAPTURE_SCRIPT).toContain('window.alert = function');
      expect(BEFORE_LOAD_ALERT_CAPTURE_SCRIPT).toContain("type: 'ALERT'");
      expect(BEFORE_LOAD_ALERT_CAPTURE_SCRIPT.trim().endsWith('true;')).toBe(true);
    });
  });

  describe('isPortalCredentialRejectionAlert', () => {
    it('유효하지 않은 사용자/비밀번호/계정/아이디 문구를 거부 알림으로 감지한다', () => {
      expect(isPortalCredentialRejectionAlert('유효하지 않은 사용자 또는 비밀번호입니다.')).toBe(true);
      expect(isPortalCredentialRejectionAlert('유효하지 않은 비밀번호입니다.')).toBe(true);
      expect(isPortalCredentialRejectionAlert('유효하지 않은 계정입니다.')).toBe(true);
      expect(isPortalCredentialRejectionAlert('유효하지 않은 아이디입니다.')).toBe(true);
    });

    it('자격증명과 무관한 유효하지 않은 요청·인증서 문구는 오탐하지 않는다', () => {
      expect(isPortalCredentialRejectionAlert('유효하지 않은 인증서입니다.')).toBe(false);
      expect(isPortalCredentialRejectionAlert('유효하지 않은 요청입니다.')).toBe(false);
    });
  });

  describe('isExtraPortalLoginAlert', () => {
    it('한글 및 영문 로그인 차단/실패 알림을 감지한다', () => {
      expect(isExtraPortalLoginAlert('계정이 잠금 상태입니다.')).toBe(true);
      expect(isExtraPortalLoginAlert('비밀번호가 만료되어 변경이 필요합니다.')).toBe(true);
      expect(isExtraPortalLoginAlert('Account locked by policy')).toBe(true);
      expect(isExtraPortalLoginAlert('Invalid credentials')).toBe(true);
      expect(isExtraPortalLoginAlert('정상 처리되었습니다.')).toBe(false);
    });
  });
});
