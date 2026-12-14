/*
 * tests/ui-map/scene-reveal.test.ts —— 6.0 场景动效与稳定几何的新契约。
 *
 * 旧 rAF 几何时钟（sceneClock / useSceneClock）已整条路径删除；现在的契约是：
 * - 位置在 layout memo 里一次结算，节点/边/标签/拖动偏移共用；
 * - 切换查看对象（目录 / 轮次）只做一次 WAAPI 整层过渡，不逐帧改 React state；
 * - 同一视图（例如详情到达）不重播；
 * - 轮次图的默认边数按 1.6×节点数封顶（14 节点 → 23 条，而不是旧上限 160）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PLUGIN_ROOT } from '../harness/styles-codegen.ts'
import { edgeCapFor } from '../../src/client/ui/map/edgeLayers.ts'

const read = (...parts: string[]): string => readFileSync(join(PLUGIN_ROOT, ...parts), 'utf8')
const FOLDER = read('src', 'client', 'ui', 'map', 'FolderMap.ts')
const TURN = read('src', 'client', 'ui', 'map', 'FileGraph.ts')
const REVEAL = read('src', 'client', 'ui', 'map', 'useSceneReveal.ts')
const TAB = read('src', 'client', 'entries', 'tab.ts')

test('场景过渡是 WAAPI 一次过渡：不在 React 里逐帧 setState', () => {
  const body = REVEAL.replace(/\/\*[\s\S]*?\*\//g, '')
  assert.match(body, /animate\.call\(element,/, '必须调用 Element.animate')
  assert.match(body, /duration: optionsRef\.current\.durationMs \?\? 220/, '过渡时长 220ms')
  assert.match(body, /translateY\(4px\) scale\(0\.992\)/, '只做整层轻量位移/缩放')
  assert.doesNotMatch(body, /set[A-Z][A-Za-z]*\(|useState|requestAnimationFrame/, '不得逐帧写 React 状态或申请 rAF')
  assert.match(body, /previous\.current === viewKey/, '同一 viewKey 必须直接返回（不因详情到达重播）')
})

test('reduced-motion 跳过 WAAPI；首帧/暂停时内容仍可见', () => {
  const body = REVEAL.replace(/\/\*[\s\S]*?\*\//g, '')
  assert.match(body, /optionsRef\.current\.reducedMotion === true/, 'reduced-motion 必须是显式跳过条件')
  assert.doesNotMatch(body, /opacity:\s*0[,}]/, '关键帧不得从 opacity:0 开始（冻结/节流会永久空白）')
  assert.match(body, /opacity: 0\.78/, '起始不透明度 0.78，暂停也可见')
  assert.match(body, /previous\.current !== viewKey|previous\.current === viewKey/, '首次挂载不自动播放')
})

test('两张图各自以稳定身份驱动一次入场，且 render 路径没有旧 rAF 时钟', () => {
  assert.match(FOLDER, /useSceneReveal\(sceneRef, 'folder:' \+ props\.currentPath/, 'folder key = currentPath')
  assert.match(TURN, /useSceneReveal\(sceneRef, 'turn:' \+ String\(props\.turn\?\.turn\.n \?\? ''\)/, 'turn key = turn number')
  for (const source of [FOLDER, TURN]) {
    assert.doesNotMatch(source, /requestAnimationFrame\(/, 'render 路径不得 rAF 推进状态')
    assert.doesNotMatch(source, /sceneClock|useSceneClock/, '旧时钟不得再被引用')
    assert.match(source, /ref:\s*sceneRef,[\s\S]{0,80}?className:\s*'tl-scene-frame'/, '动效目标必须是整层 scene-frame')
  }
  assert.match(REVEAL, /if \(previous\.current === viewKey\) return undefined/, 'viewKey 未变时不重播')
})

test('轮次图边端点、节点、标签来自同一份当前布局', () => {
  assert.match(TURN, /const renderedLayout: GraphLayout = layout/, '不再投影中间帧')
  assert.match(TURN, /const nodeByKey = React\.useMemo\(/, 'nodeByKey 必须 memo')
  assert.match(TURN, /for \(const node of renderedLayout\.nodes\) map\.set\(caseKey\(node\.path\), node\)/, 'nodeByKey 来自 renderedLayout')
  assert.match(TURN, /const from = nodeByKey\.get\(caseKey\(fromPath\)\)/, '边端点现取当前 nodeByKey')
  assert.match(TURN, /const to = nodeByKey\.get\(caseKey\(toPath\)\)/, '边端点现取当前 nodeByKey')
  assert.match(TURN, /for \(const node of renderedLayout\.nodes\) \{\s*\n\s*const key = caseKey\(node\.path\)\s*\n\s*if \(!labelEligible\.has\(key\)\) continue/, '标签布局输入也来自 renderedLayout')
})

test('轮次图默认边数按 1.6×节点数封顶（14 节点 → 23），不再按 160 画满', () => {
  assert.equal(edgeCapFor(14), 23)
  assert.match(TURN, /const cap = Math\.min\(GRAPH_EDGE_LIMITS\.turn, edgeCapFor\(layout\.nodes\.length\)\)/, 'turn 边 cap 取上限与节点数预算的较小值')
  assert.match(TURN, /pairs\.slice\(0, cap\)/, '可见边按 cap 截断')
})

test('folder 图不再因详情/关系重算几何，只附加关系层', () => {
  assert.match(FOLDER, /layoutFolderGeometry\([\s\S]*?edges: NO_EDGES,/, '基础几何不读取 props.edges')
  assert.match(FOLDER, /attachFolderRelations\(baseGeometry,/, '关系只做后处理（节点坐标不变）')
  assert.match(FOLDER, /applyDragOffsets\(linkedGeometry, dragOffsets\)/, '拖动偏移叠在附加关系之后')
  assert.match(FOLDER, /const linkedGeometry(?:: FolderGeometry)? = React\.useMemo\(/, '附加关系必须 memo')
})

test('tab 的 base 边来自扫描快照，详情变化不重建文件夹图边', () => {
  assert.match(TAB, /const snapshotCoTurnEdges = React\.useMemo<GraphEdge\[\]>\(/, '快照共现边必须 memo')
  assert.match(TAB, /\[data\.graph\.edges\]/, '快照共现边只依赖 data.graph.edges')
  const from = TAB.indexOf('const baseEdges: GraphEdge[] = InputMemos.edges(')
  const to = TAB.indexOf('const focusEdges: GraphEdge[] = React.useMemo(', from)
  assert.ok(from > 0 && to > from, 'base/focus 边分区必须存在')
  const baseBlock = TAB.slice(from, to)
  assert.doesNotMatch(baseBlock, /details\.(get|values|forEach)|details\b/, 'base 边不得从 details 构造')
  assert.match(baseBlock, /snapshotCoTurnEdges/, 'base 边必须使用快照共现边')
})

test('两张图导出 React.memo，详情到达时未改 props 的图跳过 reconciliation', () => {
  assert.match(FOLDER, /export const FolderMap = React\.memo\(FolderMapImpl\)/)
  assert.match(TURN, /export const FileGraph = React\.memo\(FileGraphImpl\)/)
})
