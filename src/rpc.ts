import { Rpc } from "@opencode/plugin/rpc"

const okOut = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    message: { type: "string" },
  },
  required: ["ok", "message"],
  additionalProperties: false,
} as const

/**
 * 계약: Desktop 패널(창) ↔ 서버 프로세스 사이 RPC.
 * 모든 메서드는 예외 대신 { ok, message } 로 성공/실패를 반환한다.
 */
export const AndroidPanel = Rpc.define({
  id: "android-panel",
  methods: {
    devices: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          message: { type: "string" },
          devices: {
            type: "array",
            items: {
              type: "object",
              properties: {
                serial: { type: "string" },
                state: { type: "string" },
                model: { type: "string" },
              },
              required: ["serial", "state", "model"],
              additionalProperties: false,
            },
          },
        },
        required: ["ok", "message", "devices"],
        additionalProperties: false,
      },
    },
    screenshot: {
      input: {
        type: "object",
        properties: {
          serial: { type: "string" },
          force: { type: "boolean" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          message: { type: "string" },
          changed: { type: "boolean" },
          pngBase64: { type: "string" },
          width: { type: "integer" },
          height: { type: "integer" },
          serial: { type: "string" },
        },
        required: ["ok", "message", "changed", "pngBase64", "width", "height", "serial"],
        additionalProperties: false,
      },
    },
    tap: {
      input: {
        type: "object",
        properties: {
          x: { type: "integer" },
          y: { type: "integer" },
          serial: { type: "string" },
        },
        required: ["x", "y"],
        additionalProperties: false,
      },
      output: okOut,
    },
    swipe: {
      input: {
        type: "object",
        properties: {
          x1: { type: "integer" },
          y1: { type: "integer" },
          x2: { type: "integer" },
          y2: { type: "integer" },
          durationMs: { type: "integer" },
          serial: { type: "string" },
        },
        required: ["x1", "y1", "x2", "y2"],
        additionalProperties: false,
      },
      output: okOut,
    },
    keyevent: {
      input: {
        type: "object",
        properties: {
          key: { type: "string" },
          serial: { type: "string" },
        },
        required: ["key"],
        additionalProperties: false,
      },
      output: okOut,
    },
    install: {
      input: {
        type: "object",
        properties: {
          path: { type: "string" },
          serial: { type: "string" },
        },
        required: ["path"],
        additionalProperties: false,
      },
      output: okOut,
    },
    launch: {
      input: {
        type: "object",
        properties: {
          package: { type: "string" },
          serial: { type: "string" },
        },
        required: ["package"],
        additionalProperties: false,
      },
      output: okOut,
    },
    pair: {
      input: {
        type: "object",
        properties: { address: { type: "string" }, code: { type: "string" } },
        required: ["address", "code"],
        additionalProperties: false,
      },
      output: okOut,
    },
    connect: {
      input: {
        type: "object",
        properties: { address: { type: "string" } },
        required: ["address"],
        additionalProperties: false,
      },
      output: okOut,
    },
    disconnect: {
      input: {
        type: "object",
        properties: { address: { type: "string" } },
        required: ["address"],
        additionalProperties: false,
      },
      output: okOut,
    },
    streamStart: {
      input: {
        type: "object",
        properties: { serial: { type: "string" } },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          message: { type: "string" },
          streamId: { type: "integer" },
        },
        required: ["ok", "message", "streamId"],
        additionalProperties: false,
      },
    },
    streamFrame: {
      input: {
        type: "object",
        properties: {
          streamId: { type: "integer" },
          seq: { type: "integer" },
          waitMs: { type: "integer" },
        },
        required: ["streamId", "seq"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          message: { type: "string" },
          streamId: { type: "integer" },
          seq: { type: "integer" },
          hasFrame: { type: "boolean" },
          ended: { type: "boolean" },
          gap: { type: "boolean" },
          dataBase64: { type: "string" },
          configBase64: { type: "string" },
          key: { type: "boolean" },
          width: { type: "integer" },
          height: { type: "integer" },
          deviceWidth: { type: "integer" },
          deviceHeight: { type: "integer" },
          serial: { type: "string" },
          latestSeq: { type: "integer" },
          frames: {
            type: "array",
            items: {
              type: "object",
              properties: {
                seq: { type: "integer" },
                dataBase64: { type: "string" },
                configBase64: { type: "string" },
                key: { type: "boolean" },
                width: { type: "integer" },
                height: { type: "integer" },
                deviceWidth: { type: "integer" },
                deviceHeight: { type: "integer" },
                serial: { type: "string" },
              },
              required: [
                "seq",
                "dataBase64",
                "configBase64",
                "key",
                "width",
                "height",
                "deviceWidth",
                "deviceHeight",
                "serial",
              ],
              additionalProperties: false,
            },
          },
        },
        required: [
          "ok",
          "message",
          "streamId",
          "seq",
          "hasFrame",
          "ended",
          "gap",
          "dataBase64",
          "configBase64",
          "key",
          "width",
          "height",
          "deviceWidth",
          "deviceHeight",
          "serial",
          "latestSeq",
          "frames",
        ],
        additionalProperties: false,
      },
    },
    streamStop: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: okOut,
    },
    logcat: {
      input: {
        type: "object",
        properties: {
          lines: { type: "integer" },
          filter: { type: "string" },
          serial: { type: "string" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          message: { type: "string" },
          text: { type: "string" },
        },
        required: ["ok", "message", "text"],
        additionalProperties: false,
      },
    },
  },
  events: {},
})
