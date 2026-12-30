import { describe, expect, it } from 'vitest'
import { videoHeight } from '../packages/core/src/videoHeight'

const high = Buffer.from(
  '0000000167640028acd940780227e5c044000003000400000300c03c60c6580000000168ebe3cb22c0',
  'hex',
)
const baseline = Buffer.from('0000016742c01fd9005005bb011000000300100000030300f1832480', 'hex')
const main = Buffer.from('00000001674d401eeca05017fcb808800000030080000018078b16cb', 'hex')
const pes = Buffer.from('000001e00000808005210007d8610000000109f0', 'hex')

function packet(payload: Buffer, counter = 0, pid = 0x100) {
  const bytes = Buffer.alloc(188, 255)
  bytes[0] = 0x47
  bytes[1] = (counter === 0 ? 64 : 0) | (pid >> 8)
  bytes[2] = pid & 255
  bytes[3] = 0x30 | counter
  bytes[4] = 183 - payload.length
  bytes[5] = 0
  payload.copy(bytes, 188 - payload.length)
  return bytes
}

function box(type: string, ...parts: Buffer[]) {
  const bytes = Buffer.concat([Buffer.alloc(8), ...parts])
  bytes.writeUInt32BE(bytes.length)
  bytes.write(type, 4)
  return bytes
}

function track(width: number, height: number, version = 0) {
  const body = Buffer.alloc(version === 1 ? 96 : 84)
  body[0] = version
  body.writeUInt32BE(width * 65536, body.length - 8)
  body.writeUInt32BE(height * 65536, body.length - 4)
  return box('trak', box('tkhd', body))
}

describe('测速样本中的 H.264 画面高度', () => {
  it('读取高规格 SPS 的裁切区域，保留真实高度', () => {
    expect(videoHeight(packet(Buffer.concat([pes, high])))).toBe(1080)
    expect(videoHeight(packet(Buffer.concat([pes, main])))).toBe(360)
    expect(videoHeight(baseline)).toBe(720)
  })

  it('按隔行编码和色度采样格式计算裁切量', () => {
    expect(
      videoHeight(Buffer.from('0000000167640028acd94078044fde0220000003002000000603e2c5b2c0', 'hex')),
    ).toBe(1080)
    expect(
      videoHeight(Buffer.from('00000001677a001ebcd940d83de6bc0440000003004000000c03c58b6580', 'hex')),
    ).toBe(478)
    expect(
      videoHeight(Buffer.from('0000000167f4001f919b280a00b7f11808800000030080000018078c18cb', 'hex')),
    ).toBe(713)
  })

  it('跨包读取 SPS，跳过夹在中间的非视频 PID', () => {
    const first = packet(Buffer.concat([pes, high.subarray(0, 9)]))
    const last = packet(high.subarray(9), 1)
    const audio = packet(Buffer.concat([Buffer.from('000001c00000800000', 'hex'), baseline]), 0, 0x101)
    expect(videoHeight(Buffer.concat([audio, first, audio, last]))).toBe(1080)
    expect(videoHeight(Buffer.concat([first, packet(high.subarray(9), 2)]))).toBeUndefined()
  })

  it('拒绝残缺、加扰和越界的分包', () => {
    const sample = packet(Buffer.concat([pes, high]))
    expect(videoHeight(sample.subarray(0, 187))).toBeUndefined()
    sample[3] |= 128
    expect(videoHeight(sample)).toBeUndefined()
    sample[3] &= 127
    sample[4] = 255
    expect(videoHeight(sample)).toBeUndefined()
    expect(videoHeight(high.subarray(0, 12))).toBeUndefined()
    expect(videoHeight(Buffer.from('00000167640028000003000000', 'hex'))).toBeUndefined()
  })
})

describe('测速样本中的 MP4 轨道', () => {
  it('识别两种 tkhd 版本，跳过音频并允许 moov 后半段未取完', () => {
    for (const version of [0, 1]) {
      const sample = Buffer.concat([
        box('ftyp'),
        box('moov', track(0, 0), track(1280, 720, version), box('free')),
      ])
      expect(videoHeight(sample.subarray(0, -8))).toBe(720)
      expect(videoHeight(sample.subarray(0, -9))).toBeUndefined()
    }
  })
  it('不会把 mdat 中的字节、未知版本和异常尺寸当成视频高度', () => {
    expect(videoHeight(box('mdat', box('moov', track(1280, 720))))).toBeUndefined()
    expect(videoHeight(box('moov', track(1280, 720, 2)))).toBeUndefined()
    expect(videoHeight(box('moov', track(0, 720)))).toBeUndefined()
    expect(videoHeight(box('moov', track(640, 360.5)))).toBeUndefined()
    expect(videoHeight(box('moov', track(1280, 65535)))).toBeUndefined()
  })
  it('长度非法或头部在 128 KiB 之外时停止解析', () => {
    const moov = box('moov', track(1920, 1080))
    for (const size of [0, 1, 2, 7, 0xffffffff]) {
      const sample = Buffer.concat([box('free'), moov])
      sample.writeUInt32BE(size)
      expect(videoHeight(sample)).toBeUndefined()
    }
    expect(videoHeight(Buffer.concat([box('free', Buffer.alloc(128 * 1024)), moov]))).toBeUndefined()
    expect(videoHeight(Buffer.alloc(0))).toBeUndefined()
  })
})
