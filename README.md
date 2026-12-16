# OpenCode Android Panel

OpenCode Desktop 안에서 **실기기(Android) 화면을 보면서** 개발하기 위한 플러그인입니다.
Android Studio를 실행하지 않아도 됩니다. 이 플러그인은 Android SDK의 `adb.exe`만 사용하고,
APK 빌드는 평소처럼 `gradlew` 명령으로 하면 됩니다.

## 동작

- Desktop 세션 사이드 패널에 실기기 화면을 1초 간격으로 표시합니다.
- 화면을 클릭하면 해당 지점을 탭합니다. 뒤로/홈/최근 앱 버튼도 있습니다.
- APK 경로를 입력하면 기기에 설치하고, 패키지명을 입력하면 앱을 실행합니다.
- logcat 최근 로그를 패널에 보여줍니다.
- 에이전트 도구도 제공합니다: `android_devices`, `android_screenshot`, `android_install`,
  `android_launch`, `android_logcat`, `android_tap`, `android_swipe`, `android_key`

## 사전 준비

- Android SDK Platform-Tools의 `adb` (Android Studio를 설치했다면 SDK 폴더에 있습니다)
- 실기기에서 개발자 옵션 → USB 디버깅 또는 무선 디버깅 ON, PC 연결 허용

`adb` 경로 자동 탐색 순서: 플러그인 옵션 `adbPath` → `ANDROID_HOME`/`ANDROID_SDK_ROOT`
→ `%LOCALAPPDATA%\Android\Sdk\platform-tools\adb.exe` → PATH의 `adb`

## 설치

1. 이 폴더에서 의존성 설치와 GUI 번들 빌드:

   ```powershell
   npm install
   npm run build
   ```

2. 전역 OpenCode 설정(`~/.config/opencode/opencode.jsonc`, Windows에서는
   `C:\Users\<사용자명>\.config\opencode\opencode.jsonc`)의 `plugins`에 이 폴더의
   절대경로를 추가합니다. Windows에서도 슬래시를 씁니다.

   ```jsonc
   {
     "plugins": ["C:/Users/<사용자명>/Desktop/Donian_SourceCode/opencode-android-panel"]
   }
   ```

3. OpenCode Desktop을 재시작하거나 **Settings > Extensions > Plugins**에서 플러그인을 켭니다.

## 사용

- 세션에서 **Add tab > 안드로이드 기기**를 열거나, 명령 팔레트에서 **"안드로이드 패널 열기"**를 실행합니다.
- APK 설치: `…\app\build\outputs\apk\debug\app-debug.apk` 같은 경로를 입력하고 **APK 설치**.
- 앱 실행: 패키지명(기본값 `com.novelflow.android`)을 입력하고 **앱 실행**.

## 옵션

전역 설정에서 패키지 객체 형태로 옵션을 줄 수 있습니다.

```jsonc
{
  "plugins": [
    {
      "package": "C:/…/opencode-android-panel",
      "options": { "adbPath": "C:/…/platform-tools/adb.exe", "serial": "기기시리얼", "pollMs": 1000 }
    }
  ]
}
```

- `adbPath`: adb 실행 파일 경로
- `serial`: 기본 기기 시리얼 (없으면 `device` 상태인 첫 기기)
- `pollMs`: 화면 폴링 간격 ms (기본 1000, 최소 250)

## 문제 해결

- **unauthorized**: 폰 화면의 디버깅 허용 팝업을 탭하세요.
- **스크린샷을 받지 못했습니다**: 화면이 꺼져 있거나 보안 화면(캡처 차단)일 수 있습니다.
  다중 디스플레이 경고 문구는 자동 처리됩니다.
- **패널이 안 보임**: Settings > Extensions > Plugins에서 이 플러그인이 켜져 있는지,
  로딩 실패가 있으면 Reload 또는 Desktop 재시작을 확인하세요.
- GUI 플러그인 API는 experimental이라 OpenCode 업데이트 시 패널 API가 바뀔 수 있습니다.
