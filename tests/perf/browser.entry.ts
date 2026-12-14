/*
 * tests/perf/browser.entry.ts —— 浏览器性能基准的真实组件夹具。
 *
 * 只测产品真实路径：真正的 ThreadlineTabView + 数据层 + ThreadlineShell + FolderMap /
 * FileGraph。合成数据规模固定（900 文件 / 44 个根层文件 / 16 个目录 / 12 轮），
 * 由 window.__bench 控制：
 *   - setRound(n)：把当前会话推进到 n 轮（updatedAt 变化 → /detail 重新取回）；
 *   - clickTurn(n)：点击真实轮次块，进入该轮的文件关系图；
 *   - clickNode()：点击真实文件节点（验证证据上报不反馈成死循环）；
 *   - state()：只读 DOM + store 计数（无正文/路径）。
 *
 * 不用 Math.random / Date.now 生成数据；性能计时在 Node 驱动侧与 Chrome 指标里。
 */
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { installStyles } from '../../src/client/styles/index.ts'
import { ThreadlineTabView } from '../../src/client/entries/tab.ts'
import { disabledReferenceLayer } from '../../src/client/state/referenceLayer.ts'
import { detailStoreStats } from '../../src/client/state/detailStore.ts'
import { buildCoTurnEdges } from '../../src/shared/relations/index.ts'
import {
  threadlineWorkspaceKey,
  warmupDiagnostics,
  getWarmupState,
} from '../../src/client/data/warmup.ts'
import type {
  FileFamily,
  FileNode,
  FileOp,
  SessionDetail,
  SessionSummary,
  TurnDetail,
  TurnFile,
} from '../../src/shared/events/index.ts'

const h = React.createElement
const BASE_TIME = new Date(2026, 11, 14, 12, 0, 0).getTime()
const CWD = 'E:/DSH/workspaces/myself/perf-fixture'
const WORKSPACE_ID = 'ws-threadline-perf'
const SESSION_ID = 'sess-threadline-perf'
const ROUNDS = 12
const TOTAL_FILES = 900
const ROOT_FILES = 44
const DIRS = 16
const FAMILIES: readonly FileFamily[] = ['text', 'code', 'data', 'media', 'other']
const EXTENSIONS: Record<FileFamily, string> = {
  text: '.md',
  code: '.ts',
  data: '.json',
  media: '.png',
  other: '.bin',
}

interface SeedFile {
  path: string
  name: string
  dir: string
  family: FileFamily
  size: number
  root: boolean
  at: number
}

function pad(value: number): string {
  return value < 10 ? '0' + String(value) : String(value)
}

function buildSeeds(): SeedFile[] {
  const seeds: SeedFile[] = []
  for (let index = 0; index < TOTAL_FILES; index += 1) {
    const root = index < ROOT_FILES
    const family = FAMILIES[index % FAMILIES.length]
    const name = (root ? 'fixture-' : 'module-') + pad(index) + EXTENSIONS[family]
    const dir = root ? '' : 'area-' + pad(index % DIRS) + '/pkg-' + String(index % 3)
    seeds.push({
      path: dir === '' ? name : dir + '/' + name,
      name,
      dir,
      family,
      size: 512 + ((index * 7919) % 240_000),
      root,
      at: BASE_TIME + index * 13_000,
    })
  }
  return seeds
}

function turnIndexes(n: number): { root: number[]; nested: number[] } {
  const root = new Set<number>()
  const nested = new Set<number>()
  for (let j = 0; j < 6; j += 1) root.add((n * 5 + j * 3) % ROOT_FILES)
  for (let j = 0; j < 8; j += 1) nested.add(ROOT_FILES + ((n * 17 + j * 29) % (TOTAL_FILES - ROOT_FILES)))
  return { root: [...root].sort((a, b) => a - b), nested: [...nested].sort((a, b) => a - b) }
}

function fileOps(index: number, n: number): FileOp[] {
  if ((index + n) % 4 === 0) return ['write']
  if ((index + n) % 9 === 0) return ['search']
  return ['read']
}

function buildDataset(): {
  seeds: SeedFile[]
  files: FileNode[]
  turns: TurnDetail[]
  rootEntries: Array<{ name: string; type: 'file' | 'directory'; size?: number }>
} {
  const seeds = buildSeeds()
  const turns: TurnDetail[] = []
  for (let n = 1; n <= ROUNDS; n += 1) {
    const picked = turnIndexes(n)
    const turnFiles: TurnFile[] = []
    for (const index of [...picked.root, ...picked.nested]) {
      const seed = seeds[index]
      turnFiles.push({
        path: seed.path,
        ops: fileOps(index, n),
        added: (index * 3 + n * 7) % 120,
        removed: (index + n * 5) % 35,
      })
    }
    const start = BASE_TIME + n * 60_000
    turns.push({
      n,
      start,
      end: start + 42_000 + (n % 4) * 9_000,
      status: n % 6 === 0 ? 'aborted' : 'completed',
      endKind: n % 6 === 0 ? 'aborted' : 'completed',
      files: turnFiles,
      commands: [],
      subagents: [],
      errors: n % 5 === 0 ? 1 : 0,
      toolCalls: turnFiles.length * 2,
      toolFailures: 0,
      ...(n % 4 === 0 ? { deleteCommands: (n % 3) + 1 } : {}),
      messageIds: [],
      userText: '第 ' + String(n) + ' 轮任务',
      assistantText: '第 ' + String(n) + ' 轮完成',
    })
  }

  const touched = new Map<number, { reads: number; writes: number; searches: number; first: number; last: number; turns: Set<number> }>()
  for (const turn of turns) {
    for (const file of turn.files) {
      const seedIndex = seeds.findIndex((seed) => seed.path === file.path)
      if (seedIndex < 0) continue
      const current = touched.get(seedIndex) ?? {
        reads: 0,
        writes: 0,
        searches: 0,
        first: turn.start,
        last: turn.end ?? turn.start,
        turns: new Set<number>(),
      }
      current.reads += file.ops.includes('read') ? 1 : 0
      current.writes += file.ops.includes('write') ? 1 : 0
      current.searches += file.ops.includes('search') ? 1 : 0
      current.first = Math.min(current.first, turn.start)
      current.last = Math.max(current.last, turn.end ?? turn.start)
      current.turns.add(turn.n)
      touched.set(seedIndex, current)
    }
  }

  const files: FileNode[] = seeds.map((seed, index) => {
    const hit = touched.get(index)
    const reads = hit?.reads ?? 0
    const writes = hit?.writes ?? 0
    const searches = hit?.searches ?? 0
    return {
      path: seed.path,
      name: seed.name,
      dir: seed.dir,
      family: seed.family,
      firstAt: hit?.first ?? seed.at,
      lastAt: hit?.last ?? seed.at,
      reads,
      writes,
      searches,
      added: reads * 3 + writes * 9,
      removed: writes * 2,
      ops: reads + writes + searches,
      sessionIds: [SESSION_ID],
      sessionCount: 1,
      turnCount: hit?.turns.size ?? 0,
    }
  })
  const rootEntries: Array<{ name: string; type: 'file' | 'directory'; size?: number }> = []
  for (let index = 0; index < DIRS; index += 1) {
    rootEntries.push({ name: 'area-' + pad(index), type: 'directory' })
  }
  for (const seed of seeds) {
    if (seed.root) rootEntries.push({ name: seed.name, type: 'file', size: seed.size })
  }
  return { seeds, files, turns, rootEntries }
}

const DATA = buildDataset()
/*
 * host snapshot 的共现边（现实 host 会在扫描 session 时提供）。基准必须把这份
 * 工作区级数据也喂进去：产品不再用“已加载的 detail”重建文件夹图的边。
 */
const WIRE_CO_TURN_EDGES = buildCoTurnEdges(
  DATA.turns.map((turn) => ({ sessionId: SESSION_ID, turn: turn.n, files: turn.files })),
).edges.map((edge) => ({
  type: 'coTurn' as const,
  from: edge.from,
  to: edge.to,
  weight: edge.weight,
  evidence: edge.evidence.kind === 'coTurn' ? edge.evidence.samples : [],
}))
const WORKSPACES_SNAPSHOT = {
  items: [{ id: WORKSPACE_ID, title: '性能基准工作区', sessionIds: [SESSION_ID] }],
}
const TREE_ROOT = { ok: true, path: '', truncated: false, entries: DATA.rootEntries }

const live: { round: number } = { round: 0 }
let externalSetRound: ((round: number) => void) | null = null
let externalCommitTick: (() => void) | null = null

function detailOf(round: number): SessionDetail {
  const turns = DATA.turns.slice(0, Math.max(0, Math.min(ROUNDS, round)))
  return {
    id: SESSION_ID,
    rootId: SESSION_ID,
    title: '脉络性能基准会话',
    cwd: CWD,
    startedAt: BASE_TIME,
    updatedAt: BASE_TIME + round * 1000,
    model: 'deepseek/deepseek-v4.1-flash',
    provider: 'deepseek',
    status: round < ROUNDS ? 'running' : 'completed',
    running: round < ROUNDS,
    ...(round < ROUNDS ? { partial: true } : {}),
    turns,
    subagents: [],
    messageTurns: {},
    errors: [],
    counts: {
      turns: turns.length,
      steps: 0,
      toolCalls: turns.length * 8,
      toolFailures: 0,
      files: DATA.files.length,
      commands: 0,
      subagents: 0,
      errors: 0,
    },
    jobs: [],
  }
}

function summaryOf(round: number): SessionSummary {
  return {
    id: SESSION_ID,
    rootId: SESSION_ID,
    title: '脉络性能基准会话',
    cwd: CWD,
    archived: false,
    running: round < ROUNDS,
    startedAt: BASE_TIME,
    updatedAt: BASE_TIME + round * 1000,
    status: round < ROUNDS ? 'running' : 'completed',
    turns: round,
    files: DATA.files.length,
    commands: 0,
    subagents: 0,
    errors: 0,
  }
}

function response(value: unknown): { ok: boolean; status: number; json(): Promise<unknown> } {
  return { ok: true, status: 200, json: () => Promise.resolve(value) }
}

function roundFromUpdatedAt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return live.round
  return Math.max(0, Math.min(ROUNDS, Math.round((value - BASE_TIME) / 1000)))
}

function fetchImpl(input: string, init?: { body?: string }): Promise<{ ok: boolean; status: number; json(): Promise<unknown> }> {
  const url = String(input)
  let body: Record<string, unknown> = {}
  try {
    body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {}
  } catch {
    body = {}
  }
  if (url.endsWith('/tree')) {
    const path = typeof body.path === 'string' ? body.path : ''
    if (path !== '') {
      return Promise.resolve(response({ ok: true, path, truncated: false, entries: [] }))
    }
    return Promise.resolve(response(TREE_ROOT))
  }
  if (url.endsWith('/scan')) {
    return Promise.resolve(response({ ok: true, scanId: 'scan-perf', total: 1, order: [SESSION_ID], generation: 1, skipped: { request: 0, ownership: 0, refresh: 0 } }))
  }
  if (url.endsWith('/snapshot')) {
    const summary = summaryOf(live.round)
    return Promise.resolve(
      response({
        ok: true,
        scanId: 'scan-perf',
        rev: 2,
        reset: true,
        done: true,
        progress: { total: 1, scanned: 1, failed: 0, cached: 0, phase: 'complete' },
        changedSessions: [summary],
        changedFiles: DATA.files,
        changedEdges: WIRE_CO_TURN_EDGES,
        removedFiles: [],
        removedEdges: [],
        errors: [],
        truncated: false,
      }),
    )
  }
  if (url.endsWith('/detail')) {
    const requested = roundFromUpdatedAt(body.updatedAt)
    return Promise.resolve(response({ ok: true, session: detailOf(requested) }))
  }
  return Promise.reject(new Error('unexpected route: ' + url))
}

const REFERENCE = disabledReferenceLayer()

function Probe(): null {
  React.useEffect(() => {
    const raf = window.requestAnimationFrame.bind(window)
    const counters = { raf: 0, animations: 0, mutations: 0 }
    window.requestAnimationFrame = (callback: FrameRequestCallback): number => {
      if ((window as unknown as { __benchPolling?: boolean }).__benchPolling !== true) counters.raf += 1
      return raf(callback)
    }
    const onAnimation = (): void => {
      counters.animations += 1
    }
    document.addEventListener('animationstart', onAnimation, true)
    const observer = new MutationObserver((records) => {
      counters.mutations += records.length
    })
    observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    })
    const bench = {
      version: 1,
      setRound(round: number): void {
        if (typeof round !== 'number' || !Number.isFinite(round)) return
        live.round = Math.max(0, Math.min(ROUNDS, Math.round(round)))
        externalSetRound?.(live.round)
      },
      noop(): void {
        // 基准开销下界探针：只走同样的 CDP evaluate + 一次 rAF 等待，不触发产品逻辑。
      },
      commitTick(): string {
        if (externalCommitTick === null) return 'missing'
        externalCommitTick()
        return 'clicked'
      },
      clickTurn(n: number): string {
        const nodes = document.querySelectorAll<HTMLElement>('[data-testid="turn-block"][data-turn="' + String(n) + '"]')
        const target = nodes[0]
        if (target === undefined) return 'missing'
        target.click()
        return 'clicked'
      },
      clickNode(): string {
        const target = document.querySelector<SVGGElement>('.tl-ofile')
        if (target === null) return 'missing'
        target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
        return 'clicked'
      },
      clickBlank(): string {
        const target = document.querySelector<SVGRectElement>('[data-graph-background="true"]')
        if (target === null) return 'missing'
        target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
        return 'clicked'
      },
      resetCounters(): void {
        counters.raf = 0
        counters.animations = 0
        counters.mutations = 0
      },
      snapshot(): Record<string, unknown> {
        const root = document.querySelector<HTMLElement>('[data-tl-graph]')
        const strip = document.querySelector<HTMLElement>('[data-turn-count]')
        const detail = detailStoreStats()
        return {
          round: live.round,
          mode: root?.getAttribute('data-graph-mode') ?? null,
          motion: root?.getAttribute('data-scene-motion') ?? null,
          nodes: root?.getAttribute('data-node-count') ?? null,
          fileCount: root?.getAttribute('data-file-count') ?? null,
          turnCount: strip?.getAttribute('data-turn-count') ?? null,
          turns: document.querySelectorAll('[data-testid="turn-block"]').length,
          graph: root !== null,
          fileNodes: document.querySelectorAll('.tl-ofile').length,
          turnNodes: document.querySelectorAll('.tl-fnode').length,
          edges: document.querySelectorAll('.tl-graph-edge').length,
          labels: document.querySelectorAll('[data-label-for]').length,
          evidenceVisible: document.querySelector('.tl-evidence-slot') !== null,
          animationsRunning: typeof document.getAnimations === 'function' ? document.getAnimations().length : null,
          commitTick: document.querySelector('[data-commit-probe]')?.getAttribute('data-tick') ?? null,
          counters: { ...counters },
          detail: detail ?? null,
          warmup: warmupDiagnostics(),
          warmupKey: threadlineWorkspaceKey(WORKSPACE_ID, CWD),
          warmupActive: getWarmupState(threadlineWorkspaceKey(WORKSPACE_ID, CWD)) !== undefined,
        }
      },
    }
    ;(window as unknown as { __bench: typeof bench }).__bench = bench
    return () => {
      document.removeEventListener('animationstart', onAnimation, true)
      observer.disconnect()
    }
  }, [])
  return null
}

/**
 * 最小 React 提交下界：独立子组件的单个 state 更新（无图、无详情、无布局变化）。
 * 用来回答“100× 的目标是否已经低于一次普通 UI 提交的固定成本”。
 */
function CommitProbe(): React.ReactElement {
  const [tick, setTick] = React.useState(0)
  externalCommitTick = () => setTick((value) => value + 1)
  return h('span', { hidden: true, 'data-commit-probe': '1', 'data-tick': String(tick) })
}

function App(): React.ReactElement {
  const [round, setRound] = React.useState(0)
  externalSetRound = setRound
  const sessionsSnapshot = React.useMemo(
    () => ({
      ids: [SESSION_ID],
      byId: {
        [SESSION_ID]: {
          id: SESSION_ID,
          title: '脉络性能基准会话',
          cwd: CWD,
          updatedAt: BASE_TIME + round * 1000,
          running: round < ROUNDS,
        },
      },
    }),
    [round],
  )
  const useSessions = React.useCallback(
    (selector: (snapshot: unknown) => unknown): unknown => selector(sessionsSnapshot),
    [sessionsSnapshot],
  )
  const useWorkspaces = React.useCallback(
    (selector: (snapshot: unknown) => unknown): unknown => selector(WORKSPACES_SNAPSHOT),
    [],
  )
  return h(
    'div',
    { className: 'threadline-app', style: { blockSize: '100%' } },
    h(Probe),
    h(CommitProbe),
    h(ThreadlineTabView, {
      sessionId: SESSION_ID,
      useSessions: useSessions as never,
      useWorkspaces: useWorkspaces as never,
      fetch: fetchImpl as never,
      now: BASE_TIME + ROUNDS * 60_000 + 1,
      locale: 'zh',
      referenceLayer: REFERENCE,
      testId: 'threadline-tab',
    }),
  )
}

installStyles(document)
const container = document.getElementById('root')
if (container === null) throw new Error('bench entry: missing #root')
const root = createRoot(container)
root.render(h(App))
