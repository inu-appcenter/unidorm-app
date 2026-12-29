import { Stack } from "expo-router";
import { ShareIntentProvider } from "expo-share-intent";
import * as SplashScreen from "expo-splash-screen";
import { StatusBar } from "expo-status-bar";
import { useEffect } from "react";
import { Platform, useColorScheme } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardProvider } from "react-native-keyboard-controller";

import UpdateToast from "../components/UpdateToast";
import WebViewControllerPanel from "../components/WebViewControllerPanel";
import { AcademicScraperWebView } from "../agent/AcademicScraperWebView";
import { initCrashlytics } from "../native/crashlytics";
import { startOtaUpdates } from "../native/otaUpdate";
import { requestNotificationPermission } from "../push/messaging";
import { backgroundColorFor } from "../theme";
import { WebViewProvider } from "../webview/WebViewContext";

void SplashScreen.preventAutoHideAsync();
SplashScreen.setOptions({ duration: 250, fade: true });

export default function RootLayout() {
  const scheme = useColorScheme();
  const contentBackgroundColor = backgroundColorFor(scheme);

  useEffect(() => {
    // 크래시 수집 초기화 (UIScene 연결 이후 안전하게 실행)
    void initCrashlytics();
    // 알림 권한 요청 (FCM 채널 생성 및 알림 권한 획득)
    void requestNotificationPermission();
    // OTA 업데이트: 묻지 않고 받아서 적용한다(적용 시점은 otaUpdate가 고른다).
    startOtaUpdates();
  }, []);

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <KeyboardProvider
        statusBarTranslucent
        navigationBarTranslucent
        preserveEdgeToEdge
      >
        <ShareIntentProvider>
          <WebViewProvider>
            <StatusBar style="auto" />
            <Stack
              screenOptions={{
                headerShown: false,
                freezeOnBlur: false,
                contentStyle: { backgroundColor: contentBackgroundColor },
              }}
            >
              {/* 루트 웹뷰 화면 */}
              <Stack.Screen name="index" options={{ gestureEnabled: false, freezeOnBlur: false }} />
              {/* 서브페이지 멀티 웹뷰 화면 */}
              <Stack.Screen
                name="webview"
                options={{
                  presentation: Platform.OS === "android" ? "transparentModal" : "card",
                  animation: Platform.OS === "android" ? "none" : "ios_from_right",
                  gestureEnabled: true,
                  freezeOnBlur: false,
                }}
              />
            </Stack>
            {/* 디버그용 제어 패널 */}
            <WebViewControllerPanel />
            {/* 숨김 웹뷰: 백그라운드 포털 SSO 및 학적/사생 정보 스크레이퍼 */}
            <AcademicScraperWebView />
            {/* OTA 적용 후 첫 화면에서 한 번 띄우는 완료 안내 */}
            <UpdateToast />
          </WebViewProvider>
        </ShareIntentProvider>
      </KeyboardProvider>
    </GestureHandlerRootView>
  );
}
