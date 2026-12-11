import {
  createAgentActionExecutor,
  type ClientActionInstruction,
  type ClientActionResult,
  type ErpActionOptions,
} from '@inu-appcenter/inu-action-core';
import { PortalSecureStore } from './secureStore';
import { AcademicScraperManager } from './AcademicScraperWebView';
import { isPortalGuardError, type PortalGuardError } from './portalRequestGuard';
import { saveDownload } from '../native/downloads';

export type { ClientActionInstruction, ClientActionResult };

export type AgentActionResult = ClientActionResult & { retryAfterSec?: number };

// 공통 실행기는 드라이버 오류를 모두 ERP_SCRAPE_ERROR로 바꾼다. 계정 거부·대기·겹침은
// 웹이 다르게 안내해야 하므로, 드라이버에서 난 보호 오류를 액션별로 기억해 두었다가 되살린다.
// 같은 액션의 동시 요청은 진행 중인 조회를 함께 기다리므로 같은 오류를 받는다.
const guardErrorsByActionId = new Map<string, PortalGuardError>();

const guardTrackingDriver = {
  async executeErpAction(options: ErpActionOptions): Promise<string> {
    try {
      return await AcademicScraperManager.executeErpAction(options);
    } catch (err) {
      if (isPortalGuardError(err)) guardErrorsByActionId.set(options.actionId ?? '', err);
      throw err;
    }
  },
};

const executeCoreAgentAction = createAgentActionExecutor({
  driver: guardTrackingDriver,
  credentialStore: PortalSecureStore,
  downloader: {
    download: async (url, suggestedFileName) => {
      await saveDownload(url, suggestedFileName);
    },
  },
  allowSessionOnlyPortalAuth: false,
});

/**
 * 범용 클라이언트 액션 실행 엔진 (Agent Action Executor)
 * @unidorm/portal-agent-core의 공통 실행기에 React Native 어댑터(히든 웹뷰, SecureStore, 네이티브 다운로드)를 연결합니다.
 */
export async function executeAgentAction(
  rawInstruction: Parameters<typeof executeCoreAgentAction>[0]
): Promise<AgentActionResult> {
  const result = await executeCoreAgentAction(rawInstruction);
  const guardError = guardErrorsByActionId.get(result.actionId);
  guardErrorsByActionId.delete(result.actionId);

  if (result.success || !guardError) return result;
  return {
    ...result,
    errorCode: guardError.code,
    errorMessage: guardError.message,
    ...(guardError.retryAfterSec !== undefined ? { retryAfterSec: guardError.retryAfterSec } : {}),
  };
}
