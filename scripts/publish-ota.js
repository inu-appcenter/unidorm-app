#!/usr/bin/env node
/* global __dirname */
/**
 * EAS Update(OTA) 게시 스크립트 (production / development)
 *
 * 사용법:
 *   npm run ota:prod                          # production 채널, 메시지는 마지막 커밋 제목
 *   npm run ota:dev                           # development 채널("유니돔 Dev" 빌드)
 *   npm run ota:prod -- --message "설명"      # 메시지 지정
 *   npm run ota:prod -- --dry-run             # 번들만 만들고 검증, 게시하지 않음
 *   npm run ota:dev -- --allow-dirty          # 커밋하지 않은 변경을 포함해 게시(개발 채널 테스트용)
 *
 * `eas update`를 그대로 쓰지 않는 이유:
 *  - 웹뷰 주소는 이제 번들이 아니라 설치된 앱이 정한다(src/webview/rootUrl.ts: 네이티브 앱 ID,
 *    expo-application이 없는 구 바이너리는 네이티브 OTA 채널). 그래서 주소를 환경 변수로
 *    넣지 않는다. 대신 채널마다 APP_VARIANT를 맞춰, 업데이트 매니페스트(Constants.expoConfig의
 *    scheme 등)가 그 채널의 앱과 같게 한다.
 *  - Metro 변환 캐시는 환경 변수가 바뀌어도 재사용된다(2026-12-10 테스트 주소가 든 운영 번들이
 *    만들어진 원인). 주소와는 무관해졌지만 다른 EXPO_PUBLIC_* 값이 남지 않게 항상 --clear로 만든다.
 *  - 만든 번들이 실행 중에 주소를 고르는 코드인지 확인한 뒤, 그 번들을 --skip-bundler로 게시한다.
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const rootDir = path.resolve(__dirname, '..');
const envLocalPath = path.resolve(rootDir, '.env.local');

const CHANNELS = {
  production: { appVariant: 'production' },
  development: { appVariant: 'development' },
};

/**
 * 실행 중에 주소를 고르는 번들이면 Hermes 문자열 표에 모두 들어 있는 값들(src/webview/rootUrl.ts).
 * 하나라도 없으면 주소를 번들 시점에 박던 예전 코드를 게시하려는 것이다.
 */
const RUNTIME_ROOT_URL_MARKERS = [
  'ExpoApplication',
  'https://unidorm.inuappcenter.kr',
  'https://unidorm-test.pages.dev',
];

function readArg(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

function fail(message) {
  console.error(`\n❌ ${message}\n`);
  process.exit(1);
}

/** Windows는 .cmd 실행에 셸이 필요하므로, 셸이 인자를 쪼개지 않게 감싼다. */
function quote(arg) {
  if (process.platform !== 'win32' || /^[\w@+=:,./\\-]+$/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"')}"`;
}

function run(command, args, options = {}) {
  const base = { cwd: rootDir, stdio: 'inherit', ...options };
  const result =
    process.platform === 'win32'
      ? spawnSync([command, ...args.map(quote)].join(' '), { ...base, shell: true })
      : spawnSync(command, args, base);
  return result.status ?? 1;
}

function capture(command, args) {
  const result = spawnSync(command, args, { cwd: rootDir, encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : null;
}

const channel = readArg('--channel');
const config = CHANNELS[channel];
if (!config) fail(`채널을 지정해 주세요: --channel ${Object.keys(CHANNELS).join(' | ')}`);

const dryRun = process.argv.includes('--dry-run');
const allowDirty = process.argv.includes('--allow-dirty');

console.log(`\n🚀 [UNIDORM] OTA ${channel} 게시${dryRun ? ' (dry run)' : ''}\n`);

// 1. 작업 트리 확인: 게시된 업데이트에는 현재 커밋이 기록되므로, 커밋에 없는 코드가 나가지 않게 한다.
console.log('🔎 [1/4] 작업 트리 확인');
if (fs.existsSync(envLocalPath)) {
  fail('.env.local이 남아 있습니다. 지우고 다시 실행해 주세요(AGENTS.md: 번들 캐시 오염 방지).');
}
const commit = capture('git', ['rev-parse', '--short', 'HEAD']);
const dirty = capture('git', ['status', '--porcelain']);
if (dirty && !allowDirty) {
  fail('커밋하지 않은 변경이 있습니다. 커밋하거나, 개발 채널 테스트라면 --allow-dirty를 붙여 주세요.');
}
const message =
  readArg('--message') ?? `${capture('git', ['log', '-1', '--format=%s']) ?? 'OTA'} (${commit})`;
console.log(`   커밋 ${commit}${dirty ? ' + 커밋하지 않은 변경' : ''}`);
console.log(`   메시지 ${message}`);

const env = { ...process.env, APP_VARIANT: config.appVariant };
// 주소는 앱이 정한다. 셸에 남은 값이 구 바이너리용 마지막 대비값으로 들어가지 않게 지운다.
delete env.EXPO_PUBLIC_ROOT_URL;

const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'unidorm-ota-'));

try {
  // 2. 캐시 없이 번들 생성
  console.log(`\n🔨 [2/4] 번들 생성 (APP_VARIANT=${config.appVariant}, 캐시 비움)`);
  const exportStatus = run(
    'npx',
    ['expo', 'export', '--clear', '--platform', 'all', '--output-dir', outputDir],
    { env },
  );
  if (exportStatus !== 0) fail(`expo export 실패 (종료 코드: ${exportStatus})`);

  // 3. 번들 검증: 웹뷰 주소를 실행 중에 고르는 코드가 들어 있는지 본다.
  console.log('\n🔍 [3/4] 번들 검증');
  for (const platform of ['android', 'ios']) {
    const dir = path.join(outputDir, '_expo', 'static', 'js', platform);
    const bundles = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.hbc')) : [];
    if (bundles.length !== 1) fail(`${platform} 번들을 찾지 못했습니다 (${dir}).`);
    const content = fs.readFileSync(path.join(dir, bundles[0])).toString('latin1');
    const missing = RUNTIME_ROOT_URL_MARKERS.filter((marker) => !content.includes(marker));
    if (missing.length > 0) {
      fail(`${platform} 번들에 ${missing.join(', ')}이 없습니다. 게시하지 않습니다.`);
    }
    console.log(`   ✅ ${platform}: 웹뷰 주소를 앱 ID로 고르는 번들`);
  }

  // 4. 검증한 번들 그대로 게시
  const updateArgs = [
    '--yes',
    'eas-cli',
    'update',
    '--channel',
    channel,
    '--environment',
    channel,
    '--platform',
    'all',
    '--skip-bundler',
    '--input-dir',
    outputDir,
    '--message',
    message,
    '--non-interactive',
  ];
  if (dryRun) {
    console.log('\n⏭️  [4/4] dry run: 게시하지 않습니다.');
    console.log(`   실행할 명령: npx ${updateArgs.join(' ')}\n`);
  } else {
    console.log(`\n📤 [4/4] ${channel} 채널에 게시`);
    const updateStatus = run('npx', updateArgs, { env });
    if (updateStatus !== 0) fail(`eas update 실패 (종료 코드: ${updateStatus})`);
    console.log(`\n🎉 [성공] ${channel} 채널 OTA 게시 완료\n`);
  }
} finally {
  fs.rmSync(outputDir, { recursive: true, force: true });
}
