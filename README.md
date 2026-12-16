# OpenCode Android Panel

An OpenCode Desktop plugin for **Android screen mirroring**: view and control a real
Android device over `adb` (powered by scrcpy) inside OpenCode, without launching
Android Studio. APK 빌드는 평소처럼 `gradlew` 명령으로 하면 됩니다.

OpenCode Desktop 안에서 **실기기(Android) 화면을 보면서** 개발하기 위한 플러그인입니다.

## 동작

- Desktop 세션 사이드 패널에 실기기 화면을 실시간 영상(H.264 미러링)으로 표시합니다.
  - 기본 경로는 번들된 scrcpy 서버(`vendor/`, Apache 2.0 — `vendor/LICENSE-scrcpy.txt` 참고)를
    기기에 올려 쓰는 방식입니다. 최대 1024px, 4Mbps, 최대 30fps, 키프레임 2초 간격이라
    지연이 쌓이지 않고 깨져도 빨리 복구됩니다.
  - scrcpy로 시작하지 못하면 `screenrecord` 방식으로, 그것도 실패하면 사진(PNG) 폴링으로
    자동 전환합니다. 영상 실패 시 그 이유가 상태 문구에 표시되고, 15초마다 자동으로 재시도합니다.
  - scrcpy 서버 파일은 처음 연결할 때 기기의 `/data/local/tmp/scrcpy-server.jar`로 복사됩니다.
- **탭**: 화면을 클릭하면 해당 지점을 탭합니다.
- **스와이프**: 화면을 누르고 끌어서 놓으면 그 방향으로 스와이프합니다(끌기 속도에 맞춰 속도 조절).
  거의 안 움직이고 놓으면 탭으로 처리합니다. 내부적으로 `adb input swipe` 근사라 직선 이동 기준이며,
  두 손가락 핀치(확대/축소)나 길게 눌러 끄는 동작은 실제 폰과 완전히 같지 않습니다.
- 뒤로/홈/최근 앱 버튼도 있습니다.
- **무선 디버깅 연결**(기본 접힘 — 제목을 클릭해 펼칩니다): 패널에서 무선 페어링/연결/해제를 할 수 있습니다.
  아래 "무선 연결" 참고.
- 기기가 여러 대 잡히면 패널 위쪽 목록에서 기기를 고를 수 있습니다.
- APK 경로를 입력하면 기기에 설치하고, 패키지명을 입력하면 앱을 실행합니다.
- logcat 최근 로그를 패널에 보여줍니다.
- 에이전트 도구도 제공합니다: `android_devices`, `android_screenshot`, `android_install`,
  `android_launch`, `android_logcat`, `android_tap`, `android_swipe`, `android_key`,
  `android_pair`, `android_connect`, `android_disconnect`

## 최근 업데이트

- 실시간 미러링을 scrcpy 기반으로 교체 (저지연, 30fps 제한, 2초 키프레임)
- 무선 디버깅 페어링/연결/해제를 패널에서 직접 수행 가능 (영역은 기본 접힘)
- 영상 프레임 누락 감지 시 자동으로 다시 연결해 깨진 화면 복구
- 영상 실패 이유 표시와 자동 재시도
- 패널 드래그 스와이프 입력 추가

## 사전 준비

- OpenCode Desktop
- Android SDK Platform-Tools의 `adb` (Android Studio를 설치했다면 SDK 폴더에 있습니다)
- 실기기에서 개발자 옵션 → USB 디버깅 또는 무선 디버깅 ON, PC 연결 허용

`adb` 경로 자동 탐색 순서: 플러그인 옵션 `adbPath` → `ANDROID_HOME`/`ANDROID_SDK_ROOT`
→ `%LOCALAPPDATA%\Android\Sdk\platform-tools\adb.exe` → PATH의 `adb`

## 설치

1. 저장소를 클론하고 의존성을 설치한 뒤 GUI 번들을 빌드합니다:

   ```powershell
   git clone https://github.com/Donian-kor/opencode-android-mirror.git
   cd opencode-android-mirror
   npm install
   npm run build
   ```

   빌드가 끝나면 `dist/gui-experimental.cjs`가 생성됩니다.

2. 전역 OpenCode 설정(`~/.config/opencode/opencode.jsonc`, Windows에서는
   `C:\Users\<사용자명>\.config\opencode\opencode.jsonc`)의 `plugins`에 이 폴더의
   절대경로를 추가합니다. Windows에서도 슬래시를 씁니다.

   ```jsonc
   {
     "plugins": ["C:/path/to/opencode-android-mirror"]
   }
   ```

3. OpenCode Desktop을 재시작하거나 채팅 입력창에 `/reload`를 입력합니다.
   **Settings > Extensions > Plugins**에서 플러그인이 켜져 있는지도 확인하세요.
   서버 코드가 바뀌는 업데이트는 GUI 껐다 켜기로는 부족하고 `/reload` 또는 앱 재시작이 필요합니다.
   리로드 후에는 열려 있던 안드로이드 패널 탭을 닫았다가 다시 여는 게 안전합니다.

업데이트할 때는 `git pull` 후 `npm install`과 `npm run build`를 다시 실행하고 위 3번처럼 리로드합니다.

## 사용

- 세션에서 **Add tab > 안드로이드 기기**를 열거나, 명령 팔레트에서 **"안드로이드 패널 열기"**를 실행합니다.
- 처음 USB로 연결할 때: 폰에서 개발자 옵션을 켜고(빌드 번호를 연속 7번 탭) `USB 디버깅`을 ON으로 한 뒤
  케이블을 연결하고, 폰 화면에 뜨는 디버깅 허용 팝업에서 허용을 누릅니다. 폰 화면은 잠금 해제 상태여야 합니다.

### 무선 연결

1. 폰에서 `설정 > 개발자 옵션 > 무선 디버깅`을 켭니다. PC와 폰이 같은 Wi-Fi에 있어야 합니다.
2. 폰 무선 디버깅 화면에서 **"기기를 페어링하려면 코드와 페어링"**을 눌러 페어링 주소(IP:포트와
   6자리 코드)를 확인하고, 패널의 **무선 디버깅 연결**(제목 클릭 시 펼쳐짐) 칸에 입력해 **페어링**을 누릅니다.
3. 무선 디버깅 메인 화면에 보이는 연결 주소(IP:포트)를 패널의 연결 주소 칸에 입력해 **연결**을 누릅니다.
   페어링 주소와 연결 주소는 포트가 다릅니다.
4. 연결이 끊기면 패널에서 **연결 해제**를 누릅니다.

- APK 설치: `…\app\build\outputs\apk\debug\app-debug.apk` 같은 경로를 입력하고 **APK 설치**.
- 앱 실행: 패키지명을 입력하고 **앱 실행**. 입력란의 기본값은 예시 패키지명이니 실제 앱 패키지명으로 바꿔 입력하세요.

## 옵션

전역 설정에서 패키지 객체 형태로 옵션을 줄 수 있습니다.

```jsonc
{
  "plugins": [
    {
      "package": "C:/…/opencode-android-mirror",
      "options": { "adbPath": "C:/…/platform-tools/adb.exe", "serial": "기기시리얼", "pollMs": 250 }
    }
  ]
}
```

- `adbPath`: adb 실행 파일 경로
- `serial`: 기본 기기 시리얼 (없으면 `device` 상태인 첫 기기)
- `pollMs`: 영상 대신 사진(PNG)으로 폴링할 때의 간격 ms (기본 250, 최소 100). 캡처 자체가 느려서 실제 간격은 캡처 시간 이상이 됩니다.

## 문제 해결

- **unauthorized**: 폰 화면의 디버깅 허용 팝업을 탭하세요. 케이블을 뺐다가 다시 꽂으면 팝업이 다시 뜰 수 있습니다.
- **연결된 기기가 없습니다**: USB 디버깅이 켜져 있는지, 케이블이 충전 전용이 아닌지 확인하세요.
- **영상이 안 나오고 사진만 나옴**: 상태 문구의 `(영상 실패: ...)` 뒤에 붙는 이유를 확인하세요.
  이 환경에서 영상 디코딩(WebCodecs)을 못 쓰거나 스트림이 실패한 경우 사진 모드로 자동 전환한 것입니다.
  사진 모드에서도 15초마다 영상을 자동 재시도하고, **새로고침** 버튼을 눌러도 영상을 다시 시도합니다.
  "서버가 예전 버전일 수 있습니다"라는 이유가 나오면 `/reload` 또는 Desktop 재시작 후 패널을 다시 여세요.
  처음 연결할 때는 scrcpy 서버 파일이 기기에 복사돼서 시작이 몇 초 늦을 수 있습니다.
- **화면이 깨져 보임**: 프레임 누락을 감지하면 자동으로 다시 연결해 복구합니다. 계속 깨지면 **새로고침**을 눌러보세요.
- **스와이프가 탭처럼 동작함**: 이동 거리가 짧으면 탭으로 처리됩니다. 조금 더 길게 드래그하세요.
- **무선 페어링/연결 실패**: 페어링 주소와 연결 주소의 포트는 서로 다릅니다. 폰 무선 디버깅 화면의
  안내대로 주소를 입력하고, 폰과 PC가 같은 Wi-Fi인지 확인하세요.
- **스크린샷을 받지 못했습니다**: 화면이 꺼져 있거나 보안 화면(캡처 차단)일 수 있습니다.
  다중 디스플레이 경고 문구는 자동 처리됩니다.
- **패널이 안 보임**: Settings > Extensions > Plugins에서 이 플러그인이 켜져 있는지,
  로딩 실패가 있으면 Reload 또는 Desktop 재시작을 확인하세요.
- GUI 플러그인 API는 experimental이라 OpenCode 업데이트 시 패널 API가 바뀔 수 있습니다.

## 라이선스

이 플러그인 자체는 저장소 소유자의 코드이며, 번들된 scrcpy 서버(`vendor/scrcpy-server-v5.1.jar`)는
Apache License 2.0을 따릅니다. 자세한 내용은 `vendor/LICENSE-scrcpy.txt`를 참고하세요.
