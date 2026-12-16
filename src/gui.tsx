import { Command, MenuItem, Panel, Plugin } from "@opencode/plugin/gui"
import { Show, createSignal, onCleanup, onMount } from "solid-js"
import { AndroidPanel } from "./rpc"

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

interface OkResult {
  ok: boolean
  message: string
}

interface ScreenshotResult extends OkResult {
  changed: boolean
  pngBase64: string
  width: number
  height: number
  serial: string
}

interface LogcatResult extends OkResult {
  text: string
}

export default Plugin.define({
  i18n: {
    en: {
      "panel.title": "Android device",
      "command.open": "Open Android panel",
      "menu.open": "Android device",
    },
    ko: {
      "panel.title": "안드로이드 기기",
      "command.open": "안드로이드 패널 열기",
      "menu.open": "안드로이드 기기",
    },
  },
  setup(ctx) {
    const pollMs =
      typeof ctx.options.pollMs === "number" && ctx.options.pollMs >= 250 ? ctx.options.pollMs : 1000
    const tab = {
      id: "main",
      get title() {
        return ctx.t("panel.title")
      },
    }

    const DevicePanel = () => {
      const [src, setSrc] = createSignal("")
      const [status, setStatus] = createSignal("연결 확인 중…")
      const [serial, setSerial] = createSignal("")
      const [dims, setDims] = createSignal<{ w: number; h: number } | null>(null)
      const [apkPath, setApkPath] = createSignal("")
      const [pkg, setPkg] = createSignal("com.novelflow.android")
      const [log, setLog] = createSignal("")
      const [busy, setBusy] = createSignal(false)

      let timer: ReturnType<typeof setInterval> | undefined
      let inflight = false
      let disposed = false

      const call = () => ctx.client.rpc(AndroidPanel)
      const screenshot = async (force: boolean) =>
        (await call().screenshot({ force })) as unknown as ScreenshotResult
      const tap = async (x: number, y: number) => (await call().tap({ x, y })) as unknown as OkResult
      const key = async (name: string) => (await call().keyevent({ key: name })) as unknown as OkResult
      const install = async (path: string) => (await call().install({ path })) as unknown as OkResult
      const launch = async (pkg: string) => (await call().launch({ package: pkg })) as unknown as OkResult
      const logcat = async () => (await call().logcat({ lines: 300 })) as unknown as LogcatResult

      const refresh = async (force = false) => {
        if (inflight || disposed) return
        inflight = true
        try {
          const result = await screenshot(force)
          if (disposed) return
          if (!result.ok) {
            setStatus(result.message || "기기를 찾을 수 없습니다.")
            return
          }
          setSerial(result.serial)
          if (result.width > 0 && result.height > 0) setDims({ w: result.width, h: result.height })
          if (result.changed && result.pngBase64) {
            setSrc(`data:image/png;base64,${result.pngBase64}`)
          }
          setStatus("연결됨 — 화면을 클릭하면 탭합니다")
        } catch (error) {
          if (!disposed) setStatus(errorMessage(error))
        } finally {
          inflight = false
        }
      }

      onMount(() => {
        void refresh(true)
        timer = setInterval(() => {
          void refresh(false)
        }, pollMs)
      })
      onCleanup(() => {
        disposed = true
        if (timer !== undefined) clearInterval(timer)
      })

      const act = async (run: () => Promise<{ ok: boolean; message: string }>, after?: () => Promise<void>) => {
        setBusy(true)
        try {
          const result = await run()
          setStatus(result.ok ? result.message || "완료" : result.message || "실패")
          if (result.ok && after) await after()
        } catch (error) {
          setStatus(errorMessage(error))
        } finally {
          setBusy(false)
        }
      }

      const onImageClick = (event: MouseEvent) => {
        const image = event.currentTarget as HTMLImageElement
        const size = dims()
        if (!size) return
        const rect = image.getBoundingClientRect()
        if (rect.width === 0 || rect.height === 0) return
        const x = Math.round(((event.clientX - rect.left) / rect.width) * size.w)
        const y = Math.round(((event.clientY - rect.top) / rect.height) * size.h)
        void act(
          () => tap(x, y),
          async () => {
            await refresh(true)
          },
        )
      }

      const loadLogcat = async () => {
        setBusy(true)
        try {
          const result = await logcat()
          if (result.ok) {
            setLog(result.text || "(로그 없음)")
            setStatus("logcat을 불러왔습니다.")
          } else {
            setStatus(result.message || "logcat 실패")
          }
        } catch (error) {
          setStatus(errorMessage(error))
        } finally {
          setBusy(false)
        }
      }

      const size = () => dims()

      return (
        <div
          style={{
            display: "flex",
            "flex-direction": "column",
            gap: "8px",
            padding: "10px",
            "max-height": "100%",
            overflow: "auto",
            "font-size": "13px",
          }}
        >
          <div style={{ display: "flex", "align-items": "center", gap: "8px" }}>
            <strong>{ctx.t("panel.title")}</strong>
            <span style={{ opacity: "0.7" }}>{status()}</span>
          </div>
          <Show when={serial()}>
            <div style={{ opacity: "0.7", "font-size": "12px" }}>
              {serial()}
              {size() ? ` · ${size()!.w}×${size()!.h}` : ""}
            </div>
          </Show>

          <Show
            when={src()}
            fallback={<div style={{ padding: "28px 8px", "text-align": "center", opacity: "0.7" }}>화면 대기 중…</div>}
          >
            <img
              src={src()}
              alt="Android screen"
              onClick={onImageClick}
              style={{ width: "100%", "border-radius": "8px", background: "#000", cursor: "pointer" }}
            />
          </Show>

          <div style={{ display: "flex", gap: "6px", "flex-wrap": "wrap" }}>
            <button disabled={busy()} onClick={() => void refresh(true)}>
              새로고침
            </button>
            <button disabled={busy()} onClick={() => void act(() => key("back"))}>
              뒤로
            </button>
            <button disabled={busy()} onClick={() => void act(() => key("home"))}>
              홈
            </button>
            <button disabled={busy()} onClick={() => void act(() => key("recents"))}>
              최근 앱
            </button>
          </div>

          <label style={{ display: "flex", "flex-direction": "column", gap: "4px" }}>
            APK 경로
            <input
              type="text"
              placeholder="C:/…/app-debug.apk"
              value={apkPath()}
              onInput={(event) => setApkPath(event.currentTarget.value)}
            />
          </label>
          <div>
            <button
              disabled={busy()}
              onClick={() => {
                const path = apkPath().trim()
                if (!path) {
                  setStatus("APK 경로를 입력하세요.")
                  return
                }
                void act(
                  () => install(path),
                  async () => {
                    await refresh(true)
                  },
                )
              }}
            >
              APK 설치
            </button>
          </div>

          <label style={{ display: "flex", "flex-direction": "column", gap: "4px" }}>
            패키지명
            <input
              type="text"
              value={pkg()}
              onInput={(event) => setPkg(event.currentTarget.value)}
            />
          </label>
          <div>
            <button
              disabled={busy()}
              onClick={() => {
                const name = pkg().trim()
                if (!name) {
                  setStatus("패키지명을 입력하세요.")
                  return
                }
                void act(
                  () => launch(name),
                  async () => {
                    await refresh(true)
                  },
                )
              }}
            >
              앱 실행
            </button>
          </div>

          <div>
            <button disabled={busy()} onClick={() => void loadLogcat()}>
              logcat 가져오기
            </button>
          </div>
          <Show when={log()}>
            <pre
              style={{
                margin: "0",
                padding: "8px",
                "font-size": "11px",
                "white-space": "pre-wrap",
                "word-break": "break-all",
                "max-height": "260px",
                overflow: "auto",
                background: "rgba(127,127,127,0.12)",
                "border-radius": "6px",
              }}
            >
              {log()}
            </pre>
          </Show>
        </div>
      )
    }

    ctx.add(Panel, {
      id: "main",
      region: "side",
      width: 420,
      list: (input) => (input.open.includes("main") ? [tab] : []),
      render: () => <DevicePanel />,
    })

    ctx.add(MenuItem, {
      menu: "session.panel",
      id: "open",
      title: ctx.t("menu.open"),
      run: () => {
        const session = ctx.sessions.current()
        if (session) void ctx.layout.open(`${ctx.id}:main`, session)
      },
    })

    ctx.add(Command, {
      id: "open",
      title: ctx.t("command.open"),
      slash: { name: "android" },
      run: () => {
        const session = ctx.sessions.current()
        if (session) void ctx.layout.open(`${ctx.id}:main`, session)
      },
    })
  },
})
