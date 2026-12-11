#!/usr/bin/env node
/**
 * Android 자동 빌드 및 검증 스크립트 (Production / Development)
 *
 * 사용법:
 *   npm run build:android:prod  # 프로덕션 AAB & APK 생성 및 무결성 검증
 *   npm run build:android:dev   # 개발용 Standalone APK 생성 ("유니돔 Dev", dev 패키지 및 아이콘)
 */

/* global __dirname */
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const rootDir = path.resolve(__dirname, '..');
const parentDir = path.resolve(rootDir, '..');
const androidDir = path.resolve(rootDir, 'android');
const envLocalPath = path.resolve(rootDir, '.env.local');

const releaseSigningEnvPath = path.resolve(rootDir, '.android-release.env.local');
const RELEASE_SIGNING_KEYS = [
  'ANDROID_RELEASE_STORE_PASSWORD',
  'ANDROID_RELEASE_KEY_ALIAS',
  'ANDROID_RELEASE_KEY_PASSWORD',
];

/**
 * 릴리스 서명 값은 저장소에 두지 않는다. 환경 변수가 있으면 그 값을, 없으면
 * git이 무시하는 `.android-release.env.local`(KEY=VALUE 줄)의 값을 쓴다.
 * scripts/android-release.sh 와 같은 파일을 읽는다.
 */
function loadReleaseSigningEnv(baseEnv) {
  const fromFile = {};
  if (fs.existsSync(releaseSigningEnvPath)) {
    for (const rawLine of fs.readFileSync(releaseSigningEnvPath, 'utf8').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).replace(/^export\s+/, '').trim();
      const value = line.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
      fromFile[key] = value;
    }
  }

  const resolved = {};
  const missing = [];
  for (const key of RELEASE_SIGNING_KEYS) {
    const value = baseEnv[key] || fromFile[key];
    if (value) resolved[key] = value;
    else missing.push(key);
  }
  if (missing.length > 0) {
    throw new Error(
      `릴리스 서명 값이 없습니다: ${missing.join(', ')}\n` +
        `${releaseSigningEnvPath} 에 KEY=VALUE 형식으로 적거나 환경 변수로 넘겨 주세요.`,
    );
  }
  return resolved;
}

const isProd = process.argv.includes('--prod');
const isDev = process.argv.includes('--dev');

if (!isProd && !isDev) {
  console.error('❌ 모드를 지정해주세요: --prod 또는 --dev');
  process.exit(1);
}

const mode = isProd ? 'production' : 'development';
console.log(`\n🚀 [UNIDORM] Android ${mode.toUpperCase()} 빌드 파이프라인 가동\n`);

// 1. 캐시 및 환경 정리
console.log('🧹 [1/5] 빌드 캐시 및 환경 파일 정리...');
if (fs.existsSync(envLocalPath)) {
  fs.unlinkSync(envLocalPath);
}

// 2. 모드별 환경 구성
// 웹뷰 주소는 앱 ID로 정해지므로(src/webview/rootUrl.ts) APP_VARIANT만 맞추면 된다.
// dev 변형(com.hjunieee.inudormitory.dev)은 unidorm-test.pages.dev, 운영은 unidorm.inuappcenter.kr.
const env = { ...process.env };
env.APP_VARIANT = isProd ? 'production' : 'development';
delete env.EXPO_PUBLIC_ROOT_URL;

if (isProd) {
  console.log('🔒 [2/5] 프로덕션 환경 설정 (패키지: com.hjunieee.inudormitory)');
  const keystorePath = path.resolve(parentDir, 'unidorm.jks');
  if (!fs.existsSync(keystorePath)) {
    throw new Error(`릴리스 키스토어를 찾을 수 없습니다: ${keystorePath}`);
  }
  env.ANDROID_RELEASE_STORE_FILE = keystorePath;
  Object.assign(env, loadReleaseSigningEnv(env));
} else {
  console.log('🧪 [2/5] 개발 환경 설정 (패키지: com.hjunieee.inudormitory.dev, App Name: 유니돔 Dev)');
}

try {
  // 3. Prebuild 실행 (모드별 아이콘, 패키지명, 앱 라벨, firebase 동기화)
  console.log('🔨 [3/5] Expo Prebuild 실행 (네이티브 프로젝트 동기화)...');
  const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const prebuildResult = spawnSync(npx, ['expo', 'prebuild', '--clean', '--platform', 'android'], {
    cwd: rootDir,
    env,
    stdio: 'inherit',
    shell: true,
  });

  if (prebuildResult.status !== 0) {
    throw new Error(`Expo Prebuild 실패 (종료 코드: ${prebuildResult.status})`);
  }

  // Windows 환경에서 Expo 56 기본 Gradle 9.3.1이 react-native-worklets Groovy 클로저
  // 데코레이션 중 NoClassDefFoundError를 유발하므로 검증된 8.13으로 고정합니다.
  if (process.platform === 'win32') {
    const wrapperPropsPath = path.resolve(androidDir, 'gradle/wrapper/gradle-wrapper.properties');
    if (fs.existsSync(wrapperPropsPath)) {
      const wrapperProps = fs.readFileSync(wrapperPropsPath, 'utf8');
      const patchedProps = wrapperProps.replace(
        /gradle-9\.3\.1-bin\.zip/g,
        'gradle-8.13-bin.zip'
      );
      if (patchedProps !== wrapperProps) {
        fs.writeFileSync(wrapperPropsPath, patchedProps, 'utf8');
        console.log('🔧 [3.5/5] Windows 호환을 위해 Gradle Wrapper를 8.13으로 고정했습니다.');
      }
    }
  }

  // 4. Gradle 빌드 실행
  console.log('⚙️  [4/5] Gradle 빌드 실행...');
  const gradlew = process.platform === 'win32' ? '.\\gradlew.bat' : './gradlew';
  const gradleArgs = isProd
    ? ['bundleRelease', 'assembleRelease', '-PreactNativeArchitectures=armeabi-v7a,arm64-v8a']
    : ['assembleRelease', '-PreactNativeArchitectures=arm64-v8a'];

  if (process.env.GRADLE_USER_HOME) {
    gradleArgs.unshift('-g', process.env.GRADLE_USER_HOME);
  }

  const buildResult = spawnSync(gradlew, gradleArgs, {
    cwd: androidDir,
    env,
    stdio: 'inherit',
    shell: true,
  });

  if (buildResult.status !== 0) {
    throw new Error(`Gradle 빌드 실패 (종료 코드: ${buildResult.status})`);
  }

  // 5. 번들 무결성 사후 검증: 웹뷰 주소를 실행 중에 앱 ID로 고르는 번들인지 확인한다.
  // (두 주소가 모두 들어 있는 것이 정상이다. 어느 쪽을 띄울지는 설치된 앱이 정한다.)
  console.log('🔍 [5/5] 번들 무결성 사후 검증 (Sanity Assertion)...');
  const bundleAssetsDir = path.resolve(androidDir, 'app/build/generated/assets/react/release');
  const bundleFile = path.resolve(bundleAssetsDir, 'index.android.bundle');
  if (fs.existsSync(bundleFile)) {
    const bundleContent = fs.readFileSync(bundleFile).toString('latin1');
    const missing = [
      'ExpoApplication',
      'https://unidorm.inuappcenter.kr',
      'https://unidorm-test.pages.dev',
    ].filter((marker) => !bundleContent.includes(marker));
    if (missing.length > 0) {
      throw new Error(`❌ [치명적 결함] 번들에 ${missing.join(', ')}이 없습니다. 웹뷰 주소를 앱 ID로 고르지 못합니다.`);
    }
    console.log('   ✅ 웹뷰 주소를 앱 ID로 고르는 번들 확인');
  } else {
    console.warn(`   ⚠️ [경고] 번들을 찾지 못해 검증을 건너뜁니다: ${bundleFile}`);
  }

  // 6. 산출물 복사
  if (isProd) {
    const aabSource = path.resolve(androidDir, 'app/build/outputs/bundle/release/app-release.aab');
    const apkSource = path.resolve(androidDir, 'app/build/outputs/apk/release/app-release.apk');
    fs.copyFileSync(aabSource, path.resolve(parentDir, 'unidorm-prod.aab'));
    fs.copyFileSync(apkSource, path.resolve(parentDir, 'unidorm-prod.apk'));
    fs.copyFileSync(aabSource, path.resolve(rootDir, 'unidorm-prod.aab'));
    fs.copyFileSync(apkSource, path.resolve(rootDir, 'unidorm-prod.apk'));
    console.log('\n🎉 [성공] 프로덕션 빌드 완료: unidorm-prod.aab, unidorm-prod.apk\n');
  } else {
    const apkSource = path.resolve(androidDir, 'app/build/outputs/apk/release/app-release.apk');
    fs.copyFileSync(apkSource, path.resolve(parentDir, 'unidorm-dev-arm64.apk'));
    fs.copyFileSync(apkSource, path.resolve(rootDir, 'unidorm-dev-arm64.apk'));
    console.log('\n🎉 [성공] 개발용 빌드 완료: unidorm-dev-arm64.apk\n');
  }

} finally {
  // 빌드 도중 누가 만들었더라도 다음 빌드에 남지 않게 한다.
  if (fs.existsSync(envLocalPath)) {
    fs.unlinkSync(envLocalPath);
    console.log('🧹 .env.local 파일 정리 완료');
  }
}
