import { describe, expect, it } from 'vitest'
import { parseMultipart } from './upload.js'
import { sniffHeifMime, sniffImageMime } from '../raster-image.js'

const boundary = 'AaB03x'
const contentType = `multipart/form-data; boundary=${boundary}`
const header = 'Content-Disposition: form-data; name="file"; filename="data.bin"'

describe('parseMultipart', () => {
  for (const newline of ['\r\n', '\n']) {
    it.each([
      Buffer.from('prefix--AaB03xmiddle-suffix'),
      Buffer.from('line\n--AaB03x-not-a-delimiter\n--AaB03x--suffix'),
      Buffer.from('--AaB03x-suffix\r\nstarts inside the payload'),
      Buffer.from([0, 255, 13, 10, 128, 0]),
      Buffer.from('no final newline'),
      Buffer.from('final LF\n'),
      Buffer.from('final CRLF\r\n'),
      Buffer.from('final CR\r'),
      Buffer.from('embedded\r\n\r\nblank line'),
      Buffer.from('\n\n'),
      Buffer.alloc(0),
    ])(`preserves payload bytes with ${JSON.stringify(newline)} framing: %j`, (body) => {
      const raw = Buffer.concat([
        Buffer.from(`--${boundary}${newline}${header}${newline}${newline}`),
        body, Buffer.from(`${newline}--${boundary}--${newline}`),
      ])
      expect(parseMultipart(raw, contentType).files.file?.body).toEqual(body)
    })
  }

  it('keeps fields, repeated file order and the last file by field name', () => {
    const raw = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="session_id"\r\n\r\nsession\r\n--${boundary}\r\n${header}\r\n\r\none\r\n--${boundary}\r\n${header}\r\n\r\ntwo\r\n--${boundary}--`)
    const result = parseMultipart(raw, contentType)
    expect(result.fields).toEqual({ session_id: 'session' })
    expect(result.parts.map((part) => part.body.toString())).toEqual(['one', 'two'])
    expect(result.files.file).toEqual(result.parts[1])
  })

  it('reads a quoted boundary with internal spaces and ignores other quoted parameters', () => {
    const raw = Buffer.from('--a b:c\r\n' + header + '\r\n\r\nbytes\r\n--a b:c--\r\n')
    expect(parseMultipart(raw, 'multipart/form-data; note=";boundary=wrong"; BOUNDARY="a b:c"').files.file?.body.toString()).toBe('bytes')
  })

  it('accepts preamble, epilogue and delimiter transport padding', () => {
    const raw = Buffer.from(`preamble\r\n--${boundary} \t\r\n${header}\r\n\r\nbytes\r\n--${boundary}-- \t\r\nepilogue`)
    expect(parseMultipart(raw, contentType).files.file?.body.toString()).toBe('bytes')
  })

  it.each(['', `\r\n--${boundary}`, `\r\n--${boundary}-\r\n`, `\r\n--${boundary}--suffix\r\n`, `--${boundary}--\r\n`, `\r\n--${boundary}--\r`])('refuses incomplete closing framing: %j', (ending) => {
    const raw = Buffer.from(`--${boundary}\r\n${header}\r\n\r\nbytes${ending}`)
    expect(() => parseMultipart(raw, contentType)).toThrow(/multipart/i)
  })

  it('refuses a later part without a header separator instead of returning an earlier file', () => {
    const raw = Buffer.from(`--${boundary}\r\n${header}\r\n\r\none\r\n--${boundary}\r\n${header}\r\n--${boundary}--\r\n`)
    expect(() => parseMultipart(raw, contentType)).toThrow(/multipart/i)
  })

  it.each(['', '""', '"trailing "', '"bad@boundary"', 'x'.repeat(71)])('refuses an invalid boundary parameter: %j', (value) => {
    expect(() => parseMultipart(Buffer.from('--x--'), `multipart/form-data; boundary=${value}`)).toThrow(/boundary/i)
  })
})

describe('shared image sniffing (TAL-3113)', () => {
  const ftyp = (major: string, compatible: string[] = [], boxSize?: number): Buffer => {
    const size = boxSize ?? 16 + compatible.length * 4
    const buf = Buffer.alloc(16 + compatible.length * 4)
    buf.writeUInt32BE(size, 0)
    buf.write('ftyp', 4, 'latin1')
    buf.write(major, 8, 'latin1')
    compatible.forEach((brand, index) => { buf.write(brand, 16 + index * 4, 'latin1') })
    return buf
  }

  it('detects HEIC/HEIF and AVIF brands within the declared ftyp box and fails closed on malformed box sizes', () => {
    expect(sniffHeifMime(ftyp('heic', ['mif1', 'heic']))).toBe('image/heic')
    expect(sniffHeifMime(ftyp('mif1', ['heic']))).toBe('image/heic')
    expect(sniffHeifMime(ftyp('avif', ['mif1']))).toBe('image/avif')
    // AVIF files routinely carry generic `mif1` as major brand and `avif` in compatible brands.
    expect(sniffHeifMime(ftyp('mif1', ['avif', 'miaf']))).toBe('image/avif')
    // Non-image ISO-BMFF containers (MP4/MOV) are not HEIF/AVIF.
    expect(sniffHeifMime(ftyp('isom', ['mp41']))).toBeNull()
    expect(sniffHeifMime(ftyp('qt  '))).toBeNull()
    // Malformed box size (< 16) fails closed and never scans past the major brand into trailing boxes.
    expect(sniffHeifMime(ftyp('isom', ['avif'], 8))).toBeNull()
    expect(sniffHeifMime(Buffer.concat([ftyp('isom', [], 16), Buffer.from('avif')]))).toBeNull()
  })

  it('sniffs direct native-vision raster formats and SVG', () => {
    expect(sniffImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe('image/png')
    expect(sniffImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg')
    expect(sniffImageMime(Buffer.from('GIF89a'))).toBe('image/gif')
    expect(sniffImageMime(Buffer.from('RIFF\x00\x00\x00\x00WEBP', 'latin1'))).toBe('image/webp')
    expect(sniffImageMime(Buffer.from('BM\x00\x00', 'latin1'))).toBe('image/bmp')
    expect(sniffImageMime(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'image/svg+xml')).toBe('image/svg+xml')
    expect(sniffImageMime(ftyp('heic'))).toBeNull()
  })
})
