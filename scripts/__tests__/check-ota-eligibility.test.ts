import { evaluateOtaEligibility } from "../check-ota-eligibility";

describe("check-ota-eligibility", () => {
  it("src/ 런타임 파일 변경 시 OTA 발행을 허용한다", () => {
    const result = evaluateOtaEligibility({
      changedFiles: ["src/links/deepLink.ts"],
      commitMessage: "fix: 딥링크 검증 보강",
    });

    expect(result.shouldPublish).toBe(true);
    expect(result.reason).toBe("ELIGIBLE");
    expect(result.runtimeFiles).toEqual(["src/links/deepLink.ts"]);
  });

  it("문서·워크플로우·테스트·스크립트 파일만 변경되면 OTA를 건너뛴다", () => {
    const result = evaluateOtaEligibility({
      changedFiles: [
        "AGENTS.md",
        ".github/workflows/ci.yml",
        "scripts/check-ota-eligibility.js",
        "src/links/__tests__/deepLink.test.ts",
      ],
      commitMessage: "docs: OTA 워크플로우 및 테스트 추가",
    });

    expect(result.shouldPublish).toBe(false);
    expect(result.reason).toBe("NO_RUNTIME_CHANGES");
  });

  it("app.json, plugins, modules 변경 시 OTA 발행을 차단한다", () => {
    const result = evaluateOtaEligibility({
      changedFiles: [
        "app.json",
        "plugins/withErpSsoCleartext.js",
        "modules/unidorm-native-dialog/expo-module.config.json",
      ],
      commitMessage: "chore: 네이티브 설정 변경",
    });

    expect(result.shouldPublish).toBe(false);
    expect(result.reason).toBe("NATIVE_CHANGES");
    expect(result.blockingFiles).toEqual([
      "app.json",
      "plugins/withErpSsoCleartext.js",
      "modules/unidorm-native-dialog/expo-module.config.json",
    ]);
  });

  it("plugins/__tests__/ 테스트 파일만 변경되면 네이티브 변경으로 오탐하지 않는다", () => {
    const result = evaluateOtaEligibility({
      changedFiles: ["plugins/__tests__/withErpSsoCleartext.test.ts"],
      commitMessage: "test: 플러그인 테스트 보강",
    });

    expect(result.shouldPublish).toBe(false);
    expect(result.reason).toBe("NO_RUNTIME_CHANGES");
    expect(result.blockingFiles).toEqual([]);
  });

  it("package.json dependencies 변경 시 OTA 발행을 차단한다", () => {
    const result = evaluateOtaEligibility({
      changedFiles: ["package.json", "package-lock.json", "src/app/index.tsx"],
      commitMessage: "chore: 라이브러리 업데이트",
      beforeDependencies: { expo: "~58.1.5", zod: "^4.0.0" },
      afterDependencies: { expo: "~58.1.6", zod: "^4.0.0" },
    });

    expect(result.shouldPublish).toBe(false);
    expect(result.reason).toBe("NATIVE_DEPENDENCY_CHANGES");
    expect(result.changedDependencies).toEqual(["expo"]);
  });

  it("devDependencies만 바뀌고 src/ 변경이 함께 있으면 OTA를 허용한다", () => {
    const result = evaluateOtaEligibility({
      changedFiles: ["package.json", "src/webview/tokenProbe.ts"],
      commitMessage: "fix: 토큰 프로브 수정 및 devDeps 정리",
      beforeDependencies: { zod: "^4.0.0" },
      afterDependencies: { zod: "^4.0.0" },
    });

    expect(result.shouldPublish).toBe(true);
    expect(result.reason).toBe("ELIGIBLE");
    expect(result.runtimeFiles).toEqual(["src/webview/tokenProbe.ts"]);
  });

  it("커밋 메시지에 [skip ota]가 있으면 OTA 발행을 건너뛴다", () => {
    const result = evaluateOtaEligibility({
      changedFiles: ["src/webview/tokenProbe.ts"],
      commitMessage: "fix: 임시 조정 [skip ota]",
    });

    expect(result.shouldPublish).toBe(false);
    expect(result.reason).toBe("SKIP_DIRECTIVE");
  });

  it("forceOta가 true면 네이티브 변경·스킵 지시어가 있어도 강제 발행한다", () => {
    const result = evaluateOtaEligibility({
      changedFiles: ["app.json"],
      commitMessage: "chore: 수동 발행 [skip ota]",
      forceOta: true,
      eventName: "workflow_dispatch",
    });

    expect(result.shouldPublish).toBe(true);
    expect(result.reason).toBe("FORCED");
  });
});
