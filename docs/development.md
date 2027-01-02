# 개발 · 배포 가이드

유니돔 네이티브 셸(`unidorm-app`)을 로컬에서 돌리고, 검증하고, 배포하는 데
필요한 실무 정보를 모은 문서입니다. 프로젝트의 구조와 설계 의도는
[README](../README.md)를 참고하세요.

- [1. 사전 준비](#1-사전-준비)
- [2. 로컬 실행](#2-로컬-실행)
- [3. 환경변수](#3-환경변수)
- [4. 검증 (lint · 타입체크 · 테스트)](#4-검증-lint--타입체크--테스트)
- [5. 브릿지 서브모듈 다루기](#5-브릿지-서브모듈-다루기)
- [6. 배포 파이프라인](#6-배포-파이프라인)
- [7. iOS 릴리스 보조 스크립트](#7-ios-릴리스-보조-스크립트)
- [8. 푸시 알림 테스트](#8-푸시-알림-테스트)
- [9. 디버깅 도구](#9-디버깅-도구)
- [10. 런타임 권한](#10-런타임-권한)

---

## 1. 사전 준비

### 저장소 클론 (서브모듈 포함)

홈 화면 위젯 렌더러(`packages/expo-widgets-glance`)가 **git 서브모듈**로
들어옵니다. 브릿지 계약(`packages/unidorm-bridge`)은 이 저장소에 직접 들어 있어
따로 받을 필요가 없습니다.

```bash
git clone --recurse-submodules https://github.com/inu-appcenter/unidorm-app.git
# 이미 클론했다면
git submodule update --init
```

### Firebase 설정 파일 (필수)

푸시 알림에 `@react-native-firebase`를 쓰기 때문에, 번들 ID
`com.inuappcenter.unidorm` / 패키지 `com.hjunieee.inudormitory`에 대응하는 네이티브
설정 파일이 필요합니다. **시크릿이라 저장소에 커밋되지 않으며(gitignore)**, 빌드
전에 프로젝트 루트에 직접 넣어야 합니다.

| 파일 | 플랫폼 |
| --- | --- |
| `./GoogleService-Info.plist` | iOS |
| `./google-services.json` | Android |
| `./GoogleService-Info-Dev.plist` | iOS 개발 빌드 |
| `./google-services-dev.json` | Android 개발 빌드 |

> iOS는 RNFirebase 요구사항에 따라 `useFrameworks: "static"`
> (`expo-build-properties`)을 씁니다. AppDelegate 스위즐링 프록시는 기본값
> 그대로 두므로(`FirebaseAppDelegateProxyEnabled`를 끄지 않음) APNs 토큰이
> Firebase로 자동 전달됩니다.

---

## 2. 로컬 실행

네이티브 모듈을 쓰기 때문에 **Expo Go로는 실행할 수 없습니다.** 개발 빌드
(dev client)가 필요합니다.

```bash
npm install

# 네이티브 프로젝트 생성 (app.json / 네이티브 의존성을 바꾼 뒤에 실행)
npx expo prebuild

# 개발 빌드 설치 및 실행
npx expo run:ios       # 또는: npx expo run:android
```

개발 빌드가 기기에 한 번 설치된 뒤에는 `npx expo start`로 JS 번들만 갱신하면
됩니다.

- `ios/`, `android/`는 **CNG(Continuous Native Generation)** 산출물이라
  gitignore 대상입니다. 직접 수정하지 말고 `app.json` 또는 `plugins/` 아래의
  config plugin을 고치세요.
- 지원 플랫폼은 **iOS 15+ / Android**입니다. 웹은 대상이 아닙니다
  (`react-native-webview`와 네이티브 Firebase에 의존).

### config plugin

`plugins/` 아래 세 개의 로컬 config plugin이 prebuild 결과물을 손봅니다.

| plugin | 하는 일 |
| --- | --- |
| `withDefaultNotificationChannel.js` | Android 기본 알림 채널 등록 |
| `withAndroidReleaseSigning.js` | 릴리스 서명 설정 주입 |
| `withIOSManualSigning.js` | iOS 수동 서명(프로비저닝 프로파일 지정) |

### 로컬 Expo 모듈

`modules/unidorm-native-dialog`는 Android에서 기기 자체 다이얼로그 테마로 알림을
띄우기 위한 Kotlin 모듈입니다. `requireOptionalNativeModule`로 불러오므로,
모듈이 없는 바이너리(iOS, 또는 이 모듈보다 앞선 OTA 번들)에서는 RN의 `Alert`로
자동 폴백합니다.

---

## 3. 환경변수

셸이 웹뷰 없이 직접 부르는 API(위젯 데이터, FCM 토큰 등록, 토큰 리프레시)의
오리진은 **환경변수로 따로 정하지 않고, 웹뷰가 띄우는 포털 호스트에서 결정합니다**
(`src/config/env.ts`의 `PORTAL_API_BY_WEB_HOST`).

| 웹뷰 `ROOT_URL` | API | 사용 시점 |
| --- | --- | --- |
| `https://unidorm.inuappcenter.kr` | `https://unidorm-server.inuappcenter.kr` | 운영 앱(`com.hjunieee.inudormitory`, `com.inuappcenter.unidorm`), Expo Go |
| `https://unidorm-test.pages.dev` | `https://inu-dormitory-dev.inuappcenter.kr` | 유니돔 Dev 앱(`…inudormitory.dev`, `…unidorm.dev`) |

웹뷰 주소는 **설치된 앱의 Application ID**(네이티브 값)로 정해집니다(`src/webview/rootUrl.ts`).
번들에는 두 주소가 모두 들어 있고 실행 중에 고르므로, 빌드나 OTA 게시 때 주소용 환경 변수를
넣지 않습니다. `expo-application`이 없는 구 바이너리는 네이티브에 박힌 OTA 채널
(`development`/`production`)로 정합니다.

이유: 셸은 웹뷰 로그인에서 넘어온 토큰으로 인증하는데, 토큰은 발급한 백엔드에서만
유효합니다. 두 값을 따로 고르면(예: `.env`는 dev API, `ROOT_URL`은 운영 웹) 인증이
필요한 호출이 전부 401이 됩니다. 실제로 그렇게 위젯 시간표가 한 번도 안 들어왔습니다.

Dev 변형(`APP_VARIANT=development`)으로 만든 앱은 아무 설정 없이 테스트 포털을 띄웁니다.
운영 패키지로 만든 개발 빌드에서 잠깐 다른 포털을 띄우려면 `.env.local`에 지정합니다.
이 값은 `__DEV__` 번들(Metro 개발 서버)에서만 쓰이고 릴리스 번들과 OTA에서는 무시됩니다:

```bash
EXPO_PUBLIC_ROOT_URL=https://unidorm-test.pages.dev
```

`EXPO_PUBLIC_API_BASE_URL`은 표에 없는 호스트(로컬 웹 개발 서버 등)에서만 쓰이고,
알려진 호스트와 어긋나게 설정돼 있으면 무시하고 경고를 남깁니다.

포털 URL 자체(`ROOT_URL`, `PORTAL_HOST`, 딥링크 허용 호스트)는
`src/webview/constants.ts`에 있습니다. `app.json`의 `ios.associatedDomains` /
`android.intentFilters`, 그리고 웹 저장소가 서빙하는 도메인 연결 파일과 **함께**
맞춰야 하는 값입니다.

---

## 4. 검증 (lint · 타입체크 · 테스트)

```bash
npm run lint        # expo lint (eslint 9)
npm run typecheck   # tsc --noEmit
npm test            # jest
```

현재 **13개 스위트 / 128개 테스트**가 있습니다. 테스트 대상은 셸의 순수 로직
(브릿지 파싱, 경로 정규화, 뒤로가기 정책 결정, 알림·딥링크·공유 인텐트 →
목적지 매핑, 서브페이지 스택 조회, 다운로드 파일명 추출, 세션 스냅샷 직렬화)
입니다. 이 로직들이 React/네이티브 모듈에 의존하지 않도록 분리해 둔 덕분에
시뮬레이터 없이 검증됩니다.

tsc와 eslint는 서브모듈의 자체 저장소 파일은 건너뜁니다(`tsconfig.json`의
`exclude`, `eslint.config.js`의 `ignores: ["packages/**"]`). 우리가 실제로
import하는 소스만 import 추적을 통해 타입체크됩니다.

---

## 5. 브릿지 계약 다루기

`packages/unidorm-bridge`는 npm 패키지도 서브모듈도 아니고, 이 저장소에 들어 있는
원본 소스를 **직접 컴파일**합니다(`WebViewContainer.tsx`의 상대 경로 import).
`UNIDorm-web`은 같은 경로에 복사본을 둡니다.

- `zod`가 이 저장소의 **직접 의존성**인 이유가 이것입니다 — 브릿지의
  `messages.ts`가 zod를 import하고, 그 소스가 앱 안에서 컴파일됩니다.
- **계약을 바꿀 때**: 여기 `packages/unidorm-bridge/src`를 고친 뒤
  `messages.ts`, `channel.ts`, `adapters/web.ts`를 `UNIDorm-web`의
  `packages/unidorm-bridge/src`로 복사하고, 그쪽 README의 기준 커밋을 갱신합니다.
- 브릿지 소스는 **두 소비자의 strict tsconfig 양쪽에서** 컴파일되어야 합니다
  (예: 웹의 `noUnusedLocals`).

---

## 6. 배포 파이프라인

`unidorm-app`은 **`development` / `production` 2단계 환경**(`preview` 미사용)으로 운영하며,
배포 경로를 역할별로 분리합니다. EAS Build는 사용하지 않고, EAS는 OTA(`eas update`)에만 사용합니다.

| 영역 | 도구 | 설정 파일 |
| --- | --- | --- |
| CI 검증 및 자동 OTA 배포 | GitHub Actions | `.github/workflows/ci.yml`, `ota-dev.yml`, `ota-prod.yml`, `ota-reusable.yml` |
| iOS / Android 네이티브 빌드 | Codemagic (`mac_mini_m2`) | `codemagic.yaml` |
| 로컬 수동 빌드 · OTA | npm scripts | `scripts/build-android.js`, `scripts/publish-ota.js` |

### GitHub Actions — CI 검증 및 자동 OTA

| 워크플로우 | 트리거 | 동작 |
| --- | --- | --- |
| `ci.yml` | PR, `main`/`dev` 푸시 | `check:deps` → `lint` → `typecheck` → `test` |
| `ota-dev.yml` | `dev` 푸시, 수동 실행 | `ota-reusable.yml`로 `development` 채널 OTA 발행 |
| `ota-prod.yml` | `main` 푸시, 수동 실행 | `ota-reusable.yml`로 `production` 채널 OTA 발행 |

`ota-reusable.yml`은 4단계 가드를 거칩니다.

1. **발행 자격 판별 (`scripts/check-ota-eligibility.js`)**
   - 커밋 메시지에 `[skip ota]` 또는 `[ota skip]`이 있으면 건너뜀
   - `app.json`, `app.config.*`, `eas.json`, `plugins/`(테스트 제외), `modules/`, `android/`, `ios/`, Firebase 설정 파일 변경 시 차단 (네이티브 빌드 필요)
   - `package.json`의 `dependencies` 변경 시 차단 (`devDependencies`/`scripts` 변경은 통과)
   - `docs/`, `*.md`, `.github/`, `codemagic.yaml`, `scripts/`, 테스트 파일 등 비런타임 변경만 있으면 건너뜀
   - 수동 실행(`workflow_dispatch`) 시 `dry_run`(번들 검증만), `force_ota`(가드 무시 강제 발행) 지원
2. **`EXPO_TOKEN` 확인** (`dry_run`이 아닐 때)
3. **코드 검증**: `check:deps` → `lint` → `typecheck` → `test`
4. **번들 생성·검증 및 게시 (`scripts/publish-ota.js`)**
   - `APP_VARIANT`를 채널에 맞추고 `npx expo export --clear --platform all`로 캐시 없이 번들 생성
   - Android/iOS `.hbc` 번들에 런타임 웹뷰 주소 분기 마커(`ExpoApplication`, `https://unidorm.inuappcenter.kr`, `https://unidorm-test.pages.dev`)가 모두 들어 있는지 확인
   - 검증을 통과한 번들을 `eas-cli update --skip-bundler`로 게시

### 버전을 올리면 왜 네이티브 빌드가 필요한가

`app.json`의 `runtimeVersion.policy: "appVersion"` 때문에, OTA는 **자신이 발행된
시점의 `expo.version`과 같은 버전으로 설치된 바이너리에만** 도달합니다.
`version`을 올린 뒤에는 새 네이티브 빌드가 배포되기 전까지 해당 OTA가 기존 사용자에게
전달되지 않습니다.

### Codemagic — iOS / Android 네이티브 수동 빌드

`codemagic.yaml`에 5개 수동 워크플로우(`mac_mini_m2`)가 정의되어 있습니다.
모두 `expo prebuild --clean` 이후 Xcode / Gradle로 직접 빌드합니다.

| 워크플로우 | 대상 (`APP_VARIANT`) | 빌드 번호 / 버전 코드 | 산출물 및 제출 방식 |
| --- | --- | --- | --- |
| `ios-dev-testflight` | `development` | `EXPO_IOS_BUILD_NUMBER = BUILD_NUMBER + 15` | IPA + dSYM 업로드 → **TestFlight 자동 제출** |
| `ios-prod-appstore` | `production` | `EXPO_IOS_BUILD_NUMBER = BUILD_NUMBER + 15` | IPA + dSYM 업로드 → **TestFlight 자동 제출** (스토어 심사는 수동) |
| `ios-dev-adhoc` | `development` | `app.json` 기본값 | Ad-Hoc 서명 IPA 아티팩트 |
| `android-dev-apk` | `development` | `EXPO_ANDROID_VERSION_CODE = app.json + BUILD_NUMBER` | `arm64-v8a` APK(`unidorm-dev-arm64.apk`) 아티팩트 |
| `android-prod-aab` | `production` | Play 최신값 `+ 1` (시크릿 미등록 시 `app.json + BUILD_NUMBER`) | `armeabi-v7a,arm64-v8a` AAB/APK 아티팩트 + **Play `internal` 트랙 자동 제출**(시크릿 등록 시) |

- `android-prod-aab`에서 `GOOGLE_PLAY_SERVICE_ACCOUNT_CREDENTIALS`가 등록되지 않은 경우에는
  빌드를 실패시키지 않고 자동 제출 단계만 건너뜁니다. 이때는 아티팩트 `unidorm-prod.aab`를
  Play Console에 수동으로 업로드하면 됩니다.
- 프로덕션 승격은 iOS(TestFlight)와 Android(Play `internal`) 모두 실기기 확인 후 각 스토어 콘솔에서 수동으로 진행합니다.

### 운영 / 개발 변형 분리

개발 변형은 `APP_VARIANT=development`로 빌드하며(`app.config.js`), 운영 앱과 한 기기에 나란히 설치할 수 있도록 아래 값이 모두 다릅니다.

| | 운영 (`production`) | 개발 (`development`) |
| --- | --- | --- |
| iOS bundle ID | `com.inuappcenter.unidorm` | `com.inuappcenter.unidorm.dev` |
| Android package | `com.hjunieee.inudormitory` | `com.hjunieee.inudormitory.dev` |
| 앱 아이콘 | `assets/expo.icon` / `android-icon-foreground.png` | `assets/icon-dev.icon` / `android-icon-foreground-dev.png` |
| associated domain (딥링크) | `unidorm.inuappcenter.kr` | `unidorm-test.pages.dev` |
| URL scheme | `unidormapp` | `unidormappdev` |
| 홈 화면 표시 이름 | 유니돔 | 유니돔 Dev |
| Firebase 설정 | `GoogleService-Info.plist` / `google-services.json` | `GoogleService-Info-Dev.plist` / `google-services-dev.json` |
| OTA 채널 | `production` | `development` |

`EXPO_ANDROID_VERSION_CODE`(양의 정수)와 `EXPO_IOS_BUILD_NUMBER` 환경변수를 넘기면 `app.config.js`에서 `app.json`의 기본값을 덮어씁니다. 잘못된 값이 들어오면 `app.json`의 `versionCode`로 폴백합니다.

### 로컬 수동 빌드 · OTA

```bash
npm run build:android:prod   # 프로덕션 AAB & APK 생성 및 번들 검증
npm run build:android:dev    # 개발용 arm64 APK 생성
npm run ota:prod             # production 채널 OTA 게시
npm run ota:dev              # development 채널 OTA 게시
```

로컬 Android 릴리스 서명 값은 환경변수 또는 gitignore 대상인 `.android-release.env.local`에서 읽습니다.

### 필요한 시크릿 / 환경변수

**GitHub Actions Secrets**

| 시크릿 | 용도 |
| --- | --- |
| `EXPO_TOKEN` | EAS Update(`ota-dev.yml`, `ota-prod.yml`) 발행 |

**Codemagic 환경변수 그룹**

| 그룹 | 변수 | 용도 |
| --- | --- | --- |
| `ios_signing` | `NODE_AUTH_TOKEN` (또는 `NPM_TOKEN`) | `@inu-appcenter` GitHub Packages 설치 (`read:packages`) |
| `ios_signing` | `CERTIFICATE_PRIVATE_KEY` | Apple 코드 사이닝 인증서 개인키 |
| `android_signing` | `GOOGLE_SERVICES_DEV_JSON_BASE64` | 개발용 `google-services-dev.json` (base64) |
| `android_signing` | `GOOGLE_SERVICES_JSON_BASE64` | 운영용 `google-services.json` (base64) |
| `android_signing` | `ANDROID_KEYSTORE_BASE64` | `unidorm.jks` 키스토어 (base64) |
| `android_signing` | `ANDROID_RELEASE_STORE_PASSWORD`, `ANDROID_RELEASE_KEY_ALIAS`, `ANDROID_RELEASE_KEY_PASSWORD` | Android 릴리스 서명 자격증명 |
| `android_signing` (선택) | `GOOGLE_PLAY_SERVICE_ACCOUNT_CREDENTIALS` | Play `versionCode` 조회 및 `internal` 트랙 자동 제출용 서비스 계정 JSON |

---

## 7. iOS 릴리스 보조 스크립트

`scripts/` 아래 네 개의 스크립트가 App Store Connect API를 직접 호출합니다
(의존성 없이 `node:crypto`로 RS256 JWT를 서명).

| 스크립트 | 하는 일 |
| --- | --- |
| `ios-next-build-number.js` | 이미 업로드된 최대 `CFBundleVersion` 조회 → +1을 stdout으로. CI가 prebuild 직전에 실행해 `EXPO_IOS_BUILD_NUMBER`로 넘기고, `app.config.js`가 `app.json` 값 대신 그걸 씁니다. buildNumber 중복(-19232 DUPLICATE) 거부를 막고, 커밋마다 손으로 올리던 작업을 없앴습니다. |
| `ios-check-provisioning-access.js` | 지금의 API 키가 capability 수정/프로파일 재발급 권한(Admin 롤)을 갖는지, 실제 App ID는 건드리지 않고 검증 |
| `ios-reissue-provisioning-profile.js` | App ID에 Associated Domains capability를 켜고 프로파일 재발급 (idempotent). 수동 서명이라 capability를 추가해도 기존 프로파일에는 반영되지 않기 때문에 필요 |
| `ios-cert-revoke.js` | 서명 인증서 조회/해지. 자동 서명 시절 CI가 매 실행마다 만들고 버린 인증서가 계정 한도를 채운 적이 있어 남겨둔 정리용 도구 |

---

## 8. 푸시 알림 테스트

FCM 콘솔은 임의의 `data` 키를 실을 수 없어서, 탭 라우팅 QA는 HTTP v1 API로
직접 발송해야 합니다.

```bash
node scripts/send-test-push.js --list                       # 시나리오 목록
node scripts/send-test-push.js general --token <FCM_TOKEN>  # 발송
```

서비스 계정 키는 `--key` 또는 `GOOGLE_APPLICATION_CREDENTIALS` 환경변수로
넘깁니다 (Firebase 콘솔 → 프로젝트 설정 → 서비스 계정 → 새 비공개 키).
시나리오는 서버의 `FcmMessageType` enum과 같은 이름을 쓰고, 각 시나리오는 클라이언트가
어떤 `NavIntent`로 판정해야 하는지를 기대값으로 갖고 있습니다.

### 딥링크 페이로드 규격

알림 `data`에 아래 키 중 하나를 실으면 해당 포털 경로로 이동합니다.

| 키 | 예시 |
| --- | --- |
| `path` | `/timetable` |
| `route` | `/bus` |
| `link` | 포털 전체 URL |

메인 탭 경로면 루트 웹뷰의 SPA를 그 경로로 이동시키고, 그 외에는 네이티브
서브페이지를 push하며, 허용 목록(`PUSH_EXTERNAL_HOSTS`)에 있는 외부 호스트면
인앱 브라우저로 넘깁니다. 그 외 호스트는 무시합니다 — 알림 페이로드는 신뢰
경계 밖이라, 임의 URL을 열게 만들 수 없어야 합니다.

---

## 9. 디버깅 도구

### 웹뷰 컨트롤러 (개발 빌드 전용)

기기를 흔들거나 세 손가락 롱프레스로 Expo 개발자 메뉴를 열면 웹뷰 컨트롤러 항목들이
있습니다(`src/webview/devMenu.ts`).

- 현재 스택 / 세션(로그인 여부, FCM 토큰) 조회
- 임의 URL 로드 — 보안 가드가 평소 외부 브라우저로 넘기는 URL도 이때는 허용
- 세션 스냅샷 저장/복원 — 어떤 포털 페이지가 스택에 열려 있는지를 디스크에
  JSON으로 남겼다가 되살립니다 (`src/webview/sessionStore.ts`)

인앱 컨트롤러 패널(`WebViewControllerPanel.tsx`)에서도 같은 기능을 씁니다.

### 웹 콘솔 릴레이 (개발 빌드 전용)

Safari/Chrome 원격 인스펙터는 붙는 타이밍이 불안정해서, 개발 빌드에서는 웹
컨텍스트의 `console.*`와 uncaught 에러를 네이티브(Metro) 로그로 중계합니다
(`src/webview/webConsole.ts`).

이 릴레이는 일부러 브릿지 채널을 타지 않습니다. 개발 도구일 뿐 네이티브↔웹
계약이 아니고, 계약에 넣으면 저장소 두 개의 스키마 bump를 강요하게 되기
때문입니다. 대신 자체 마커 키를 달고 `onMessage`에서 채널보다 먼저 걷어냅니다.

---

## 10. 런타임 권한

| 권한 | 요청 시점 |
| --- | --- |
| 알림 | 첫 실행. Android 13+는 `POST_NOTIFICATIONS`를 `react-native-permissions`로 명시 요청, iOS는 Firebase messaging을 통해 APNs 프롬프트 |
| 카메라 | 별도 프라이밍 없음 — 두 웹뷰 엔진 모두 `getUserMedia` 호출 시점에 OS에 직접 요청 |
| 위치 | **지연 프라이밍** — 페이지가 실제로 `navigator.geolocation`을 호출한 첫 순간에 앱 레벨 권한을 요청하고, 앱 세션당 한 번만 합니다. iOS WKWebView의 geolocation은 앱 레벨 승인이 선행되어야 동작합니다 |

`app.json`의 `iosPermissions` 목록이 어떤 권한 핸들러 pod을 컴파일할지
결정합니다. 프라이밍 시점을 바꾸려면
`src/components/WebViewContainer.tsx`의 `primeLocationPermission`을 보세요.
