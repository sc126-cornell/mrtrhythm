// T1.2 路網建置：TDX raw → web/public/data/network.json
// 流程：WKT MULTILINESTRING 解析 → 分段縫合（端點 <30m）→ 車站投影 →
//       按交路（S2S 站鏈）於縫合鏈上切片組裝 → 每交路 shape/chainage/stationKm
// 用法：npx tsx pipeline/build-network.ts
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ROOT } from './lib.ts'

type Pt = [number, number] // [lon, lat]

// ---------- 幾何工具（等距圓柱近似；臺北範圍誤差 <0.1%） ----------
const EARTH = 6371000
const rad = (d: number) => (d * Math.PI) / 180

function dist(a: Pt, b: Pt): number {
  const x = rad(b[0] - a[0]) * Math.cos(rad((a[1] + b[1]) / 2))
  const y = rad(b[1] - a[1])
  return Math.hypot(x, y) * EARTH
}

function cumLen(pts: Pt[]): number[] {
  const cum = [0]
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + dist(pts[i - 1], pts[i]))
  return cum
}

// 點投影到折線：回傳最近點的沿線里程與偏移距離
function project(p: Pt, pts: Pt[], cum: number[]): { m: number; off: number } {
  let best = { m: 0, off: Infinity }
  const ky = EARTH * (Math.PI / 180)
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]
    const b = pts[i]
    const kx = ky * Math.cos(rad((a[1] + b[1]) / 2))
    const ax = (p[0] - a[0]) * kx
    const ay = (p[1] - a[1]) * ky
    const bx = (b[0] - a[0]) * kx
    const by = (b[1] - a[1]) * ky
    const len2 = bx * bx + by * by
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, (ax * bx + ay * by) / len2))
    const dx = ax - t * bx
    const dy = ay - t * by
    const off = Math.hypot(dx, dy)
    if (off < best.off) best = { m: cum[i - 1] + t * (cum[i] - cum[i - 1]), off }
  }
  return best
}

// 取折線 fromM→toM 的切片（可反向），端點內插
function slice(pts: Pt[], cum: number[], fromM: number, toM: number): Pt[] {
  const lo = Math.min(fromM, toM)
  const hi = Math.max(fromM, toM)
  const interp = (m: number): Pt => {
    let i = cum.findIndex((c) => c >= m)
    if (i <= 0) i = 1
    const t = (m - cum[i - 1]) / (cum[i] - cum[i - 1] || 1)
    return [pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * t, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * t]
  }
  const out: Pt[] = [interp(lo)]
  for (let i = 0; i < pts.length; i++) if (cum[i] > lo && cum[i] < hi) out.push(pts[i])
  out.push(interp(hi))
  if (fromM > toM) out.reverse()
  return out
}

// ---------- WKT 解析與縫合 ----------
function parseMulti(wkt: string): Pt[][] {
  const m = wkt.match(/MULTILINESTRING\s*\(\((.*)\)\)\s*$/s)
  if (!m) throw new Error('非 MULTILINESTRING WKT')
  return m[1].split(/\)\s*,\s*\(/).map((seg) =>
    seg.split(',').map((pair) => {
      const [lon, lat] = pair.trim().split(/\s+/).map(Number)
      return [lon, lat] as Pt
    }),
  )
}

// 兩向量夾角（度）——用於縫合時的轉角約束
function turnAngle(a1: Pt, a2: Pt, b1: Pt, b2: Pt): number {
  const ky = 1
  const kx = Math.cos(rad((a2[1] + b1[1]) / 2))
  const v1 = [(a2[0] - a1[0]) * kx, (a2[1] - a1[1]) * ky]
  const v2 = [(b2[0] - b1[0]) * kx, (b2[1] - b1[1]) * ky]
  const dot = v1[0] * v2[0] + v1[1] * v2[1]
  const n1 = Math.hypot(v1[0], v1[1])
  const n2 = Math.hypot(v2[0], v2[1])
  if (n1 === 0 || n2 === 0) return 0
  return (Math.acos(Math.max(-1, Math.min(1, dot / (n1 * n2)))) * 180) / Math.PI
}

// 縫合：全域最佳優先＋轉角約束（>75° 視為支線分岔，不併）
// 若不加約束，支線會在交會點黏進主線、把真正的主線續段擠成孤鏈（G 線實測踩雷）
function stitch(segs: Pt[][], tol = 30, maxTurn = 75): Pt[][] {
  const chains = segs.map((s) => [...s])
  for (;;) {
    let best: { i: number; j: number; make: () => Pt[]; score: number } | null = null
    for (let i = 0; i < chains.length; i++) {
      for (let j = i + 1; j < chains.length; j++) {
        const a = chains[i]
        const b = chains[j]
        const rb = [...b].reverse()
        const combos: Array<{ gap: number; turn: number; make: () => Pt[] }> = [
          { gap: dist(a[a.length - 1], b[0]), turn: turnAngle(a[a.length - 2], a[a.length - 1], b[0], b[1]), make: () => a.concat(b.slice(1)) },
          { gap: dist(a[a.length - 1], rb[0]), turn: turnAngle(a[a.length - 2], a[a.length - 1], rb[0], rb[1]), make: () => a.concat(rb.slice(1)) },
          { gap: dist(b[b.length - 1], a[0]), turn: turnAngle(b[b.length - 2], b[b.length - 1], a[0], a[1]), make: () => b.concat(a.slice(1)) },
          { gap: dist(rb[rb.length - 1], a[0]), turn: turnAngle(rb[rb.length - 2], rb[rb.length - 1], a[0], a[1]), make: () => rb.concat(a.slice(1)) },
        ]
        for (const c of combos) {
          if (c.gap < tol && c.turn < maxTurn) {
            const score = c.gap + c.turn * 0.5
            if (!best || score < best.score) best = { i, j, make: c.make, score }
          }
        }
      }
    }
    if (!best) return chains
    chains[best.i] = best.make()
    chains.splice(best.j, 1)
  }
}

// ---------- 載入 raw ----------
const RAW = resolve(ROOT, 'pipeline/raw')
const load = <T>(n: string): T => JSON.parse(readFileSync(resolve(RAW, `${n}.json`), 'utf8')) as T

interface TdxStation {
  StationID: string
  StationName: { Zh_tw: string; En: string }
  StationPosition: { PositionLon: number; PositionLat: number }
}
interface TdxShape {
  LineID: string
  Geometry: string
}
interface TdxS2S {
  LineID: string
  RouteID: string
  TravelTimes: Array<{
    Sequence: number
    FromStationID: string
    ToStationID: string
    RunTime: number
    StopTime: number
  }>
}

interface TdxStt {
  RouteID: string
  LineID: string
  StationID: string
  StationName?: { Zh_tw: string; En: string }
  Direction: 0 | 1
  DestinationStaionID: string
  Timetables: Array<{ Sequence: number; DepartureTime: string }>
  ServiceDay?: Record<string, unknown>
}

const stations = load<TdxStation[]>('Station')
const shapes = load<TdxShape[]>('Shape')
const s2s = load<TdxS2S[]>('S2STravelTime')
const stt = load<TdxStt[]>('StationTimeTable')

const staById = new Map(stations.map((s) => [s.StationID, s]))
const warnings: string[] = []

// ---------- 新通車端點站：TDX 各端點更新不同步的補丁 ----------
// 實測（2026-09）：信義線東延段 R01 廣慈/奉天宮 8/30 通車，StationTimeTable 自 9/16 起已有 R01
// （R-1／R-2 往象山方向改以 R01 為終點），但 S2STravelTime 的交路站鏈仍只到 R02，
// 造成 build-timetable 找不到涵蓋 R01 的站鏈 → 紅線整條缺席 → 驗證失敗。
// 作法：時刻表出現、但交路站鏈沒有的端點站，接到相鄰端點上；
//   站間時間由時刻表實測推得，車站座標優先用 TDX Station，缺才用下方備援值。
// TDX 補齊 S2S 後（站鏈已含該站），此補丁自動不生效。
interface Extension {
  line: string
  station: string
  adjacentTo: string
  fallback: { zh: string; en: string; lonlat: Pt }
  defaultRunTime: number // 秒；時刻表推不出時使用
}
const EXTENSIONS: Extension[] = [
  {
    line: 'R',
    station: 'R01',
    adjacentTo: 'R02',
    fallback: { zh: '廣慈/奉天宮', en: 'Guangci/Fengtian Temple', lonlat: [121.581881, 25.037469] },
    defaultRunTime: 120,
  },
]

const median = (xs: number[]): number => {
  const a = [...xs].sort((x, y) => x - y)
  return a.length ? a[Math.floor(a.length / 2)] : NaN
}
const hhmmToSec = (t: string): number => {
  const [h, m] = t.split(':').map(Number)
  return h * 3600 + m * 60 + (h < 3 ? 86400 : 0)
}

// 由時刻表推「新站發車 → 相鄰站發車」的實測間隔（同交路同方向同終點的配對）
function measuredGap(station: string, adjacentTo: string): number | null {
  const diffs: number[] = []
  const key = (r: TdxStt) => `${r.RouteID}|${r.Direction}|${r.DestinationStaionID}|${JSON.stringify(r.ServiceDay ?? {})}`
  const fromRows = new Map(stt.filter((r) => r.StationID === station).map((r) => [key(r), r]))
  for (const r of stt) {
    if (r.StationID !== adjacentTo) continue
    const f = fromRows.get(key(r))
    if (!f) continue
    const nexts = r.Timetables.map((t) => hhmmToSec(t.DepartureTime)).sort((a, b) => a - b)
    for (const t of f.Timetables) {
      const t0 = hhmmToSec(t.DepartureTime)
      const n = nexts.find((x) => x > t0 && x - t0 <= 600)
      if (n !== undefined) diffs.push(n - t0)
    }
  }
  return diffs.length >= 5 ? median(diffs) : null
}

const activeExt = EXTENSIONS.filter((e) => {
  const inStt = stt.some((r) => r.LineID === e.line && (r.StationID === e.station || r.DestinationStaionID === e.station))
  const inS2s = s2s.some(
    (r) => r.LineID === e.line && r.TravelTimes.some((t) => t.FromStationID === e.station || t.ToStationID === e.station),
  )
  return inStt && !inS2s
})
for (const e of activeExt) {
  if (!staById.has(e.station)) {
    const sttName = stt.find((r) => r.StationID === e.station)?.StationName
    staById.set(e.station, {
      StationID: e.station,
      StationName: { Zh_tw: sttName?.Zh_tw ?? e.fallback.zh, En: sttName?.En ?? e.fallback.en },
      StationPosition: { PositionLon: e.fallback.lonlat[0], PositionLat: e.fallback.lonlat[1] },
    })
    warnings.push(`補站 ${e.station}：TDX Station 尚無此站，座標用備援值`)
  }
  console.log(`補站 ${e.station}：S2S 交路站鏈尚未收錄，接到 ${e.adjacentTo} 端`)
}
const staPt = (id: string): Pt => {
  const s = staById.get(id)
  if (!s) throw new Error(`未知車站 ${id}`)
  return [s.StationPosition.PositionLon, s.StationPosition.PositionLat]
}

const LINE_META: Record<string, { name: string; color: string }> = {
  BR: { name: '文湖線', color: '#C48C31' },
  R: { name: '淡水信義線', color: '#E3002C' },
  G: { name: '松山新店線', color: '#008659' },
  O: { name: '中和新蘆線', color: '#F8B61C' },
  BL: { name: '板南線', color: '#0070BD' },
}

// ---------- 主流程 ----------
const round5 = (v: number) => Math.round(v * 1e5) / 1e5

interface RouteOut {
  id: string
  kind: 'full' | 'short' | 'branch'
  stations: string[]
  runTimes: number[]
  stopTimes: number[]
  shape: Pt[]
  chainage: number[]
  stationKm: number[]
}

const lines = Object.keys(LINE_META).map((lineId) => {
  const shapeRec = shapes.find((s) => s.LineID === lineId)
  if (!shapeRec) throw new Error(`Shape 缺 ${lineId}`)
  const chains = stitch(parseMulti(shapeRec.Geometry))
  const chainCums = chains.map(cumLen)
  console.log(`${lineId}: ${parseMulti(shapeRec.Geometry).length} 段 → 縫合為 ${chains.length} 鏈（${chainCums.map((c) => (c[c.length - 1] / 1000).toFixed(1)).join(' / ')} km）`)

  const lineRoutes = s2s.filter((r) => r.LineID === lineId)
  const maxIntervals = Math.max(...lineRoutes.map((r) => r.TravelTimes.length))

  const routes: RouteOut[] = lineRoutes.map((r) => {
    // 站鏈：S2S TravelTimes 的 From 串起來＋最後一個 To
    const ids = [r.TravelTimes[0].FromStationID, ...r.TravelTimes.map((t) => t.ToStationID)]
    const runTimes = r.TravelTimes.map((t) => t.RunTime)
    const stopTimes = r.TravelTimes.map((t) => t.StopTime)
    // 新通車端點站：接在相鄰端點外側（見上方 EXTENSIONS）
    for (const e of activeExt) {
      if (e.line !== lineId || ids.includes(e.station)) continue
      const atHead = ids[0] === e.adjacentTo
      const atTail = ids[ids.length - 1] === e.adjacentTo
      if (!atHead && !atTail) continue
      const dwell = Math.round(median(stopTimes)) || 30
      const gap = measuredGap(e.station, e.adjacentTo)
      const run = gap !== null ? Math.max(60, Math.round(gap - dwell)) : e.defaultRunTime
      if (gap === null) warnings.push(`${r.RouteID} ${e.station}↔${e.adjacentTo}: 時刻表推不出站間時間，用預設 ${run}s`)
      if (atHead) {
        ids.unshift(e.station)
        runTimes.unshift(run)
        stopTimes.unshift(dwell)
      } else {
        ids.push(e.station)
        runTimes.push(run)
        stopTimes.push(dwell)
      }
      console.log(`  ${r.RouteID}: 接上 ${e.station}（站間 ${run}s、停站 ${dwell}s${gap !== null ? '，時刻表實測' : '，預設值'}）`)
    }
    const shape: Pt[] = []
    const stationKm: number[] = [0]
    let total = 0

    for (let k = 1; k < ids.length; k++) {
      const pa = staPt(ids[k - 1])
      const pb = staPt(ids[k])
      // 找兩站都貼得夠近的鏈，取偏移和最小者
      let best: { ci: number; a: { m: number; off: number }; b: { m: number; off: number } } | null = null
      for (let ci = 0; ci < chains.length; ci++) {
        const a = project(pa, chains[ci], chainCums[ci])
        const b = project(pb, chains[ci], chainCums[ci])
        if (a.off < 150 && b.off < 150 && (!best || a.off + b.off < best.a.off + best.b.off)) best = { ci, a, b }
      }
      let seg: Pt[]
      if (best) {
        seg = slice(chains[best.ci], chainCums[best.ci], best.a.m, best.b.m)
        if (Math.max(best.a.off, best.b.off) > 80)
          warnings.push(`${r.RouteID} ${ids[k - 1]}→${ids[k]}: 投影偏移 ${best.a.off.toFixed(0)}/${best.b.off.toFixed(0)}m`)
      } else {
        // 跨鏈橋接：交會站前後分屬兩條鏈（支線↔主線）——各自切片、於交會點相接
        const bestFor = (p: Pt) => {
          let r2: { ci: number; m: number; off: number } | null = null
          for (let ci = 0; ci < chains.length; ci++) {
            const pr = project(p, chains[ci], chainCums[ci])
            if (pr.off < 150 && (!r2 || pr.off < r2.off)) r2 = { ci, ...pr }
          }
          return r2
        }
        const A = bestFor(pa)
        const B = bestFor(pb)
        if (A && B && A.ci !== B.ci) {
          // 交會點＝兩鏈四個端點中「離對方鏈最近」者（支線端點通常貼著主線）
          const chainA = chains[A.ci]
          const cumA = chainCums[A.ci]
          const chainB = chains[B.ci]
          const cumB = chainCums[B.ci]
          const ends = (pts: Pt[], cum: number[]): Array<{ m: number; pt: Pt }> => [
            { m: 0, pt: pts[0] },
            { m: cum[cum.length - 1], pt: pts[pts.length - 1] },
          ]
          const cands = [
            ...ends(chainA, cumA).map((e) => ({ own: 'A' as const, e, pr: project(e.pt, chainB, cumB) })),
            ...ends(chainB, cumB).map((e) => ({ own: 'B' as const, e, pr: project(e.pt, chainA, cumA) })),
          ].sort((x, y) => x.pr.off - y.pr.off)
          const jc = cands[0]
          const [mA, mB] = jc.own === 'A' ? [jc.e.m, jc.pr.m] : [jc.pr.m, jc.e.m]
          const seg1 = slice(chainA, cumA, A.m, mA)
          const seg2 = slice(chainB, cumB, mB, B.m)
          seg = seg1.concat(seg2.slice(1))
          if (jc.pr.off > 100)
            warnings.push(`${r.RouteID} ${ids[k - 1]}→${ids[k]}: 橋接間隙 ${jc.pr.off.toFixed(0)}m`)
        } else {
          seg = [pa, pb]
          warnings.push(`⚠️ ${r.RouteID} ${ids[k - 1]}→${ids[k]}: 無可用鏈，直線代替`)
        }
      }
      const segLen = cumLen(seg)[seg.length - 1]
      total += segLen
      stationKm.push(total)
      // 併入 route shape（跳過與前一點重複的接縫點）
      for (const p of shape.length ? seg.slice(1) : seg) shape.push(p)
    }

    const kind: RouteOut['kind'] =
      r.TravelTimes.length === maxIntervals ? 'full' : ids.some((id) => id.endsWith('A')) ? 'branch' : 'short'

    return {
      id: r.RouteID,
      kind,
      stations: ids,
      runTimes,
      stopTimes,
      shape: shape.map(([x, y]) => [round5(x), round5(y)] as Pt),
      chainage: cumLen(shape).map(Math.round),
      stationKm: stationKm.map(Math.round),
    }
  })

  // 該線用到的所有車站
  const usedIds = [...new Set(routes.flatMap((r) => r.stations))]
  return {
    id: lineId,
    name: LINE_META[lineId].name,
    color: LINE_META[lineId].color,
    stations: usedIds.map((id) => {
      const s = staById.get(id)!
      return {
        id,
        zh: s.StationName.Zh_tw,
        en: s.StationName.En,
        lonlat: [round5(s.StationPosition.PositionLon), round5(s.StationPosition.PositionLat)] as Pt,
      }
    }),
    routes,
  }
})

const out = {
  version: new Date().toISOString().slice(0, 10),
  generatedAt: new Date().toISOString(),
  meta: { warnings },
  lines,
}

const OUT_DIR = resolve(ROOT, 'web/public/data')
mkdirSync(OUT_DIR, { recursive: true })
writeFileSync(resolve(OUT_DIR, 'network.json'), JSON.stringify(out))

console.log('\n=== 交路組裝結果 ===')
for (const l of lines)
  for (const r of l.routes)
    console.log(
      `${r.id.padEnd(5)} ${r.kind.padEnd(6)} ${String(r.stations.length).padStart(2)} 站  ${(r.stationKm[r.stationKm.length - 1] / 1000).toFixed(1).padStart(5)} km  shape ${r.shape.length} 點`,
    )
console.log(`\n警告 ${warnings.length} 筆${warnings.length ? '：' : ''}`)
for (const w of warnings) console.log('  ' + w)
const size = JSON.stringify(out).length
console.log(`\nnetwork.json 寫出：${(size / 1024).toFixed(0)}KB（未壓縮）`)
