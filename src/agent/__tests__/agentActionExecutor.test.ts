const mockExecuteErpAction = jest.fn();
const mockGetCredentials = jest.fn();

jest.mock('../AcademicScraperWebView', () => ({
  AcademicScraperManager: {
    executeErpAction: (options: unknown) => mockExecuteErpAction(options),
  },
}));

jest.mock('../secureStore', () => ({
  PortalSecureStore: {
    getCredentials: () => mockGetCredentials(),
    saveCredentials: jest.fn(),
    clearCredentials: jest.fn(),
  },
}));

jest.mock('../../native/downloads', () => ({ saveDownload: jest.fn() }));

// eslint-disable-next-line import/first
import { executeAgentAction } from '../agentActionExecutor';
// eslint-disable-next-line import/first
import {
  __resetPortalRequestGuardForTests,
  createBusyError,
  createCooldownError,
  createCredentialsRejectedError,
  recordScrapeFailure,
} from '../portalRequestGuard';

const instruction = {
  actionId: 'PORTAL_GET_FULL_ACADEMIC_RECORD',
  authDomain: 'PORTAL',
  request: {
    method: 'POST',
    url: 'https://erp.inu.ac.kr:8443/aff/dmty/Dmsm0120Ctr/findDmty209List.do',
  },
} as any;

describe('executeAgentAction', () => {
  beforeEach(() => {
    __resetPortalRequestGuardForTests();
    mockExecuteErpAction.mockReset();
    mockGetCredentials.mockReset();
    mockGetCredentials.mockResolvedValue({ studentId: '202412345', password: 'pw' });
  });

  it.each([
    ['PORTAL_CREDENTIALS_REJECTED', createCredentialsRejectedError(), undefined],
    ['PORTAL_BUSY', createBusyError(), undefined],
    ['PORTAL_COOLDOWN', createCooldownError(42_000), 42],
  ])('드라이버의 보호 오류를 %s 코드로 돌려준다', async (code, error, retryAfterSec) => {
    mockExecuteErpAction.mockRejectedValueOnce(error);
    const result = await executeAgentAction(instruction);
    expect(result).toMatchObject({ success: false, errorCode: code, errorMessage: error.message });
    expect(result.retryAfterSec).toBe(retryAfterSec);
  });

  it('보호 오류가 아닌 실패는 공통 실행기의 ERP_SCRAPE_ERROR를 그대로 쓴다', async () => {
    mockExecuteErpAction.mockRejectedValueOnce(new Error('포털 ERP 정보 조회 시간 초과 (35초)'));
    const result = await executeAgentAction(instruction);
    expect(result).toMatchObject({ success: false, errorCode: 'ERP_SCRAPE_ERROR' });

    // 앞선 보호 오류가 다음 결과에 섞이지 않는다.
    mockExecuteErpAction.mockRejectedValueOnce(createBusyError());
    await executeAgentAction(instruction);
    mockExecuteErpAction.mockResolvedValueOnce('{"ssv":"ok"}');
    await expect(executeAgentAction(instruction)).resolves.toMatchObject({ success: true });
  });

  it('일반 ERP_SCRAPE_ERROR 실패 직후 쿨다운이 걸려 있으면 retryAfterSec를 함께 내려준다', async () => {
    mockExecuteErpAction.mockImplementationOnce(async () => {
      recordScrapeFailure('timeout');
      throw new Error('포털 ERP 정보 조회 시간 초과 (35초)');
    });
    const result = await executeAgentAction(instruction);
    expect(result).toMatchObject({
      success: false,
      errorCode: 'ERP_SCRAPE_ERROR',
      retryAfterSec: 60,
    });
  });

  it('저장된 계정이 없으면 학교 서버에 접속하지 않고 AUTH_REQUIRED로 끝낸다', async () => {
    mockGetCredentials.mockResolvedValueOnce(null);
    const result = await executeAgentAction(instruction);
    expect(result).toMatchObject({ success: false, errorCode: 'AUTH_REQUIRED' });
    expect(mockExecuteErpAction).not.toHaveBeenCalled();
  });
});
