import { describe, it, expect } from '@jest/globals';
import {
  resolveBackAction,
  resolveBackMode,
  shouldInterceptBack,
} from '../backPolicy';

describe('resolveBackAction', () => {
  describe('the page handled it', () => {
    it('does nothing, whatever the shell thinks (sub-page modal closed)', () => {
      expect(
        resolveBackAction({ handled: true, isRoot: false, webViewCanGoBack: true }),
      ).toBe('none');
      expect(
        resolveBackAction({ handled: true, isRoot: false, webViewCanGoBack: false }),
      ).toBe('none');
    });

    it('does nothing on the root either', () => {
      expect(
        resolveBackAction({ handled: true, isRoot: true, webViewCanGoBack: true }),
      ).toBe('none');
    });
  });

  describe('the page has nothing left to undo', () => {
    it('pops the sub-page screen', () => {
      expect(
        resolveBackAction({ handled: false, isRoot: false, webViewCanGoBack: false }),
      ).toBe('popScreen');
    });

    it('returns webViewGoBack for sub-page with inner WebView history', () => {
      expect(
        resolveBackAction({ handled: false, isRoot: false, webViewCanGoBack: true }),
      ).toBe('webViewGoBack');
    });

    it('exits at the bottom of the root stack when on home tab', () => {
      expect(
        resolveBackAction({
          handled: false,
          isRoot: true,
          webViewCanGoBack: false,
          currentPath: '/home',
        }),
      ).toBe('exit');
      expect(
        resolveBackAction({
          handled: false,
          isRoot: true,
          webViewCanGoBack: false,
          currentPath: '/',
        }),
      ).toBe('exit');
    });

    it('navigates to /home when on another main tab', () => {
      expect(
        resolveBackAction({
          handled: false,
          isRoot: true,
          webViewCanGoBack: true,
          currentPath: '/roommate',
        }),
      ).toBe('goToHome');
      expect(
        resolveBackAction({
          handled: false,
          isRoot: true,
          webViewCanGoBack: false,
          currentPath: '/chat',
        }),
      ).toBe('goToHome');
      expect(
        resolveBackAction({
          handled: false,
          isRoot: true,
          webViewCanGoBack: false,
          currentPath: '/mypage',
        }),
      ).toBe('goToHome');
      expect(
        resolveBackAction({
          handled: false,
          isRoot: true,
          webViewCanGoBack: false,
          currentPath: '/complain',
        }),
      ).toBe('goToHome');
      expect(
        resolveBackAction({
          handled: false,
          isRoot: true,
          webViewCanGoBack: false,
          currentPath: '/onboarding',
        }),
      ).toBe('exit');
    });

    it('steps back in onboarding history before exiting when on /onboarding', () => {
      expect(
        resolveBackAction({
          handled: false,
          isRoot: true,
          webViewCanGoBack: true,
          currentPath: '/onboarding',
        }),
      ).toBe('webViewGoBack');
      expect(
        resolveBackAction({
          handled: false,
          isRoot: true,
          webViewCanGoBack: false,
          currentPath: '/onboarding',
        }),
      ).toBe('exit');
    });

    it('steps back in WebView history if on non-main-tab in root', () => {
      expect(
        resolveBackAction({
          handled: false,
          isRoot: true,
          webViewCanGoBack: true,
          currentPath: '/article/123',
        }),
      ).toBe('webViewGoBack');
    });
  });

  describe('the page never answered (timeout / old web build)', () => {
    it('walks the WebView history so a pushState modal still gets popstate', () => {
      expect(
        resolveBackAction({ handled: null, isRoot: false, webViewCanGoBack: true }),
      ).toBe('webViewGoBack');
      expect(
        resolveBackAction({
          handled: null,
          isRoot: true,
          webViewCanGoBack: true,
          currentPath: '/article/123',
        }),
      ).toBe('webViewGoBack');
    });

    it('falls back to the pre-delegation behaviour with no history', () => {
      expect(
        resolveBackAction({ handled: null, isRoot: false, webViewCanGoBack: false }),
      ).toBe('popScreen');
      expect(
        resolveBackAction({
          handled: null,
          isRoot: true,
          webViewCanGoBack: false,
          currentPath: '/home',
        }),
      ).toBe('exit');
    });
  });
});

describe('shouldInterceptBack', () => {
  it('allows OS predictive back on root home exit routes even when SPA history exists', () => {
    expect(
      shouldInterceptBack({
        isRoot: true,
        webViewCanGoBack: true,
        currentPath: '/',
        webCanConsumeBack: false,
      }),
    ).toBe(false);
    expect(
      shouldInterceptBack({
        isRoot: true,
        webViewCanGoBack: true,
        currentPath: '/home',
        webCanConsumeBack: false,
      }),
    ).toBe(false);
    expect(
      shouldInterceptBack({
        isRoot: true,
        webViewCanGoBack: true,
        currentPath: '/m/home',
        webCanConsumeBack: false,
      }),
    ).toBe(false);
    expect(
      shouldInterceptBack({
        isRoot: true,
        webViewCanGoBack: false,
        currentPath: '/onboarding',
        webCanConsumeBack: false,
      }),
    ).toBe(false);
    expect(
      shouldInterceptBack({
        isRoot: true,
        webViewCanGoBack: true,
        currentPath: '/onboarding',
        webCanConsumeBack: false,
      }),
    ).toBe(true);
  });

  it('intercepts on root exit routes when web has an open back layer', () => {
    expect(
      shouldInterceptBack({
        isRoot: true,
        webViewCanGoBack: false,
        currentPath: '/home',
        webCanConsumeBack: true,
      }),
    ).toBe(true);
    expect(
      shouldInterceptBack({
        isRoot: true,
        webViewCanGoBack: false,
        currentPath: '/onboarding',
        webCanConsumeBack: true,
      }),
    ).toBe(true);
  });

  it('intercepts on non-exit main tabs so back navigates to /home', () => {
    for (const path of ['/roommate', '/chat', '/mypage', '/complain']) {
      expect(
        shouldInterceptBack({
          isRoot: true,
          webViewCanGoBack: false,
          currentPath: path,
          webCanConsumeBack: false,
        }),
      ).toBe(true);
    }
  });

  it('intercepts on non-main-tab paths in root', () => {
    expect(
      shouldInterceptBack({
        isRoot: true,
        webViewCanGoBack: false,
        currentPath: '/article/123',
        webCanConsumeBack: false,
      }),
    ).toBe(true);
  });

  it('controls sub-page predictive back from history and web layers', () => {
    expect(
      shouldInterceptBack({
        isRoot: false,
        webViewCanGoBack: false,
        webCanConsumeBack: false,
      }),
    ).toBe(false);
    expect(
      shouldInterceptBack({
        isRoot: false,
        webViewCanGoBack: true,
        webCanConsumeBack: false,
      }),
    ).toBe(true);
    expect(
      shouldInterceptBack({
        isRoot: false,
        webViewCanGoBack: false,
        webCanConsumeBack: true,
      }),
    ).toBe(true);
  });
});

describe('resolveBackMode', () => {
  it('returns predictivePop for sub-screens with no inner history or web layer', () => {
    expect(
      resolveBackMode({
        isRoot: false,
        webViewCanGoBack: false,
        webCanConsumeBack: false,
      }),
    ).toBe('predictivePop');
  });

  it('returns intercept for sub-screens with inner history or open web layer', () => {
    expect(
      resolveBackMode({
        isRoot: false,
        webViewCanGoBack: true,
        webCanConsumeBack: false,
      }),
    ).toBe('intercept');
    expect(
      resolveBackMode({
        isRoot: false,
        webViewCanGoBack: false,
        webCanConsumeBack: true,
      }),
    ).toBe('intercept');
  });

  it('returns system on root home/onboarding exit states and intercept on onboarding history', () => {
    expect(
      resolveBackMode({
        isRoot: true,
        webViewCanGoBack: true,
        currentPath: '/home',
        webCanConsumeBack: false,
      }),
    ).toBe('system');
    expect(
      resolveBackMode({
        isRoot: true,
        webViewCanGoBack: false,
        currentPath: '/onboarding',
        webCanConsumeBack: false,
      }),
    ).toBe('system');
    expect(
      resolveBackMode({
        isRoot: true,
        webViewCanGoBack: true,
        currentPath: '/onboarding',
        webCanConsumeBack: false,
      }),
    ).toBe('intercept');
  });
});

