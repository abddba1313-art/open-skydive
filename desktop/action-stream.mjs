import { axTarget, delay, fixDragEndKey, isMetadataAction, modelAction, visibleOnly } from '../src/actions.mjs'

export class StreamError extends Error {
  constructor(message = '模型流式响应无效', options = {}) {
    super(message)
    this.name = 'StreamError'
    if (options.truncated) this.truncated = true
  }
}

function invalid(options) {
  throw new StreamError('模型流式响应无效', options)
}

// patched (5.2.7z32 envelope tolerant): local models sometimes prefix prose / <tool_call> before the JSON envelope
const openPlain = /^[^`]*?\{\s*"actions"\s*:\s*\[\s*$/
const openFenced = /^[\s\S]*?```(?:json(?=\s))?\s*\{\s*"actions"\s*:\s*\[\s*$/i
// Models may append scalar top-level fields after the actions array ({"actions":[...],"note":"..."}) — valid JSON.
const closePlain = new RegExp(String.raw`^\s*\]\s*(?:,\s*"(?:[^"\\]|\\.)*"\s*:\s*(?:"(?:[^"\\]|\\.)*"|true|false|null|-?\d+(?:\.\d+)?))*\s*\}\s*(?:<\/tool_call>)?\s*$`)
const closeFenced = new RegExp(String.raw`^\s*\]\s*(?:,\s*"(?:[^"\\]|\\.)*"\s*:\s*(?:"(?:[^"\\]|\\.)*"|true|false|null|-?\d+(?:\.\d+)?))*\s*\}\s*\x60\x60\x60\s*(?:<\/tool_call>)?\s*$`)

// Scan the canonical {"actions":[...]} envelope once, allowing an optional
// matching markdown JSON fence. Only a closed object is a preview candidate.
// parseResult still validates the entire final plan.
function candidates(signal, notify, controls, ax) {
  let text = '',
    start = 0,
    end = 0,
    depth = 0,
    count = 0
  let quoted = false,
    escaped = false,
    finished = false,
    fenced = false
  const inputs = new Set()
  return {
    append(delta) {
      const previous = text.length
      if (previous + delta.length > 65536) invalid()
      text += delta
      for (let i = previous; i < text.length; i++) {
        const c = text[i]
        if (quoted) {
          if (escaped) escaped = false
          else if (c === '\\') escaped = true
          else if (c === '"') quoted = false
          continue
        }
        if (c === '"') quoted = true
        if (c === '{') {
          depth++
          if (depth !== 2) continue
          const prefix = text.slice(end, i)
          if (finished || count >= 8) invalid()
          if (count) {
            if (!/^\s*,\s*$/.test(prefix)) invalid()
          } else if (openPlain.test(prefix)) {
            fenced = false
          } else if (openFenced.test(prefix)) {
            fenced = true
          } else {
            invalid()
          }
          start = i
        }
        if (c !== '}') continue
        depth--
        if (depth !== 1) continue
        end = i + 1
        let raw
        try {
          // patched (5.2.7z3 drag y2): tolerate a duplicated "y" end key (see fixDragEndKey).
          raw = JSON.parse(fixDragEndKey(text.slice(start, end)))
        } catch {
          invalid()
        }
        // Commentary objects such as {"name":"note","text":"..."} are not gestures; skip them.
        if (isMetadataAction(raw)) {
          end = i + 1
          continue
        }
        let candidate
        try {
          candidate = modelAction(raw, controls, ax)
        } catch (e) {
          throw new StreamError(e?.message || '模型流式响应无效')
        }
        // patched (5.2.7z31 repeat key ok): key presses (undo primary+z, arrows, redo) are meant to repeat;
        // only click/type/drag stay guarded against ambiguous re-emission. Session still guards dangerous/repeated keys.
        if (!visibleOnly.has(candidate.name) && candidate.name !== 'key') {
          // Without transport sequence numbers a repeated input is ambiguous.
          // Never merge arbitrary equal text deltas (e.g. digits in a label).
          const { review, expectedEffect, messageReview, note, ...input } = candidate
          const axRef = candidate[axTarget]
          const key = JSON.stringify(axRef ? { ...input, axId: axRef.id } : input)
          if (inputs.has(key)) invalid()
          inputs.add(key)
        }
        finished = candidate.name === 'done'
        signal.throwIfAborted()
        notify(candidate, count++)
        signal.throwIfAborted()
      }
    },
    complete() {
      if (!count || !(fenced ? closeFenced : closePlain).test(text.slice(end))) invalid()
      return text
    },
  }
}

// A numbered control is a single flat object, never free-form coordinates.
// Let the owning adapter decode the closed object and check the final text
// again before the actuator can run. Extra objects or trailing data fail.
function singleTag(signal, notify, resolveTag) {
  let text = '',
    emitted = false
  return {
    append(delta) {
      text += delta
      if (text.length > 128) invalid()
      if (!emitted && text.includes('}')) {
        const candidate = resolveTag(text)
        signal.throwIfAborted()
        notify(candidate, 0)
        emitted = true
      } else if (emitted && delta.trim()) invalid()
    },
    complete() {
      if (!emitted) invalid()
      return text
    },
  }
}

// The first closed action starts read-only review. Only a valid provider
// terminator can resolve the plan, including a single click with no suffix.
function responses(plan) {
  let sequence,
    responseId,
    itemId,
    textDone = false
  return (event) => {
    const { type, response, sequence_number: n, item_id: item } = event
    if (
      typeof type !== 'string' ||
      event.error ||
      response?.error ||
      type === 'error' ||
      /refusal|failed|incomplete|function_call/.test(type)
    )
      invalid()
    if (n != null) {
      if (!Number.isSafeInteger(n) || (sequence != null && n !== sequence + 1)) invalid()
      sequence = n
    }
    if (response?.id != null) {
      responseId ??= response.id
      if (response.id !== responseId) invalid()
    }
    if (type === 'response.output_text.delta' || type === 'response.output_text.done') {
      if (textDone) invalid()
      if (item != null) {
        itemId ??= item
        if (itemId !== item) invalid()
      }
      if (type === 'response.output_text.done') {
        if (event.text !== plan.complete()) invalid()
        textDone = true
      } else {
        if (typeof event.delta !== 'string') invalid()
        plan.append(event.delta)
      }
    }
    if (type !== 'response.completed') return
    const text = plan.complete()
    if (response?.status != null && response.status !== 'completed') invalid()
    const output = response?.output ?? [{ type: 'message', content: [{ type: 'output_text', text }] }]
    const messages = output.filter((o) => o.type !== 'reasoning')
    if (
      messages.length !== 1 ||
      messages[0].type !== 'message' ||
      messages[0].content?.length !== 1 ||
      messages[0].content[0].type !== 'output_text' ||
      messages[0].content[0].text !== text
    )
      invalid()
    return { status: 'completed', output, usage: response?.usage }
  }
}

function anthropic(plan) {
  let usage,
    stop,
    started = false
  return (event) => {
    const { type, delta } = event
    if (event.error || type === 'error' || typeof type !== 'string') invalid()
    if (type === 'ping') return
    if (type === 'message_stop') {
      if (!stop) invalid()
      return { content: [{ type: 'text', text: plan.complete() }], stop_reason: stop, usage }
    }
    if (stop) invalid()
    if (type === 'message_start') {
      if (started) invalid()
      started = true
      usage = event.message?.usage
    } else if (type === 'content_block_start') {
      const block = event.content_block
      if (!['thinking', 'redacted_thinking', 'text'].includes(block?.type)) invalid()
      if (block.type === 'text' && block.text) {
        if (typeof block.text !== 'string') invalid()
        plan.append(block.text)
      }
    } else if (type === 'content_block_delta') {
      if (['thinking_delta', 'signature_delta'].includes(delta?.type)) return
      if (delta?.type !== 'text_delta' || typeof delta.text !== 'string') invalid()
      plan.append(delta.text)
    } else if (type === 'message_delta') {
      stop = delta?.stop_reason
      if (stop != null && !['end_turn', 'stop_sequence'].includes(stop)) invalid()
      usage = { ...usage, ...event.usage }
    } else if (type !== 'content_block_stop') invalid()
  }
}

const GEMINI_SAFETY_REASONS = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
])

function geminiUsage(meta) {
  if (!meta || typeof meta !== 'object') return undefined
  const input = meta.promptTokenCount
  if (!Number.isSafeInteger(input) || input < 0) return undefined
  const hasCandidates = meta.candidatesTokenCount != null
  const hasThoughts = meta.thoughtsTokenCount != null
  if (!hasCandidates && !hasThoughts) return undefined
  const candidates = hasCandidates ? meta.candidatesTokenCount : 0
  const thoughts = hasThoughts ? meta.thoughtsTokenCount : 0
  if (
    !Number.isSafeInteger(candidates) ||
    candidates < 0 ||
    !Number.isSafeInteger(thoughts) ||
    thoughts < 0
  ) {
    return undefined
  }
  const output = candidates + thoughts
  if (!Number.isSafeInteger(output) || !Number.isSafeInteger(input + output)) return undefined
  return { input_tokens: input, output_tokens: output }
}

function gemini(plan) {
  let responseId,
    usage,
    finished = false
  return (event) => {
    if (!event || typeof event !== 'object' || event.error) invalid()
    if (event.promptFeedback?.blockReason) {
      throw new StreamError('Gemini 响应被安全策略拦截，已停止')
    }
    if (event.responseId != null) {
      responseId ??= event.responseId
      if (event.responseId !== responseId) invalid()
    }
    const nextUsage = geminiUsage(event.usageMetadata)
    if (nextUsage) usage = nextUsage
    if (finished) invalid()
    if (!Array.isArray(event.candidates) || event.candidates.length !== 1) invalid()
    const candidate = event.candidates[0]
    if (!candidate || typeof candidate !== 'object') invalid()
    if (candidate.index != null && candidate.index !== 0) invalid()
    // A rejected event may still contain a complete action. Never preview it.
    const reason = candidate.finishReason
    const pending = !reason || reason === 'FINISH_REASON_UNSPECIFIED'
    if (GEMINI_SAFETY_REASONS.has(reason)) {
      throw new StreamError('Gemini 响应被安全策略拦截，已停止')
    }
    if (!pending && reason !== 'STOP') invalid({ truncated: reason === 'MAX_TOKENS' })
    const parts = candidate.content?.parts
    if (parts != null) {
      if (!Array.isArray(parts)) invalid()
      for (const part of parts) {
        if (!part || typeof part !== 'object') invalid()
        if (part.functionCall || part.executableCode || part.codeExecutionResult) invalid()
        if (part.thought === true) continue
        if (part.text != null) {
          if (typeof part.text !== 'string') invalid()
          if (part.text) plan.append(part.text)
        }
      }
    }
    if (pending) return
    finished = true
    const text = plan.complete()
    return {
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text }] } }],
      usage,
    }
  }
}

function completion(signal, notify, { protocol, resolveTag, controls, ax }) {
  const plan = resolveTag ? singleTag(signal, notify, resolveTag) : candidates(signal, notify, controls, ax)
  const handle =
    protocol === 'responses'
      ? responses(plan)
      : protocol === 'anthropic'
        ? anthropic(plan)
        : protocol === 'gemini'
          ? gemini(plan)
          : null
  const delivered = new Map()
  let previous, streamId, finish, usage
  const consume = (payload, id) => {
    signal.throwIfAborted()
    if (id) {
      // SSE event IDs, when supplied, identify chunks. The completion ID in
      // the JSON body identifies the whole request and normally repeats.
      if (delivered.has(id)) {
        if (delivered.get(id) !== payload) invalid()
        return
      }
      if (/^\d+$/.test(id)) {
        const n = Number(id)
        if (!Number.isSafeInteger(n) || (previous != null && n !== previous + 1)) invalid()
        previous = n
      }
      delivered.set(id, payload)
    }
    if (handle) return handle(JSON.parse(payload))
    if (payload === '[DONE]') {
      if (finish !== 'stop') invalid()
      return { choices: [{ finish_reason: finish, message: { content: plan.complete() } }], usage }
    }
    const event = JSON.parse(payload)
    if (event.error || !Array.isArray(event.choices)) invalid()
    if (event.id != null && (protocol !== 'chat' || event.id !== '')) {
      streamId ??= event.id
      if (event.id !== streamId) invalid()
    }
    if (event.usage) usage = event.usage
    if (!event.choices.length && (protocol === 'chat' || (finish && event.usage))) return
    if (finish || event.choices.length !== 1) invalid()
    const { delta, finish_reason, index = 0 } = event.choices[0]
    if (index !== 0 || delta?.tool_calls || delta?.function_call || delta?.refusal) invalid()
    const rawFinish =
      protocol === 'chat' && typeof finish_reason === 'string'
        ? finish_reason.trim().toLowerCase() || null
        : finish_reason
    finish = protocol === 'chat' && rawFinish === 'end_turn' ? 'stop' : rawFinish
    if (finish != null && finish !== 'stop') invalid({ truncated: finish === 'length' })
    if (delta?.content != null) {
      if (typeof delta.content === 'string') {
        plan.append(delta.content)
      } else if (protocol === 'chat' && Array.isArray(delta.content)) {
        if (delta.content.some((part) => part?.type !== 'text' || typeof part.text !== 'string')) invalid()
        for (const part of delta.content) plan.append(part.text)
      } else {
        invalid()
      }
    }
  }
  consume.finish = () =>
    protocol === 'chat' && finish === 'stop'
      ? { choices: [{ finish_reason: finish, message: { content: plan.complete() } }], usage }
      : null
  return consume
}

// Each protocol has its own terminal event. A provider can also ignore
// stream:true and return ordinary JSON. Bound both response formats.
export async function readCompletion(response, signal, notify, options = {}) {
  const sse = /^text\/event-stream\b/i.test(response?.headers?.get?.('content-type') ?? '')
  const consume = sse && notify && completion(signal, notify, options)
  if (!response?.body) invalid()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const reader = response.body.getReader()
  const cancel = () => reader.cancel().catch(() => {})
  signal.addEventListener('abort', cancel, { once: true })
  try {
    if (sse && !consume) invalid()
    let bytes = 0,
      pending = '',
      id,
      data = [],
      trailingCR = false
    const feedLine = (line) => {
      if (!line) {
        const result = data.length && consume(data.join('\n'), id)
        if (result) return result
        data = []
        id = undefined
      } else if (line.startsWith('data:')) data.push(line.slice(5).trimStart())
      else if (line.startsWith('id:')) id = line.slice(3).trim()
      else if (line.startsWith('event:') && line.slice(6).trim() === 'error') invalid()
    }
    for (;;) {
      signal.throwIfAborted()
      const { value, done } = await reader.read()
      signal.throwIfAborted()
      if (done) {
        const tail = pending + decoder.decode()
        if (!consume) return JSON.parse(tail)
        if (tail) feedLine(tail)
        if (data.length) {
          const result = consume(data.join('\n'), id)
          if (result) return result
        }
        const final = consume.finish?.()
        if (final) return final
        invalid()
      }
      bytes += value.byteLength
      if (bytes > (sse ? 2 * 1024 * 1024 : 256 * 1024)) invalid()
      let chunk = decoder.decode(value, { stream: true })
      if (!consume || !chunk) {
        pending += chunk
        continue
      }
      // CR, LF and CRLF are all SSE line endings, even across chunks.
      if (trailingCR && chunk.startsWith('\n')) chunk = chunk.slice(1)
      trailingCR = chunk.endsWith('\r')
      if (!/[\r\n]/.test(chunk)) {
        pending += chunk
        continue
      }
      const lines = (pending + chunk).split(/\r\n|\r|\n/)
      pending = lines.pop()
      for (const line of lines) {
        const result = feedLine(line)
        if (result) return result
      }
    }
  } finally {
    signal.removeEventListener('abort', cancel)
    cancel()
    reader.releaseLock()
  }
}

// A rejected request has no generated plan. Never retry a partial response,
// a generic provider failure or a network error (the outcome is unknown).
async function rejectedParams(response, signal, checkStream, optional = []) {
  if (![400, 422].includes(response.status)) return null
  try {
    const { error } = await readCompletion(response, signal)
    const param = typeof error?.param === 'string' ? error.param : ''
    const code = String(error?.code ?? '')
    const reason = String(error?.message ?? '')
    const unsupported =
      code === 'unsupported_parameter' ||
      /unsupported|not supported|does not support|unknown|unrecognized|extra inputs are not permitted|unexpected/i.test(
        reason,
      )
    if (!unsupported) return null
    const rejected = []
    if (
      checkStream &&
      ((param === 'stream' && code === 'unsupported_parameter') ||
        (/\bstream(?:ing)?\b/i.test(reason) && /unsupported|not supported|does not support/i.test(reason)))
    ) {
      rejected.push('stream')
    }
    for (const name of optional) {
      if (param === name || new RegExp(`\\b${name}\\b`, 'i').test(reason)) rejected.push(name)
    }
    return rejected.length ? rejected : null
  } catch {
    signal.throwIfAborted()
    return null
  }
}

export async function rejectsStream(response, signal) {
  return Boolean((await rejectedParams(response, signal, true))?.includes('stream'))
}

// A rejected stream may already have been consumed to decide whether to retry.
// Cleanup must not delay or replace the original provider error.
export async function discardErrorBody(response) {
  if (response.bodyUsed) return
  try {
    await response.body?.cancel?.()
  } catch {
    // An abort or a closed connection may already have released the stream.
  }
}

// All native vision providers share one opt-in, cancellation and retry policy.
// A speculative lookup or independent reviewer never owns a session channel.
export async function requestPlan(
  task,
  signal,
  send,
  { protocol, resolveTag, prepare, buffered, optionalParams } = {},
) {
  // A short ID is meaningful only in the observation that started this request.
  // Keep it across streaming, transport fallback and final JSON parsing.
  const { axContext } = task
  const streaming =
    task.config.speed === 'fast' &&
    typeof task.onStreamAction === 'function' &&
    !task.reviewing &&
    !buffered &&
    (!!resolveTag || (!task.unit && !task.landmarks))
  let emitted = 0
  let optionalRetries = 0
  let retriedTransient = false
  let quotaRetries = 0
  const omitted = new Set()
  const notify = (candidate, index) => {
    if (task.config.guide && !visibleOnly.has(candidate.name)) invalid()
    prepare?.(candidate)
    emitted++
    task.onStreamAction(candidate, index)
  }
  const request = async (stream) => {
    signal.throwIfAborted()
    if (axContext && (!axContext.active || axContext.consumed)) throw Error('无障碍观测已失效')
    let record = task.activity?.request?.()
    const finish = (usage) => {
      record?.(usage)
      record = null
    }
    try {
      const options = {
        ...(stream ? { stream: true } : {}),
        ...(omitted.size ? { omit: [...omitted] } : {}),
      }
      const res = await send(options)
      const remaining = (optionalParams ?? []).filter((p) => !omitted.has(p))
      if (!emitted && !res.ok && (stream || (remaining.length && optionalRetries < 2))) {
        const rejected = await rejectedParams(res, signal, stream, optionalRetries < 2 ? remaining : [])
        if (rejected?.length) {
          finish()
          let nextStream = stream
          let omittedOptional = false
          for (const param of rejected) {
            if (param === 'stream') nextStream = false
            else {
              omitted.add(param)
              omittedOptional = true
            }
          }
          if (omittedOptional) {
            optionalRetries++
            // If a second distinct optional param is rejected, drop all remaining
            // optional params together so retries stay bounded at 2.
            if (optionalRetries >= 2) for (const name of remaining) omitted.add(name)
          }
          return await request(nextStream)
        }
      }
      // patched (5.2.7z5 quota retry): Bailian token-plan answers 429 when the
      // allocated quota is momentarily exhausted and self-recovers in ~1-2 min.
      // Retry the same request twice with backoff instead of failing the task.
      if (!emitted && res.status === 429 && quotaRetries < 2) {
        quotaRetries++
        void discardErrorBody(res)
        finish()
        const backoff = Number(process.env.SKYDIVE_QUOTA_RETRY_MS || 20000) * quotaRetries
        await delay(backoff, signal)
        return await request(stream)
      }
      if (
        task.reviewing &&
        !stream &&
        !emitted &&
        !retriedTransient &&
        [502, 503, 504].includes(res.status)
      ) {
        retriedTransient = true
        void discardErrorBody(res)
        finish()
        await delay(300, signal)
        return await request(false)
      }
      if (!res.ok) {
        void discardErrorBody(res)
        finish()
        return { res }
      }
      const data = stream
        ? await readCompletion(res, signal, notify, { protocol, resolveTag, controls: task.controls, ax: axContext })
        : await res.json()
      signal.throwIfAborted()
      finish(data?.usage ?? geminiUsage(data?.usageMetadata))
      return { res, data, axContext }
    } catch (error) {
      finish()
      if (error instanceof StreamError) error.emitted = emitted
      throw error
    }
  }
  return request(streaming)
}
