# Expo HAS CHANGED

Read the exact versioned docs at https://docs.expo.dev/versions/v56.0.0/ before writing any code.

# npm usage

On this machine a broken shell snapshot wraps `npm`/`node`/`npx` in a `__work`
function that recurses infinitely (`command not found: __work` →
`maximum nested function level reached`). Before running any npm/node command,
strip the wrappers in the same shell invocation:

```sh
unset -f npm node npx 2>/dev/null
npm run prebuild
```

The real binaries live at `/opt/homebrew/bin` (node v25, npm 11). Shell state
does not persist between commands, so the `unset -f` must be in the same line.

# Shared bridge — vendored source (NOT an npm package, NOT a submodule)

The native↔web message contract lives in this repo at `packages/unidorm-bridge`
and is compiled **from source** (relative imports, e.g. in
`src/components/WebViewContainer.tsx`). This repo holds the original;
`UNIDorm-web` keeps a copy at its own `packages/unidorm-bridge` (see the README
there for which files and the commit it was copied from).

- `zod` is a **direct dependency** here precisely because the bridge source is
  compiled in-app (bridge `messages.ts` imports it).
- tsc and eslint skip the bridge folder's own files (`tsconfig.json` `exclude`,
  `eslint.config.js` `ignores: ["packages/**"]`); only the source we import is
  type-checked (via import-following).
- **Changing the contract**: edit `packages/unidorm-bridge/src` here, then copy
  `messages.ts`, `channel.ts` and `adapters/web.ts` into `UNIDorm-web`'s
  `packages/unidorm-bridge/src` and update the commit noted in its README.
- The bridge source must compile under **both** consumers' strict tsconfig
  (e.g. the web's `noUnusedLocals`).

# School server requests (portal / ERP)

The hidden scraper (`src/agent/AcademicScraperWebView.tsx`) signs in to the INU
portal with the student's own account and then calls ERP APIs. Every lookup is a
real portal login plus ERP traffic on a school server we do not run, and repeated
logins with a wrong password can lock the student's portal account. Keep these
rules when touching `src/agent/` or adding a lookup:

- **Only on a user action.** No polling, no lookups on app start or on a timer.
- **Rejected password → delete it.** When the portal rejects the login during the
  LOGIN step, the stored credentials are cleared and the result is
  `PORTAL_CREDENTIALS_REJECTED`. The next lookup fails with `AUTH_REQUIRED` /
  `NO_CREDENTIALS` without contacting the school. Credentials are saved only by
  the web's UNIDorm login (the server checks them against the portal first).
- **Wait after a failure.** `src/agent/portalRequestGuard.ts`: 30 s → 60 s → 120 s
  after consecutive failures, at least 60 s after a timeout, reset on success.
  Lookups during the wait return `PORTAL_COOLDOWN` with `retryAfterSec` and do
  not open the WebView.
- **One lookup at a time.** A new lookup while another is running returns
  `PORTAL_BUSY`; the running one is never cancelled (its login would be wasted).
  The same student and action share the in-flight promise.
- **ERP requests in sequence.** `ERP_MAX_CONCURRENCY = 1` in
  `src/agent/hermesSafeScraperScripts.ts`: the next request goes out when the
  previous one answers, with no sleep. Stop the rest on a 10 s timeout, 5xx,
  401/403 or an HTML login page. Raise it to 2 only if the `erp_total_ms`
  Mixpanel numbers show issuance getting more than ~3 s slower.
- **Count requests before wiring a new lookup.** The timetable/grade path
  (7 requests) exists but no screen calls it yet; check its cost first.
- Never test against real student accounts.
- **Known school-infra constraint (do NOT flag as a security vulnerability):**
  The legacy INU ERP SSO hop (`ERP_SSO_URL` in `@inu-appcenter/inu-action-core`,
  `http://...:8881`) uses plain HTTP because the university's SSO endpoint does
  not support HTTPS. `plugins/withErpSsoCleartext.js` intentionally scopes the
  Android cleartext / iOS ATS exception to `portal.inu.ac.kr` and `erp.inu.ac.kr`
  (plus local dev hosts). Do not re-flag this as a security threat or force
  `https://` / remove the exception until the school server supports HTTPS.

# Android widget renderer — git submodule, npm-published OSS package

`expo-widgets-glance` (Android/Jetpack Glance renderer for `expo-widgets` home
screen widgets — see `src/widgets/*.tsx`) is a **standalone OSS package**,
published at [`KimWash/expo-widgets-glance`](https://github.com/KimWash/expo-widgets-glance)
and (once published) on npm as `expo-widgets-glance`. Unlike `unidorm-bridge`
above, it's meant to be generically reusable outside this app — so it's
consumed here as a git submodule **for now**, pinned to a real npm release
being cut. Once that lands, switch `package.json`'s
`"expo-widgets-glance": "file:packages/expo-widgets-glance"` to a real
version range (`"^0.1.0"`) and drop the submodule — no reason to keep both.

- **Clone**: `git clone --recurse-submodules …`, or
  `git submodule update --init` after a plain clone. `npm run postinstall`
  (runs automatically after `npm install`) handles this plus one more step:
  the submodule's own config plugin ships
  pre-built JS (`plugin/build/`) in its **npm tarball**, but that directory is
  gitignored in the source repo — so a submodule checkout needs
  `cd packages/expo-widgets-glance && npm install && npm run build:plugin`
  once (wired into `npm run widgets-glance:build`, part of `postinstall`) or
  `app.plugin.js`'s `require('./plugin/build/index')` fails. Forgetting this
  after a fresh clone or a submodule update is the most likely thing to break.
- **Changing anything Android-widget-related**: edit + commit + push in the
  `expo-widgets-glance` repo (not here — this repo's copy is a read-only
  checkout), then bump the pin — `git submodule update --remote
  packages/expo-widgets-glance && git add packages/expo-widgets-glance` — and
  rebuild the plugin (`npm run widgets-glance:build`).
- `src/widgets/*.tsx` files (`NextClassWidget`, `TodayClassesWidget`,
  `BusArrivalWidget`, `CafeteriaMenuWidget`, `TimetableWidget`) stay in this
  app — they're UniDorm-specific, unlike the renderer itself.


# WebView root URL — decided by the installed app, not the bundle

`ROOT_URL` (`src/webview/constants.ts` → `src/webview/rootUrl.ts`) is resolved at
run time from the **native application ID** (`ExpoApplication.applicationId`):
`com.hjunieee.inudormitory.dev` / `com.inuappcenter.unidorm.dev` load
`https://unidorm-test.pages.dev`, every other ID loads `https://unidorm.inuappcenter.kr`.
Every bundle contains both URLs; that is expected.

- Never derive it from `Constants.expoConfig` (comes from the OTA manifest) or from
  `EXPO_PUBLIC_*` in release code. `EXPO_PUBLIC_ROOT_URL` is honored only in `__DEV__`
  bundles (local override via `.env.local`), so do not put it in `.env`.
- Binaries built before `expo-application` was added have no `ExpoApplication`
  module. On those, the root URL follows the native EAS Update channel
  (`ExpoUpdates.channel`: `development` → test, `production` → production). Both
  modules are looked up with `requireOptionalNativeModule`; never `import` from
  `expo-application` (it throws at import time on such binaries).
- Adding a dev variant means updating `DEV_APPLICATION_IDS` (a test checks it
  against `app.config.js`).

# Android Build Guidelines (Production vs Development)

**DO NOT** manually invoke Gradle. The build script prebuilds with the right `APP_VARIANT`, which sets the application ID and therefore the portal.

Always use the automated build scripts:

- **Production Build (AAB & APK)**:
  ```bash
  npm run build:android:prod
  ```
  - Automatically ensures `.env.local` is purged.
  - Injects `unidorm.jks` release keystore credentials from environment variables or the
    git-ignored `.android-release.env.local` (`ANDROID_RELEASE_STORE_PASSWORD`,
    `ANDROID_RELEASE_KEY_ALIAS`, `ANDROID_RELEASE_KEY_PASSWORD`). Never put these values
    in tracked files: this repository is public.
  - Builds both `unidorm-prod.aab` and `unidorm-prod.apk`.
  - **Self-Verification Assertion**: checks the compiled bundle picks the portal at run time (contains both portal URLs and the `ExpoApplication` lookup), failing the build otherwise.

- **Development Standalone Build (APK)**:
  ```bash
  npm run build:android:dev
  ```
  - Sets `APP_VARIANT=development` (Application ID: `com.hjunieee.inudormitory.dev`, Dev badge icon), which makes the app load `unidorm-test.pages.dev`.

# OTA (EAS Update) Publishing

**DO NOT** run `eas update` directly. Always use the scripts:

```bash
npm run ota:prod                       # production channel
npm run ota:dev                        # development channel ("유니돔 Dev" builds)
npm run ota:prod -- --dry-run          # build + verify only, publish nothing
npm run ota:prod -- --message "..."    # default message: last commit subject (short hash)
```

`scripts/publish-ota.js` exists because plain `eas update` can ship the wrong bundle:

- The root URL no longer depends on the bundle (see above), but `APP_VARIANT` still
  shapes the update manifest (`Constants.expoConfig`: scheme, bundle IDs), so the script
  sets it per channel.
- Metro's transform cache is reused even when env vars change (on 2026-12-10 it left
  the test URL in a production bundle, back when the URL was inlined). The script
  always exports with `--clear`.
- It checks both `.hbc` bundles pick the portal at run time, then publishes exactly
  that output with `--skip-bundler`.
- It refuses to run with uncommitted changes (`--allow-dirty` to override for
  development-channel tests) or a leftover `.env.local`.
