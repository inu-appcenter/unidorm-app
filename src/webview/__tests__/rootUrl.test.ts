import { describe, expect, it } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';

import {
  DEV_APPLICATION_IDS,
  PROD_ROOT_URL,
  TEST_ROOT_URL,
  resolveRootUrl,
  type RootUrlInputs,
} from '../rootUrl';
import { DEEP_LINK_HOSTS } from '../constants';
import { resolveApiBaseUrl } from '../../config/env';

const release = (overrides: Partial<RootUrlInputs>): RootUrlInputs => ({
  applicationId: null,
  updatesChannel: null,
  isDev: false,
  envRootUrl: undefined,
  ...overrides,
});

describe('resolveRootUrl', () => {
  it.each(DEV_APPLICATION_IDS)('loads the test portal in the dev variant (%s)', (applicationId) => {
    expect(resolveRootUrl(release({ applicationId }))).toBe(TEST_ROOT_URL);
  });

  it.each(['com.hjunieee.inudormitory', 'com.inuappcenter.unidorm', 'host.exp.Exponent'])(
    'loads the production portal for any other app (%s)',
    (applicationId) => {
      expect(resolveRootUrl(release({ applicationId }))).toBe(PROD_ROOT_URL);
    },
  );

  it('ignores the bundled env var and the update channel in a release bundle', () => {
    // The 2026-12-10 near-miss: a production update bundled with the test URL.
    expect(
      resolveRootUrl(
        release({
          applicationId: 'com.hjunieee.inudormitory',
          envRootUrl: TEST_ROOT_URL,
          updatesChannel: 'development',
        }),
      ),
    ).toBe(PROD_ROOT_URL);
    // And the reverse: a dev build sent a bundle made with production env.
    expect(
      resolveRootUrl(
        release({ applicationId: 'com.inuappcenter.unidorm.dev', envRootUrl: PROD_ROOT_URL }),
      ),
    ).toBe(TEST_ROOT_URL);
  });

  it('lets a __DEV__ bundle pick the portal through the env var', () => {
    expect(
      resolveRootUrl({
        applicationId: 'com.hjunieee.inudormitory',
        updatesChannel: null,
        isDev: true,
        envRootUrl: TEST_ROOT_URL,
      }),
    ).toBe(TEST_ROOT_URL);
    expect(
      resolveRootUrl({
        applicationId: 'com.hjunieee.inudormitory.dev',
        updatesChannel: null,
        isDev: true,
        envRootUrl: undefined,
      }),
    ).toBe(TEST_ROOT_URL);
  });

  describe('on a binary without expo-application (OTA onto an older build)', () => {
    it('follows the update channel compiled into the binary', () => {
      expect(resolveRootUrl(release({ updatesChannel: 'development', envRootUrl: PROD_ROOT_URL }))).toBe(
        TEST_ROOT_URL,
      );
      expect(resolveRootUrl(release({ updatesChannel: 'production', envRootUrl: TEST_ROOT_URL }))).toBe(
        PROD_ROOT_URL,
      );
    });

    it('falls back to the bundled env var, then production', () => {
      expect(resolveRootUrl(release({ envRootUrl: TEST_ROOT_URL }))).toBe(TEST_ROOT_URL);
      expect(resolveRootUrl(release({ updatesChannel: 'preview', envRootUrl: TEST_ROOT_URL }))).toBe(
        TEST_ROOT_URL,
      );
      expect(resolveRootUrl(release({}))).toBe(PROD_ROOT_URL);
    });
  });
});

describe('portal URLs and the rest of the app', () => {
  it('claims both portals as deep link hosts', () => {
    expect([...DEEP_LINK_HOSTS].sort()).toEqual(
      [new URL(PROD_ROOT_URL).host, new URL(TEST_ROOT_URL).host].sort(),
    );
  });

  it('pairs each portal with the API that issues its tokens', () => {
    expect(resolveApiBaseUrl(PROD_ROOT_URL)).toBe('https://unidorm-server.inuappcenter.kr');
    expect(resolveApiBaseUrl(TEST_ROOT_URL)).toBe('https://inu-dormitory-dev.inuappcenter.kr');
  });

  it('matches the dev application IDs in app.config.js', () => {
    const appConfig = fs.readFileSync(path.join(__dirname, '../../../app.config.js'), 'utf8');
    for (const applicationId of DEV_APPLICATION_IDS) {
      expect(appConfig).toContain(`"${applicationId}"`);
    }
  });

  // rootUrl.ts looks the native modules up by name so a binary without them
  // doesn't throw. If an SDK upgrade renames one, these fail instead of every
  // build silently falling through to the next fallback.
  it.each([
    ['expo-application/build/ExpoApplication.js', 'ExpoApplication'],
    ['expo-updates/build/ExpoUpdates.js', 'ExpoUpdates'],
  ])('reads the native module %s registers', (file, name) => {
    const modulePath = path.resolve(__dirname, '../../../node_modules', file);
    const source = fs.readFileSync(modulePath, 'utf8');
    expect(source).toContain(`requireNativeModule('${name}')`);
  });
});
