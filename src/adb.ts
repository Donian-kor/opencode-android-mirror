import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"

export interface AdbOptions {
  /** adb 실행 파일 경로. 없으면 SDK 기본 위치와 PATH 순으로 탐색. */
  adbPath?: string
  /** 기본 기기 시리얼. 없으면 device 상태인 첫 기기. */
  serial?: string
}

export interface DeviceInfo {
  serial: string
  state: string
}

export class AdbError extends Error {}

function adbExe(): string {
  return process.platform === "win32" ? "adb.exe" : "adb"
}

/** adb 경로 탐색: 옵션 → ANDROID_HOME/ANDROID_SDK_ROOT → SDK 기본 위치 → PATH의 adb */
export function resolveAdbPath(preferred?: string): string {
  const exe = adbExe()
  const candidates: string[] = []
  if (preferred) candidates.push(preferred)
  for (const envName of ["ANDROID_HOME", "ANDROID_SDK_ROOT"] as const) {
    const root = process.env[envName]
    if (root) candidates.push(join(root, "platform-tools", exe))
  }
  const localAppData = process.env.LOCALAPPDATA
  if (localAppData) candidates.push(join(localAppData, "Android", "Sdk", "platform-tools", exe))
  candidates.push(join(homedir(), "Library", "Android", "sdk", "platform-tools", exe))
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return "adb"
}

interface RunOptions {
  binary?: boolean
  timeoutMs?: number
}

function tailText(text: string, maxLines = 4): string {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  return lines.slice(-maxLines).join(" / ")
}

function runAdb(args: string[], options: AdbOptions, run: RunOptions = {}): Promise<Buffer> {
  const adb = resolveAdbPath(options.adbPath)
  const timeoutMs = run.timeoutMs ?? 30_000
  return new Promise((resolvePromise, reject) => {
    // spawn으로 바이트 청크를 그대로 모아 PNG 같은 바이너리가 깨지지 않게 한다.
    const child = spawn(adb, args, { windowsHide: true })
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, timeoutMs)
    child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(Buffer.from(chunk)))
    child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(Buffer.from(chunk)))
    child.on("error", (error) => {
      clearTimeout(timer)
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        reject(
          new AdbError(
            "adb 실행 파일을 찾을 수 없습니다. Android SDK platform-tools가 설치돼 있는지, 플러그인 adbPath 옵션을 확인하세요.",
          ),
        )
        return
      }
      reject(new AdbError(`adb 실패: ${error.message}`))
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      if (timedOut) {
        reject(new AdbError(`adb 시간 초과 (${timeoutMs}ms): ${args.join(" ")}`))
        return
      }
      if (code === 0) {
        resolvePromise(Buffer.concat(stdoutChunks))
        return
      }
      const detail = tailText(Buffer.concat([...stderrChunks, ...stdoutChunks]).toString("utf8"))
      reject(new AdbError(detail ? `adb 실패: ${detail}` : `adb 실패 (exit ${code})`))
    })
  })
}

function runText(args: string[], options: AdbOptions, run: RunOptions = {}): Promise<string> {
  return runAdb(args, options, run).then((buffer) => buffer.toString("utf8"))
}

function withSerial(args: string[], serial: string): string[] {
  return ["-s", serial, ...args]
}

export async function listDevices(options: AdbOptions = {}): Promise<DeviceInfo[]> {
  const text = await runText(["devices"], options)
  const devices: DeviceInfo[] = []
  for (const line of text.split(/\r?\n/)) {
    const match = /^(\S+)\s+(\S+)/.exec(line.trim())
    if (match && match[1] !== "List") devices.push({ serial: match[1], state: match[2] })
  }
  return devices
}

/** 명시 시리얼이 있으면 검증하고, 없으면 device 상태인 첫 기기를 고른다. */
export async function pickSerial(options: AdbOptions = {}, explicit?: string): Promise<string> {
  const devices = await listDevices(options)
  const wanted = explicit ?? options.serial
  if (wanted) {
    const found = devices.find((device) => device.serial === wanted)
    if (found?.state === "device") return wanted
    throw new AdbError(
      `기기를 찾을 수 없습니다: ${wanted} (현재: ${devices.map((d) => `${d.serial}=${d.state}`).join(", ") || "없음"})`,
    )
  }
  const ready = devices.find((device) => device.state === "device")
  if (ready) return ready.serial
  if (devices.some((device) => device.state === "unauthorized")) {
    throw new AdbError("폰에서 USB/무선 디버깅 허용 팝업을 확인하세요. (unauthorized 상태)")
  }
  throw new AdbError("연결된 Android 기기가 없습니다. 폰에서 개발자 옵션의 USB/무선 디버깅이 켜져 있는지 확인하세요.")
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47])

/** 다중 디스플레이 경고 문구처럼 PNG 앞에 붙는 텍스트를 건너뛰고 본문만 돌려준다. */
function pngBody(buffer: Buffer): Buffer {
  const start = buffer.indexOf(PNG_SIGNATURE)
  if (start < 0 || buffer.length - start < 24) {
    throw new AdbError("스크린샷을 받지 못했습니다. 잠금 화면이나 보안 화면(캡처 차단)일 수 있습니다.")
  }
  return start === 0 ? buffer : buffer.subarray(start)
}

function pngDimensions(buffer: Buffer): { width: number; height: number } {
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

export interface Capture {
  serial: string
  buffer: Buffer
  width: number
  height: number
}

/** 실제 화면 PNG 한 장 캡처 (캐시 없음). */
export async function captureScreenshot(options: AdbOptions = {}, explicit?: string): Promise<Capture> {
  const serial = await pickSerial(options, explicit)
  const raw = await runAdb(withSerial(["exec-out", "screencap", "-p"], serial), options, { binary: true })
  const buffer = pngBody(raw)
  const { width, height } = pngDimensions(buffer)
  return { serial, buffer, width, height }
}

const lastHashBySerial = new Map<string, string>()

export interface Screenshot {
  serial: string
  width: number
  height: number
  /** 화면이 전과 같으면 false이고 pngBase64는 빈 문자열. */
  changed: boolean
  pngBase64: string
}

/** 패널 폴링용 캡처. unchanged면 본문을 비워 보낸다. */
export async function screenshot(
  options: AdbOptions = {},
  explicit?: string,
  force = false,
): Promise<Screenshot> {
  const capture = await captureScreenshot(options, explicit)
  const hash = createHash("sha256").update(capture.buffer).digest("hex")
  const changed = force || lastHashBySerial.get(capture.serial) !== hash
  lastHashBySerial.set(capture.serial, hash)
  return {
    serial: capture.serial,
    width: capture.width,
    height: capture.height,
    changed,
    pngBase64: changed ? capture.buffer.toString("base64") : "",
  }
}

function assertPoint(x: number, y: number): void {
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0) {
    throw new AdbError(`좌표가 올바르지 않습니다: (${x}, ${y})`)
  }
}

export async function tap(options: AdbOptions, x: number, y: number, explicit?: string): Promise<string> {
  assertPoint(x, y)
  const serial = await pickSerial(options, explicit)
  await runText(withSerial(["shell", "input", "tap", String(x), String(y)], serial), options)
  return serial
}

export async function swipe(
  options: AdbOptions,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  durationMs = 300,
  explicit?: string,
): Promise<string> {
  assertPoint(x1, y1)
  assertPoint(x2, y2)
  if (!Number.isInteger(durationMs) || durationMs < 0 || durationMs > 10_000) {
    throw new AdbError(`스와이프 시간이 올바르지 않습니다: ${durationMs}ms`)
  }
  const serial = await pickSerial(options, explicit)
  await runText(
    withSerial(["shell", "input", "swipe", String(x1), String(y1), String(x2), String(y2), String(durationMs)], serial),
    options,
  )
  return serial
}

const KEYCODE_ALIASES: Record<string, string> = {
  back: "KEYCODE_BACK",
  home: "KEYCODE_HOME",
  enter: "KEYCODE_ENTER",
  recents: "KEYCODE_APP_SWITCH",
}

export async function keyevent(options: AdbOptions, key: string, explicit?: string): Promise<string> {
  const code = KEYCODE_ALIASES[key.toLowerCase()] ?? (/^KEYCODE_[A-Z0-9_]+$/.test(key) ? key : undefined)
  if (!code) throw new AdbError(`키를 알 수 없습니다: ${key} (back/home/enter/recents 또는 KEYCODE_* 사용)`)
  const serial = await pickSerial(options, explicit)
  await runText(withSerial(["shell", "input", "keyevent", code], serial), options)
  return serial
}

export async function installApk(options: AdbOptions, apkPath: string, explicit?: string): Promise<string> {
  const resolved = resolve(apkPath)
  if (!existsSync(resolved) || !statSync(resolved).isFile()) {
    throw new AdbError(`APK 파일이 없습니다: ${resolved}`)
  }
  if (!/\.apk$/i.test(resolved)) throw new AdbError("APK 파일(.apk)만 설치할 수 있습니다.")
  const serial = await pickSerial(options, explicit)
  const output = await runText(withSerial(["install", "-r", resolved], serial), options, { timeoutMs: 300_000 })
  if (!/Success/.test(output)) throw new AdbError(`설치 실패: ${tailText(output) || "adb 출력 없음"}`)
  return `설치 완료: ${resolved}`
}

const PACKAGE_PATTERN = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/

export async function launchPackage(options: AdbOptions, pkg: string, explicit?: string): Promise<string> {
  if (!PACKAGE_PATTERN.test(pkg)) throw new AdbError(`패키지명이 올바르지 않습니다: ${pkg}`)
  const serial = await pickSerial(options, explicit)
  const output = await runText(
    withSerial(["shell", "monkey", "-p", pkg, "-c", "android.intent.category.LAUNCHER", "1"], serial),
    options,
  )
  if (!/Events injected/.test(output)) {
    throw new AdbError(`앱 실행이 확인되지 않았습니다: ${tailText(output) || "monkey 출력 없음"}`)
  }
  return `실행 요청 완료: ${pkg}`
}

export async function logcat(
  options: AdbOptions,
  lines = 300,
  filter?: string,
  explicit?: string,
): Promise<string> {
  const count = Number.isInteger(lines) ? Math.min(Math.max(lines, 1), 5000) : 300
  const serial = await pickSerial(options, explicit)
  const text = await runText(withSerial(["shell", "logcat", "-d", "-t", String(count)], serial), options)
  if (!filter) return text
  return text
    .split(/\r?\n/)
    .filter((line) => line.includes(filter))
    .join("\n")
}
