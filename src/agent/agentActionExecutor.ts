import {
  createAgentActionExecutor,
  type ClientActionInstruction,
  type ClientActionResult,
} from '@inu-appcenter/inu-action-core';
import { PortalSecureStore } from './secureStore';
import { AcademicScraperManager } from './AcademicScraperWebView';
import { saveDownload } from '../native/downloads';

export type { ClientActionInstruction, ClientActionResult };

/**
 * 범용 클라이언트 액션 실행 엔진 (Agent Action Executor)
 * @unidorm/portal-agent-core의 공통 실행기에 React Native 어댑터(히든 웹뷰, SecureStore, 네이티브 다운로드)를 연결합니다.
 */
export const executeAgentAction = createAgentActionExecutor({
  driver: AcademicScraperManager,
  credentialStore: PortalSecureStore,
  downloader: {
    download: async (url, suggestedFileName) => {
      await saveDownload(url, suggestedFileName);
    },
  },
  allowSessionOnlyPortalAuth: false,
});
