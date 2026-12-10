# 유니돔 앱 (UNIDorm App)

인천대학교 기숙사 공식 모바일 포털 애플리케이션 (React Native / Expo SDK 56)

---

## 🛠️ Android 빌드 가이드라인

웹뷰가 띄우는 포털 주소는 빌드할 때의 환경 변수가 아니라 **설치된 앱의 Application ID**로 정해집니다
(`src/webview/rootUrl.ts`). Dev 변형(`.dev`)은 테스트 포털, 그 외는 운영 포털을 띄우므로 빌드에서는
`APP_VARIANT`만 맞으면 됩니다. 빌드는 아래 npm 스크립트를 사용하세요.

### 1. 프로덕션 빌드 (Google Play 스토어 배포용)
```bash
npm run build:android:prod
```
- **운영 서버 URL**: `https://unidorm.inuappcenter.kr`
- **Application ID**: `com.hjunieee.inudormitory`
- **서명 키**: `unidorm.jks` 자동 서명
- **산출물**: `unidorm-prod.aab` (스토어 콘솔 업로드용), `unidorm-prod.apk` (기기 테스트용)
- **자동 검증(Assertion)**: 컴파일된 JS 번들이 포털 주소를 Application ID로 고르는 코드인지(두 주소와 `ExpoApplication` 조회가 모두 들어 있는지) 확인하고, 아니면 빌드를 중단합니다.

### 2. 개발(Dev) 단독 빌드
```bash
npm run build:android:dev
```
- **테스트 서버 URL**: `https://unidorm-test.pages.dev`
- **Application ID**: `com.hjunieee.inudormitory.dev` (정식 앱과 별도로 기기에 나란히 설치 가능)
- **앱 이름**: `유니돔 Dev` (Dev 전용 뱃지 아이콘)
- **산출물**: `unidorm-dev-arm64.apk`
- **포털 주소**: 별도 설정 없이 Application ID(`.dev`)로 테스트 포털을 띄웁니다.
