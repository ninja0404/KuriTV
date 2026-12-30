import { describe, expect, it } from 'vitest'
import { episodeNumber } from '@kuritv/core'
import {
  bufferedAt,
  episodeIndex,
  mediaError,
  playbackPosition,
  streamError,
  timelinePosition,
} from '../packages/core/src/playback'
import type { Episode } from '../packages/core/src/model'

const episodes: Episode[] = [
  { name: '第02集', url: 'b' },
  { name: '第01集', url: 'a' },
]

describe('切换播放来源', () => {
  it('单集编号兼容全角、前导零、空格和明确的完结标记', () => {
    for (const name of ['第01集', '1', 'ＥＰ ０１', '第 1 话']) expect(episodeNumber(name)).toBe(1)
    for (const name of ['第12集完结', '第12集（大结局）', 'EP 012 END', '12 (End)'])
      expect(episodeNumber(name)).toBe(12)
    expect(episodeNumber('第1001话')).toBe(1001)
  })
  it('范围、合集、分段、日期和附加内容不作为正片集号', () => {
    for (const name of [
      '第01-02集',
      '1 2',
      '1至2集',
      '全集',
      '全1集',
      '1集全',
      '第1集上',
      '第1话（下）',
      'EP1花絮',
      '第01期',
      '20260101',
      '2026-01-01',
      '第1季',
      'S01E01',
      '第1集特别篇',
      'EP00',
    ]) {
      expect(episodeNumber(name), name).toBeUndefined()
      expect(episodeIndex(episodes, { name, url: 'new' }), name).toBe(-1)
    }
  })
  it('非正片保留名称精确匹配，忽略全半角、大小写与空格', () => {
    const extras = [{ name: 'EP 01 特别篇', url: 'extra' }]
    expect(episodeIndex(extras, { name: 'ｅｐ０１特别篇', url: 'new' })).toBe(0)
    expect(episodeIndex(extras, { name: 'EP 1 特别篇', url: 'new' })).toBe(-1)
  })
  it('先匹配 URL，再匹配规范化的集号，避免倒序列表串集', () => {
    expect(episodeIndex(episodes, { name: '1', url: 'b' })).toBe(0)
    expect(episodeIndex(episodes, { name: '第 1 话', url: 'a-new' })).toBe(1)
    expect(episodeIndex(episodes, { name: '02', url: 'x' })).toBe(0)
  })
  it('明确缺失集数，不用第一集替代，不把多集节目匹配到预告片', () => {
    expect(episodeIndex(episodes, { name: '第3集', url: 'x' })).toBe(-1)
    expect(episodeIndex([{ name: '预告片', url: 'x' }], episodes[0])).toBe(-1)
  })
  it('连续重载未就绪时保留目标进度，直播及非有限值不参与续播', () => {
    expect(playbackPosition(0, 12, 38, false)).toBe(38)
    expect(playbackPosition(25, 12, 38, false)).toBe(25)
    expect(playbackPosition(Infinity, NaN, 0, false)).toBe(0)
    expect(playbackPosition(12, 13, 0, true)).toBe(0)
  })
})

describe('媒体加载状态', () => {
  it('悬停预览按滑杆拇指中心定位，长视频首尾不偏移', () => {
    expect(timelinePosition(126, 1212, 12, 7200)).toBe(720)
    expect(timelinePosition(1086, 1212, 12, 7200)).toBe(6480)
    expect(timelinePosition(3, 1212, 12, 7200)).toBe(0)
    expect(timelinePosition(1209, 1212, 12, 7200)).toBe(7200)
    expect(timelinePosition(6, 12, 12, 7200)).toBe(0)
  })
  it('只显示播放位置所在的缓冲区，不跨越空洞', () => {
    const ranges = { length: 2, start: (i: number) => [0, 80][i], end: (i: number) => [23, 98][i] }
    expect(bufferedAt(ranges, 12)).toBe(23)
    expect(bufferedAt(ranges, 31)).toBe(0)
    expect(bufferedAt(ranges, 81)).toBe(98)
  })
  it('主动中止不显示失败，区分网络、解码与本地文件错误', () => {
    expect(mediaError(1, false)).toBe('')
    expect(mediaError(2, false)).toMatch(/网络/)
    expect(mediaError(3, false)).toMatch(/解码/)
    expect(mediaError(4, true)).toMatch(/本地/)
    expect(streamError('networkError', 403)).toMatch(/拒绝访问/)
    expect(streamError('networkError', 504)).toMatch(/超时/)
  })
})
