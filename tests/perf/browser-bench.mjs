/*
 * tests/perf/browser-bench.mjs —— 真实组件 + 真实 Chrome 的可复现性能基准。
 *
 * 测的是用户路径，不是纯函数微基准：
 *   1. detail-arrival：当前会话的 12 轮详情逐轮到达（updatedAt 变化 → /detail 重取）；
 *   2. turn-cycle：详情齐备后按 T1→T12 点击真实轮次块，每次等到图的几何时钟 settle；
 *   3. selection-probe：点击文件节点，读 300ms 内的 TaskDuration 与 React 错误；
 *   4. initial-open：从导航到首个可用脉络图的耗时。
 *
 * 数值主口径：Chrome `Performance.getMetrics()` 的 **TaskDuration**（主线程 CPU 时间，ms），
 * 同时报告 Script / Layout / RecalcStyle、LayoutCount、rAF 调度次数、CSS animationstart 次数。
 * 之所以不用 wall time 作为主口径：当前实现把布局时钟的 280ms 动画算进"完成"里；
 * 纯 CPU 时间能区分"真的变小"与"只是把等待藏起来"。Wall 也会一并报告。
 *
 * 用法：
 *   node tests/perf/browser-bench.mjs --label current --runs 3 --out ../../../output/_verify/threadline/T105-perf/current.json
 *   node tests/perf/browser-bench.mjs --entry ../../../output/_probe/threadline-perf/baseline-1.5.6/tests/perf/browser.entry.ts --label baseline --runs 3
 *   node tests/perf/browser-bench.mjs --profile --label current
 *
 * `--entry` 可指向冻结基线源码里的同名 entry；当前脚本会把它实时 bundling（无需旧
 * baseline 安装依赖）。所有文件用合成数据，无网络、无存储写入。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { launchBrowser } from '../harness/cdp.mjs'
import { PLUGIN_ROOT, bundleEntry, makePageHtml } from '../harness/build.mjs'
import { WORKSPACE_ROOT } from '../harness/screenshot.mjs'

function arg(name, fallback = null) {
  const index = process.argv.indexOf('--' + name)
  if (index < 0) return fallback
  const next = process.argv[index + 1]
  if (next === undefined || next.startsWith('--')) return true
  return next
}

const entryArg = arg('entry')
const entryPath = entryArg ? (isAbsolute(entryArg) ? entryArg : resolve(process.cwd(), entryArg)) : resolve(PLUGIN_ROOT, 'tests', 'perf', 'browser.entry.ts')
const runs = Math.max(1, Number(arg('runs', '3')) || 3)
const label = String(arg('label', 'current'))
const outArg = arg('out')
const profileOnly = arg('profile', false) === true
const skipSelection = arg('skip-selection', false) === true
const outPath = typeof outArg === 'string'
  ? (isAbsolute(outArg) ? outArg : resolve(process.cwd(), outArg))
  : resolve(WORKSPACE_ROOT, 'output', '_verify', 'threadline', 'T105-perf', label + '.json')

const PHASE_WAIT_MS = 3500
const OUTER_WAIT_MS = 12000

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function median(values) {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function round(value, digits = 2) {
  if (!Number.isFinite(value)) return value
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

/** 生成的表达式只用普通字符串拼接，避免 page.evaluate 内的模板串截断。 */
function waitExpression(predicate, timeoutMs, description) {
  return [
    '(function(){',
    '  return new Promise(function(resolve){',
    '    window.__benchPolling = true;',
    '    var started = performance.now();',
    '    function done(result){ window.__benchPolling = false; resolve(result); }',
    '    function check(){',
    '      var bench = window.__bench;',
    '      var state = bench && typeof bench.snapshot === "function" ? bench.snapshot() : null;',
    '      var ok = false;',
    '      try { ok = !!(state && (' + predicate + ')); } catch (error) { ok = false; }',
    '      if (ok) { done({ ok: true, waitedMs: performance.now() - started, state: state }); return; }',
    '      if (performance.now() - started > ' + String(timeoutMs) + ') {',
    '        done({ ok: false, waitedMs: performance.now() - started, state: state, reason: ' + JSON.stringify(description) + ' }); return;',
    '      }',
    '      window.requestAnimationFrame(check);',
    '    }',
    '    window.requestAnimationFrame(check);',
    '  });',
    '})()',
  ].join('\n')
}

async function evaluateWithTimeout(page, expression, timeoutMs, awaitPromise = false) {
  let timer
  try {
    return await Promise.race([
      page.evaluate(expression, { awaitPromise }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('page-evaluate-timeout:' + String(timeoutMs) + 'ms')), timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function readChromeMetrics(page) {
  const result = await page.send('Performance.getMetrics')
  const map = {}
  for (const item of result.metrics ?? []) map[item.name] = item.value
  return map
}

function deltaChrome(before, after) {
  const diff = (name) => (typeof after[name] === 'number' && typeof before[name] === 'number' ? after[name] - before[name] : 0)
  return {
    taskMs: round(diff('TaskDuration') * 1000, 3),
    scriptMs: round(diff('ScriptDuration') * 1000, 3),
    layoutMs: round(diff('LayoutDuration') * 1000, 3),
    styleMs: round(diff('RecalcStyleDuration') * 1000, 3),
    layoutCount: Math.round(diff('LayoutCount')),
    styleCount: Math.round(diff('RecalcStyleCount')),
    heapUsed: Math.round(after.JSHeapUsedSize ?? 0),
    nodes: Math.round(after.Nodes ?? 0),
  }
}

function aggregateSteps(steps) {
  const sum = (key) => round(steps.reduce((total, step) => total + (Number(step[key]) || 0), 0), 3)
  const times = steps.map((step) => Number(step.wallMs) || 0).sort((a, b) => a - b)
  return {
    steps: steps.length,
    wallMs: round(times.reduce((total, value) => total + value, 0), 2),
    p50WallMs: round(median(times), 2),
    maxWallMs: round(times.length === 0 ? 0 : times[times.length - 1], 2),
    taskMs: sum('taskMs'),
    scriptMs: sum('scriptMs'),
    layoutMs: sum('layoutMs'),
    styleMs: sum('styleMs'),
    layoutCount: Math.round(steps.reduce((total, step) => total + (Number(step.layoutCount) || 0), 0)),
    styleCount: Math.round(steps.reduce((total, step) => total + (Number(step.styleCount) || 0), 0)),
    raf: Math.round(steps.reduce((total, step) => total + (Number(step.raf) || 0), 0)),
    animations: Math.round(steps.reduce((total, step) => total + (Number(step.animations) || 0), 0)),
    mutations: Math.round(steps.reduce((total, step) => total + (Number(step.mutations) || 0), 0)),
    maxNodes: Math.max(0, ...steps.map((step) => Number(step.nodes) || 0)),
    maxEdges: Math.max(0, ...steps.map((step) => Number(step.edges) || 0)),
    maxLabels: Math.max(0, ...steps.map((step) => Number(step.labels) || 0)),
    allSettled: steps.every((step) => step.settled === true),
  }
}

function analysisOf(profile, pluginRoot) {
  const nodes = new Map()
  for (const node of profile.nodes ?? []) nodes.set(node.id, node)
  const self = new Map()
  const samples = profile.samples ?? []
  const deltas = profile.timeDeltas ?? []
  for (let i = 0; i < samples.length; i += 1) {
    const node = nodes.get(samples[i])
    if (node === undefined) continue
    const frame = node.callFrame ?? {}
    let url = String(frame.url ?? '')
    if (url.startsWith('file:///')) {
      const normalized = url.replaceAll('\\', '/')
      const marker = '/plugin/'
      const at = normalized.lastIndexOf(marker)
      if (at >= 0) url = normalized.slice(at + marker.length)
      else url = normalized.slice(normalized.lastIndexOf('/') + 1)
    }
    const name = String(frame.functionName ?? '(anonymous)')
    const key = name + ' @ ' + (url === '' ? '(native)' : url) + ':' + String((frame.lineNumber ?? -1) + 1)
    const us = deltas[i] ?? 0
    self.set(key, (self.get(key) ?? 0) + us)
  }
  const totalUs = [...self.values()].reduce((sum, value) => sum + value, 0)
  const top = [...self.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 30)
    .map(([name, us]) => ({
      name,
      selfMs: round(us / 1000, 2),
      share: totalUs > 0 ? round((us / totalUs) * 100, 2) : 0,
    }))
  return { totalSelfMs: round(totalUs / 1000, 2), top }
}

async function openPage(browser, js, runIndex) {
  const page = await browser.newPage()
  await page.send('Performance.enable', { timeDomain: 'timeTicks' })
  await page.setViewport({ width: 1440, height: 1000, deviceScaleFactor: 1 })
  const html = makePageHtml({
    js,
    freezeAnimations: false,
    lang: 'zh-CN',
    title: 'threadline perf ' + String(runIndex),
  })
  const pagePath = resolve(browser.profileDir, 'perf-run-' + String(runIndex) + '.html')
  writeFileSync(pagePath, html, 'utf8')
  const start = performance.now()
  await page.navigate('file:///' + pagePath.replaceAll('\\', '/'))
  await page.emulateMedia([{ name: 'prefers-reduced-motion', value: 'no-preference' }])
  const ready = await evaluateWithTimeout(
    page,
    waitExpression(
      '!!document.querySelector(\'[data-testid="coverage-pill"]\') && document.querySelector(\'[data-testid="coverage-pill"]\').textContent.indexOf("全部记录") >= 0 && state.graph && state.mode === "folder" && state.motion === "idle" && Number(state.fileNodes) > 0',
      PHASE_WAIT_MS * 2,
      'initial-ready',
    ),
    OUTER_WAIT_MS,
    true,
  )
  return { page, ready, openMs: round(performance.now() - start, 2) }
}

async function measureStep(page, actionFn, predicate, description) {
  const before = await readChromeMetrics(page)
  await page.evaluate('window.__bench.resetCounters()')
  const started = performance.now()
  await actionFn()
  const waited = await evaluateWithTimeout(page, waitExpression(predicate, PHASE_WAIT_MS, description), OUTER_WAIT_MS, true)
  const wallMs = round(performance.now() - started, 2)
  const after = await readChromeMetrics(page)
  const chrome = deltaChrome(before, after)
  const counters = waited.state?.counters ?? {}
  const snapshot = waited.state ?? {}
  return {
    settled: waited.ok === true,
    timingOut: waited.ok !== true,
    waitedMs: round(waited.waitedMs ?? 0, 2),
    wallMs,
    ...chrome,
    raf: Number(counters.raf) || 0,
    animations: Number(counters.animations) || 0,
    mutations: Number(counters.mutations) || 0,
    mode: snapshot.mode ?? null,
    motion: snapshot.motion ?? null,
    nodes: Number(snapshot.nodes) || 0,
    edges: Number(snapshot.edges) || 0,
    labels: Number(snapshot.labels) || 0,
    fileNodes: Number(snapshot.fileNodes) || 0,
    turnNodes: Number(snapshot.turnNodes) || 0,
    turns: Number(snapshot.turns) || 0,
    animationsRunning: Number(snapshot.animationsRunning) || 0,
    reason: waited.reason ?? null,
  }
}

/** 同一条测量管线 + 一次 rAF 等待的固定开销下界（不含任何产品逻辑/UI 更新）。 */
async function measureHarnessFloor(page) {
  const steps = []
  for (let index = 0; index < 12; index += 1) {
    const before = await readChromeMetrics(page)
    await page.evaluate('window.__bench.resetCounters()')
    const started = performance.now()
    await page.evaluate('window.__bench.noop()')
    const waited = await evaluateWithTimeout(
      page,
      waitExpression('true', PHASE_WAIT_MS, 'floor-' + String(index + 1)),
      OUTER_WAIT_MS,
      true,
    )
    steps.push({
      index: index + 1,
      settled: waited.ok === true,
      wallMs: round(performance.now() - started, 2),
      ...deltaChrome(before, await readChromeMetrics(page)),
    })
  }
  return { steps, aggregate: aggregateSteps(steps) }
}

/**
 * 最小 React 提交下界：只更新独立子组件的一个 state（不碰图、详情、时间轴）。
 * 12 次的 TaskDuration 与上面 harnessFloor 走同一条 CDP + snapshot + rAF 管线；
 * 差值就是“做一次最普通 UI 提交”的平台成本，用来判断 100× 目标是否低于它。
 */
async function measureCommitFloor(page) {
  const initial = Number(await page.evaluate('window.__bench.snapshot().commitTick'))
  const steps = []
  for (let index = 0; index < 12; index += 1) {
    const before = await readChromeMetrics(page)
    await page.evaluate('window.__bench.resetCounters()')
    const started = performance.now()
    const clicked = await page.evaluate('window.__bench.commitTick()')
    if (clicked !== 'clicked') throw new Error('commit-tick-missing')
    const waited = await evaluateWithTimeout(
      page,
      waitExpression('state.commitTick === "' + String(initial + index + 1) + '"', PHASE_WAIT_MS, 'commit-floor-' + String(index + 1)),
      OUTER_WAIT_MS,
      true,
    )
    steps.push({
      index: index + 1,
      settled: waited.ok === true,
      wallMs: round(performance.now() - started, 2),
      ...deltaChrome(before, await readChromeMetrics(page)),
    })
  }
  return { steps, aggregate: aggregateSteps(steps) }
}

async function runMetrics(browser, js, runIndex) {
  const opened = await openPage(browser, js, runIndex)
  const page = opened.page
  try {
    const result = {
      run: runIndex,
      initialOpenMs: opened.openMs,
      initialReady: opened.ready.ok === true,
      detailArrival: null,
      turnCycle: null,
      selectionProbe: null,
      harnessFloor: null,
      commitFloor: null,
      pageErrors: [],
    }

    const detailSteps = []
    for (let n = 1; n <= 12; n += 1) {
      const step = await measureStep(
        page,
        async () => {
          await page.evaluate('window.__bench.setRound(' + String(n) + ')')
        },
        'state.round === ' + String(n) + ' && Number(state.turnCount) === ' + String(n) + ' && state.mode === "folder" && state.motion === "idle"',
        'detail-arrival-' + String(n),
      )
      detailSteps.push({ round: n, ...step })
      if (!step.settled) break
    }
    result.detailArrival = { steps: detailSteps, aggregate: aggregateSteps(detailSteps) }
    result.harnessFloor = await measureHarnessFloor(page)
    result.commitFloor = await measureCommitFloor(page)

    if (detailSteps.every((step) => step.settled)) {
      const turnSteps = []
      for (let n = 1; n <= 12; n += 1) {
        const step = await measureStep(
          page,
          async () => {
            const clicked = await page.evaluate('window.__bench.clickTurn(' + String(n) + ')')
            if (clicked !== 'clicked') throw new Error('turn-click-missing:' + String(n))
          },
          'state.mode === "turn" && state.motion === "idle" && !!document.querySelector(\'[data-testid="turn-block"][data-turn="' + String(n) + '"][data-selected="true"]\')',
          'turn-click-' + String(n),
        )
        turnSteps.push({ turn: n, ...step })
        if (!step.settled) break
      }
      result.turnCycle = { steps: turnSteps, aggregate: aggregateSteps(turnSteps) }
    }

    if (!skipSelection && detailSteps.every((step) => step.settled) && result.turnCycle?.aggregate.allSettled) {
      try {
        await page.evaluate('window.__bench.clickTurn(12)')
        await evaluateWithTimeout(
          page,
          waitExpression('state.mode === "folder" && state.motion === "idle"', PHASE_WAIT_MS, 'back-to-folder'),
          OUTER_WAIT_MS,
          true,
        )
        const before = await readChromeMetrics(page)
        await page.evaluate('window.__bench.resetCounters()')
        const clicked = await page.evaluate('window.__bench.clickNode()')
        await evaluateWithTimeout(
          page,
          'new Promise(function(resolve){ setTimeout(resolve, 300) })',
          OUTER_WAIT_MS,
          true,
        )
        const after = await readChromeMetrics(page)
        const state = await page.evaluate('window.__bench.snapshot()')
        result.selectionProbe = {
          clicked,
          chrome: deltaChrome(before, after),
          counters: state.counters,
          evidenceVisible: state.evidenceVisible,
          animationsRunning: state.animationsRunning,
          pageErrors: page.pageErrors.slice(),
        }
      } catch (error) {
        result.selectionProbe = { error: String(error && error.message ? error.message : error), pageErrors: page.pageErrors.slice() }
      }
    }
    result.pageErrors = page.pageErrors.slice()
    return result
  } finally {
    await page.close()
  }
}

async function runProfile(browser, js) {
  const opened = await openPage(browser, js, 900)
  const page = opened.page
  try {
    async function profilePhase(labelText, start, finish) {
      await page.send('Profiler.enable')
      await page.send('Profiler.setSamplingInterval', { interval: 100 })
      await page.send('Profiler.start')
      await start()
      const stopped = await page.send('Profiler.stop')
      const analysis = analysisOf(stopped.profile, PLUGIN_ROOT)
      return { label: labelText, ...analysis, profile: stopped.profile }
    }

    const detail = await profilePhase(
      'detail-arrival',
      async () => {
        for (let n = 1; n <= 12; n += 1) {
          await page.evaluate('window.__bench.setRound(' + String(n) + ')')
          const waited = await evaluateWithTimeout(
            page,
            waitExpression(
              'state.round === ' + String(n) + ' && Number(state.turnCount) === ' + String(n) + ' && state.mode === "folder" && state.motion === "idle"',
              PHASE_WAIT_MS,
              'profile-detail-' + String(n),
            ),
            OUTER_WAIT_MS,
            true,
          )
          if (!waited.ok) throw new Error('profile-detail-timeout:' + String(n))
        }
      },
      null,
    )
    const turns = await profilePhase(
      'turn-cycle',
      async () => {
        for (let n = 1; n <= 12; n += 1) {
          const clicked = await page.evaluate('window.__bench.clickTurn(' + String(n) + ')')
          if (clicked !== 'clicked') throw new Error('profile-turn-click-missing:' + String(n))
          const waited = await evaluateWithTimeout(
            page,
            waitExpression(
              'state.mode === "turn" && state.motion === "idle" && !!document.querySelector(\'[data-testid="turn-block"][data-turn="' + String(n) + '"][data-selected="true"]\')',
              PHASE_WAIT_MS,
              'profile-turn-' + String(n),
            ),
            OUTER_WAIT_MS,
            true,
          )
          if (!waited.ok) throw new Error('profile-turn-timeout:' + String(n))
        }
      },
      null,
    )
    return {
      phases: [detail, turns].map(({ profile, ...rest }) => rest),
      raw: Object.fromEntries([detail, turns].map(({ label: key, profile }) => [key, profile])),
      pageErrors: page.pageErrors.slice(),
    }
  } finally {
    await page.close()
  }
}

async function main() {
  const js = await bundleEntry(entryPath)
  const browser = await launchBrowser({ width: 1440, height: 1000 })
  try {
    mkdirSync(dirname(outPath), { recursive: true })
    const output = {
      schema: 1,
      label,
      entry: entryPath,
      generatedAt: new Date().toISOString(),
      methodology: {
        primary: 'Chrome Performance.getMetrics TaskDuration delta (main-thread CPU ms)',
        workload: '12 sequential detail arrivals; 12 sequential real turn-block clicks; optional file selection probe',
        viewport: '1440x1000 @1x, prefers-reduced-motion:no-preference, headless Edge/Chrome',
        runs,
      },
      runs: [],
      profile: null,
    }
    if (!profileOnly) {
      for (let index = 0; index < runs; index += 1) {
        process.stderr.write('run ' + String(index + 1) + '/' + String(runs) + ' ... ')
        try {
          const run = await runMetrics(browser, js, index + 1)
          output.runs.push(run)
          process.stderr.write('detail task=' + String(run.detailArrival?.aggregate.taskMs ?? 'n/a') + 'ms turns task=' + String(run.turnCycle?.aggregate.taskMs ?? 'n/a') + 'ms\n')
        } catch (error) {
          output.runs.push({ run: index + 1, error: String(error && error.stack ? error.stack : error) })
          process.stderr.write('failed: ' + String(error && error.message ? error.message : error) + '\n')
        }
      }
    }
    try {
      const profile = await runProfile(browser, js)
      if (arg('save-profile', false) === true) output.profile = profile
      else output.profile = { phases: profile.phases, pageErrors: profile.pageErrors }
      writeFileSync(outPath.replace(/\.json$/, '') + '.cpuprofile.json', JSON.stringify(profile.raw, null, 2), 'utf8')
    } catch (error) {
      output.profile = { error: String(error && error.stack ? error.stack : error) }
    }
    writeFileSync(outPath, JSON.stringify(output, null, 2), 'utf8')

    const summary = {
      label,
      out: outPath,
      runs: output.runs.map((run) => {
        if (run.error) return { run: run.run, error: run.error }
        return {
          run: run.run,
          initialOpenMs: run.initialOpenMs,
          detailArrival: run.detailArrival?.aggregate,
          harnessFloor: run.harnessFloor?.aggregate,
          turnCycle: run.turnCycle?.aggregate,
          selectionProbe: run.selectionProbe,
          pageErrors: run.pageErrors,
        }
      }),
      profile: output.profile?.phases ?? null,
    }
    process.stdout.write(JSON.stringify(summary, null, 2) + '\n')
  } finally {
    await browser.close()
  }
}

main().catch((error) => {
  process.stderr.write(String(error && error.stack ? error.stack : error) + '\n')
  process.exitCode = 1
})
