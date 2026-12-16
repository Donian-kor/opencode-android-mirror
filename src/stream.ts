import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { AdbError, pickSerial, resolveAdbPath, type AdbOptions } from "./adb"

/**
 * 폰 화면을 `screenrecord` H.264로 실시간 전송한다.
 * PNG 폴링은 캡처 1장에 수 초가 걸려 느리지만, H.264는 프레임 단위 스트림이라
 * 실제 기기와 거의 같은 속도로 보인다. 프레임은 Access Unit(픽처 1장) 단위로 잘라서 넘긴다.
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

const MAX_EDGE = 1280
const BIT_RATE = 6_000_000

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

export async function startAdbStream(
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
