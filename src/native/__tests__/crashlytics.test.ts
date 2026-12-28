import { Platform } from "react-native";
import {
  __resetCrashlyticsForTests,
  initCrashlytics,
  recordCrashlyticsError,
} from "../crashlytics";

const mockSetCollectionEnabled = jest.fn();
const mockSetAttributes = jest.fn();
const mockLog = jest.fn();
const mockRecordError = jest.fn();
const mockInstance = { isCrashlyticsCollectionEnabled: true };
const mockGetCrashlytics = jest.fn(() => mockInstance);

jest.mock("@react-native-firebase/crashlytics", () => ({
  getCrashlytics: mockGetCrashlytics,
  setCrashlyticsCollectionEnabled: mockSetCollectionEnabled,
  setAttributes: mockSetAttributes,
  log: mockLog,
  recordError: mockRecordError,
}));

jest.mock("expo-modules-core", () => ({
  requireOptionalNativeModule: jest.fn((name: string) => {
    if (name === "ExpoApplication") {
      return {
        applicationId: "com.inuappcenter.unidorm",
        nativeApplicationVersion: "4.1.0",
        nativeBuildVersion: "26",
      };
    }
    return null;
  }),
}));

describe("crashlytics", () => {
  const originalPlatformOs = Platform.OS;
  const originalDev = (global as { __DEV__?: boolean }).__DEV__;

  beforeEach(() => {
    jest.clearAllMocks();
    __resetCrashlyticsForTests();
    Object.defineProperty(Platform, "OS", { value: "ios", configurable: true });
    (global as { __DEV__?: boolean }).__DEV__ = false;
  });

  afterAll(() => {
    Object.defineProperty(Platform, "OS", {
      value: originalPlatformOs,
      configurable: true,
    });
    (global as { __DEV__?: boolean }).__DEV__ = originalDev;
  });

  it("웹 환경에서는 초기화와 에러 기록을 건너뛴다", async () => {
    Object.defineProperty(Platform, "OS", { value: "web", configurable: true });

    const ok = await initCrashlytics();
    recordCrashlyticsError(new Error("web error"), "web-test");

    expect(ok).toBe(false);
    expect(mockGetCrashlytics).not.toHaveBeenCalled();
    expect(mockRecordError).not.toHaveBeenCalled();
  });

  it("프로덕션 번들에서는 수집을 활성화하고 앱 메타 속성을 기록한다", async () => {
    (global as { __DEV__?: boolean }).__DEV__ = false;

    const ok = await initCrashlytics();

    expect(ok).toBe(true);
    expect(mockSetCollectionEnabled).toHaveBeenCalledWith(mockInstance, true);
    expect(mockSetAttributes).toHaveBeenCalledWith(
      mockInstance,
      expect.objectContaining({
        platform: "ios",
        is_dev_bundle: "false",
        application_id: "com.inuappcenter.unidorm",
        app_variant: "production",
        app_version: "4.1.0",
        build_number: "26",
      }),
    );
  });

  it("개발 번들에서는 수집을 비활성화한다", async () => {
    (global as { __DEV__?: boolean }).__DEV__ = true;

    await initCrashlytics();

    expect(mockSetCollectionEnabled).toHaveBeenCalledWith(mockInstance, false);
  });

  it("비치명적 Error와 문자열 예외를 모두 안전하게 기록한다", () => {
    const err = new Error("boom");
    recordCrashlyticsError(err, "webview-load");
    recordCrashlyticsError("string failure", "fallback");

    expect(mockLog).toHaveBeenCalledWith(mockInstance, "webview-load");
    expect(mockRecordError).toHaveBeenCalledWith(
      mockInstance,
      err,
      "webview-load",
    );
    expect(mockRecordError).toHaveBeenCalledWith(
      mockInstance,
      expect.objectContaining({ message: "string failure" }),
      "fallback",
    );
  });

  it("네이티브 호출 실패 시 예외를 외부로 전파하지 않는다", async () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    mockSetCollectionEnabled.mockRejectedValueOnce(new Error("native fail"));
    mockRecordError.mockImplementationOnce(() => {
      throw new Error("record fail");
    });

    await expect(initCrashlytics()).resolves.toBe(false);
    expect(() => recordCrashlyticsError(new Error("x"))).not.toThrow();
    warnSpy.mockRestore();
  });
});
