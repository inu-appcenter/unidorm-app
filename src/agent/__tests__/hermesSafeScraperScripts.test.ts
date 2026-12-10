import { describe, it, expect } from '@jest/globals';
import {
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
