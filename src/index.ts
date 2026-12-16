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
    let emitFrame: ((frame: StreamFrame) => void) | undefined
    let emitStatus: ((message: string, serial: string) => void) | undefined

    const stopStream = async () => {
      const current = activeStream
      activeStream = undefined
      if (current) await current.stop()
    }

    const registration = await ctx.rpc.register(AndroidPanel, {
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
          let handle!: StreamHandle
          handle = await startAdbStream(base, value.serial, {
            onFrame: (frame) => emitFrame?.(frame),
            onError: (message) => {
              if (activeStream === handle) activeStream = undefined
              emitStatus?.(message, handle.serial)
            },
          })
          activeStream = handle
          return ok(`스트림 시작: ${handle.serial} ${handle.width}x${handle.height}`)
        } catch (error) {
          return fail(error)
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

    emitFrame = (frame) => {
      void registration.events
        .emit("frame", {
          dataBase64: frame.data.toString("base64"),
          configBase64: frame.config ? frame.config.toString("base64") : "",
          key: frame.key,
          width: frame.width,
          height: frame.height,
          deviceWidth: frame.deviceWidth,
          deviceHeight: frame.deviceHeight,
          serial: frame.serial,
        })
        .catch(() => {})
    }
    emitStatus = (message, serial) => {
      void registration.events.emit("streamStatus", { message, serial }).catch(() => {})
    }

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
