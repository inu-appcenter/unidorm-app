/**
 * Who gets to act on a back request, and what the shell does with the answer.
 *
 * The shell never decides a back press on its own: it delegates to the page
 * (`checkBack`) and resolves the answer here. The page is the only side that
 * knows about its own `pushState`-backed modals (chat image viewer, course
 * filter overlay, search overlay), which the shell used to skip entirely —
 * popping the whole sub-page when the web only wanted its modal closed
 * (issue #15).
 *
 * Kept free of React/react-native so the policy itself is unit-testable.
 */

import { isMainTabPath, normalizePath } from './constants';

/** What the shell should do once the page has (or hasn't) answered. */
export type BackAction =
  /** The page consumed it (closed a modal, walked its own history). */
  | 'none'
  /** Step back inside this WebView's own history (fires `popstate`). */
  | 'webViewGoBack'
  /** Pop this sub-page off the native stack. */
  | 'popScreen'
  /** Navigate back to the home tab before exiting. */
  | 'goToHome'
  /** Root, bottom of the stack: hand exit back to OS / exitApp fallback. */
  | 'exit';

export type BackContext = {
  /**
   * The page's answer to `checkBack`: `true` handled, `false` nothing left to
   * undo, `null` no answer at all (mid-load, blocked JS thread, or a web build
   * that predates `checkBack`).
   */
  handled: boolean | null;
  /** Root portal (main-tab SPA) vs a pushed sub-page. */
  isRoot: boolean;
  /** The WebView's own `canGoBack` from `onNavigationStateChange`. */
  webViewCanGoBack: boolean;
  /** Current pathname of the root or sub-page WebView. */
  currentPath?: string;
};

/** Back handling mode synchronized to the native Android dispatcher. */
export type BackMode = 'system' | 'intercept' | 'predictivePop';

export type BackInterceptContext = {
  /** Root portal (main-tab SPA) vs a pushed sub-page. */
  isRoot: boolean;
  /** The WebView's own `canGoBack` from `onNavigationStateChange`. */
  webViewCanGoBack: boolean;
  /** Current pathname of the root or sub-page WebView. */
  currentPath?: string;
  /** Whether the web reports an open in-page depth (modal, sheet, onboarding step). */
  webCanConsumeBack?: boolean;
};

/** True when a root route is a home-tab exit route (SPA tab history is ignored). */
export function isHomeExitRoutePath(pathname: string): boolean {
  const norm = normalizePath(pathname);
  return norm === '/' || norm === '/home';
}

/** True when the route is the onboarding flow. */
export function isOnboardingPath(pathname: string): boolean {
  return normalizePath(pathname) === '/onboarding';
}

/**
 * Decides synchronously whether Android's BackHandler should be registered.
 * Returning `false` means the page has no depth to consume.
 */
export function shouldInterceptBack({
  isRoot,
  webViewCanGoBack,
  currentPath = '/',
  webCanConsumeBack = false,
}: BackInterceptContext): boolean {
  if (webCanConsumeBack) return true;
  if (!isRoot) return webViewCanGoBack;
  if (isHomeExitRoutePath(currentPath)) return false;
  if (isOnboardingPath(currentPath)) return webViewCanGoBack;
  return true;
}

/**
 * Resolves the native back mode:
 * - `intercept`: JS BackHandler handles the press (tabs, history, web modals, onboarding step > 0)
 * - `predictivePop`: native OnBackPressedCallback previews and pops the top sub-screen
 * - `system`: OS handles predictive back-to-home
 */
export function resolveBackMode(ctx: BackInterceptContext): BackMode {
  if (shouldInterceptBack(ctx)) return 'intercept';
  if (!ctx.isRoot) return 'predictivePop';
  return 'system';
}

export function resolveBackAction({
  handled,
  isRoot,
  webViewCanGoBack,
  currentPath = '/',
}: BackContext): BackAction {
  if (handled === true) return 'none';

  if (!isRoot) {
    if (webViewCanGoBack) return 'webViewGoBack';
    return 'popScreen';
  }

  // Root WebView:
  const norm = normalizePath(currentPath);
  const isMainTab = isMainTabPath(norm);

  if (isMainTab) {
    if (isOnboardingPath(norm)) {
      return webViewCanGoBack ? 'webViewGoBack' : 'exit';
    }
    if (isHomeExitRoutePath(norm)) {
      return 'exit';
    }
    return 'goToHome';
  }

  // If inside root but not a main tab (e.g. sub-path loaded in root)
  if (webViewCanGoBack) return 'webViewGoBack';

  return 'goToHome';
}

