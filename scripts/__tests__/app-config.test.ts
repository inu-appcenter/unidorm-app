import appJson from "../../app.json";

const ENV_KEYS = [
  "APP_VARIANT",
  "EXPO_ANDROID_VERSION_CODE",
  "EXPO_IOS_BUILD_NUMBER",
] as const;

type LoadedConfig = {
  expo: {
    scheme: string;
    ios: {
      bundleIdentifier: string;
      buildNumber: string;
      infoPlist: Record<string, unknown>;
    };
    android: {
      package: string;
      versionCode: number;
    };
    updates: {
      requestHeaders: Record<string, string>;
    };
  };
};

function loadAppConfig(): LoadedConfig {
  let factory: (() => LoadedConfig) | undefined;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    factory = require("../../app.config.js");
  });
  if (!factory) {
    throw new Error("app.config.js export를 불러오지 못했습니다.");
  }
  return factory();
}

describe("app.config.js", () => {
  const originalEnv: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};

  beforeEach(() => {
    jest.resetModules();
    for (const key of ENV_KEYS) {
      originalEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (originalEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = originalEnv[key];
      }
    }
  });

  it("기본 환경(production)에서는 app.json의 패키지·버전코드·채널을 유지한다", () => {
    const config = loadAppConfig().expo;

    expect(config.android.package).toBe("com.hjunieee.inudormitory");
    expect(config.android.versionCode).toBe(appJson.expo.android.versionCode);
    expect(config.ios.bundleIdentifier).toBe("com.inuappcenter.unidorm");
    expect(config.updates.requestHeaders["expo-channel-name"]).toBe("production");
  });

  it("APP_VARIANT=development이면 개발용 식별자·표시 이름·스킴·채널로 분기한다", () => {
    process.env.APP_VARIANT = "development";

    const config = loadAppConfig().expo;

    expect(config.android.package).toBe("com.hjunieee.inudormitory.dev");
    expect(config.ios.bundleIdentifier).toBe("com.inuappcenter.unidorm.dev");
    expect(config.ios.infoPlist.CFBundleDisplayName).toBe("유니돔 Dev");
    expect(config.scheme).toBe("unidormappdev");
    expect(config.updates.requestHeaders["expo-channel-name"]).toBe("development");
  });

  it("EXPO_ANDROID_VERSION_CODE가 양의 정수면 android.versionCode를 덮어쓴다", () => {
    process.env.EXPO_ANDROID_VERSION_CODE = "42";

    const config = loadAppConfig().expo;

    expect(config.android.versionCode).toBe(42);
  });

  it.each(["", "0", "-5", "abc", "3.14"])(
    "잘못된 EXPO_ANDROID_VERSION_CODE(%j)는 app.json 기본값으로 폴백한다",
    (raw) => {
      process.env.EXPO_ANDROID_VERSION_CODE = raw;

      const config = loadAppConfig().expo;

      expect(config.android.versionCode).toBe(appJson.expo.android.versionCode);
    },
  );

  it("EXPO_IOS_BUILD_NUMBER가 지정되면 ios.buildNumber를 덮어쓴다", () => {
    process.env.EXPO_IOS_BUILD_NUMBER = "99";

    const config = loadAppConfig().expo;

    expect(config.ios.buildNumber).toBe("99");
  });
});
