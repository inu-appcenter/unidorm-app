import { Platform } from "react-native";
import { requireOptionalNativeModule } from "expo-modules-core";

import { DEV_APPLICATION_IDS, readNativeApplicationId } from "../webview/rootUrl";

interface CrashlyticsInstance {
  isCrashlyticsCollectionEnabled?: boolean;
}

interface CrashlyticsModule {
  getCrashlytics: () => CrashlyticsInstance;
  setCrashlyticsCollectionEnabled: (
    instance: CrashlyticsInstance,
    enabled: boolean,
  ) => Promise<void> | void;
  setAttributes: (
    instance: CrashlyticsInstance,
    attributes: Record<string, string>,
  ) => Promise<void> | void;
  log: (instance: CrashlyticsInstance, message: string) => void;
  recordError: (
    instance: CrashlyticsInstance,
    error: Error,
    jsErrorName?: string,
  ) => void;
}

interface ExpoApplicationMeta {
  nativeApplicationVersion?: string | null;
  nativeBuildVersion?: string | null;
}

let cachedModule: CrashlyticsModule | null | undefined;
let initialized = false;

function loadCrashlyticsModule(): CrashlyticsModule | null {
  if (Platform.OS === "web") return null;
  if (cachedModule !== undefined) return cachedModule;
  try {
    // 모듈 미링크 바이너리나 Jest/Node 환경에서 탑레벨 크래시를 막기 위해 지연 로드한다.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require("@react-native-firebase/crashlytics") as Partial<CrashlyticsModule>;
    if (
      typeof mod.getCrashlytics === "function" &&
      typeof mod.setCrashlyticsCollectionEnabled === "function" &&
      typeof mod.recordError === "function"
    ) {
      cachedModule = mod as CrashlyticsModule;
      return cachedModule;
    }
    cachedModule = null;
    return null;
  } catch {
    cachedModule = null;
    return null;
  }
}

function readAppMeta(): Record<string, string> {
  const attrs: Record<string, string> = {
    platform: Platform.OS,
    is_dev_bundle: String(__DEV__),
  };
  try {
    const appId = readNativeApplicationId();
    if (appId) {
      attrs.application_id = appId;
      attrs.app_variant = DEV_APPLICATION_IDS.includes(appId)
        ? "development"
        : "production";
    }
    const native =
      requireOptionalNativeModule<ExpoApplicationMeta>("ExpoApplication");
    if (native?.nativeApplicationVersion) {
      attrs.app_version = native.nativeApplicationVersion;
    }
    if (native?.nativeBuildVersion) {
      attrs.build_number = native.nativeBuildVersion;
    }
  } catch {
    // 메타데이터 조회 실패는 크래시 수집 초기화 자체를 막지 않는다.
  }
  return attrs;
}

/**
 * React 마운트 이후(`useEffect`)에 호출한다.
 * iOS 27 `UIScene` 환경에서는 `SceneDelegate` 연결 전에 네이티브 브리지를 건드리지 않도록
 * 모듈 탑레벨에서 호출하지 않는다.
 */
export async function initCrashlytics(): Promise<boolean> {
  if (Platform.OS === "web") return false;
  if (initialized) return true;

  const mod = loadCrashlyticsModule();
  if (!mod) return false;

  try {
    const instance = mod.getCrashlytics();
    await mod.setCrashlyticsCollectionEnabled(instance, !__DEV__);
    if (typeof mod.setAttributes === "function") {
      await mod.setAttributes(instance, readAppMeta());
    }
    initialized = true;
    return true;
  } catch (err) {
    console.warn("[crashlytics] initialization failed", err);
    return false;
  }
}

/** 처리된 비치명적 에러를 Crashlytics에 기록한다. */
export function recordCrashlyticsError(error: unknown, context?: string): void {
  if (Platform.OS === "web") return;
  const mod = loadCrashlyticsModule();
  if (!mod) return;

  try {
    const instance = mod.getCrashlytics();
    if (context && typeof mod.log === "function") {
      mod.log(instance, context);
    }
    const normalized =
      error instanceof Error ? error : new Error(String(error ?? "Unknown error"));
    mod.recordError(instance, normalized, context);
  } catch (err) {
    console.warn("[crashlytics] recordError failed", err);
  }
}

/** 테스트 격리용 내부 상태 초기화. */
export function __resetCrashlyticsForTests(): void {
  cachedModule = undefined;
  initialized = false;
}
