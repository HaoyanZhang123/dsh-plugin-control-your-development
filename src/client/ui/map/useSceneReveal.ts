/*
 * map/useSceneReveal.ts —— 换图时的**一次性**整层入场（不经过 React 逐帧渲染）。
 *
 * 基线实测：旧几何时钟每推进一帧就 bump 一次 React，整张 SVG 重渲染 17 帧；
 * 详情到达也会重启整图形变。新契约：
 * - 位置结算一次（布局稳定），**不逐帧**修改任意几何基准；
 * - 仅在“查看对象”改变时，用 Web Animations API 对整个场景 `<g>` 做 220ms 的
 *   轻量淡入 + 极小缩放（只动 opacity/transform，一笔合成操作）；
 * - 首次挂载不播（首屏直接出内容；缩放/测试的静帧稳定）；reduced-motion 不播。
 *
 * 不使用 WAAPI 的关键帧 from opacity:0 —— 起始 opacity 0.78，即使动画被暂停/不推进，
 * 内容依然可见（1.5.5 的教训：可见性优先于装饰动效）。
 */
import * as React from 'react'

export interface SceneRevealOptions {
  reducedMotion?: boolean
  durationMs?: number
}

export function useSceneReveal(
  targetRef: React.RefObject<Element | null>,
  viewKey: string,
  options: SceneRevealOptions = {},
): void {
  const previous = React.useRef(viewKey)
  const optionsRef = React.useRef(options)
  optionsRef.current = options

  React.useEffect(() => {
    if (previous.current === viewKey) return undefined
    previous.current = viewKey
    const element = targetRef.current
    if (element === null || optionsRef.current.reducedMotion === true) return undefined
    const animate = (element as Element & { animate?: Element['animate'] }).animate
    if (typeof animate !== 'function') return undefined
    const animation = animate.call(element, [
      { opacity: 0.78, transform: 'translateY(4px) scale(0.992)' },
      { opacity: 1, transform: 'translateY(0) scale(1)' },
    ], {
      duration: optionsRef.current.durationMs ?? 220,
      easing: 'cubic-bezier(0.2, 0.7, 0.2, 1)',
    })
    return () => {
      animation.cancel()
    }
  }, [targetRef, viewKey])
}
