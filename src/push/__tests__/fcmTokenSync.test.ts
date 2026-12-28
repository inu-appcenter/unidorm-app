import { beforeEach, describe, expect, it, jest } from '@jest/globals';

let tokenRefreshCallback: ((token: string) => void) | null = null;
jest.mock('@react-native-firebase/messaging', () => ({
  __esModule: true,
  getMessaging: jest.fn(() => ({})),
  onTokenRefresh: jest.fn((_m: unknown, cb: (token: string) => void) => {
    tokenRefreshCallback = cb;
    return jest.fn();
  }),
}));

describe('fcmTokenSync (Web Unification)', () => {
  beforeEach(() => {
    jest.resetModules();
    tokenRefreshCallback = null;
  });

  it('notifies registered listeners and records latest rotated token', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const {
      registerFcmTokenRotationListener,
      onFcmTokenRefresh,
      getLatestRotatedToken,
    } = require('../fcmTokenSync') as typeof import('../fcmTokenSync');

    const listener = jest.fn();
    const unsub = onFcmTokenRefresh(listener);

    registerFcmTokenRotationListener();

    expect(tokenRefreshCallback).not.toBeNull();
    tokenRefreshCallback!('rotated-token-123');

    expect(listener).toHaveBeenCalledWith('rotated-token-123');
    expect(getLatestRotatedToken()).toBe('rotated-token-123');

    unsub();
    tokenRefreshCallback!('rotated-token-456');
    expect(listener).toHaveBeenCalledTimes(1); // not called again after unsub
    expect(getLatestRotatedToken()).toBe('rotated-token-456');
  });

  it('safely handles errors in subscriber callbacks without crashing', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const {
      registerFcmTokenRotationListener,
      onFcmTokenRefresh,
    } = require('../fcmTokenSync') as typeof import('../fcmTokenSync');

    const faultyListener = jest.fn((_token: string) => {
      throw new Error('boom');
    });
    const goodListener = jest.fn();

    onFcmTokenRefresh(faultyListener);
    onFcmTokenRefresh(goodListener);

    registerFcmTokenRotationListener();
    tokenRefreshCallback!('token-abc');

    expect(faultyListener).toHaveBeenCalledWith('token-abc');
    expect(goodListener).toHaveBeenCalledWith('token-abc');
  });

  it('broadcastFcmToken sends tokens directly to all active listeners and sets latest token', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const {
      broadcastFcmToken,
      onFcmTokenRefresh,
      getLatestRotatedToken,
    } = require('../fcmTokenSync') as typeof import('../fcmTokenSync');

    const listenerA = jest.fn();
    const listenerB = jest.fn();

    const unsubA = onFcmTokenRefresh(listenerA);
    onFcmTokenRefresh(listenerB);

    broadcastFcmToken('manual-broadcast-token-789');

    expect(listenerA).toHaveBeenCalledWith('manual-broadcast-token-789');
    expect(listenerB).toHaveBeenCalledWith('manual-broadcast-token-789');
    expect(getLatestRotatedToken()).toBe('manual-broadcast-token-789');

    unsubA();
    broadcastFcmToken('manual-broadcast-token-000');
    expect(listenerA).toHaveBeenCalledTimes(1);
    expect(listenerB).toHaveBeenCalledWith('manual-broadcast-token-000');
    expect(getLatestRotatedToken()).toBe('manual-broadcast-token-000');
  });
});
