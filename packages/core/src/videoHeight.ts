function dimensions(width: number, height: number) {
  if (width > 0 && width <= 16384 && height > 0 && height <= 16384) return height
}

function mp4(view: DataView, start = 0, end = view.byteLength, depth = 0): number | undefined {
  const expected = ['moov', 'trak', 'tkhd'][depth]
  for (let pos = start; pos + 8 <= end;) {
    let size = view.getUint32(pos)
    const kind = String.fromCharCode(
      view.getUint8(pos + 4),
      view.getUint8(pos + 5),
      view.getUint8(pos + 6),
      view.getUint8(pos + 7),
    )
    const header = size === 1 ? 16 : 8
    if (size === 1) {
      if (pos + header > end || view.getUint32(pos + 8) !== 0) return
      size = view.getUint32(pos + 12)
    }
    if (size < header) return
    const body = pos + header
    const next = pos + size
    if (kind === expected) {
      if (depth < 2) {
        const height = mp4(view, body, Math.min(next, end), depth + 1)
        if (height) return height
      } else if (body < next && next <= end) {
        const version = view.getUint8(body)
        if (version > 1 || next - body !== 84 + version * 12) return
        const width = view.getUint32(next - 8) / 65536
        const height = view.getUint32(next - 4) / 65536
        if (Number.isInteger(height)) return dimensions(width, height)
      }
    }
    pos = next
  }
}

function sps(nal: Uint8Array) {
  const data = new Uint8Array(nal.length)
  let length = 0
  for (let i = 0; i < nal.length; i++) {
    if (i >= 2 && nal[i - 1] === 0 && nal[i - 2] === 0) {
      if (nal[i] <= 2) break
      if (nal[i] === 3) {
        if (nal[i + 1] > 3) return
        continue
      }
    }
    data[length++] = nal[i]
  }
  let cursor = 0
  function bits(n: number) {
    if (cursor + n > length * 8) throw new RangeError()
    let value = 0
    for (let i = 0; i < n; i++, cursor++) value = value * 2 + ((data[cursor >> 3] >> (7 - (cursor & 7))) & 1)
    return value
  }
  function ue() {
    let zeros = 0
    while (!bits(1)) if (++zeros > 24) throw new RangeError()
    return 2 ** zeros - 1 + bits(zeros)
  }

  const profile = bits(8)
  bits(16)
  if (ue() > 31) return
  let chroma = 1
  if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profile)) {
    chroma = ue()
    if (chroma > 3) return
    if (chroma === 3 && bits(1)) chroma = 0
    if (ue() > 6 || ue() > 6) return
    bits(1)
    if (bits(1)) return // A custom scaling matrix changes the offset of the size fields.
  } else if (![66, 77, 88].includes(profile)) return

  if (ue() > 12) return
  const order = ue()
  if (order === 0) {
    if (ue() > 12) return
  } else if (order === 1) {
    bits(1)
    ue()
    ue()
    const count = ue()
    if (count > 255) return
    for (let i = 0; i < count; i++) ue()
  } else if (order !== 2) return
  if (ue() > 16) return
  bits(1)
  let width = (ue() + 1) * 16
  let height = (ue() + 1) * 16
  const fields = 2 - bits(1)
  if (fields === 2) bits(1)
  bits(1)
  if (bits(1)) {
    width -= (ue() + ue()) * (chroma === 1 || chroma === 2 ? 2 : 1)
    height -= (ue() + ue()) * (chroma === 1 ? 2 : 1)
  }
  bits(1)
  return dimensions(width, height * fields)
}

function annexB(bytes: Uint8Array) {
  for (let i = 3; i < bytes.length; i++) {
    if ((bytes[i] & 0x9f) !== 7 || !(bytes[i] & 0x60)) continue
    if (bytes[i - 1] !== 1 || bytes[i - 2] !== 0 || bytes[i - 3] !== 0) continue
    try {
      return sps(bytes.subarray(i + 1, i + 513))
    } catch (error) {
      if (!(error instanceof RangeError)) throw error
      return
    }
  }
}

function transportStream(bytes: Uint8Array) {
  const video = new Uint8Array(bytes.length)
  let pid = -1
  let counter = -1
  let length = 0
  for (let pos = 0; pos + 188 <= bytes.length; pos += 188) {
    if (bytes[pos] !== 0x47) break
    const flags = bytes[pos + 1]
    const id = ((flags & 31) << 8) | bytes[pos + 2]
    const control = bytes[pos + 3]
    if ((pid >= 0 && pid !== id) || !(control & 16)) continue
    if (flags & 128 || control & 192) {
      if (pid === id) break
      continue
    }
    let start = pos + 4
    if (control & 32) start += 1 + bytes[start]
    if (start >= pos + 188) break
    if (flags & 64) {
      if (
        start + 9 > pos + 188 ||
        bytes[start] ||
        bytes[start + 1] ||
        bytes[start + 2] !== 1 ||
        (bytes[start + 3] & 240) !== 224
      )
        continue
      pid = id
      start += 9 + bytes[start + 8]
      if (start > pos + 188) break
    }
    if (pid < 0) continue
    if (counter >= 0 && (control & 15) !== counter) break
    counter = (control + 1) & 15
    video.set(bytes.subarray(start, pos + 188), length)
    length += pos + 188 - start
  }
  return annexB(video.subarray(0, length))
}

export function videoHeight(bytes: Uint8Array): number | undefined {
  const sample = bytes.subarray(0, 128 * 1024)
  if (sample[0] === 0x47) return transportStream(sample)
  const prefix = sample[2] === 0 ? 4 : 3
  if (
    sample[0] === 0 &&
    sample[1] === 0 &&
    sample[prefix - 1] === 1 &&
    [7, 9].includes(sample[prefix] & 0x9f)
  )
    return annexB(sample)
  return mp4(new DataView(sample.buffer, sample.byteOffset, sample.byteLength))
}
