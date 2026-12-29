#!/usr/bin/env node
/* global __dirname */
/**
 * 자동 OTA 발행 자격 판별 스크립트
 *
 * 사용법:
 *   node ./scripts/check-ota-eligibility.js --base <sha> --head <sha> --event <name> --force <true|false>
 *
 * 가드 순서:
 *   1. 커밋 메시지에 [skip ota] / [ota skip] 포함 시 스킵 (force=true 제외)
 *   2. force=true 수동 실행 시 강제 발행
 *   3. 네이티브 설정·모듈·플러그인(테스트 제외)·Firebase 설정 변경 시 차단
 *   4. package.json의 dependencies 변경 시 차단 (devDependencies/scripts는 통과)
 *   5. 문서·테스트·워크플로우·스크립트 등 비런타임 파일만 변경 시 스킵
 */

const { execFileSync } = require("child_process");
const fs = require("fs");

const ZERO_SHA = "0000000000000000000000000000000000000000";

const SKIP_DIRECTIVE_PATTERN = /\[(skip ota|ota skip)\]/i;

const NATIVE_CHANGE_PATTERNS = [
  /^app\.(json|config\.(js|ts))$/,
  /^eas\.json$/,
  /^plugins\/(?!__tests__\/)/,
  /^modules\//,
  /^(android|ios)\//,
  /^google-services.*\.json$/,
  /^GoogleService-Info.*\.plist$/,
];

const NON_RUNTIME_PATTERNS = [
  /^docs\//,
  /\.md$/i,
  /^\.github\//,
  /^codemagic\.yaml$/,
  /^jest\.(config|setup)\./,
  /^eslint\.config\./,
  /^tsconfig\.json$/,
  /^scripts\//,
  /(^|\/)__tests__\//,
  /\.(test|spec)\.[jt]sx?$/,
];

function normalizePath(filePath) {
  return String(filePath || "").replace(/\\/g, "/").trim();
}

function getChangedDependencies(beforeDeps, afterDeps) {
  const before = beforeDeps && typeof beforeDeps === "object" ? beforeDeps : {};
  const after = afterDeps && typeof afterDeps === "object" ? afterDeps : {};
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const changed = [];

  for (const key of keys) {
    if (before[key] !== after[key]) {
      changed.push(key);
    }
  }

  return changed.sort();
}

/**
 * @param {{
 *   changedFiles?: string[],
 *   commitMessage?: string,
 *   beforeDependencies?: Record<string, string>,
 *   afterDependencies?: Record<string, string>,
 *   forceOta?: boolean,
 *   eventName?: string,
 * }} [options]
 */
function evaluateOtaEligibility({
  changedFiles = [],
  commitMessage = "",
  beforeDependencies = {},
  afterDependencies = {},
  forceOta = false,
  eventName = "push",
} = {}) {
  const normalizedFiles = changedFiles.map(normalizePath).filter(Boolean);

  // 가드 1: 수동 스킵 지시어
  if (!forceOta && SKIP_DIRECTIVE_PATTERN.test(commitMessage)) {
    return {
      shouldPublish: false,
      reason: "SKIP_DIRECTIVE",
      summary: "커밋 메시지에 [skip ota] 지시어가 있어 OTA 발행을 건너뜁니다.",
      blockingFiles: [],
      changedDependencies: [],
      runtimeFiles: [],
    };
  }

  // 가드 2: 수동 강제 발행
  if (forceOta) {
    return {
      shouldPublish: true,
      reason: "FORCED",
      summary: `수동 강제 발행(force_ota=true, event=${eventName})으로 OTA를 발행합니다.`,
      blockingFiles: [],
      changedDependencies: [],
      runtimeFiles: normalizedFiles,
    };
  }

  // 가드 3: 네이티브 및 앱 설정 변경 차단
  const blockingFiles = normalizedFiles.filter((file) =>
    NATIVE_CHANGE_PATTERNS.some((pattern) => pattern.test(file)),
  );
  if (blockingFiles.length > 0) {
    return {
      shouldPublish: false,
      reason: "NATIVE_CHANGES",
      summary: `네이티브 영향 파일 ${blockingFiles.length}건이 변경되어 OTA 발행을 차단합니다. 네이티브 빌드를 진행하세요.`,
      blockingFiles,
      changedDependencies: [],
      runtimeFiles: [],
    };
  }

  // 가드 4: package.json dependencies 변경 차단 (네이티브 모듈 추가/업데이트 위험)
  const changedDependencies = getChangedDependencies(
    beforeDependencies,
    afterDependencies,
  );
  if (changedDependencies.length > 0) {
    return {
      shouldPublish: false,
      reason: "NATIVE_DEPENDENCY_CHANGES",
      summary: `package.json dependencies ${changedDependencies.length}건이 변경되어 OTA 발행을 차단합니다: ${changedDependencies.join(", ")}`,
      blockingFiles: ["package.json"],
      changedDependencies,
      runtimeFiles: [],
    };
  }

  // 가드 5: 비런타임 변경만 존재하거나 변경 없음
  const runtimeFiles = normalizedFiles.filter((file) => {
    if (file === "package.json" || file === "package-lock.json") {
      return false;
    }
    return !NON_RUNTIME_PATTERNS.some((pattern) => pattern.test(file));
  });

  if (runtimeFiles.length === 0) {
    return {
      shouldPublish: false,
      reason: "NO_RUNTIME_CHANGES",
      summary: "런타임 JS/TS 변경이 없어(문서·테스트·워크플로우·스크립트·devDeps 전용) OTA 발행을 건너뜁니다.",
      blockingFiles: [],
      changedDependencies: [],
      runtimeFiles: [],
    };
  }

  return {
    shouldPublish: true,
    reason: "ELIGIBLE",
    summary: `런타임 파일 ${runtimeFiles.length}건 변경이 확인되어 OTA 발행을 진행합니다.`,
    blockingFiles: [],
    changedDependencies: [],
    runtimeFiles,
  };
}

function readArg(name, fallback = "") {
  const index = process.argv.indexOf(name);
  return index === -1 || index + 1 >= process.argv.length
    ? fallback
    : process.argv[index + 1];
}

function git(args) {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

function readDependenciesAtRef(ref) {
  try {
    const raw = git(["show", `${ref}:package.json`]);
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed.dependencies === "object"
      ? parsed.dependencies
      : {};
  } catch {
    return {};
  }
}

function resolveBaseSha(baseSha, headSha) {
  if (baseSha && baseSha !== ZERO_SHA) {
    return baseSha;
  }
  try {
    return git(["rev-parse", `${headSha}~1`]);
  } catch {
    return "";
  }
}

function appendGithubOutput(result) {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) return;

  const lines = [
    `should_publish=${result.shouldPublish ? "true" : "false"}`,
    `reason=${result.reason}`,
    `summary=${result.summary.replace(/\r?\n/g, " ")}`,
  ];
  fs.appendFileSync(outputPath, `${lines.join("\n")}\n`, "utf8");
}

function appendStepSummary(result, baseSha, headSha) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;

  const lines = [
    "### OTA 발행 자격 판별 결과",
    "",
    "| 항목 | 값 |",
    "| :--- | :--- |",
    `| 발행 여부 | \`${result.shouldPublish ? "PUBLISH" : "SKIP"}\` |`,
    `| 판정 코드 | \`${result.reason}\` |`,
    `| 비교 범위 | \`${(baseSha || "none").slice(0, 7)}..${headSha.slice(0, 7)}\` |`,
    `| 설명 | ${result.summary} |`,
  ];

  if (result.blockingFiles.length > 0) {
    lines.push("", "**차단 파일:**", ...result.blockingFiles.map((f) => `- \`${f}\``));
  }
  if (result.changedDependencies.length > 0) {
    lines.push(
      "",
      "**변경된 dependencies:**",
      ...result.changedDependencies.map((d) => `- \`${d}\``),
    );
  }
  if (result.runtimeFiles.length > 0 && result.runtimeFiles.length <= 20) {
    lines.push(
      "",
      "**대상 런타임 파일:**",
      ...result.runtimeFiles.map((f) => `- \`${f}\``),
    );
  } else if (result.runtimeFiles.length > 20) {
    lines.push(
      "",
      `**대상 런타임 파일 (${result.runtimeFiles.length}건 중 상위 20건):**`,
      ...result.runtimeFiles.slice(0, 20).map((f) => `- \`${f}\``),
    );
  }

  fs.appendFileSync(summaryPath, `${lines.join("\n")}\n\n`, "utf8");
}

function main() {
  const rawBase = readArg("--base", "");
  const headSha = readArg("--head", "HEAD");
  const eventName = readArg("--event", "push");
  const forceOta = readArg("--force", "false") === "true";

  const baseSha = resolveBaseSha(rawBase, headSha);
  const diffOutput = baseSha
    ? git(["diff", "--name-only", baseSha, headSha])
    : "";
  const changedFiles = diffOutput
    ? diffOutput.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    : [];

  const commitMessage = git(["log", "-1", "--format=%B", headSha]);
  const beforeDependencies = baseSha ? readDependenciesAtRef(baseSha) : {};
  const afterDependencies = readDependenciesAtRef(headSha);

  const result = evaluateOtaEligibility({
    changedFiles,
    commitMessage,
    beforeDependencies,
    afterDependencies,
    forceOta,
    eventName,
  });

  console.log(`[OTA eligibility] should_publish=${result.shouldPublish} reason=${result.reason}`);
  console.log(`[OTA eligibility] ${result.summary}`);
  if (result.blockingFiles.length > 0) {
    console.log(`[OTA eligibility] blockingFiles=${result.blockingFiles.join(", ")}`);
  }

  appendGithubOutput(result);
  appendStepSummary(result, baseSha, headSha);
}

module.exports = {
  evaluateOtaEligibility,
  getChangedDependencies,
  NATIVE_CHANGE_PATTERNS,
  NON_RUNTIME_PATTERNS,
};

if (require.main === module) {
  main();
}
