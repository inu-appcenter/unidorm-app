<div align="center">

<img src="docs/images/logo-icon.png" width="88" alt="유니돔 아이콘" />

# 유니돔 앱

인천대학교 기숙사 포털 **유니돔**의 iOS·Android 앱입니다.<br />
화면은 [UNIDorm-web](https://github.com/inu-appcenter/UNIDorm-web)을 웹뷰로 띄우고, 푸시·딥링크·토큰 보관·뒤로가기처럼 웹이 못 하는 일을 네이티브가 맡습니다.

![Expo](https://img.shields.io/badge/Expo_56-000020?style=flat-square&logo=expo&logoColor=white)
![React Native](https://img.shields.io/badge/React_Native_0.85-20232A?style=flat-square&logo=react&logoColor=61DAFB)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white)
![Firebase](https://img.shields.io/badge/FCM-FFCA28?style=flat-square&logo=firebase&logoColor=black)

</div>

<br />

<table>
  <tr>
    <td align="center" width="33%"><img src="docs/images/onboarding-language.png" alt="언어 선택" /></td>
    <td align="center" width="33%"><img src="docs/images/onboarding-home.png" alt="사생증과 공지" /></td>
    <td align="center" width="33%"><img src="docs/images/onboarding-roommate.png" alt="룸메이트 찾기" /></td>
  </tr>
  <tr>
    <td align="center"><sub>언어 선택 (한국어·영어·중국어·베트남어)</sub></td>
    <td align="center"><sub>모바일 사생증, 생활원 공지</sub></td>
    <td align="center"><sub>생활 습관으로 룸메이트 찾기</sub></td>
  </tr>
</table>

## 왜 웹뷰 셸인가

유니돔의 기능(사생증, 공지, 룸메이트 매칭, 민원, 채팅, 공동구매)은 웹에서 매주 바뀝니다. 기능마다 네이티브로 다시 만들면 스토어 심사를 기다려야 하니, 화면은 웹 하나로 두고 앱은 웹이 할 수 없는 일만 맡습니다.

| 네이티브가 맡는 일 | 구현 |
|---|---|
| 푸시 알림 | FCM 토큰을 서버에 등록하고, 알림을 누르면 알림 종류(채팅, 공지, 민원 등)에 맞는 화면으로 이동 |
| 딥링크 | 유니돔 링크를 앱 안의 해당 화면으로 연결 |
| 로그인 유지 | 토큰을 SecureStore에 보관하고, 만료되면 네이티브가 갱신해 웹에 다시 전달 |
| 화면 전환 | 하위 화면마다 웹뷰를 새로 띄워 OS 기본 슬라이드와 스와이프 뒤로가기 사용 |
| 뒤로가기 | 웹이 모달·시트를 먼저 닫을지 판단하고, 닫을 게 없을 때만 화면을 빠져나감 |
| 기타 | 공유 시트, 파일 다운로드, 권한 요청, 스토어 업데이트 안내, OTA 업데이트 |

## 구조

```mermaid
flowchart LR
    subgraph App["유니돔 앱 (Expo)"]
        R["루트 웹뷰<br/>메인 탭"]
        S1["하위 웹뷰"]
        S2["하위 웹뷰"]
        N["네이티브<br/>FCM · SecureStore · 딥링크"]
    end
    R -- "navigateTo" --> S1 --> S2
    R <-- "unidorm-bridge<br/>(zod 스키마)" --> N
    S1 <--> N
    App -- "HTTPS" --> W["UNIDorm-web"]
```

**다중 웹뷰 스택.** 메인 탭은 항상 떠 있는 루트 웹뷰 하나가 맡고, 공지 상세나 채팅방 같은 하위 화면은 expo-router native-stack에 새 웹뷰로 올립니다. 처음에는 웹뷰를 미리 데워 두고 재사용하는 풀을 만들었지만, 실제로 재사용되는 비율이 거의 없었고 Android에서 JS로 웹뷰를 움직일 때 화면이 반쯤 하얗게 깜빡였습니다. 그래서 OS가 합성하는 native-stack 전환으로 바꿨습니다. 측정해 보니 하위 화면을 매번 새로 불러와도 비용이 크지 않았습니다. 과정은 [`docs/tier3-warm-webview-pool.md`](docs/tier3-warm-webview-pool.md)에 남겨 두었습니다.

**브릿지 계약.** 웹과 앱이 주고받는 메시지는 [`packages/unidorm-bridge`](packages/unidorm-bridge)에 zod 스키마로 정의합니다. 원본은 이 저장소에 있고, UNIDorm-web은 같은 소스를 복사해 씁니다. 양쪽이 같은 스키마로 메시지를 검증하므로 모양이 다른 메시지는 받는 쪽에서 걸러집니다. 화면 이동(`navigateTo`), 토큰 동기화와 갱신, 웹뷰 간 상태 동기화(`broadcastSyncMessage`), 알림 열기, 뒤로가기 판단(`checkBack` / `backResult`), 공유, 앱 업데이트 요청 등이 있습니다. 앱은 지원하는 메시지 목록(`bridgeCapabilities`)을 먼저 알려서, 옛 버전 앱에서도 웹이 없는 기능을 부르지 않게 합니다.

**학사 정보 조회.** 인천대 포털에서 학적 정보를 가져올 때는 서버가 학생 비밀번호를 받지 않도록, 기기 안의 숨은 웹뷰에서 포털에 로그인하고 원본 응답만 넘깁니다. 포털 계정은 SecureStore에 저장하고, 실행 로직은 다른 인천대 서비스와 함께 쓰는 [`@inu-appcenter/inu-action-core`](https://github.com/inu-appcenter/inu-action-core)를 씁니다.

## 프로젝트 구조

```
src
├── app              # expo-router: 루트(index), 하위 웹뷰(webview), 네이티브 인텐트
├── components
│   ├── WebViewContainer.tsx   # 웹뷰 하나 = 스택 한 칸. 루트/하위 공통
│   └── webview/               # 브릿지 핸들러, 토큰 동기화, 뒤로가기, 권한 등 훅
├── webview          # 브릿지 채널, 뒤로가기 정책, 세션 저장, 주입 스크립트
├── push             # FCM 수신, 알림 → 화면 경로 변환
├── links            # 딥링크 해석
├── native           # 토큰 저장소, 다운로드, 공유, 권한, 업데이트 확인
├── agent            # 포털 계정 보관, 숨은 웹뷰 학사 조회, 에이전트 액션 실행
└── share            # 공유 시트로 받은 성적표 텍스트를 학점 계산기로 연결
packages/unidorm-bridge   # 웹 ↔ 앱 메시지 스키마 (zod)
modules                   # 로컬 Expo 모듈: 네이티브 다이얼로그, 시스템 제스처 영역
plugins                   # config plugin: 알림 채널, 서명, Dev 앱 이름 등
```

## 시작하기

네이티브 모듈과 Firebase를 쓰기 때문에 Expo Go로는 실행되지 않고 개발 빌드가 필요합니다.

```bash
git clone https://github.com/inu-appcenter/unidorm-app.git
npm install
npx expo prebuild
npx expo run:android   # 또는 run:ios
```

Firebase 설정 파일, 환경 변수, 배포 파이프라인, 푸시 테스트 방법은 [`docs/development.md`](docs/development.md)에 정리돼 있습니다.

### Android 빌드

운영과 개발 빌드는 스크립트로 나눕니다. 웹뷰가 띄우는 서버는 빌드할 때의 환경 변수가 아니라 **설치된 앱의 패키지 ID**로 정해지므로(`src/webview/rootUrl.ts`), 스크립트가 `APP_VARIANT`만 맞춰 주면 됩니다.

| 명령어 | 서버 | 패키지 ID | 산출물 |
|---|---|---|---|
| `npm run build:android:prod` | `unidorm.inuappcenter.kr` | `com.hjunieee.inudormitory` | `unidorm-prod.aab`, `unidorm-prod.apk` |
| `npm run build:android:dev` | `unidorm-test.pages.dev` | `com.hjunieee.inudormitory.dev` | `unidorm-dev-arm64.apk` |

- 두 빌드 모두 JS 번들이 서버를 패키지 ID로 고르는 코드인지(두 주소와 `ExpoApplication` 조회가 모두 들어 있는지) 확인하고, 아니면 중단합니다.
- 개발 빌드는 이름이 `유니돔 Dev`이고 패키지 ID가 달라 운영 앱과 같이 설치할 수 있습니다.

### 검증

```bash
npm run lint
npm run typecheck
npm test
```

## 문서

| 문서 | 내용 |
|---|---|
| [`docs/development.md`](docs/development.md) | 로컬 실행, 환경 변수, 배포, 푸시 테스트, 디버깅 도구 |
| [`docs/back-navigation-policy.md`](docs/back-navigation-policy.md) | 웹과 앱이 뒤로가기를 나눠 판단하는 규칙 |
| [`docs/tier3-warm-webview-pool.md`](docs/tier3-warm-webview-pool.md) | 웜 웹뷰 풀 설계와 측정 기록 |
| [`docs/push-notification-routing/`](docs/push-notification-routing) | 알림 종류별 이동 경로 |

## 관련 저장소

| 저장소 | 역할 |
|---|---|
| [UNIDorm-web](https://github.com/inu-appcenter/UNIDorm-web) | 앱이 띄우는 웹 화면 |
| [inu-action-core](https://github.com/inu-appcenter/inu-action-core) | 포털·도서관 등 학교 서비스 액션 실행기 |

<br />

<div align="center">
  <sub>인천대학교 앱센터 · <a href="https://github.com/inu-appcenter">inu-appcenter</a></sub>
</div>
