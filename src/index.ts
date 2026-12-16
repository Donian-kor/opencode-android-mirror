import { mkdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { Plugin } from "@opencode/plugin"
import * as adb from "./adb"
import { AndroidPanel } from "./rpc"
import { startAdbStream, type StreamFrame, type StreamHandle } from "./stream"

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function ok(message = ""): { ok: boolean; message: string } {
  return { ok: true, message }
}

function fail(error: unknown): { ok: boolean; message: string } {
  return { ok: false, message: messageOf(error) }
}

const str = { type: "string" } as const
const int = { type: "integer" } as const

export default Plugin.define({
  id: "android-panel",
  async setup(ctx) {
    const base: adb.AdbOptions = {
      adbPath: asString(ctx.options.adbPath),
      serial: asString(ctx.options.serial),
    }

    let activeStream: StreamHandle | undefined

    // 프레임은 세션 버퍼에 쌓고 패널이 순서대로 꺼내 간다(RPC 폴링).
    // 이벤트 푸시는 프레임이 누락되면 키프레임이 거의 없는 H.264에서
    // 복구할 수 없으므로, 순번으로 누락을 감지해 재연결할 수 있게 했다.
    interface StreamSession {
      id: number
      frames: StreamFrame[]
      baseSeq: number
      ended: boolean
      error?: string
      waiters: Set<() => void>
    }
    let session: StreamSession | undefined
    let nextStreamId = 0
    const STREAM_BUFFER_LIMIT = 900
    const STREAM_BUFFER_TRIM = 300

    const notifySession = (target: StreamSession) => {
      const waiters = [...target.waiters]
      target.waiters.clear()
      for (const waiter of waiters) waiter()
    }

    const waitForChange = (target: StreamSession, timeoutMs: number, signal?: AbortSignal) =>
      new Promise<void>((resolve) => {
        if (signal?.aborted) {
          resolve()
          return
        }
        let done = () => {}
        const timer = setTimeout(() => done(), timeoutMs)
        done = () => {
          clearTimeout(timer)
          target.waiters.delete(done)
          signal?.removeEventListener("abort", done)
          resolve()
        }
        signal?.addEventListener("abort", done)
        target.waiters.add(done)
      })

    const stopStream = async () => {
      const current = activeStream
      activeStream = undefined
      if (session) {
        session.ended = true
        notifySession(session)
      }
      if (current) await current.stop()
    }

    await ctx.rpc.register(AndroidPanel, {
      devices: async () => {
        try {
          return { ok: true, message: "", devices: await adb.listDevices(base) }
        } catch (error) {
          return { ok: false, message: messageOf(error), devices: [] }
        }
      },
      screenshot: async (input) => {
        const value = input as { serial?: string; force?: boolean }
        try {
          const result = await adb.screenshot(base, value.serial, value.force === true)
          return { ok: true, message: "", ...result }
        } catch (error) {
          return {
            ok: false,
            message: messageOf(error),
            changed: false,
            pngBase64: "",
            width: 0,
            height: 0,
            serial: "",
          }
        }
      },
      tap: async (input) => {
        const value = input as { x: number; y: number; serial?: string }
        try {
          await adb.tap(base, value.x, value.y, value.serial)
          return ok()
        } catch (error) {
          return fail(error)
        }
      },
      swipe: async (input) => {
        const value = input as { x1: number; y1: number; x2: number; y2: number; durationMs?: number; serial?: string }
        try {
          await adb.swipe(base, value.x1, value.y1, value.x2, value.y2, value.durationMs ?? 300, value.serial)
          return ok()
        } catch (error) {
          return fail(error)
        }
      },
      keyevent: async (input) => {
        const value = input as { key: string; serial?: string }
        try {
          await adb.keyevent(base, value.key, value.serial)
          return ok()
        } catch (error) {
          return fail(error)
        }
      },
      install: async (input) => {
        const value = input as { path: string; serial?: string }
        try {
          return ok(await adb.installApk(base, value.path, value.serial))
        } catch (error) {
          return fail(error)
        }
      },
      launch: async (input) => {
        const value = input as { package: string; serial?: string }
        try {
          return ok(await adb.launchPackage(base, value.package, value.serial))
        } catch (error) {
          return fail(error)
        }
      },
      pair: async (input) => {
        const value = input as { address: string; code: string }
        try {
          return ok(await adb.pairDevice(base, value.address, value.code))
        } catch (error) {
          return fail(error)
        }
      },
      connect: async (input) => {
        const value = input as { address: string }
        try {
          await stopStream()
          return ok(await adb.connectDevice(base, value.address))
        } catch (error) {
          return fail(error)
        }
      },
      disconnect: async (input) => {
        const value = input as { address: string }
        try {
          await stopStream()
          return ok(await adb.disconnectDevice(base, value.address))
        } catch (error) {
          return fail(error)
        }
      },
      streamStart: async (input) => {
        const value = input as { serial?: string }
        try {
          await stopStream()
          const current: StreamSession = {
            id: ++nextStreamId,
            frames: [],
            baseSeq: 0,
            ended: false,
            waiters: new Set(),
          }
          session = current
          let handle!: StreamHandle
          handle = await startAdbStream(base, value.serial, {
            onFrame: (frame) => {
              if (session !== current) return
              current.frames.push(frame)
              if (current.frames.length > STREAM_BUFFER_LIMIT) {
                current.frames.splice(0, STREAM_BUFFER_TRIM)
                current.baseSeq += STREAM_BUFFER_TRIM
              }
              notifySession(current)
            },
            onError: (message) => {
              if (activeStream === handle) activeStream = undefined
              if (session === current) {
                current.error = message
                current.ended = true
                notifySession(current)
              }
            },
          })
          activeStream = handle
          return {
            ok: true,
            message: `스트림 시작: ${handle.serial} ${handle.width}x${handle.height}`,
            streamId: current.id,
          }
        } catch (error) {
          return { ok: false, message: messageOf(error), streamId: 0 }
        }
      },
      streamFrame: async (input, context) => {
        const value = input as { streamId: number; seq: number; waitMs?: number }
        const empty = {
          ok: true,
          message: "",
          streamId: value.streamId,
          seq: value.seq,
          hasFrame: false,
          ended: false,
          gap: false,
          dataBase64: "",
          configBase64: "",
          key: false,
          width: 0,
          height: 0,
          deviceWidth: 0,
          deviceHeight: 0,
          serial: "",
          latestSeq: value.seq,
          frames: [] as unknown[],
        }
        const current = session
        if (!current || current.id !== value.streamId) return { ...empty, ended: true, latestSeq: 0 }
        const waitMs = Math.min(Math.max(value.waitMs ?? 2000, 100), 10_000)
        const deadline = Date.now() + waitMs
        for (;;) {
          // 대기 중에 새 프레임이 도착할 수 있으므로 매 반복마다 다시 계산한다.
          const latestSeq = current.baseSeq + current.frames.length - 1
          if (value.seq < current.baseSeq) return { ...empty, gap: true, latestSeq }
          const frames: unknown[] = []
          if (latestSeq > value.seq) {
            for (let index = value.seq; index <= latestSeq; index++) {
              const frame = current.frames[index - current.baseSeq]
              if (!frame) break
              frames.push({
                seq: index,
                dataBase64: frame.data.toString("base64"),
                configBase64: frame.config ? frame.config.toString("base64") : "",
                key: frame.key,
                width: frame.width,
                height: frame.height,
                deviceWidth: frame.deviceWidth,
                deviceHeight: frame.deviceHeight,
                serial: frame.serial,
              })
              if (frames.length >= 8) break
            }
          }
          // 서버가 scrcpy로 붙으면 프레임은 AVCC(길이 접두사) 형식이다.
          // 첫 프레임에만 SPS/PPS가 붙어 오므로 디코더가 설정을 다시 잡게 한다.
          if (frames.length > 0) {
            const first = frames[0] as { dataBase64: string; key: boolean; width: number; height: number; serial: string }
            return {
              ok: true,
              message: "",
              streamId: current.id,
              seq: value.seq,
              hasFrame: true,
              ended: false,
              gap: false,
              dataBase64: first.dataBase64,
              configBase64: "",
              key: first.key,
              width: first.width,
              height: first.height,
              deviceWidth: first.width,
              deviceHeight: first.height,
              serial: first.serial,
              latestSeq,
              frames,
            }
          }
          if (current.ended) return { ...empty, ended: true, message: current.error || "", latestSeq }
          const remaining = deadline - Date.now()
          if (remaining <= 0) return { ...empty, latestSeq }
          await waitForChange(current, remaining, context.signal)
          if (context.signal.aborted) return { ...empty, latestSeq }
        }
      },
      streamStop: async () => {
        try {
          await stopStream()
          return ok()
        } catch (error) {
          return fail(error)
        }
      },
      logcat: async (input) => {
        const value = input as { lines?: number; filter?: string; serial?: string }
        try {
          const text = await adb.logcat(base, value.lines ?? 300, value.filter, value.serial)
          return { ok: true, message: "", text }
        } catch (error) {
          return { ok: false, message: messageOf(error), text: "" }
        }
      },
    })

    await ctx.tool.transform((editor) => {
      editor.namespace({
        name: "android",
        description: "연결된 실기기(Android)를 adb로 제어합니다. 화면 확인은 android_screenshot, 설치는 android_install.",
      })

      editor.add({
        name: "devices",
        description: "연결된 Android 기기 목록(시리얼, 상태)을 확인합니다.",
        input: { type: "object", properties: {}, additionalProperties: false },
        execute: async () => {
          const devices = await adb.listDevices(base)
          const text = devices.length
            ? devices.map((device) => `${device.serial}\t${device.state}`).join("\n")
            : "연결된 기기 없음"
          return { content: text }
        },
      })

      editor.add({
        name: "pair",
        description:
          "무선 디버깅 페어링: 폰 화면의 페어링 주소(IP:포트)와 6자리 코드로 adb pair를 실행합니다. 페어링 후에는 android_connect로 연결하세요.",
        input: {
          type: "object",
          properties: { address: str, code: str },
          required: ["address", "code"],
          additionalProperties: false,
        },
        execute: async (input) => {
          const value = input as { address: string; code: string }
          return { content: await adb.pairDevice(base, value.address, value.code) }
        },
      })

      editor.add({
        name: "connect",
        description: "무선 디버깅 연결 주소(IP:포트)로 adb connect를 실행합니다.",
        input: {
          type: "object",
          properties: { address: str },
          required: ["address"],
          additionalProperties: false,
        },
        execute: async (input) => {
          const value = input as { address: string }
          await stopStream()
          return { content: await adb.connectDevice(base, value.address) }
        },
      })

      editor.add({
        name: "disconnect",
        description: "무선 디버깅 연결(IP:포트)을 끊습니다 (adb disconnect).",
        input: {
          type: "object",
          properties: { address: str },
          required: ["address"],
          additionalProperties: false,
        },
        execute: async (input) => {
          const value = input as { address: string }
          await stopStream()
          return { content: await adb.disconnectDevice(base, value.address) }
        },
      })

      editor.add({
        name: "screenshot",
        description: "실기기 화면을 캡처해 이미지 파일로 반환합니다. 실행/탭 결과를 눈으로 확인할 때 사용하세요.",
        input: {
          type: "object",
          properties: { serial: str },
          additionalProperties: false,
        },
        execute: async (input) => {
          const value = input as { serial?: string }
          const capture = await adb.captureScreenshot(base, value.serial)
          const dir = join(tmpdir(), "opencode-android-panel")
          await mkdir(dir, { recursive: true })
          const file = join(dir, `screenshot-${Date.now()}.png`)
          await writeFile(file, capture.buffer)
          return {
            content: [
              {
                type: "text",
                text: `스크린샷 캡처: serial=${capture.serial} size=${capture.width}x${capture.height} file=${file}`,
              },
              { type: "file", uri: pathToFileURL(file).href, mime: "image/png", name: "screenshot.png" },
            ],
          }
        },
      })

      editor.add({
        name: "install",
        description: "PC의 APK 파일을 연결된 실기기에 설치합니다 (adb install -r).",
        input: {
          type: "object",
          properties: { path: str, serial: str },
          required: ["path"],
          additionalProperties: false,
        },
        execute: async (input) => {
          const value = input as { path: string; serial?: string }
          return { content: await adb.installApk(base, value.path, value.serial) }
        },
      })

      editor.add({
        name: "launch",
        description: "패키지명으로 앱을 실행합니다 (예: com.novelflow.android).",
        input: {
          type: "object",
          properties: { package: str, serial: str },
          required: ["package"],
          additionalProperties: false,
        },
        execute: async (input) => {
          const value = input as { package: string; serial?: string }
          return { content: await adb.launchPackage(base, value.package, value.serial) }
        },
      })

      editor.add({
        name: "logcat",
        description: "최근 logcat 로그를 가져옵니다. filter를 주면 해당 문자열이 든 줄만 반환합니다.",
        input: {
          type: "object",
          properties: { lines: int, filter: str, serial: str },
          additionalProperties: false,
        },
        execute: async (input) => {
          const value = input as { lines?: number; filter?: string; serial?: string }
          const text = await adb.logcat(base, value.lines ?? 300, value.filter, value.serial)
          return { content: text.length > 30_000 ? text.slice(-30_000) : text }
        },
      })

      editor.add({
        name: "tap",
        description: "기기 픽셀 좌표(x, y)를 탭합니다. 좌표 기준은 android_screenshot 결과의 크기입니다.",
        input: {
          type: "object",
          properties: { x: int, y: int, serial: str },
          required: ["x", "y"],
          additionalProperties: false,
        },
        execute: async (input) => {
          const value = input as { x: number; y: number; serial?: string }
          await adb.tap(base, value.x, value.y, value.serial)
          return { content: `탭 완료: (${value.x}, ${value.y})` }
        },
      })

      editor.add({
        name: "swipe",
        description: "기기 픽셀 좌표 사이를 스와이프합니다.",
        input: {
          type: "object",
          properties: { x1: int, y1: int, x2: int, y2: int, durationMs: int, serial: str },
          required: ["x1", "y1", "x2", "y2"],
          additionalProperties: false,
        },
        execute: async (input) => {
          const value = input as { x1: number; y1: number; x2: number; y2: number; durationMs?: number; serial?: string }
          await adb.swipe(base, value.x1, value.y1, value.x2, value.y2, value.durationMs ?? 300, value.serial)
          return { content: `스와이프 완료: (${value.x1}, ${value.y1}) → (${value.x2}, ${value.y2})` }
        },
      })

      editor.add({
        name: "key",
        description: "하드웨어 키를 누릅니다. 사용 가능: back, home, enter, recents 또는 KEYCODE_* 코드.",
        input: {
          type: "object",
          properties: { key: str, serial: str },
          required: ["key"],
          additionalProperties: false,
        },
        execute: async (input) => {
          const value = input as { key: string; serial?: string }
          await adb.keyevent(base, value.key, value.serial)
          return { content: `키 입력 완료: ${value.key}` }
        },
      })
    })
  },
})
