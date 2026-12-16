import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { existsSync, statSync } from "node:fs"
import { createServer, type Server as NetServer, type Socket } from "node:net"
import { fileURLToPath } from "node:url"
import { AdbError, pickSerial, resolveAdbPath, type AdbOptions } from "./adb"

/**
 * 폰 화면을 H.264로 실시간 전송한다.
 * 기본 경로는 scrcpy 서버(번들 jar)로, 프레임 수를 제한하고 키프레임을 주기적으로 보내
 * 지연이 쌓이지 않고 깨져도 빨리 복구된다. 실패하면 screenrecord 방식으로 폴백한다.
 * PNG 폴링은 캡처 1장에 수 초가 걸려 느리지만, H.264는 프레임 단위 스트림이라
 * 실제 기기와 거의 같은 속도로 보인다. 프레임은 Access Unit(픽처 1장) 단위로 다룬다.
 */

export interface StreamFrame {
  /** Annex B 형식 Access Unit 1장 */
  data: Buffer
  key: boolean
  /** SPS+PPS (바뀐 경우에만) */
  config: Buffer | null
  width: number
  height: number
  deviceWidth: number
  deviceHeight: number
  serial: string
}

export interface StreamCallbacks {
  onFrame: (frame: StreamFrame) => void
  onError: (message: string) => void
}

export interface StreamHandle {
  serial: string
  width: number
  height: number
  deviceWidth: number
  deviceHeight: number
  stop: () => Promise<void>
}

const MAX_EDGE = 800
const BIT_RATE = 2_500_000

function runTextOnce(adb: string, args: string[]): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(adb, args, { windowsHide: true })
    const chunks: Buffer[] = []
    const timer = setTimeout(() => child.kill(), 15_000)
    child.stdout?.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
    child.stderr?.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
    child.on("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      if (code === 0) resolvePromise(Buffer.concat(chunks).toString("utf8"))
      else reject(new AdbError(`adb 실패 (exit ${code})`))
    })
  })
}

/** Override size가 있으면 우선하고, 없으면 Physical size를 쓴다. */
export function parseDisplaySize(text: string): { width: number; height: number } | null {
  const override = /Override size:\s*(\d+)x(\d+)/.exec(text)
  const physical = /Physical size:\s*(\d+)x(\d+)/.exec(text)
  const match = override ?? physical
  if (!match) return null
  return { width: Number(match[1]), height: Number(match[2]) }
}

function scaledEvenSize(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, MAX_EDGE / Math.max(width, height))
  const even = (value: number) => Math.max(2, Math.round(value / 2) * 2)
  return { width: even(width * scale), height: even(height * scale) }
}

const START3 = Buffer.from([0, 0, 1])

/**
 * Annex B Access Unit을 WebCodecs용 AVCC(4바이트 길이 접두사) 형식으로 바꾼다.
 * 서버에서 변환해 GUI의 프레임당 JS 스캔 비용을 없앤다.
 */
export function toAvcc(data: Buffer): Buffer {
  const starts: { nalStart: number; codeStart: number }[] = []
  let from = 0
  for (;;) {
    const found = data.indexOf(START3, from)
    if (found === -1) break
    const codeStart = found > 0 && data[found - 1] === 0 ? found - 1 : found
    starts.push({ nalStart: found + 3, codeStart })
    from = found + 3
  }
  if (starts.length === 0) return data
  const parts: Buffer[] = []
  for (let i = 0; i < starts.length; i++) {
    const nal = data.subarray(starts[i].nalStart, i + 1 < starts.length ? starts[i + 1].codeStart : data.length)
    if (nal.length === 0) continue
    const header = Buffer.alloc(4)
    header.writeUInt32BE(nal.length, 0)
    parts.push(header, Buffer.from(nal))
  }
  return parts.length ? Buffer.concat(parts) : data
}

/** NAL 헤더 다음의 first_mb_in_slice가 0인지 (새 픽처의 첫 슬라이스인지) Exp-Golomb으로 읽는다. */
function isFirstSlice(nal: Buffer): boolean {
  // nal[0]은 NAL 헤더, 그 다음부터 ue(v)
  let bytePos = 1
  let bitPos = 0
  const readBit = (): number => {
    if (bytePos >= nal.length) return 1
    const value = (nal[bytePos] >> (7 - bitPos)) & 1
    bitPos++
    if (bitPos === 8) {
      bitPos = 0
      bytePos++
    }
    return value
  }
  let zeros = 0
  while (readBit() === 0) {
    zeros++
    if (zeros > 31) return false
  }
  let value = (1 << zeros) - 1
  for (let i = 0; i < zeros; i++) value = (value << 1) | readBit()
  return value === 0
}

const START_CODE = Buffer.from([0, 0, 0, 1])

/** 연속으로 들어오는 Annex B 바이트를 Access Unit 단위로 나눈다. */
export class AnnexBParser {
  #buffer: Buffer = Buffer.alloc(0)
  #au: Buffer[] = []
  #auHasSlice = false
  #sps: Buffer | null = null
  #pps: Buffer | null = null
  #sentConfigKey = ""

  readonly #onAccessUnit: (au: Buffer, key: boolean, config: Buffer | null) => void

  constructor(onAccessUnit: (au: Buffer, key: boolean, config: Buffer | null) => void) {
    this.#onAccessUnit = onAccessUnit
  }

  feed(chunk: Buffer): void {
    this.#buffer = this.#buffer.length ? Buffer.concat([this.#buffer, chunk]) : chunk
    const starts: number[] = []
    for (let i = 0; i + 3 < this.#buffer.length; i++) {
      if (this.#buffer[i] === 0 && this.#buffer[i + 1] === 0 && this.#buffer[i + 2] === 0 && this.#buffer[i + 3] === 1) {
        starts.push(i)
      }
    }
    if (starts.length === 0) {
      // 시작 코드가 아직 없으면 버리고, 마지막 3바이트만 남겨 경계에 걸친 시작 코드를 살린다.
      this.#buffer = this.#buffer.subarray(-3)
      return
    }
    for (let i = 0; i + 1 < starts.length; i++) {
      this.#handleNal(this.#buffer.subarray(starts[i], starts[i + 1]))
    }
    this.#buffer = this.#buffer.subarray(starts[starts.length - 1])
  }

  flush(): void {
    if (this.#buffer.length > 4) this.#handleNal(this.#buffer)
    this.#buffer = Buffer.alloc(0)
    this.#emit()
  }

  #handleNal(raw: Buffer): void {
    if (raw.length <= 5) return
    const nal = Buffer.concat([START_CODE, raw.subarray(4)])
    const type = nal[4] & 0x1f
    if (type === 7) {
      this.#sps = nal
      if (this.#auHasSlice) this.#emit()
      this.#au.push(nal)
      return
    }
    if (type === 8) {
      this.#pps = nal
      this.#au.push(nal)
      return
    }
    if (type === 1 || type === 5) {
      if (this.#auHasSlice && isFirstSlice(nal.subarray(4))) this.#emit()
      this.#auHasSlice = true
      this.#au.push(nal)
      return
    }
    // SEI 등 나머지 NAL은 현재 픽처에 속한 것으로 취급한다.
    this.#au.push(nal)
  }

  #emit(): void {
    if (!this.#auHasSlice || this.#au.length === 0) {
      this.#au = []
      this.#auHasSlice = false
      return
    }
    const data = Buffer.concat(this.#au)
    const key = this.#au.some((nal) => (nal[4] & 0x1f) === 5)
    let config: Buffer | null = null
    if (this.#sps && this.#pps) {
      const configKey = `${this.#sps.toString("hex")}|${this.#pps.toString("hex")}`
      if (configKey !== this.#sentConfigKey) {
        this.#sentConfigKey = configKey
        config = Buffer.concat([this.#sps, this.#pps])
      }
    }
    this.#au = []
    this.#auHasSlice = false
    this.#onAccessUnit(data, key, config)
  }
}

async function startScreenrecordStream(
  options: AdbOptions,
  explicit: string | undefined,
  callbacks: StreamCallbacks,
): Promise<StreamHandle> {
  const adb = resolveAdbPath(options.adbPath)
  const serial = await pickSerial(options, explicit)
  const sizeText = await runTextOnce(adb, ["-s", serial, "shell", "wm", "size"])
  const device = parseDisplaySize(sizeText)
  if (!device) throw new AdbError(`화면 크기를 확인하지 못했습니다: ${sizeText.trim()}`)
  const stream = scaledEvenSize(device.width, device.height)

  const child: ChildProcessWithoutNullStreams = spawn(
    adb,
    [
      "-s",
      serial,
      "exec-out",
      "screenrecord",
      "--output-format=h264",
      "--size",
      `${stream.width}x${stream.height}`,
      "--bit-rate",
      String(BIT_RATE),
      "--time-limit",
      "180",
      "/dev/stdout",
    ],
    { windowsHide: true },
  )

  let stopped = false
  let stderrTail = ""
  const parser = new AnnexBParser((data, key, config) => {
    callbacks.onFrame({
      data,
      key,
      config,
      width: stream.width,
      height: stream.height,
      deviceWidth: device.width,
      deviceHeight: device.height,
      serial,
    })
  })

  child.stderr.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-500)
  })
  child.stdout.on("data", (chunk: Buffer) => parser.feed(chunk))
  child.on("error", (error) => {
    if (!stopped) callbacks.onError(`스트림 오류: ${error.message}`)
  })
  child.on("close", (code) => {
    if (stopped) return
    parser.flush()
    callbacks.onError(
      stderrTail.trim()
        ? `스트림 종료 (exit ${code}): ${stderrTail.trim().split(/\r?\n/).slice(-2).join(" / ")}`
        : `스트림 종료 (exit ${code})`,
    )
  })

  return {
    serial,
    width: stream.width,
    height: stream.height,
    deviceWidth: device.width,
    deviceHeight: device.height,
    stop: async () => {
      stopped = true
      parser.flush()
      child.kill()
    },
  }
}

const SCRCPY_VERSION = "5.1"
const SCRCPY_JAR_LOCAL = fileURLToPath(new URL("../vendor/scrcpy-server-v5.1.jar", import.meta.url))
const SCRCPY_JAR_REMOTE = "/data/local/tmp/scrcpy-server.jar"
const SCRCPY_MAX_SIZE = 800
const SCRCPY_BIT_RATE = 2_500_000
const SCRCPY_MAX_FPS = 30

async function ensureScrcpyJar(adb: string, serial: string): Promise<void> {
  if (!existsSync(SCRCPY_JAR_LOCAL)) {
    throw new AdbError(`scrcpy 서버 파일이 없습니다: ${SCRCPY_JAR_LOCAL}`)
  }
  const localSize = statSync(SCRCPY_JAR_LOCAL).size
  let remoteSize: number | undefined
  try {
    const out = await runTextOnce(adb, ["-s", serial, "shell", `stat -c %s ${SCRCPY_JAR_REMOTE}`])
    const parsed = Number(out.trim())
    if (Number.isFinite(parsed)) remoteSize = parsed
  } catch {
    remoteSize = undefined
  }
  if (remoteSize === localSize) return
  await runTextOnce(adb, ["-s", serial, "push", SCRCPY_JAR_LOCAL, SCRCPY_JAR_REMOTE])
}

function removeReverseQuietly(adb: string, serial: string, socketName: string): Promise<void> {
  const removal = runTextOnce(adb, ["-s", serial, "reverse", "--remove", `localabstract:${socketName}`])
    .then(() => {})
    .catch(() => {})
  return Promise.race([removal, new Promise<void>((resolve) => setTimeout(resolve, 3000))])
}

async function startScrcpyStream(
  options: AdbOptions,
  explicit: string | undefined,
  callbacks: StreamCallbacks,
): Promise<StreamHandle> {
  const adb = resolveAdbPath(options.adbPath)
  const serial = await pickSerial(options, explicit)
  const sizeText = await runTextOnce(adb, ["-s", serial, "shell", "wm", "size"])
  const device = parseDisplaySize(sizeText)
  if (!device) throw new AdbError(`화면 크기를 확인하지 못했습니다: ${sizeText.trim()}`)
  await ensureScrcpyJar(adb, serial)

  const scidHex = Math.floor(Math.random() * 0x7fffffff).toString(16).padStart(8, "0")
  const socketName = `scrcpy_${scidHex}`
  const tcpServer: NetServer = createServer()
  await new Promise<void>((resolve, reject) => {
    tcpServer.once("error", reject)
    tcpServer.listen(0, "127.0.0.1", () => resolve())
  })
  const address = tcpServer.address()
  if (!address || typeof address === "string") throw new AdbError("scrcpy용 로컬 포트를 열지 못했습니다")
  const port = address.port

  let socket: Socket | undefined
  let child: ChildProcessWithoutNullStreams | undefined
  let stopped = false
  let ready = false
  let streamWidth = 0
  let streamHeight = 0
  let pendingConfig: Buffer | null = null
  let sentConfigKey = ""
  let logTail = ""

  let settleReject: ((error: Error) => void) | undefined
  const fail = (message: string) => {
    if (!ready && !stopped) settleReject?.(new Error(message))
    else if (ready && !stopped) callbacks.onError(message)
  }

  try {
    await runTextOnce(adb, ["-s", serial, "reverse", `localabstract:${socketName}`, `tcp:${port}`])
  } catch (error) {
    tcpServer.close()
    throw new AdbError(`scrcpy 역방향 포트를 열지 못했습니다: ${error instanceof Error ? error.message : String(error)}`)
  }

  const readyPromise = new Promise<{ width: number; height: number }>((resolveReady, rejectReadyInternal) => {
    const timer = setTimeout(() => {
      rejectReadyInternal(new Error(`scrcpy 첫 응답 시간 초과${logTail.trim() ? `: ${logTail.trim().split(/\r?\n/).slice(-2).join(" / ")}` : ""}`))
    }, 10_000)
    settleReject = (error) => {
      clearTimeout(timer)
      rejectReadyInternal(error)
    }

    tcpServer.on("connection", (conn: Socket) => {
      if (socket) {
        conn.destroy()
        return
      }
      socket = conn
      let buffer: Buffer = Buffer.alloc(0)
      let stage: "codec" | "session" | "packets" = "codec"

      const handleBuffer = () => {
        for (;;) {
          if (stage === "codec") {
            if (buffer.length < 4) return
            buffer = buffer.subarray(4)
            stage = "session"
            continue
          }
          if (stage === "session") {
            if (buffer.length < 12) return
            streamWidth = buffer.readUInt32BE(4)
            streamHeight = buffer.readUInt32BE(8)
            buffer = buffer.subarray(12)
            stage = "packets"
            if (!ready) {
              ready = true
              clearTimeout(timer)
              resolveReady({ width: streamWidth, height: streamHeight })
            }
            continue
          }
          if (buffer.length < 12) return
          const firstWord = buffer.readUInt32BE(0)
          if ((firstWord & 0x80000000) !== 0 && (firstWord & 0x7fffffff) <= 1) {
            // 세션 메타(화면 크기 변경 등): 12바이트만 소비한다
            streamWidth = buffer.readUInt32BE(4)
            streamHeight = buffer.readUInt32BE(8)
            buffer = buffer.subarray(12)
            continue
          }
          const ptsFlags = buffer.readBigUInt64BE(0)
          const size = buffer.readUInt32BE(8)
          if (buffer.length < 12 + size) return
          const payload = Buffer.from(buffer.subarray(12, 12 + size))
          buffer = buffer.subarray(12 + size)
          if ((ptsFlags & (1n << 62n)) !== 0n) {
            pendingConfig = payload
            continue
          }
          const key = (ptsFlags & (1n << 61n)) !== 0n
          let config: Buffer | null = null
          if (pendingConfig) {
            const configKey = pendingConfig.toString("hex")
            if (configKey !== sentConfigKey) {
              sentConfigKey = configKey
              config = pendingConfig
            }
            pendingConfig = null
          }
          callbacks.onFrame({
            data: payload,
            key,
            config,
            width: streamWidth,
            height: streamHeight,
            deviceWidth: device.width,
            deviceHeight: device.height,
            serial,
          })
        }
      }

      conn.on("data", (chunk: Buffer) => {
        buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk
        try {
          handleBuffer()
        } catch (error) {
          fail(`scrcpy 패킷 처리 실패: ${error instanceof Error ? error.message : String(error)}`)
        }
      })
      conn.on("error", (error) => {
        fail(`scrcpy 소켓 오류: ${error.message}`)
      })
      conn.on("close", () => {
        if (!stopped) fail("scrcpy 소켓이 닫혔습니다")
      })
    })

    child = spawn(
      adb,
      [
        "-s",
        serial,
        "shell",
        `CLASSPATH=${SCRCPY_JAR_REMOTE}`,
        "app_process",
        "/",
        "com.genymobile.scrcpy.Server",
        SCRCPY_VERSION,
        `scid=${scidHex}`,
        "video=true",
        "audio=false",
        "control=false",
        `max_size=${SCRCPY_MAX_SIZE}`,
        `video_bit_rate=${SCRCPY_BIT_RATE}`,
        `max_fps=${SCRCPY_MAX_FPS}`,
        "send_device_meta=false",
        "send_dummy_byte=false",
        "video_codec_options=i-frame-interval=2",
      ],
      { windowsHide: true },
    )
    child.stdout.on("data", (chunk: Buffer) => {
      logTail = (logTail + chunk.toString("utf8")).slice(-1000)
    })
    child.stderr.on("data", (chunk: Buffer) => {
      logTail = (logTail + chunk.toString("utf8")).slice(-1000)
    })
    child.on("error", (error) => {
      clearTimeout(timer)
      rejectReadyInternal(error)
    })
    child.on("close", (code) => {
      if (!ready) {
        clearTimeout(timer)
        rejectReadyInternal(
          new Error(
            `scrcpy 서버 조기 종료 (exit ${code})${logTail.trim() ? `: ${logTail.trim().split(/\r?\n/).slice(-3).join(" / ")}` : ""}`,
          ),
        )
      } else if (!stopped) {
        fail(`scrcpy 서버 종료 (exit ${code})`)
      }
    })
  })

  let sessionSize: { width: number; height: number }
  try {
    sessionSize = await readyPromise
  } catch (error) {
    stopped = true
    socket?.destroy()
    child?.kill()
    tcpServer.close()
    await removeReverseQuietly(adb, serial, socketName)
    throw error instanceof Error ? error : new AdbError(String(error))
  }

  return {
    serial,
    width: sessionSize.width,
    height: sessionSize.height,
    deviceWidth: device.width,
    deviceHeight: device.height,
    stop: async () => {
      stopped = true
      socket?.destroy()
      child?.kill()
      tcpServer.close()
      const killRemote = runTextOnce(adb, ["-s", serial, "shell", "pkill", "-f", "com.genymobile.scrcpy.Server"]).catch(() => {})
      await Promise.race([killRemote, new Promise((resolve) => setTimeout(resolve, 3000))])
      await removeReverseQuietly(adb, serial, socketName)
    },
  }
}

export async function startAdbStream(
  options: AdbOptions,
  explicit: string | undefined,
  callbacks: StreamCallbacks,
): Promise<StreamHandle> {
  try {
    return await startScrcpyStream(options, explicit, callbacks)
  } catch (scrcpyError) {
    try {
      return await startScreenrecordStream(options, explicit, callbacks)
    } catch (screenrecordError) {
      const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))
      throw new AdbError(`영상 시작 실패 (scrcpy: ${messageOf(scrcpyError)} / screenrecord: ${messageOf(screenrecordError)})`)
    }
  }
}
