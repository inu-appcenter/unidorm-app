// Not from "expo": its entry runs `Expo.fx` side effects that break the jest
// suites which mock react-native. Same function, re-exported there.
import { requireOptionalNativeModule } from "expo-modules-core";

/**
 * Which portal the WebView loads, decided by the installed binary.
 *
 * The root URL used to be `process.env.EXPO_PUBLIC_ROOT_URL`, inlined when the
 * JS bundle was built. That made the portal a property of whoever built the
 * bundle rather than of the app it ran in, and it went wrong more than once: a
 * missing env var or a reused Metro cache put the production portal into a
 * development IPA, and (2026-12-10) the test portal into a production OTA
 * bundle. Every bundle now carries both URLs and picks one at run time from
 * values compiled into the native binary, which an OTA update cannot change.
 */

export const PROD_ROOT_URL = "https://unidorm.inuappcenter.kr";
export const TEST_ROOT_URL = "https://unidorm-test.pages.dev";

/**
 * Native application IDs of the "유니돔 Dev" builds (`APP_VARIANT=development`
 * in `app.config.js`). Every other ID — the store apps, Expo Go — gets the
 * production portal. Keep in sync with `app.config.js`.
 */
export const DEV_APPLICATION_IDS: readonly string[] = [
  "com.hjunieee.inudormitory.dev", // Android package
  "com.inuappcenter.unidorm.dev", // iOS bundle identifier
];

/** EAS Update channel → portal, for binaries without `expo-application`. */
const ROOT_URL_BY_CHANNEL: Readonly<Record<string, string>> = {
  production: PROD_ROOT_URL,
  development: TEST_ROOT_URL,
};

export interface RootUrlInputs {
  /**
   * The native application ID, or `null` when the binary has no
   * `expo-application` module (built before it was added) or can't tell.
   */
  applicationId: string | null;
  /** The binary's EAS Update channel (`Updates.channel`), `null` if none. */
  updatesChannel: string | null;
  /** `__DEV__`: a Metro dev bundle, never a release bundle or an OTA update. */
  isDev: boolean;
  /** `process.env.EXPO_PUBLIC_ROOT_URL` as inlined into this bundle, if set. */
  envRootUrl: string | undefined;
}

export function resolveRootUrl({
  applicationId,
  updatesChannel,
  isDev,
  envRootUrl,
}: RootUrlInputs): string {
  // Local development (`npx expo start` with `.env.local`) may point any build
  // at any portal. A release bundle never reads the env var while the binary
  // can answer for itself.
  if (isDev && envRootUrl) return envRootUrl;

  if (applicationId) {
    return DEV_APPLICATION_IDS.includes(applicationId)
      ? TEST_ROOT_URL
      : PROD_ROOT_URL;
  }

  // A binary built before `expo-application` was added, running this JS as an
  // OTA update. EAS only serves an update to binaries on the channel it was
  // published to, and that channel is compiled into the binary
  // (`app.config.js` → `updates.requestHeaders`), so it names the variant just
  // as reliably — without depending on how the update was bundled.
  const byChannel = updatesChannel
    ? ROOT_URL_BY_CHANNEL[updatesChannel]
    : undefined;
  if (byChannel) return byChannel;

  // No native signal at all: the old behavior.
  return envRootUrl || PROD_ROOT_URL;
}

interface ExpoApplicationNativeModule {
  applicationId?: string | null;
}

/**
 * The native application ID: Android `packageName`, iOS `CFBundleIdentifier`.
 *
 * Read from the native module directly instead of importing `expo-application`:
 * that package calls `requireNativeModule("ExpoApplication")` at import time,
 * which throws on a binary built before the module was added — and an OTA
 * update can deliver this JS to such a binary. `requireOptionalNativeModule`
 * returns `null` there instead. The module name is pinned by
 * `src/webview/__tests__/rootUrl.test.ts`.
 *
 * Not `Constants.expoConfig.android.package` / `ios.bundleIdentifier`: when the
 * app runs an update, `expoConfig` is the config that came with the update, so
 * it depends on the environment the update was published from.
 */
export function readNativeApplicationId(): string | null {
  try {
    const native =
      requireOptionalNativeModule<ExpoApplicationNativeModule>(
        "ExpoApplication",
      );
    return native?.applicationId || null;
  } catch {
    return null;
  }
}

interface ExpoUpdatesNativeModule {
  channel?: string | null;
}

/**
 * The binary's EAS Update channel (what `Updates.channel` returns); `null` in
 * dev builds and when unset. Looked up the same optional way, so importing
 * this file never throws where the module is missing (jest, Expo Go on web).
 */
export function readUpdatesChannel(): string | null {
  try {
    const native =
      requireOptionalNativeModule<ExpoUpdatesNativeModule>("ExpoUpdates");
    return native?.channel || null;
  } catch {
    return null;
  }
}
