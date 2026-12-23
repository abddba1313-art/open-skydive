import { assessSafetyFloor, hasMultilineText, isDangerousKey } from './safety-floor.mjs'

// The planner speaks in thousandths of the visible viewport, including both edges.
export const keys = new Set([
  'enter',
  'tab',
  'space',
  'escape',
  'backspace',
  'delete',
  'left',
  'right',
  'up',
  'down',
  'home',
  'end',
  'pageup',
  'pagedown',
  'shift+enter',
  'shift+tab',
  'primary+a',
  'primary+c',
  'primary+x',
  'primary+z',
  'primary+shift+z',
  'primary+f',
  'primary+b',
  'primary+i',
  'primary+u',
  'primary+s',
  'primary+k',
  'primary+l',
  'primary+t',
  'primary+shift+t',
  'primary+n',
  'primary+tab',
  'primary+shift+tab',
])

// Only local code can bind an OCR, advisory observed label, or AX observation to an action.
export const ocrTarget = Symbol('OCR target')
export const observedLabel = Symbol('observed label')
export const axTarget = Symbol('AX target')
// Only the local decision provider binding can grant these to a proposal.
export const lowRiskClick = Symbol('Low-risk click')
export const actionRisk = Symbol('Action risk')

// Opaque AX references live in a module-private WeakMap so external JSON or
// forged objects can never claim a trusted local binding, and non-enumerable
// attachment keeps object spread / IPC / logs free of AX metadata.
const axRefs = new WeakMap()
const axContexts = new WeakSet()

export const visibleOnly = new Set(['mark', 'arrow', 'draw', 'clear', 'wait', 'movePanel', 'done'])
const modelOutputErrors = new Set([
  '模型没有返回有效的 JSON 动作，已停止',
  '每次必须返回 1 到 8 个动作',
  '结束动作必须排在最后',
  '动作格式无效',
  '动作坐标或数值超出范围',
  '文字为空、过长或含有控制字符',
  '不支持这个按键组合',
  '未知的动作类型',
  '滚动距离不能为零',
  '线条需要 2 到 100 个点',
  '无效的消息发送动作',
  '模型流式响应无效',
])

export function isModelOutputError(error) {
  return Boolean(error && modelOutputErrors.has(error.message))
}
const pointerActions = new Set(['move', 'click', 'doubleClick', 'rightClick', 'drag', 'mark', 'arrow'])
const axSupportedGestures = new Set(['click', 'mark'])
const colors = new Set(['blue', 'red', 'green', 'amber', 'white', 'black'])
const panelCorners = new Set(['top-left', 'top-right', 'bottom-left', 'bottom-right'])

function number(n, min = 0, max = 1000) {
  if (!Number.isFinite(n) || n < min || n > max) throw Error('动作坐标或数值超出范围')
  return Math.round(n)
}
// patched (5.2.7z3 drag y2): some models (qwen4-max non-thinking) write the drag
// end as a second "y" key instead of "y2"; JSON.parse then drops y2 and action()
// throws out-of-range on number(undefined). Rename a "y" key directly after
// "x2":<number> back to "y2" before parsing. Well-formed x2/y2 pairs never match.
export function fixDragEndKey(s) {
  return s.replace(/("x2"\s*:\s*-?\d+(?:\.\d+)?\s*,\s*)"y"(\s*:)/g, '$1"y2"$2')
}
function string(s, max, { multiline = false, nonblank = false } = {}) {
  if (multiline && typeof s === 'string') s = s.replace(/\r\n?/g, '\n')
  if (
    typeof s !== 'string' || !s.length || s.length > max ||
    (nonblank && !s.trim()) || (!multiline && s.includes('\n')) ||
    /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/.test(s)
  ) {
    throw Error('文字为空、过长或含有控制字符')
  }
  return s
}

function validRawRect(r) {
  return (
    !!r &&
    Number.isFinite(r.x) &&
    Number.isFinite(r.y) &&
    Number.isFinite(r.width) &&
    Number.isFinite(r.height) &&
    r.width > 0 &&
    r.height > 0
  )
}

export function pointInRawRect(pt, rect) {
  return (
    validRawRect(rect) &&
    pt.x >= rect.x &&
    pt.x <= rect.x + rect.width &&
    pt.y >= rect.y &&
    pt.y <= rect.y + rect.height
  )
}

export function rectIntersectsRawRect(a, b) {
  return (
    validRawRect(a) &&
    validRawRect(b) &&
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  )
}

function attachAxRef(targetAction, ref) {
  if (!ref || !axRefs.has(ref)) throw Error('动作目标绑定无效')
  Object.defineProperty(targetAction, axTarget, { value: ref, enumerable: false })
  return targetAction
}

export function isAxContext(value) {
  return Boolean(value && axContexts.has(value))
}

const AX_MAX_NODES = 120
const AX_MAX_PROMPT_CHARS = 4000
const AX_MAX_NAME_CHARS = 80

function cleanAxLabel(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, AX_MAX_NAME_CHARS)
}

function projectAxCandidate(c) {
  const name = cleanAxLabel(c.name)
  const context = cleanAxLabel(c.context)
  const projected = {
    id: c.id,
    role: typeof c.role === 'string' && c.role ? c.role : 'control',
    ...(name ? { name } : {}),
    ...(context && context !== name ? { context } : {}),
    x: Math.round(c.x),
    y: Math.round(c.y),
    width: Number.isFinite(c.width) ? Math.max(0, Math.round(c.width)) : 0,
    height: Number.isFinite(c.height) ? Math.max(0, Math.round(c.height)) : 0,
    disabled: false,
    ...(typeof c.focused === 'boolean' ? { focused: c.focused } : {}),
    ...(typeof c.selected === 'boolean' ? { selected: c.selected } : {}),
    ...(typeof c.checked === 'boolean' || c.checked === 'mixed' ? { checked: c.checked } : {}),
    ...(typeof c.expanded === 'boolean' ? { expanded: c.expanded } : {}),
  }
  return Object.freeze(projected)
}

export function createAxContext(observation, { maxPromptChars = AX_MAX_PROMPT_CHARS } = {}) {
  if (
    !observation ||
    typeof observation !== 'object' ||
    typeof observation.observationId !== 'string' ||
    !observation.observationId.trim() ||
    typeof observation.windowId !== 'string' ||
    !observation.windowId.trim() ||
    !Array.isArray(observation.candidates) ||
    !observation.bindings ||
    typeof observation.bindings !== 'object'
  ) {
    throw Error('无效的无障碍观测数据')
  }

  const observationId = observation.observationId
  const scope = structuredClone(observation.scope ?? {})
  const readOnly = observation.readOnly === true
  const occlusionVerified = observation.occlusionVerified !== false
  const sensitiveBoundaryUnknown = observation.sensitiveBoundaryUnknown === true
  const protectedRects = Array.isArray(observation.protectedRects)
    ? observation.protectedRects
        .filter((p) => validRawRect(p?.rawRect))
        .map((p) => ({
          rawRect: { ...p.rawRect },
          ...(p.focused === true ? { focused: true } : {}),
          ...(p.boundaryUnknown === true ? { boundaryUnknown: true } : {}),
        }))
    : []
  const sensitiveFocused =
    observation.sensitiveFocused === true ||
    sensitiveBoundaryUnknown ||
    protectedRects.some((p) => p.focused === true)

  const counts = new Map()
  for (const c of observation.candidates) {
    if (typeof c?.id === 'string' && c.id) counts.set(c.id, (counts.get(c.id) ?? 0) + 1)
  }
  const displayed = new Map()
  const tokens = new Map()
  const promptList = []
  const labels = new Set()
  let promptChars = 2
  for (const c of observation.candidates) {
    if (promptList.length >= AX_MAX_NODES) break
    if (typeof c?.id !== 'string' || !c.id || counts.get(c.id) !== 1) continue
    if (c.disabled === true) continue
    if (!Number.isFinite(c.x) || !Number.isFinite(c.y)) continue
    if (!Object.hasOwn(observation.bindings, c.id)) continue
    const binding = observation.bindings[c.id]
    if (
      !binding ||
      typeof binding !== 'object' ||
      binding.id !== c.id ||
      binding.windowId !== observation.windowId ||
      !validRawRect(binding.rawRect)
    ) {
      continue
    }
    const projected = projectAxCandidate(c)
    const itemLen = JSON.stringify(projected).length + (promptList.length ? 1 : 0)
    if (promptChars + itemLen > maxPromptChars) break
    promptChars += itemLen
    promptList.push(projected)
    if (projected.name) labels.add(projected.name)
    if (projected.context) labels.add(projected.context)
    displayed.set(c.id, { candidate: projected, binding })
  }

  let active = true
  let lockedId = null
  let consumed = false

  const ctx = {
    observationId,
    windowId: observation.windowId,
    scope,
    readOnly,
    occlusionVerified,
    sensitiveBoundaryUnknown,
    protectedRects,
    sensitiveFocused,
    get active() {
      return active
    },
    get lockedId() {
      return lockedId
    },
    get consumed() {
      return consumed
    },
    lookup(id) {
      if (!active || consumed) return null
      if (typeof id !== 'string' || !displayed.has(id)) return null
      const entry = displayed.get(id)
      let token = tokens.get(id)
      if (!token) {
        token = Object.freeze({ observationId, id })
        axRefs.set(token, { ctx, id })
        tokens.set(id, token)
      }
      return { ...entry, token }
    },
    lock(id) {
      if (!active || consumed || readOnly || sensitiveBoundaryUnknown || !displayed.has(id)) return false
      if (lockedId != null && lockedId !== id) return false
      lockedId = id
      return true
    },
    consume(id) {
      if (!active || consumed) return false
      if (lockedId != null && lockedId !== id) return false
      consumed = true
      active = false
      displayed.clear()
      tokens.clear()
      return true
    },
    invalidate() {
      active = false
      consumed = true
      lockedId = null
      displayed.clear()
      tokens.clear()
    },
    bindingFor(id) {
      if (!active || consumed) return null
      if (lockedId != null && lockedId !== id) return null
      return displayed.get(id)?.binding ?? null
    },
    hitsProtected(point) {
      return Boolean(point && protectedRects.some((p) => pointInRawRect(point, p.rawRect)))
    },
    hitsProtectedDrag(start, end) {
      if (!start || !end) return false
      if (protectedRects.some((p) => pointInRawRect(start, p.rawRect) || pointInRawRect(end, p.rawRect))) return true
      const box = {
        x: Math.min(start.x, end.x),
        y: Math.min(start.y, end.y),
        width: Math.max(1, Math.abs(end.x - start.x)),
        height: Math.max(1, Math.abs(end.y - start.y)),
      }
      return protectedRects.some((p) => rectIntersectsRawRect(box, p.rawRect))
    },
    promptControls({ allowReadOnly = false } = {}) {
      if (!active || consumed || !promptList.length) return null
      if (sensitiveBoundaryUnknown) return null
      if (readOnly && !allowReadOnly) return null
      return promptList.slice()
    },
    exposedLabels() {
      return new Set(labels)
    },
  }
  axContexts.add(ctx)
  return ctx
}

export function resolveAxBinding(a, expectedCtx) {
  const ref = a?.[axTarget]
  if (!ref) return null
  const meta = axRefs.get(ref)
  if (!meta) return null
  if (expectedCtx && meta.ctx !== expectedCtx) return null
  if (!meta.ctx.active || meta.ctx.consumed) return null
  const binding = meta.ctx.bindingFor(meta.id)
  if (!binding) return null
  return { ctx: meta.ctx, id: meta.id, observationId: meta.ctx.observationId, binding }
}

export function isAxClick(a) {
  return Boolean(
    (a?.name === 'click' || a?.name === 'doubleClick' || a?.name === 'rightClick') &&
      a[axTarget] &&
      axRefs.has(a[axTarget]),
  )
}

export function sameAction(a, b) {
  if (JSON.stringify(a) !== JSON.stringify(b)) return false
  if (a?.[ocrTarget] !== b?.[ocrTarget]) return false
  if (a?.[observedLabel] !== b?.[observedLabel]) return false
  const refA = a?.[axTarget]
  const refB = b?.[axTarget]
  if (!refA && !refB) return true
  if (!refA || !refB) return false
  const metaA = axRefs.get(refA)
  const metaB = axRefs.get(refB)
  return Boolean(
    metaA &&
      metaB &&
      metaA.ctx === metaB.ctx &&
      metaA.id === metaB.id &&
      refA.observationId === refB.observationId &&
      refA.id === refB.id,
  )
}

const metadataActionNames = new Set(['note', 'reason', 'commentary', 'thought'])
const metadataPayloadKeys = [
  'x', 'y', 'x2', 'y2', 'points', 'key', 'ms', 'dx', 'dy', 'corner',
  'width', 'height', 'target', 'ocrTarget', 'axTarget', 'label',
]
// Commentary objects a model may put inside the actions array (e.g. {"name":"note","text":"..."}).
// `text` is commentary, not a gesture, so it is ignored when checking for action payload keys.
export function isMetadataAction(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false
  if (!metadataActionNames.has(input.name)) return false
  return metadataPayloadKeys.every((key) => input[key] == null)
}
const knownActionNames = new Set(['move', 'click', 'doubleClick', 'rightClick', 'drag', 'mark', 'arrow', 'draw', 'clear', 'scroll', 'type', 'key', 'wait', 'movePanel', 'done'])
function aliasNum(...vals) {
  for (const v of vals) if (Number.isFinite(v)) return v
  return null
}
// Normalize invented drawing verbs (ellipse/circle/rectangle/line/curve/dot/undo...) to supported actions.
export function actionAlias(raw) {
  const name = String(raw.name || '').trim().toLowerCase()
  const pts = Array.isArray(raw.points) ? raw.points : null
  const hasPts = Boolean(pts && pts.length >= 2)
  const x = aliasNum(raw.x, raw.cx), y = aliasNum(raw.y, raw.cy)
  const x2 = aliasNum(raw.x2), y2 = aliasNum(raw.y2)
  if (name === 'undo' || name === 'redo') return { ...raw, name: 'key', key: name === 'undo' ? 'primary+z' : 'primary+shift+z' }
  if (['line', 'polyline', 'curve', 'path', 'stroke', 'freehand', 'pencil', 'pen', 'brush', 'arc', 'scribble', 'segment', 'polygon', 'drawline'].includes(name)) {
    if (hasPts) return { ...raw, name: 'draw' }
    if (x != null && y != null && x2 != null && y2 != null) return { ...raw, name: 'draw', points: [[x, y], [x2, y2]] }
    return raw
  }
  if (['ellipse', 'circle', 'oval', 'drawcircle', 'drawellipse'].includes(name)) {
    if (hasPts) return { ...raw, name: 'draw' }
    let cx = x, cy = y, rx = aliasNum(raw.rx), ry = aliasNum(raw.ry)
    const r = aliasNum(raw.r, raw.radius)
    if (cx != null && cy != null && r != null && rx == null && ry == null) { rx = r; ry = r }
    if (rx == null) { const w = aliasNum(raw.w, raw.width); if (w != null) rx = w / 2 }
    if (ry == null) { const h = aliasNum(raw.h, raw.height); if (h != null) ry = h / 2 }
    if (rx != null && ry == null) ry = rx
    if (ry != null && rx == null) rx = ry
    if (x != null && y != null && x2 != null && y2 != null) { cx = (x + x2) / 2; cy = (y + y2) / 2; rx = Math.abs(x2 - x) / 2; ry = Math.abs(y2 - y) / 2 }
    if (cx != null && cy != null && rx != null && ry != null && rx > 0 && ry > 0) {
      const out = []
      for (let i = 0; i <= 24; i++) { const t = (i / 24) * Math.PI * 2; out.push([Math.round(cx + rx * Math.cos(t)), Math.round(cy + ry * Math.sin(t))]) }
      return { ...raw, name: 'draw', points: out }
    }
    return raw
  }
  if (['rectangle', 'rect', 'box', 'square', 'drawrect', 'drawrectangle'].includes(name)) {
    if (hasPts) return { ...raw, name: 'draw' }
    let l = aliasNum(raw.x1, raw.left), t = aliasNum(raw.y1, raw.top), rr = aliasNum(raw.x2, raw.right), bb = aliasNum(raw.y2, raw.bottom)
    if (l == null) l = x
    if (t == null) t = y
    const w = aliasNum(raw.w, raw.width), h = aliasNum(raw.h, raw.height)
    if (l != null && t != null && rr == null && w != null) rr = l + w
    if (l != null && t != null && bb == null && h != null) bb = t + h
    if (l != null && t != null && rr != null && bb != null) return { ...raw, name: 'draw', points: [[l, t], [rr, t], [rr, bb], [l, bb], [l, t]] }
    return raw
  }
  if (['dot', 'point'].includes(name) && x != null && y != null) return { ...raw, name: 'draw', points: [[x, y], [Math.min(1000, x + 2), y]] }
  return raw
}

export function action(input) {
  if (!input || typeof input !== 'object' || typeof input.name !== 'string') throw Error('动作格式无效')
  if (!knownActionNames.has(input.name)) input = actionAlias(input)
  if (input.target !== undefined || input.observationId !== undefined) throw Error('动作包含未解析的目标标识')
  if (input[axTarget] !== undefined && !axRefs.has(input[axTarget])) throw Error('动作目标绑定无效')
  const a = { name: input.name }
  if (pointerActions.has(a.name)) {
    a.x = number(input.x)
    a.y = number(input.y)
  }
  switch (a.name) {
    case 'move':
    case 'click':
    case 'doubleClick':
    case 'rightClick':
    case 'clear':
      break
    case 'drag':
    case 'arrow':
      a.x2 = number(input.x2)
      a.y2 = number(input.y2)
      break
    case 'draw':
      if (!Array.isArray(input.points) || input.points.length < 2 || input.points.length > 100) {
        throw Error('线条需要 2 到 100 个点')
      }
      a.points = input.points.map((p) => {
        if (!Array.isArray(p) || p.length !== 2) throw Error('动作格式无效')
        return [number(p[0]), number(p[1])]
      })
      break
    case 'mark':
      a.width = number(input.width ?? 110, 4)
      a.height = number(input.height ?? 100, 4)
      a.shape = ['box', 'label'].includes(input.shape) ? input.shape : 'circle'
      break
    case 'scroll': {
      const dy = input.dy == null ? 0 : number(input.dy, -1200, 1200)
      const dx = input.dx == null ? 0 : number(input.dx, -1200, 1200)
      if (!dy && !dx) throw Error('滚动距离不能为零')
      if (dy || input.dy != null) a.dy = dy
      if (dx) a.dx = dx
      if (input.x != null || input.y != null) {
        a.x = number(input.x)
        a.y = number(input.y)
      }
      break
    }
    case 'type':
      a.text = string(input.text, 500)
      break
    case 'key':
      if (!keys.has(input.key)) throw Error('不支持这个按键组合')
      a.key = input.key
      break
    case 'wait':
      a.ms = number(input.ms ?? 450, 50, 3000)
      break
    case 'movePanel':
      if (input.corner != null) {
        if (typeof input.corner !== 'string' || !panelCorners.has(input.corner)) throw Error('动作格式无效')
        a.corner = input.corner
      }
      break
    case 'done':
      a.text = string(input.text || '已完成', 600)
      break
    default:
      throw Error('未知的动作类型')
  }
  if (input.space === 'canvas' && (a.name === 'draw' || a.name === 'drag' || a.name === 'arrow')) a.space = 'canvas'
  if (['mark', 'arrow', 'draw'].includes(a.name)) {
    a.color = colors.has(input.color) ? input.color : 'blue'
    if (input.label) a.label = string(input.label, 100)
    if (input.verifiedStep) a.verifiedStep = string(input.verifiedStep, 120, { nonblank: true })
    if (input.stepEvidence) a.stepEvidence = string(input.stepEvidence, 200, { nonblank: true })
  }
  if (input.expectedEffect && !visibleOnly.has(a.name)) a.expectedEffect = string(input.expectedEffect, 240)
  if (input.note && a.name !== 'done') a.note = string(input.note, 200)
  if (input.review) a.review = string(input.review, 160)
  if (input.messageReview !== undefined) {
    if (a.name !== 'click' && !(a.name === 'key' && a.key === 'enter')) throw Error('无效的消息发送动作')
    const { recipient, text } = input.messageReview ?? {}
    a.messageReview = {
      recipient: string(recipient, 160, { nonblank: true }),
      text: string(text, 2500, { multiline: true, nonblank: true }),
    }
  }
  if (input[ocrTarget]) a[ocrTarget] = input[ocrTarget]
  if (input[observedLabel]) a[observedLabel] = input[observedLabel]
  if (input[axTarget]) attachAxRef(a, input[axTarget])
  return a
}

// Resolve both the streamed proposal and the final plan against the same
// local observation. Canvas `controls` and desktop `axContext` stay isolated.
export function modelAction(input, controls, axContext) {
  if (!input || typeof input !== 'object' || typeof input.name !== 'string') throw Error('动作格式无效')
  if (axContext != null && !isAxContext(axContext)) throw Error('无效的无障碍观测上下文')
  const ax = axContext ?? (isAxContext(controls) ? controls : null)
  const canvasControls = ax === controls ? null : controls

  if (input.target != null) {
    if (ax) {
      if (!axSupportedGestures.has(input.name)) throw Error('当前动作不支持无障碍目标标识')
      if (ax.readOnly && input.name !== 'mark') {
        throw Error('当前会话无法核验顶层窗口遮挡，无障碍控件仅作只读观察')
      }
      if (ax.sensitiveBoundaryUnknown && input.name !== 'mark') {
        throw Error('敏感控件边界未确认，已阻止无障碍定位操作')
      }
      if (input.observationId != null && input.observationId !== ax.observationId) {
        throw Error('无障碍观测标识不匹配')
      }
      const resolved = ax.lookup(input.target)
      if (!resolved) throw Error('模型返回了未知或已失效的无障碍控件')
      const { candidate, token } = resolved
      if (input.x != null && (!Number.isFinite(input.x) || Math.round(input.x) !== Math.round(candidate.x))) {
        throw Error('动作目标与坐标冲突')
      }
      if (input.y != null && (!Number.isFinite(input.y) || Math.round(input.y) !== Math.round(candidate.y))) {
        throw Error('动作目标与坐标冲突')
      }
      const { target: _t, observationId: _o, ...rest } = input
      const built = action({
        ...rest,
        x: candidate.x,
        y: candidate.y,
        ...(input.name === 'mark'
          ? {
              width: Number.isFinite(candidate.width) ? Math.max(4, Math.min(1000, candidate.width)) : undefined,
              height: Number.isFinite(candidate.height) ? Math.max(4, Math.min(1000, candidate.height)) : undefined,
            }
          : {}),
      })
      return attachAxRef(built, token)
    }
    if (canvasControls && ['click', 'doubleClick', 'rightClick', 'mark'].includes(input.name)) {
      const control =
        typeof input.target === 'string' && Object.hasOwn(canvasControls, input.target) && canvasControls[input.target]
      if (!control || !Number.isFinite(control.x) || !Number.isFinite(control.y)) {
        throw Error('模型返回了未知的画布控件')
      }
      const { target: _t, ...rest } = input
      return action({ ...rest, x: control.x, y: control.y })
    }
    throw Error('动作包含不支持或未解析的目标标识')
  }
  return action(input)
}

export function parseResult(response, controls, axContext) {
  const raw = String(response)
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
  let data
  try {
    data = JSON.parse(fixDragEndKey(raw))
  } catch {
    throw Error('模型没有返回有效的 JSON 动作，已停止')
  }
  if (Array.isArray(data?.actions)) data.actions = data.actions.filter((input) => !isMetadataAction(input))
  if (!Array.isArray(data?.actions) || !data.actions.length || data.actions.length > 8) {
    throw Error('每次必须返回 1 到 8 个动作')
  }
  const list = data.actions.map((input) => modelAction(input, controls, axContext))
  if (list.slice(0, -1).some((a) => a.name === 'done')) throw Error('结束动作必须排在最后')
  return list
}

export function toPoint({ x, y }, rect) {
  return {
    x: Math.round(rect.x + (x / 1000) * (rect.width - 1)),
    y: Math.round(rect.y + (y / 1000) * (rect.height - 1)),
  }
}

export function describe(a) {
  const names = {
    click: '点击',
    doubleClick: '双击',
    rightClick: '右击',
    move: '移动',
    drag: '拖动',
    mark: '标注',
    arrow: '画箭头',
    draw: '绘制',
    clear: '清除标注',
    wait: '等待',
  }
  if (a.name === 'type') return '输入 “' + a.text + '”'
  if (a.name === 'key') return '按下 ' + a.key
  if (a.name === 'scroll') {
    if (a.dx && !a.dy) return a.dx > 0 ? '向右滚动' : '向左滚动'
    if (a.dx && a.dy) return (a.dy > 0 ? '向下' : '向上') + (a.dx > 0 ? '向右' : '向左') + '滚动'
    return a.dy > 0 ? '向下滚动' : '向上滚动'
  }
  if (a.name === 'movePanel') {
    const corners = { 'top-left': '左上角', 'top-right': '右上角', 'bottom-left': '左下角', 'bottom-right': '右下角' }
    return a.corner ? '移动控制条到' + corners[a.corner] : '移动控制条'
  }
  if (a.name === 'done') return a.text
  // patched (5.2.7z34 draw signature): a multi-stroke drawing is legitimately
  // several draws with different points. describe() is what the repeat guard
  // compares — without the point signature every stroke looked identical and
  // the second stroke tripped "检测到重复动作".
  if (a.name === 'draw' && Array.isArray(a.points) && a.points.length) {
    const first = a.points[0]
    const last = a.points[a.points.length - 1]
    return names.draw + ' ' + a.points.length + '点 (' + first[0] + ',' + first[1] + ')→(' + last[0] + ',' + last[1] + ')'
  }
  return (
    names[a.name] +
    (a.x == null ? '' : ' (' + a.x + ', ' + a.y + ')') +
    (a.x2 == null ? '' : ' → (' + a.x2 + ', ' + a.y2 + ')') +
    (a.label ? ' · ' + a.label : '')
  )
}

export function needsReview(a, config) {
  if (!config.desktop || visibleOnly.has(a.name)) return false
  if (a.review || a.messageReview || isAxClick(a)) return true
  if (assessSafetyFloor(a, { observedLabel: a[observedLabel], ocrTarget: a[ocrTarget] }).blocked) return true
  if (config.askPolicy === 'always') {
    return ['click', 'doubleClick', 'rightClick', 'drag', 'type', 'key'].includes(a.name)
  }
  // The fast-click setting never authorizes keyboard input, message sends, or AX clicks.
  return (
    ['key', 'type', 'drag', 'rightClick', 'doubleClick'].includes(a.name) ||
    (a.name === 'click' && !config.fastClicks)
  )
}

const navigationKeys = new Set([
  'tab', 'shift+tab', 'left', 'right', 'up', 'down', 'home', 'end', 'pageup', 'pagedown',
  'backspace', 'primary+a', 'primary+f', 'primary+k',
])
const ordinaryActions = new Set(['click', 'doubleClick', 'rightClick', 'move', 'scroll'])
const safeAutoKeys = new Set([...navigationKeys, 'escape', 'primary+c', 'primary+z', 'primary+shift+z'])

export function canShareTaskApproval(a) {
  // A foreground token cannot prove which window or button is under a click.
  if (a.review || a.messageReview || a[ocrTarget] || isAxClick(a)) return false
  if (a.name === 'type' && hasMultilineText(a.text)) return false
  return a.name === 'type' || (a.name === 'key' && navigationKeys.has(a.key))
}

export function canAutoRunOrdinary(a) {
  if (!a || a.review || a.messageReview || a[ocrTarget] || isAxClick(a)) return false
  if (a.name === 'type' && hasMultilineText(a.text)) return false
  if (a.name === 'key' && isDangerousKey(a.key)) return false
  if (assessSafetyFloor(a, { observedLabel: a[observedLabel], ocrTarget: a[ocrTarget] }).blocked) return false
  if (ordinaryActions.has(a.name) || a.name === 'type') return true
  return a.name === 'key' && safeAutoKeys.has(a.key)
}

export function canAutoRunTurbo(a) {
  // Action eligibility only. evaluateApproval also checks the session and focus.
  if (!a || a[ocrTarget] || isAxClick(a) || a[actionRisk] === 'unknown') return false
  if (assessSafetyFloor(a, { observedLabel: a[observedLabel], risk: a[actionRisk], allowTurboSend: true }).blocked) return false
  return ordinaryActions.has(a.name) || a.name === 'type' || a.name === 'drag' || a.name === 'key'
}

export function delay(ms, signal) {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel)
      resolve()
    }, ms)
    function cancel() {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal.addEventListener('abort', cancel, { once: true })
  })
}

export async function tween(from, to, speed, signal, move) {
  const distance = Math.hypot(to.x - from.x, to.y - from.y)
  const duration = Math.min(
    1400,
    Math.max(90, distance * ({ slow: 1.8, normal: 0.7, fast: 0.25 }[speed] ?? 0.7)),
  )
  const start = performance.now()
  for (;;) {
    signal.throwIfAborted()
    const u = Math.min(1, (performance.now() - start) / duration)
    const f = u * u * (3 - 2 * u)
    move({ x: Math.round(from.x + f * (to.x - from.x)), y: Math.round(from.y + f * (to.y - from.y)) })
    if (u === 1) return
    await delay(14, signal)
  }
}
