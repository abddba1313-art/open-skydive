import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { loadConfig, modelMenu, selectModel } from '../desktop/config.mjs'
import { draftConfig } from '../desktop/setup.mjs'
import { probeConnection } from '../desktop/probe.mjs'
import { isDeepSeekVisionModel, isLoopbackUrl, planChatVision } from '../desktop/chat-vision.mjs'
import { ANTHROPIC_URL, planAnthropic } from '../desktop/anthropic.mjs'
import { planGemini } from '../desktop/gemini-vision.mjs'
import { planDeepSeek } from '../desktop/deepseek-vision.mjs'
import { createAxContext, isAxClick, isModelOutputError, resolveAxBinding } from '../src/actions.mjs'

const IMAGE = 'data:image/jpeg;base64,AAAA'

test('Chat rejects a missing model before sending a screenshot', async () => {
  let sent = false
  for (const model of [undefined, '  ', 123]) {
    await assert.rejects(
      planChatVision({ chatUrl: 'http://localhost/v1/chat/completions', model },
        { config: {} }, IMAGE, new AbortController().signal, async () => { sent = true }),
      /模型名称/,
    )
  }
  assert.equal(sent, false)
})

test('Chat visual fallback only requests one independent target and can resolve its canvas ID', async () => {
  const actions = await planChatVision(
    { chatUrl: 'http://localhost/v1/chat/completions', model: ' deepseek-v4.1-flash-1017 ' },
    {
      goal: 'Mark the title field', reviewing: true,
      controls: { title: { x: 300, y: 400 } },
      config: { guide: true, instructions: 'Unrelated preferences' }, history: [], rounds: 1,
    },
    IMAGE,
    new AbortController().signal,
    async (_url, init) => {
      const { model, max_tokens, messages, stream, thinking } = JSON.parse(init.body)
      assert.equal(model, 'deepseek-v4.1-flash-1017')
      assert.ok(max_tokens < 256)
      assert.deepEqual(thinking, { type: 'disabled' })
      assert.equal(stream, undefined)
      assert.match(messages[0].content, /single requested UI element/)
      assert.deepEqual(JSON.parse(messages[1].content[0].text), {
        mode: 'Guide only. Locate one target.',
        currentRequest: 'Mark the title field',
        practiceCanvasControls: { title: { x: 300, y: 400 } },
        completedActions: [],
        step: 1,
      })
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: '{"actions":[{"name":"mark","target":"title"}]}' } }],
      })
    },
  )
  assert.deepEqual(actions.map(({ name, x, y }) => [name, x, y]), [['mark', 300, 400]])
})

test('hostnames cannot enable keyless chat or receive screenshots based on their spelling', async () => {
  let sent = false
  for (const baseUrl of ['http://ai', 'http://vllm:8000', 'http://model.lan', 'https://model.internal']) {
    const config = loadConfig('/missing', { CHAT_BASE_URL: baseUrl })
    assert.equal(modelMenu(config).chat, undefined)
    assert.throws(() => selectModel(config, 'chat'), /未配置/)
    await assert.rejects(
      planChatVision({ chatUrl: config.chatUrl, model: 'test' }, { config: {} }, IMAGE, undefined, () => {
        sent = true
      }),
      /API 密钥/,
    )
  }
  assert.equal(sent, false)
})

test('Ollama and LM Studio allow keyless loopback and private IP connections', async () => {
  assert.equal(isLoopbackUrl('http://127.0.0.1:11434/v1'), true)
  assert.equal(isLoopbackUrl('http://localhost:1234/v1'), true)
  assert.equal(isLoopbackUrl('http://[::1]:11434/v1'), true)
  assert.equal(isLoopbackUrl('https://openrouter.ai/api/v1'), false)

  const ollama = draftConfig({ provider: 'ollama', model: 'qwen2.5vl', token: '' })
  assert.equal(selectModel(ollama, 'chat').model, 'qwen2.5vl')
  assert.equal(selectModel(ollama, 'chat').chatKey, '')
  assert.equal(modelMenu(ollama).chat.local, true)

  assert.throws(() =>
    draftConfig({ provider: 'ollama', baseUrl: 'https://remote.example/v1', model: 'qwen2.5vl', token: '' }),
  )
  assert.throws(() => draftConfig({ provider: 'openrouter', model: 'anthropic/claude-sonnet-4.5', token: '' }))

  let seen
  const actions = await planChatVision(
    selectModel(ollama, 'chat'),
    { goal: 'Click Save', config: { desktop: true }, history: [], memory: [], rounds: 1 },
    IMAGE,
    new AbortController().signal,
    async (url, init) => {
      seen = { url, headers: init.headers, body: JSON.parse(init.body) }
      return {
        ok: true,
        json: async () => ({
          choices: [{ finish_reason: 'stop', message: { content: '{"actions":[{"name":"click","x":300,"y":400}]}' } }],
        }),
      }
    },
  )
  assert.equal(seen.url, 'http://127.0.0.1:11434/v1/chat/completions')
  assert.equal(seen.headers.Authorization, undefined)
  assert.equal(actions[0].name, 'click')
  assert.equal(actions[0].x, 300)

  const probed = await probeConnection(
    { provider: 'lmstudio', model: 'qwen2.5-vl-7b', token: '' },
    {
      send: async (url, init) => {
        assert.equal(String(url), 'http://127.0.0.1:1234/v1/chat/completions')
        assert.equal(init.headers.Authorization, undefined)
        const body = JSON.parse(init.body)
        assert.match(body.messages[0].content[1].image_url.url, /^data:image\/png;base64,iVBOR/)
        return {
          ok: true,
          body: Readable.from([
            Buffer.from(
              JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '{"color":"blue"}' } }] }),
            ),
          ]),
        }
      },
    },
  )
  assert.equal(probed, 'vision')

  const intranet = draftConfig({
    provider: 'ollama',
    baseUrl: 'http://192.168.1.20:11434/v1',
    model: 'qwen2.5vl',
    token: '',
  })
  assert.equal(selectModel(intranet, 'chat').chatUrl.href, 'http://192.168.1.20:11434/v1/chat/completions')
  assert.equal(modelMenu(intranet).chat.local, false)

  let intranetSeen
  const intranetActions = await planChatVision(
    selectModel(intranet, 'chat'),
    { goal: 'Click Save', config: { desktop: true }, history: [], memory: [], rounds: 1 },
    IMAGE,
    new AbortController().signal,
    async (url, init) => {
      intranetSeen = { url, headers: init.headers }
      return {
        ok: true,
        json: async () => ({
          choices: [{ finish_reason: 'stop', message: { content: '{"actions":[{"name":"click","x":120,"y":240}]}' } }],
        }),
      }
    },
  )
  assert.equal(intranetSeen.url, 'http://192.168.1.20:11434/v1/chat/completions')
  assert.equal(intranetSeen.headers.Authorization, undefined)
  assert.equal(intranetActions[0].name, 'click')

  const intranetProbed = await probeConnection(
    { provider: 'lmstudio', baseUrl: 'http://10.0.0.8:1234/v1', model: 'qwen2.5-vl-7b', token: '' },
    {
      send: async (url, init) => {
        assert.equal(String(url), 'http://10.0.0.8:1234/v1/chat/completions')
        assert.equal(init.headers.Authorization, undefined)
        return {
          ok: true,
          body: Readable.from([
            Buffer.from(
              JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '{"color":"blue"}' } }] }),
            ),
          ]),
        }
      },
    },
  )
  assert.equal(intranetProbed, 'vision')

  await assert.rejects(
    planChatVision(
      { chatUrl: 'https://remote.example/v1/chat/completions', model: 'qwen2.5vl', chatKey: '' },
      { config: {} },
      IMAGE,
      new AbortController().signal,
    ),
    /API 密钥/,
  )
})

test('OpenRouter and native Anthropic Claude send isolated credentials and parse actions', async () => {
  const or = draftConfig({ provider: 'openrouter', model: 'anthropic/claude-sonnet-4.5', token: 'or-secret' })
  assert.equal(modelMenu(or).chat.endpoint, 'https://openrouter.ai')
  assert.equal(modelMenu(or).chat.local, false)
  assert.doesNotMatch(JSON.stringify(modelMenu(or)), /or-secret/)

  const claude = draftConfig({ provider: 'anthropic', model: 'claude-sonnet-4-5', token: 'sk-ant-secret' })
  assert.equal(modelMenu(claude).anthropic.endpoint, 'https://api.anthropic.com')
  assert.doesNotMatch(JSON.stringify(modelMenu(claude)), /sk-ant-secret/)

  let seen
  const actions = await planAnthropic(
    selectModel(claude, 'anthropic'),
    { goal: 'Circle Play', config: { desktop: true, guide: true }, history: [], memory: [], rounds: 1 },
    IMAGE,
    new AbortController().signal,
    async (url, init) => {
      seen = { url, headers: init.headers, body: JSON.parse(init.body) }
      return {
        ok: true,
        json: async () => ({
          content: [{ type: 'text', text: '{"actions":[{"name":"mark","x":500,"y":500,"width":80,"height":80}]}' }],
          usage: { input_tokens: 120, output_tokens: 24 },
        }),
      }
    },
  )
  assert.equal(seen.url, ANTHROPIC_URL)
  assert.equal(seen.headers['x-api-key'], 'sk-ant-secret')
  assert.equal(seen.headers['anthropic-version'], '2023-06-01')
  assert.equal(seen.body.messages[0].content[1].source.media_type, 'image/jpeg')
  assert.equal(actions[0].name, 'mark')

  const probed = await probeConnection(
    { provider: 'anthropic', model: 'claude-sonnet-4-5', token: 'sk-ant-secret' },
    {
      send: async (url, init) => {
        assert.equal(String(url), ANTHROPIC_URL)
        assert.equal(init.headers['x-api-key'], 'sk-ant-secret')
        return {
          ok: true,
          body: Readable.from([Buffer.from(JSON.stringify({ content: [{ type: 'text', text: 'OK' }] }))]),
        }
      },
    },
  )
  assert.equal(probed, 'text')

  const envCfg = loadConfig('/missing', { OPENROUTER_API_KEY: 'or-env-key' })
  assert.equal(selectModel(envCfg, 'chat').chatUrl.href, 'https://openrouter.ai/api/v1/chat/completions')
  assert.equal(selectModel(envCfg, 'chat').model, 'anthropic/claude-sonnet-4.5')

  // CHAT_BASE_URL must never inherit OPENROUTER_API_KEY, and file://localhost is not loopback.
  assert.equal(isLoopbackUrl('file://localhost/etc/passwd'), false)
  const isolated = loadConfig('/missing', {
    CHAT_BASE_URL: 'http://127.0.0.1:11434/v1',
    OPENROUTER_API_KEY: 'or-should-not-leak',
  })
  assert.equal(selectModel(isolated, 'chat').chatKey, '')
  const remoteUnkeyed = loadConfig('/missing', {
    CHAT_BASE_URL: 'https://remote.invalid/v1',
    OPENROUTER_API_KEY: 'or-should-not-leak',
  })
  assert.throws(() => selectModel(remoteUnkeyed, 'chat'), /未配置/)

  // Probe accepts array message.content from OpenAI-compatible gateways.
  const arrayProbe = await probeConnection(
    { provider: 'openrouter', model: 'anthropic/claude-sonnet-4.5', token: 'or-secret' },
    {
      send: async () => ({
        ok: true,
        body: Readable.from([
          Buffer.from(
            JSON.stringify({
              choices: [{ finish_reason: 'stop', message: { content: [{ type: 'text', text: 'OK' }] } }],
            }),
          ),
        ]),
      }),
    },
  )
  assert.equal(arrayProbe, 'text')
})

test('Chat and Anthropic vision paths forward uiControls and AX instructions in both JSON and SSE streaming', async () => {
  const axContext = createAxContext({
    observationId: 'obs-priv-1',
    windowId: 'pid:7:win:1',
    scope: { area: { x: 0, y: 0, width: 1000, height: 1000 } },
    candidates: [
      { id: 'c1', role: 'button', name: 'Save', context: 'Billing', x: 200, y: 500, width: 80, height: 30 },
      { id: 'c2', role: 'button', name: 'Save', context: 'Profile', x: 200, y: 250, width: 80, height: 30 },
    ],
    bindings: {
      c1: { id: 'c1', windowId: 'pid:7:win:1', nativeId: 'SECRET_NATIVE_1', rawRect: { x: 160, y: 485, width: 80, height: 30 } },
      c2: { id: 'c2', windowId: 'pid:7:win:1', nativeId: 'SECRET_NATIVE_2', rawRect: { x: 160, y: 235, width: 80, height: 30 } },
    },
    protectedRects: [],
  })

  // 1. Chat Completions (plain JSON + SSE).
  const chatProvider = { chatUrl: 'http://127.0.0.1:11434/v1/chat/completions', model: 'qwen2.5vl', chatKey: '' }
  let chatBody
  const chatRes = await planChatVision(
    chatProvider,
    { goal: 'Click Save in Profile', config: { desktop: true, axTree: true, speed: 'normal' }, history: [], memory: [], rounds: 1, axContext },
    IMAGE,
    new AbortController().signal,
    async (_url, init) => {
      chatBody = JSON.parse(init.body)
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: '{"actions":[{"name":"click","target":"c2"}]}' } }],
      })
    },
  )
  assert.equal(isAxClick(chatRes[0]), true)
  assert.equal(resolveAxBinding(chatRes[0], axContext)?.id, 'c2')
  assert.match(chatBody.messages[0].content, /uiControls/)
  assert.equal(JSON.parse(chatBody.messages[1].content[0].text).uiControls.length, 2)
  assert.doesNotMatch(JSON.stringify(chatBody), /obs-priv-1|SECRET_NATIVE_1|SECRET_NATIVE_2|pid:7/)

  // Chat SSE stream.
  const chatStreamed = []
  const chatSse = await planChatVision(
    chatProvider,
    {
      goal: 'Click Save in Profile',
      config: { desktop: true, axTree: true, speed: 'fast' },
      history: [],
      memory: [],
      rounds: 1,
      axContext,
      onStreamAction: (a) => chatStreamed.push(a),
    },
    IMAGE,
    new AbortController().signal,
    async () =>
      new Response(
        'data: {"id":"1","choices":[{"index":0,"delta":{"content":"{\\"actions\\":[{\\"name\\":\\"click\\",\\"target\\":\\"c2\\"}]}"}}]}\n\n' +
          'data: {"id":"1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n' +
          'data: [DONE]\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } },
      ),
  )
  assert.equal(chatStreamed.length, 1)
  assert.equal(resolveAxBinding(chatStreamed[0], axContext)?.id, 'c2')
  assert.equal(resolveAxBinding(chatSse[0], axContext)?.id, 'c2')

  // 2. Anthropic (plain JSON + SSE).
  let antBody
  const antRes = await planAnthropic(
    { anthropicKey: 'sk-ant-test', model: 'claude-sonnet-4-5' },
    { goal: 'Click Save in Profile', config: { desktop: true, axTree: true, speed: 'normal' }, history: [], memory: [], rounds: 1, axContext },
    IMAGE,
    new AbortController().signal,
    async (_url, init) => {
      antBody = JSON.parse(init.body)
      return Response.json({
        content: [{ type: 'text', text: '{"actions":[{"name":"click","target":"c2"}]}' }],
        stop_reason: 'end_turn',
      })
    },
  )
  assert.equal(isAxClick(antRes[0]), true)
  assert.equal(resolveAxBinding(antRes[0], axContext)?.id, 'c2')
  assert.match(antBody.system, /uiControls/)
  assert.equal(JSON.parse(antBody.messages[0].content[0].text).uiControls.length, 2)
  assert.doesNotMatch(JSON.stringify(antBody), /obs-priv-1|SECRET_NATIVE_1|SECRET_NATIVE_2|pid:7/)

  const antStreamed = []
  const antSse = await planAnthropic(
    { anthropicKey: 'sk-ant-test', model: 'claude-sonnet-4-5' },
    {
      goal: 'Click Save in Profile',
      config: { desktop: true, axTree: true, speed: 'fast' },
      history: [],
      memory: [],
      rounds: 1,
      axContext,
      onStreamAction: (a) => antStreamed.push(a),
    },
    IMAGE,
    new AbortController().signal,
    async () =>
      new Response(
        'data: {"type":"message_start","message":{"usage":{"input_tokens":5}}}\n\n' +
          'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"{\\"actions\\":[{\\"name\\":\\"click\\",\\"target\\":\\"c2\\"}]}"}}\n\n' +
          'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}\n\n' +
          'data: {"type":"message_stop"}\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } },
      ),
  )
  assert.equal(antStreamed.length, 1)
  assert.equal(resolveAxBinding(antStreamed[0], axContext)?.id, 'c2')
  assert.equal(resolveAxBinding(antSse[0], axContext)?.id, 'c2')

  // 3. Gemini (plain JSON + SSE).
  let gemBody
  const gemRes = await planGemini(
    { geminiKey: 'AIza-test-key-12345', model: 'gemini-2.5-flash' },
    { goal: 'Click Save in Profile', config: { desktop: true, axTree: true, speed: 'normal' }, history: [], memory: [], rounds: 1, axContext },
    IMAGE,
    new AbortController().signal,
    async (_url, init) => {
      gemBody = JSON.parse(init.body)
      return Response.json({
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"actions":[{"name":"click","target":"c2"}]}' }] } }],
      })
    },
  )
  assert.equal(isAxClick(gemRes[0]), true)
  assert.equal(resolveAxBinding(gemRes[0], axContext)?.id, 'c2')
  assert.match(gemBody.systemInstruction.parts[0].text, /uiControls/)
  assert.equal(JSON.parse(gemBody.contents[0].parts[0].text).uiControls.length, 2)
  assert.doesNotMatch(JSON.stringify(gemBody), /obs-priv-1|SECRET_NATIVE_1|SECRET_NATIVE_2|pid:7/)

  const gemStreamed = []
  const gemSse = await planGemini(
    { geminiKey: 'AIza-test-key-12345', model: 'gemini-2.5-flash' },
    {
      goal: 'Click Save in Profile',
      config: { desktop: true, axTree: true, speed: 'fast' },
      history: [],
      memory: [],
      rounds: 1,
      axContext,
      onStreamAction: (a) => gemStreamed.push(a),
    },
    IMAGE,
    new AbortController().signal,
    async () =>
      new Response(
        'data: {"candidates":[{"index":0,"content":{"parts":[{"text":"{\\"actions\\":[{\\"name\\":\\"click\\",\\"target\\":\\"c2\\"}]}"}]},"finishReason":"STOP"}]}\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } },
      ),
  )
  assert.equal(gemStreamed.length, 1)
  assert.equal(resolveAxBinding(gemStreamed[0], axContext)?.id, 'c2')
  assert.equal(resolveAxBinding(gemSse[0], axContext)?.id, 'c2')
})

test('DeepSeek compatible chat vision sends safe JSON/reasoning options, strips unsupported params, and recovers once from length truncation', async () => {
  assert.equal(isDeepSeekVisionModel('deepseek-v4.1-flash-1017'), true)
  assert.equal(isDeepSeekVisionModel('deepseek/deepseek-vl2'), true)
  assert.equal(isDeepSeekVisionModel('deepseek-ai/DeepSeek-VL2'), true)
  assert.equal(isDeepSeekVisionModel('qwen2.5vl'), false)
  assert.equal(isDeepSeekVisionModel('gpt-6.2-sol'), false)
  assert.equal(isDeepSeekVisionModel('my-deepseek-proxy'), false)

  const dsProvider = {
    chatUrl: 'http://127.0.0.1:8000/v1/chat/completions',
    model: 'deepseek-v4.1-flash-1017',
    chatKey: '',
  }
  const baseTask = { goal: 'Click Save', config: { desktop: true, speed: 'fast' }, history: [], memory: [], rounds: 1 }

  // 1. Normal DeepSeek turn sends reasoning_effort: none (low could spend the whole max_tokens
  //    budget on reasoning and return empty content with finish_reason=length) and response_format: json_object,
  //    and falls back cleanly when a strict gateway rejects optional parameters one at a time.
  const sentBodies = []
  const actions = await planChatVision(
    dsProvider,
    { ...baseTask, onStreamAction() {} },
    IMAGE,
    new AbortController().signal,
    async (_url, init) => {
      const parsed = JSON.parse(init.body)
      sentBodies.push(parsed)
      if (sentBodies.length === 1) {
        return Response.json(
          { error: { param: 'reasoning_effort', code: 'unsupported_parameter', message: 'Unknown parameter: reasoning_effort' } },
          { status: 400 },
        )
      }
      if (sentBodies.length === 2) {
        return Response.json(
          { error: { param: 'response_format', code: 'unsupported_parameter', message: 'response_format is not supported' } },
          { status: 422 },
        )
      }
      return new Response(
        'data: {"id":"1","choices":[{"index":0,"delta":{"content":"```json\\n{\\"actions\\":[{\\"name\\":\\"click\\",\\"x\\":400,\\"y\\":500}]}\\n```"}}]}\n\n' +
          'data: {"id":"1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n' +
          'data: [DONE]\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } },
      )
    },
  )
  assert.equal(sentBodies.length, 3)
  assert.equal(sentBodies[0].reasoning_effort, 'none')
  assert.deepEqual(sentBodies[0].response_format, { type: 'json_object' })
  assert.equal(sentBodies[0].thinking, undefined)
  assert.equal(sentBodies[1].reasoning_effort, undefined)
  assert.deepEqual(sentBodies[1].response_format, { type: 'json_object' })
  assert.equal(sentBodies[2].response_format, undefined)
  assert.deepEqual(actions, [{ name: 'click', x: 400, y: 500 }])

  // 2. Buffered or zero-candidate streamed finish_reason: length retries once with larger max_tokens,
  //    but never retries if the second attempt is also truncated or if a candidate was already streamed.
  const retryTokens = []
  const recovered = await planChatVision(
    dsProvider,
    { ...baseTask, reviewing: true },
    IMAGE,
    new AbortController().signal,
    async (_url, init) => {
      const parsed = JSON.parse(init.body)
      retryTokens.push(parsed.max_tokens)
      if (retryTokens.length === 1) {
        return Response.json({ choices: [{ finish_reason: 'length', message: { content: '' } }] })
      }
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: '{"actions":[{"name":"mark","x":300,"y":400}]}' } }],
      })
    },
  )
  assert.equal(retryTokens.length, 2)
  assert.ok(retryTokens[0] < 256)
  assert.ok(retryTokens[1] >= 768)
  assert.equal(recovered[0].name, 'mark')

  const streamRetry = []
  const streamRecovered = await planChatVision(
    dsProvider,
    { ...baseTask, onStreamAction() {} },
    IMAGE,
    new AbortController().signal,
    async (_url, init) => {
      const parsed = JSON.parse(init.body)
      streamRetry.push({ stream: parsed.stream, max_tokens: parsed.max_tokens })
      if (streamRetry.length === 1) {
        return new Response(
          'data: {"id":"1","choices":[{"index":0,"delta":{"content":""},"finish_reason":"length"}]}\n\n' +
            'data: [DONE]\n\n',
          { headers: { 'Content-Type': 'text/event-stream' } },
        )
      }
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: '{"actions":[{"name":"click","x":120,"y":240}]}' } }],
      })
    },
  )
  assert.deepEqual(streamRetry, [
    { stream: true, max_tokens: 1400 },
    { stream: undefined, max_tokens: 2800 },
  ])
  assert.deepEqual(streamRecovered, [{ name: 'click', x: 120, y: 240 }])

  // A stream that already emitted a candidate before truncating must fail without retrying.
  let emittedTruncAttempts = 0
  await assert.rejects(
    planChatVision(
      dsProvider,
      { ...baseTask, onStreamAction() {} },
      IMAGE,
      new AbortController().signal,
      async () => {
        emittedTruncAttempts++
        return new Response(
          'data: {"id":"1","choices":[{"index":0,"delta":{"content":"{\\"actions\\":[{\\"name\\":\\"click\\",\\"x\\":120,\\"y\\":240}"}}]}\n\n' +
            'data: {"id":"1","choices":[{"index":0,"delta":{},"finish_reason":"length"}]}\n\n' +
            'data: [DONE]\n\n',
          { headers: { 'Content-Type': 'text/event-stream' } },
        )
      },
    ),
    /流式响应无效/,
  )
  assert.equal(emittedTruncAttempts, 1)

  // Local streaming coordinate validation errors stay distinct from network failures.
  await assert.rejects(
    planChatVision(
      dsProvider,
      { ...baseTask, onStreamAction() {} },
      IMAGE,
      new AbortController().signal,
      async () =>
        new Response(
          'data: {"id":"1","choices":[{"index":0,"delta":{"content":"{\\"actions\\":[{\\"name\\":\\"click\\",\\"x\\":1400,\\"y\\":240}]}"}}]}\n\n' +
            'data: {"id":"1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n' +
            'data: [DONE]\n\n',
          { headers: { 'Content-Type': 'text/event-stream' } },
        ),
    ),
    /超出范围/,
  )
})

test('DeepSeek and Anthropic preserve StreamError validation messages for self-correction while keeping network errors distinct', async () => {
  const streamTask = {
    goal: 'Click Save',
    config: { desktop: true, speed: 'fast' },
    history: [],
    memory: [],
    rounds: 1,
    onStreamAction() {},
  }
  const sseHeaders = { headers: { 'Content-Type': 'text/event-stream' } }
  const deepseekSse = (content) =>
    new Response(
      'data: ' +
        JSON.stringify({ id: '1', choices: [{ index: 0, delta: { content } }] }) +
        '\n\n' +
        'data: {"id":"1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n' +
        'data: [DONE]\n\n',
      sseHeaders,
    )
  const anthropicSse = (text) =>
    new Response(
      'data: {"type":"message_start","message":{"usage":{"input_tokens":5}}}\n\n' +
        'data: ' +
        JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text } }) +
        '\n\n' +
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}\n\n' +
        'data: {"type":"message_stop"}\n\n',
      sseHeaders,
    )

  const providers = [
    {
      name: 'DeepSeek',
      run: (send) => planDeepSeek({ deepseekKey: 'sk-ds-test' }, streamTask, IMAGE, new AbortController().signal, send),
      sse: deepseekSse,
      truncated: () =>
        new Response(
          'data: {"id":"1","choices":[{"index":0,"delta":{"content":"{\\"actions\\":["}}]}\n\n' +
            'data: {"id":"1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n' +
            'data: [DONE]\n\n',
          sseHeaders,
        ),
      networkError: 'DeepSeek 连接失败或响应无效',
    },
    {
      name: 'Anthropic',
      run: (send) =>
        planAnthropic(
          { anthropicKey: 'sk-ant-test', model: 'claude-sonnet-4-5' },
          streamTask,
          IMAGE,
          new AbortController().signal,
          send,
        ),
      sse: anthropicSse,
      truncated: () =>
        new Response(
          'data: {"type":"message_start","message":{"usage":{"input_tokens":5}}}\n\n' +
            'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"{\\"actions\\":["}}\n\n' +
            'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n' +
            'data: {"type":"message_stop"}\n\n',
          sseHeaders,
        ),
      networkError: 'Anthropic 连接失败或响应无效',
    },
    {
      name: 'Gemini',
      run: (send) =>
        planGemini(
          { geminiKey: 'AIza-test-key-12345', model: 'gemini-2.5-flash' },
          streamTask,
          IMAGE,
          new AbortController().signal,
          send,
        ),
      sse: (text) =>
        new Response(
          'data: ' +
            JSON.stringify({
              candidates: [{ index: 0, content: { parts: [{ text }] }, finishReason: 'STOP' }],
            }) +
            '\n\n',
          sseHeaders,
        ),
      truncated: () =>
        new Response(
          'data: {"candidates":[{"index":0,"content":{"parts":[{"text":"{\\"actions\\":["}]},"finishReason":"STOP"}]}\n\n',
          sseHeaders,
        ),
      networkError: 'Gemini 连接失败或响应无效',
    },
  ]

  const cases = [
    ['{"actions":[{"name":"click","x":1400,"y":240}]}', '动作坐标或数值超出范围'],
    ['{"actions":[{"name":"key","key":"ctrl+win+bogus"}]}', '不支持这个按键组合'],
  ]

  for (const p of providers) {
    for (const [payload, expected] of cases) {
      await assert.rejects(
        p.run(async () => p.sse(payload)),
        (err) => err.message === expected && isModelOutputError(err),
      )
    }
    await assert.rejects(
      p.run(async () => p.truncated()),
      (err) => err.message === '模型流式响应无效' && isModelOutputError(err),
    )
    await assert.rejects(
      p.run(async () => {
        throw new TypeError('fetch failed')
      }),
      (err) => err.message === p.networkError && !isModelOutputError(err),
    )
  }
})
