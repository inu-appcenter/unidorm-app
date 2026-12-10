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
 *  - EXPO_PUBLIC_ROOT_URL은 번들을 만들 때 코드에 박힌다. 지정하지 않으면 `.env`의 운영 주소가
 *    들어가, 개발 채널로 올린 업데이트가 개발용 앱에 운영 웹을 띄운다.
 *  - Metro 변환 캐시는 환경 변수가 바뀌어도 재사용된다. 개발 채널 번들을 만든 직후 운영 번들을
 *    만들면 테스트 주소가 운영 번들에 그대로 남는다(실제로 발생). 그래서 항상 --clear로 만든다.
 *  - 만든 번들의 주소를 검사한 뒤, 검사한 그 번들을 --skip-bundler로 게시한다.
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const rootDir = path.resolve(__dirname, '..');
const envLocalPath = path.resolve(rootDir, '.env.local');

const PROD_URL = 'https://unidorm.inuappcenter.kr';
const TEST_URL = 'https://unidorm-test.pages.dev';

const CHANNELS = {
  production: { appVariant: 'production', rootUrl: PROD_URL, forbiddenUrl: TEST_URL },
  development: { appVariant: 'development', rootUrl: TEST_URL, forbiddenUrl: null },
};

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

const env = {
  ...process.env,
  APP_VARIANT: config.appVariant,
  EXPO_PUBLIC_ROOT_URL: config.rootUrl,
};

const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'unidorm-ota-'));

try {
  // 2. 캐시 없이 번들 생성
  console.log(`\n🔨 [2/4] 번들 생성 (EXPO_PUBLIC_ROOT_URL=${config.rootUrl}, 캐시 비움)`);
  const exportStatus = run(
    'npx',
    ['expo', 'export', '--clear', '--platform', 'all', '--output-dir', outputDir],
    { env },
  );
  if (exportStatus !== 0) fail(`expo export 실패 (종료 코드: ${exportStatus})`);

  // 3. 번들 검증: 루트 URL은 `https://`가 붙은 형태로는 이 상수에만 쓰인다.
  console.log('\n🔍 [3/4] 번들 주소 검증');
  for (const platform of ['android', 'ios']) {
    const dir = path.join(outputDir, '_expo', 'static', 'js', platform);
    const bundles = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.hbc')) : [];
    if (bundles.length !== 1) fail(`${platform} 번들을 찾지 못했습니다 (${dir}).`);
    const content = fs.readFileSync(path.join(dir, bundles[0])).toString('latin1');
    if (!content.includes(config.rootUrl)) {
      fail(`${platform} 번들에 ${config.rootUrl}이 없습니다.`);
    }
    if (config.forbiddenUrl && content.includes(config.forbiddenUrl)) {
      fail(`${platform} 번들에 ${config.forbiddenUrl}이 들어 있습니다. 게시하지 않습니다.`);
    }
    console.log(`   ✅ ${platform}: ${config.rootUrl}`);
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
