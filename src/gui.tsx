import { Command, MenuItem, Panel, Plugin } from "@opencode/plugin/gui"
import { For, Show, createEffect, createSignal, onCleanup, onMount } from "solid-js"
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

interface DeviceEntry {
  serial: string
  state: string
  model: string
}

interface DevicesResult extends OkResult {
  devices: DeviceEntry[]
}

interface StreamFrameEvent extends OkResult {
  dataBase64: string
  configBase64: string
  key: boolean
  width: number
  height: number
  deviceWidth: number
  deviceHeight: number
  serial: string
  seq: number
}

interface StreamStartResult extends OkResult {
  streamId: number
}

interface StreamFrameResult extends StreamFrameEvent, OkResult {
  streamId: number
  seq: number
  hasFrame: boolean
  ended: boolean
  gap: boolean
  latestSeq: number
  frames?: StreamFrameEvent[]
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/** Annex B 바이트를 길이 접두사(AVCC) 형식으로 바꾼다. */
function annexBToAvcc(bytes: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = []
  let total = 0
  let start = -1
  let codeLength = 0
  const pushNal = (from: number, to: number) => {
    const length = to - from
    if (length <= 0) return
    const header = new Uint8Array(4)
    new DataView(header.buffer).setUint32(0, length)
    parts.push(header, bytes.subarray(from, to))
    total += 4 + length
  }
  for (let i = 0; i + 2 < bytes.length; i++) {
    if (bytes[i] !== 0 || bytes[i + 1] !== 0) continue
    let len = 0
    if (bytes[i + 2] === 1) len = 3
    else if (i + 3 < bytes.length && bytes[i + 2] === 0 && bytes[i + 3] === 1) len = 4
    if (!len) continue
    if (start >= 0) pushNal(start, i)
    start = i + len
    codeLength = len
    i += len - 1
  }
  if (start >= 0) pushNal(start, bytes.length)
  void codeLength
  if (!parts.length) return bytes
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

function nalsOf(bytes: Uint8Array): Uint8Array[] {
  const nals: Uint8Array[] = []
  let start = -1
  for (let i = 0; i + 2 < bytes.length; i++) {
    if (bytes[i] !== 0 || bytes[i + 1] !== 0) continue
    let len = 0
    if (bytes[i + 2] === 1) len = 3
    else if (i + 3 < bytes.length && bytes[i + 2] === 0 && bytes[i + 3] === 1) len = 4
    if (!len) continue
    if (start >= 0) nals.push(bytes.subarray(start, i))
    start = i + len
    i += len - 1
  }
  if (start >= 0) nals.push(bytes.subarray(start))
  return nals
}

function buildAvccDescription(sps: Uint8Array, pps: Uint8Array): Uint8Array {
  const out = new Uint8Array(7 + 2 + sps.length + 1 + 2 + pps.length)
  let o = 0
  out[o++] = 1
  out[o++] = sps[1] ?? 0x64
  out[o++] = sps[2] ?? 0
  out[o++] = sps[3] ?? 0x28
  out[o++] = 0xff
  out[o++] = 0xe1
  new DataView(out.buffer, out.byteOffset, out.byteLength).setUint16(o, sps.length)
  o += 2
  out.set(sps, o)
  o += sps.length
  out[o++] = 1
  new DataView(out.buffer, out.byteOffset, out.byteLength).setUint16(o, pps.length)
  o += 2
  out.set(pps, o)
  return out
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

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
      typeof ctx.options.pollMs === "number" && ctx.options.pollMs >= 100 ? ctx.options.pollMs : 250
    // 탭 제목: 연결된 기기의 모델명이 확인되면 그 이름을 표시한다.
    const [deviceName, setDeviceName] = createSignal("")
    const tab = {
      id: "main",
      get title() {
        return deviceName() || ctx.t("panel.title")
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
      const [devices, setDevices] = createSignal<DeviceEntry[]>([])
      const [selectedSerial, setSelectedSerial] = createSignal("")
      const [pairAddr, setPairAddr] = createSignal("")
      const [pairCode, setPairCode] = createSignal("")
      const [connectAddr, setConnectAddr] = createSignal("")
      const [streaming, setStreaming] = createSignal(false)
      const [wirelessOpen, setWirelessOpen] = createSignal(false)

      let inflight = false
      let disposed = false
      let canvasEl: HTMLCanvasElement | undefined
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let decoder: any
      let decoderKey = ""
      let frameTimestamp = 0
      let lastFrameAt = 0
      let streamStartedAt = 0
      let deviceDims: { w: number; h: number } | null = null
      let currentStreamId = 0
      let expectedSeq = 0
      let streamGeneration = 0
      let restartInFlight = false
      let lastStreamError = ""
      let lastFedSeq = -1
      // 영상 실패가 반복되면 자동 재시도 간격을 늘려 영상/사진 왕복을 막는다.
      let autoRetryCount = 0
      let nextAutoRetryAt = 0
      let videoUnsupported = false

      const call = () => ctx.client.rpc(AndroidPanel)
      const serialArg = () => {
        const value = selectedSerial().trim()
        return value ? { serial: value } : {}
      }
      const screenshot = async (force: boolean) =>
        (await call().screenshot({ force, ...serialArg() })) as unknown as ScreenshotResult
      const tap = async (x: number, y: number) =>
        (await call().tap({ x, y, ...serialArg() })) as unknown as OkResult
      const swipe = async (x1: number, y1: number, x2: number, y2: number, durationMs: number) =>
        (await call().swipe({ x1, y1, x2, y2, durationMs, ...serialArg() })) as unknown as OkResult
      const key = async (name: string) =>
        (await call().keyevent({ key: name, ...serialArg() })) as unknown as OkResult
      const install = async (path: string) =>
        (await call().install({ path, ...serialArg() })) as unknown as OkResult
      const launch = async (name: string) =>
        (await call().launch({ package: name, ...serialArg() })) as unknown as OkResult
      const logcat = async () => (await call().logcat({ lines: 300, ...serialArg() })) as unknown as LogcatResult
      const pair = async (address: string, code: string) =>
        (await call().pair({ address, code })) as unknown as OkResult
      const connect = async (address: string) => (await call().connect({ address })) as unknown as OkResult
      const disconnect = async (address: string) =>
        (await call().disconnect({ address })) as unknown as OkResult

      const refreshDevices = async () => {
        try {
          const result = (await call().devices({})) as unknown as DevicesResult
          if (disposed || !result.ok) return
          setDevices(result.devices)
          if (!selectedSerial()) {
            const ready = result.devices.find((device) => device.state === "device")
            if (ready) setSelectedSerial(ready.serial)
          }
        } catch {
          // 목록 조회 실패는 폴링/스트림 상태 메시지로 안내됨
        }
      }

      const refresh = async (force = false) => {
        if (inflight || disposed || streaming()) return
        inflight = true
        try {
          const result = await screenshot(force)
          if (disposed) return
          if (!result.ok) {
            setStatus(result.message || "기기를 찾을 수 없습니다.")
            return
          }
          setSerial(result.serial)
          if (!selectedSerial()) setSelectedSerial(result.serial)
          if (result.width > 0 && result.height > 0) {
            deviceDims = { w: result.width, h: result.height }
            setDims(deviceDims)
          }
          if (result.changed && result.pngBase64) {
            setSrc(`data:image/png;base64,${result.pngBase64}`)
          }
          setStatus(
            lastStreamError
              ? `연결됨 — 사진 모드 (영상 실패: ${lastStreamError})`
              : "연결됨 — 사진을 보고 있습니다 (영상 실패 시 자동 전환)",
          )
        } catch (error) {
          if (!disposed) setStatus(errorMessage(error))
        } finally {
          inflight = false
        }
      }

      const closeDecoder = () => {
        try {
          decoder?.close()
        } catch {
          // 이미 닫힌 디코더
        }
        decoder = undefined
        decoderKey = ""
      }

      const fallbackToPoll = (message?: string) => {
        if (disposed) return
        if (message) lastStreamError = message.slice(0, 140)
        autoRetryCount++
        nextAutoRetryAt = Date.now() + Math.min(15_000 * 2 ** (autoRetryCount - 1), 120_000)
        setStreaming(false)
        closeDecoder()
        if (message) setStatus(message)
        void call()
          .streamStop({})
          .catch(() => {})
        void refresh(true)
      }

      const configureDecoder = (configBytes: Uint8Array, width: number, height: number): boolean => {
        const VideoDecoderCtor = (
          globalThis as unknown as {
            VideoDecoder?: new (callbacks: {
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              output: (frame: any) => void
              error: (error: unknown) => void
            }) => {
              configure: (config: Record<string, unknown>) => void
              decode: (chunk: unknown) => void
              close: () => void
              decodeQueueSize: number
            }
          }
        ).VideoDecoder
        if (!VideoDecoderCtor || !canvasEl) return false
        const nals = nalsOf(configBytes)
        const sps = nals.find((nal) => (nal[0] & 0x1f) === 7)
        const pps = nals.find((nal) => (nal[0] & 0x1f) === 8)
        if (!sps || !pps) return false
        const hex = (value: number) => value.toString(16).padStart(2, "0")
        const codec = `avc1.${hex(sps[1] ?? 0x64)}${hex(sps[2] ?? 0)}${hex(sps[3] ?? 0x28)}`
        const key = `${codec}:${[...sps].map(hex).join("")}:${[...pps].map(hex).join("")}`
        if (decoder && decoderKey === key) return true
        closeDecoder()
        try {
          decoder = new VideoDecoderCtor({
            output: (frame: { close: () => void }) => {
              try {
                const canvas = canvasEl
                if (canvas) {
                  if (canvas.width !== width || canvas.height !== height) {
                    canvas.width = width
                    canvas.height = height
                  }
                  canvas.getContext("2d")?.drawImage(frame as unknown as CanvasImageSource, 0, 0, width, height)
                }
              } finally {
                frame.close()
              }
            },
            error: (error) => {
              fallbackToPoll(`영상 디코딩 오류: ${errorMessage(error)} — 사진 모드로 전환했습니다.`)
            },
          })
          decoder.configure({
            codec,
            description: buildAvccDescription(sps, pps),
            optimizeForLatency: true,
          })
          decoderKey = key
          return true
        } catch (error) {
          fallbackToPoll(`영상 디코더 설정 실패: ${errorMessage(error)} — 사진 모드로 전환했습니다.`)
          return false
        }
      }

      /** Annex B 시작 코드가 없으면 이미 AVCC 형식으로 온 프레임으로 본다. */
      const isAnnexB = (bytes: Uint8Array) =>
        bytes.length > 3 && bytes[0] === 0 && bytes[1] === 0 && (bytes[2] === 0 || bytes[2] === 1)

      const feedFrame = (frame: StreamFrameEvent) => {
        if (disposed) return
        // 같은 프레임을 두 번 먹이면 참조가 깨져 화면이 망가지므로 순번으로 거른다.
        if (frame.seq <= lastFedSeq) return
        lastFedSeq = frame.seq
        lastFrameAt = Date.now()
        setStreaming(true)
        setSerial(frame.serial)
        if (!selectedSerial()) setSelectedSerial(frame.serial)
        if (frame.deviceWidth > 0 && frame.deviceHeight > 0) {
          deviceDims = { w: frame.deviceWidth, h: frame.deviceHeight }
          setDims(deviceDims)
        }
        if (frame.configBase64) configureDecoder(base64ToBytes(frame.configBase64), frame.width, frame.height)
        if (!decoder) return
        if (decoder.decodeQueueSize > 150) {
          void restartStream()
          return
        }
        const data = base64ToBytes(frame.dataBase64)
        try {
          const chunkData = isAnnexB(data) ? annexBToAvcc(data) : data
          const EncodedVideoChunkCtor = (
            globalThis as unknown as { EncodedVideoChunk?: new (init: Record<string, unknown>) => unknown }
          ).EncodedVideoChunk
          if (!EncodedVideoChunkCtor) {
            fallbackToPoll("영상 디코딩 기능을 찾을 수 없습니다 — 사진 모드로 전환했습니다.")
            return
          }
          decoder.decode(
            new EncodedVideoChunkCtor({
              type: frame.key ? "key" : "delta",
              timestamp: frameTimestamp,
              data: chunkData,
            }),
          )
          frameTimestamp += 16_667
        } catch (error) {
          fallbackToPoll(`영상 디코딩 오류: ${errorMessage(error)} — 사진 모드로 전환했습니다.`)
        }
      }

      /** 사용자가 직접 요청할 때는 백오프를 무시하고 즉시 영상을 다시 시도한다. */
      const retryStreamNow = () => {
        autoRetryCount = 0
        nextAutoRetryAt = 0
        void startStream()
      }

      const startStream = async () => {
        if (disposed) return
        const hasDecoder = Boolean((globalThis as unknown as { VideoDecoder?: unknown }).VideoDecoder)
        const hasChunk = Boolean((globalThis as unknown as { EncodedVideoChunk?: unknown }).EncodedVideoChunk)
        if (!hasDecoder || !hasChunk) {
          videoUnsupported = true
          fallbackToPoll("이 환경은 실시간 영상 디코딩을 지원하지 않습니다 — 사진 모드로 전환했습니다.")
          return
        }
        setStreaming(true)
        streamStartedAt = Date.now()
        lastFrameAt = 0
        lastFedSeq = -1
        frameTimestamp = 0
        closeDecoder()
        setStatus("실시간 영상 연결 중…")
        try {
          const result = (await call().streamStart(serialArg())) as unknown as StreamStartResult
          if (disposed) return
          if (!result.ok) {
            fallbackToPoll(result.message || "영상 스트림을 시작하지 못했습니다 — 사진 모드로 전환했습니다.")
            return
          }
          if (!result.streamId) {
            fallbackToPoll(
              "영상 스트림 응답에 세션 정보가 없습니다. 서버가 예전 버전일 수 있습니다 — /reload 또는 앱 재시작 후 다시 여세요.",
            )
            return
          }
          lastStreamError = ""
          videoUnsupported = false
          autoRetryCount = 0
          nextAutoRetryAt = 0
          currentStreamId = result.streamId
          expectedSeq = 0
          streamGeneration++
          setStatus("실시간 영상 — 클릭은 탭, 드래그는 스와이프")
        } catch (error) {
          if (!disposed) fallbackToPoll(`영상 스트림 오류: ${errorMessage(error)}`)
        }
      }

      const restartStream = async () => {
        if (restartInFlight || disposed) return
        restartInFlight = true
        try {
          closeDecoder()
          try {
            await call().streamStop({})
          } catch {
            // 재시작 전 정리는 실패해도 새 스트림 시작이 우선
          }
          await startStream()
        } finally {
          restartInFlight = false
        }
      }

      /**
       * 서버 버퍼에서 프레임을 순번대로 꺼낸다.
       * 순번이 건너뛰면(gap) 뒤 프레임으로 참조가 깨지므로 공급하지 않고
       * 키프레임부터 다시 받기 위해 스트림을 재시작한다.
       */
      const streamLoop = async () => {
        while (!disposed) {
          if (!streaming()) {
            await sleep(500)
            continue
          }
          const generation = streamGeneration
          const streamId = currentStreamId
          const seq = expectedSeq
          if (!streamId) {
            await sleep(100)
            continue
          }
          while (!disposed && streaming() && decoder && decoder.decodeQueueSize > 30) {
            await sleep(20)
          }
          if (disposed) break
          if (!streaming()) continue
          if (generation !== streamGeneration) continue
          let result: StreamFrameResult
          try {
            result = (await call().streamFrame({ streamId, seq, waitMs: 1500 })) as unknown as StreamFrameResult
          } catch (error) {
            if (!disposed && generation === streamGeneration) {
              fallbackToPoll(`영상 스트림 오류: ${errorMessage(error)}`)
            }
            continue
          }
          if (disposed) break
          if (generation !== streamGeneration) continue
          if (!result.ok) {
            fallbackToPoll(result.message || "영상 프레임을 가져오지 못했습니다 — 사진 모드로 전환했습니다.")
            continue
          }
          if (result.gap || result.seq !== seq) {
            setStatus("영상 일부가 누락돼 다시 연결합니다…")
            await restartStream()
            continue
          }
          if (result.ended) {
            fallbackToPoll(
              result.message ? `${result.message} — 사진 모드로 전환했습니다.` : "영상 스트림 종료 — 사진 모드로 전환했습니다.",
            )
            continue
          }
          if (!result.hasFrame) continue
          const batch = result.frames && result.frames.length > 1 ? result.frames : [result]
          let expected = seq
          for (const frame of batch) {
            // 순번이 연속일 때만 먹인다. 건너뛰면 다음 RPC에서 gap으로 감지해 재연결한다.
            if (frame.seq !== expected) break
            if (frame.configBase64) configureDecoder(base64ToBytes(frame.configBase64), frame.width, frame.height)
            feedFrame(frame)
            expected = frame.seq + 1
            expectedSeq = expected
          }
          lastFrameAt = Date.now()
        }
      }

      const pollLoop = async () => {
        while (!disposed) {
          if (!streaming()) {
            const startedAt = Date.now()
            await refresh(false)
            if (!disposed && !streaming() && !videoUnsupported && Date.now() >= nextAutoRetryAt) {
              void startStream()
            }
            const elapsed = Date.now() - startedAt
            await sleep(Math.max(0, pollMs - elapsed))
          } else {
            const now = Date.now()
            const noFrameYet = lastFrameAt === 0 && now - streamStartedAt > 15_000
            const stalled = lastFrameAt > 0 && now - lastFrameAt > 10_000
            if (noFrameYet || stalled) {
              fallbackToPoll("영상 응답이 없어 사진 모드로 전환했습니다.")
            }
            await sleep(500)
          }
        }
      }

      // 선택된 기기(없으면 첫 연결 기기)의 모델명을 탭 제목에 반영한다.
      createEffect(() => {
        const list = devices()
        const selected = selectedSerial()
        const target = list.find((device) => device.serial === selected) ?? list.find((device) => device.state === "device")
        setDeviceName(target?.model || "")
      })

      onMount(() => {
        void refreshDevices()
        void (async () => {
          await startStream()
          await streamLoop()
        })()
        void pollLoop()
      })
      onCleanup(() => {
        disposed = true
        setDeviceName("")
        closeDecoder()
        void call()
          .streamStop({})
          .catch(() => {})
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

      const mapPoint = (
        clientX: number,
        clientY: number,
        element: HTMLElement,
      ): { x: number; y: number } | undefined => {
        const size = deviceDims ?? dims()
        if (!size) return undefined
        const rect = element.getBoundingClientRect()
        if (rect.width === 0 || rect.height === 0) return undefined
        const px = Math.round(((clientX - rect.left) / rect.width) * size.w)
        const py = Math.round(((clientY - rect.top) / rect.height) * size.h)
        return {
          x: Math.min(Math.max(px, 0), size.w - 1),
          y: Math.min(Math.max(py, 0), size.h - 1),
        }
      }

      // 클릭은 탭, 드래그는 스와이프로 보낸다. 이동 거리가 작으면 탭으로 취급한다.
      let dragStart: { clientX: number; clientY: number; at: number; pointerId: number } | undefined

      const onPointerDown = (event: PointerEvent) => {
        if (event.pointerType === "mouse" && event.button !== 0) return
        dragStart = { clientX: event.clientX, clientY: event.clientY, at: performance.now(), pointerId: event.pointerId }
        try {
          ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
        } catch {
          // 캡처 실패 시에도 요소 위에서 놓으면 처리된다
        }
      }

      const onPointerUp = (event: PointerEvent) => {
        const start = dragStart
        dragStart = undefined
        if (!start || event.pointerId !== start.pointerId) return
        const element = event.currentTarget as HTMLElement
        const from = mapPoint(start.clientX, start.clientY, element)
        const to = mapPoint(event.clientX, event.clientY, element)
        if (!from || !to) return
        const moved = Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY)
        if (moved < 8) {
          void act(
            () => tap(to.x, to.y),
            async () => {
              await refresh(true)
            },
          )
          return
        }
        const durationMs = Math.min(Math.max(Math.round(performance.now() - start.at), 120), 1200)
        void act(
          () => swipe(from.x, from.y, to.x, to.y, durationMs),
          async () => {
            await refresh(true)
          },
        )
      }

      const onPointerCancel = () => {
        dragStart = undefined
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
      const deviceLabel = () => {
        const name = deviceName()
        return name ? `${ctx.t("panel.title")} · ${name}` : ctx.t("panel.title")
      }

      const inputStyle = {
        width: "100%",
        "box-sizing": "border-box",
      } as const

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
          <div style={{ display: "flex", "align-items": "center", gap: "8px", "flex-wrap": "wrap" }}>
            <strong>{deviceLabel()}</strong>
            <span style={{ opacity: "0.7" }}>{status()}</span>
          </div>
          <Show when={serial()}>
            <div style={{ opacity: "0.7", "font-size": "12px", "word-break": "break-all" }}>
              {serial()}
              {size() ? ` · ${size()!.w}×${size()!.h}` : ""}
              {streaming() ? " · 실시간 영상" : ""}
            </div>
          </Show>

          <Show when={devices().length > 1}>
            <label style={{ display: "flex", "flex-direction": "column", gap: "4px" }}>
              기기
              <select
                value={selectedSerial()}
                onChange={(event) => {
                  const value = event.currentTarget.value
                  setSelectedSerial(value)
                  setSerial(value)
                  setSrc("")
                  closeDecoder()
                  if (streaming()) void restartStream()
                  else {
                    retryStreamNow()
                    void refresh(true)
                  }
                }}
              >
                <option value="">자동 선택</option>
                <For each={devices()}>
                  {(device) => (
                    <option value={device.serial}>
                      {device.serial} ({device.state})
                    </option>
                  )}
                </For>
              </select>
            </label>
          </Show>

          <Show
            when={streaming()}
            fallback={
              <Show
                when={src()}
                fallback={
                  <div style={{ padding: "28px 8px", "text-align": "center", opacity: "0.7" }}>화면 대기 중…</div>
                }
              >
                <img
                  src={src()}
                  alt="Android screen"
                  onPointerDown={onPointerDown} onPointerUp={onPointerUp} onPointerCancel={onPointerCancel}
                  style={{ width: "100%", "border-radius": "8px", background: "#000", cursor: "pointer", "touch-action": "none" }}
                />
              </Show>
            }
          >
            <canvas
              ref={(el) => {
                canvasEl = el
              }}
              onPointerDown={onPointerDown} onPointerUp={onPointerUp} onPointerCancel={onPointerCancel}
              style={{ width: "100%", "border-radius": "8px", background: "#000", cursor: "pointer", "touch-action": "none" }}
            />
          </Show>

          <div style={{ display: "flex", gap: "6px", "flex-wrap": "wrap" }}>
            <button
              disabled={busy()}
              onClick={() => {
                if (streaming()) void restartStream()
                else {
                  retryStreamNow()
                  void refresh(true)
                }
              }}
            >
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

          <div style={{ "border-top": "1px solid rgba(127,127,127,0.3)", "padding-top": "8px", display: "flex", "flex-direction": "column", gap: "6px" }}>
            <button
              type="button"
              aria-expanded={wirelessOpen()}
              onClick={() => setWirelessOpen(!wirelessOpen())}
              style={{
                display: "flex",
                "align-items": "center",
                "justify-content": "space-between",
                width: "100%",
                "text-align": "left",
                "font-size": "12px",
                "font-weight": "bold",
                cursor: "pointer",
              }}
            >
              <span>무선 디버깅 연결</span>
              <span aria-hidden="true">{wirelessOpen() ? "▾" : "▸"}</span>
            </button>
            <Show when={wirelessOpen()}>
              <div style={{ display: "flex", "flex-direction": "column", gap: "6px" }}>
            <span style={{ opacity: "0.7", "font-size": "12px" }}>
              폰에서 개발자 옵션 &gt; 무선 디버깅을 켜고, 페어링 주소·코드를 입력하세요.
            </span>
            <label style={{ display: "flex", "flex-direction": "column", gap: "4px" }}>
              페어링 주소
              <input
                type="text"
                style={inputStyle}
                placeholder="192.168.0.10:37123"
                value={pairAddr()}
                onInput={(event) => setPairAddr(event.currentTarget.value)}
              />
            </label>
            <label style={{ display: "flex", "flex-direction": "column", gap: "4px" }}>
              페어링 코드
              <input
                type="text"
                style={inputStyle}
                inputmode="numeric"
                placeholder="6자리 코드"
                value={pairCode()}
                onInput={(event) => setPairCode(event.currentTarget.value)}
              />
            </label>
            <div>
              <button
                disabled={busy()}
                onClick={() => {
                  const address = pairAddr().trim()
                  const code = pairCode().trim()
                  if (!address || !code) {
                    setStatus("페어링 주소와 코드를 입력하세요.")
                    return
                  }
                  void act(
                    () => pair(address, code),
                    async () => {
                      setStatus("페어링 완료 — 이제 연결 주소를 입력해 연결하세요.")
                    },
                  )
                }}
              >
                페어링
              </button>
            </div>
            <label style={{ display: "flex", "flex-direction": "column", gap: "4px" }}>
              연결 주소
              <input
                type="text"
                style={inputStyle}
                placeholder="192.168.0.10:41234"
                value={connectAddr()}
                onInput={(event) => setConnectAddr(event.currentTarget.value)}
              />
            </label>
            <div style={{ display: "flex", gap: "6px", "flex-wrap": "wrap" }}>
              <button
                disabled={busy()}
                onClick={() => {
                  const address = connectAddr().trim()
                  if (!address) {
                    setStatus("연결 주소를 입력하세요.")
                    return
                  }
                  void act(
                    () => connect(address),
                    async () => {
                      setSelectedSerial(address)
                      setSerial(address)
                      await refreshDevices()
                      await restartStream()
                    },
                  )
                }}
              >
                연결
              </button>
              <button
                disabled={busy()}
                onClick={() => {
                  const address = connectAddr().trim() || selectedSerial().trim()
                  if (!address) {
                    setStatus("연결 해제할 주소를 입력하세요.")
                    return
                  }
                  void act(
                    () => disconnect(address),
                    async () => {
                      if (selectedSerial() === address) setSelectedSerial("")
                      await refreshDevices()
                    },
                  )
                }}
              >
                연결 해제
              </button>
            </div>
              </div>
            </Show>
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
