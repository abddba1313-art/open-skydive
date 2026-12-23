import { createHash } from 'node:crypto'
import { maintainWindowsPanel, raiseWindowsPanel } from './windows.mjs'
import { delay, isAxClick, visibleOnly } from '../src/actions.mjs'
import { checkReplan, confirmListSelection, createActionAssessor, createLabelObserver, stepEvidence, decideSpeech, decisionReviewer, expectedEffect, routeSpeech } from './dual-brain.mjs'
import { buildDeciders, configureExecution, developmentDecisions } from './decision-provider.mjs'
import { DuplexPreview } from './duplex-preview.mjs'
import { AudioCoordinator, speechEvidence, SpeechTurns } from './duplex.mjs'
import { LiveSession, liveOptions, LIVE_INPUT_SAMPLE_RATE, submitLiveProposal } from './live/index.mjs'
import {
  OpenAiRealtimeSession,
  normalizeOpenAiRealtimeModel,
  normalizeOpenAiRealtimeVoice,
  resolveOpenAiRealtimeApiKey,
  submitRealtimeProposal,
} from './openai-realtime.mjs'
import { IncrementalPlan, speechRoute, VoiceOnset } from './incremental.mjs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join, dirname } from 'node:path'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { createSetup } from './setup.mjs'
import { probeConnection } from './probe.mjs'
import { createCodexBootstrapController } from './codex-bootstrap.mjs'
import { cancelCodexLogin, closeCodexRuntime, readCodexStatus, setCodexUserDataDir, startCodexLogin } from './codex-planner.mjs'
import { discoverLocalModels } from './local-discovery.mjs'
import { SpeechPool } from './speech-pool.mjs'
import electron from 'electron'
import { viewport } from '../src/viewport.mjs'
import { createVoiceTest } from '../src/voice-test.mjs'
import { canvasGoal, canvasGoalMet, paletteNames } from '../src/canvas-state.mjs'
import { Session, defaults } from '../src/session.mjs'
import { StalePlan } from '../src/planning-turn.mjs'
import { snapshot, snapshotWithMeta, visualEvidence, compareEvidence, inspectTarget, isTargetStable, selectionPanels, revalidateAction, targetPadding } from './capture.mjs'
import {
  canUseAxCollector,
  captureAxPreview,
  captureDesktopSample,
  createAxCollector,
  createLocalAxAccess,
  observeDesktopFrame,
} from './ax.mjs'
import { createControlNumberController } from './control-numbers.mjs'
import { VisualStream } from './visual-stream.mjs'
import { watchPlanning } from './planning-watch.mjs'
import { VoiceFlow, awaitingReplacement, literalClicks } from './voice-flow.mjs'
import { cancelled, unfinished, voiceLabel } from './voice-intent.mjs'
import { Control, applyControlCapabilitiesToSettings } from './control.mjs'
import { runTrialScroll } from './trial-scroll.mjs'
import { hasVerifiedWaylandEmergencyStop, isWaylandPortalDisabled, isWaylandSession, openWaylandPortal } from './wayland.mjs'
import {
  createOverlayCaptureGuard,
  findDisplayById,
  listDisplays,
  resolveDisplay,
  sameDisplayMetrics,
  shouldTakeOver,
} from './virtual-pointer.mjs'
import { defaultVisionSlot, loadConfig, modelMenu, selectModel } from './config.mjs'
import { createOcrReader, resolveLabel } from './ocr.mjs'
import { screenRows, textPlan } from './text-model.mjs'
import { inspectWalkthroughScreen, nativePlanner as createNativePlanner, supportsAxTree, verifyScreenGoal, visualReviewer } from './native-route.mjs'
import { GuidedWalkthrough, isWalkthroughPauseCommand, isWalkthroughRequest, parseWalkthroughRevision, sanitizeWalkthroughProposal } from './walkthrough.mjs'
import { landmarks, tagLiveFrame } from './landmarks.mjs'
import { indexDeepSeek } from './deepseek-vision.mjs'
import { ControlIndex } from './control-index.mjs'
import { planWithGoalCheck, requiresSave } from './goal-check.mjs'
import { MAC_SETTINGS_URLS, runDoctor } from './doctor.mjs'
import {
  DEFAULT_SPEECH_PACK,
  MULTILINGUAL_SPEECH_PACK,
  getSpeechPack,
  listSpeechPacks,
  normalizeSpeechLanguage,
  normalizeSpeechPackId,
  parseSpeechPackId,
  resolveSpeechSelection,
  resolveVoicePack,
} from './speech.mjs'
import { LocalTts } from './tts.mjs'
import { createBridgeController } from './bridge.mjs'
import { createUpdater, resolveMacBundlePath } from './updater.mjs'
import { claimSingleInstance, revealWindow } from './single-instance.mjs'
import { assertScreenUnlocked, createGuideEscape, registerShortcuts, sameWindowUrl, shouldMinimizeOnClose } from './window-policy.mjs'
import { macScreenLocked } from './macos.mjs'
import { createMacPermissionRequest } from './mac-permissions.mjs'
import { createTrayController } from './tray.mjs'
import { PttSession } from './ptt.mjs'
import { extractWorkflowDraft, parseWorkflowTrigger } from '../src/workflows.mjs'
import { createWorkflowRunner, createWorkflowStore } from './workflows.mjs'
import { createBackgroundBrowser } from './background-browser.mjs'
import { isSafeVerifiedSourceUrl } from '../src/background-browser.mjs'
import { createGlobalPttController, createShortcutManager, detectGlobalPttCapability } from './global-ptt.mjs'

const { app, BrowserWindow, Menu, dialog, globalShortcut, ipcMain, screen, shell, systemPreferences } = electron
const screenshotSize = (frame) => electron.nativeImage.createFromDataURL(frame).getSize()
const nativePlanner = (slot, provider) => createNativePlanner(slot, provider, screenshotSize)
const root = dirname(dirname(fileURLToPath(import.meta.url)))
const base = loadConfig(join(root, '.env'))
const development = await developmentDecisions(base, app.isPackaged)
let config = base,
  deciders,
  goalVerifier,
  fastProvider,
  fastDecider,
  fastGoalVerifier,
  setup,
  codexBootstrap,
  updater,
  workflowStore,
  workflowRunner,
  installing,
  voiceProgress = ''

function syncDeciders(next = config) {
  // A saved planner connection has its own credentials. Live is selected separately.
  config = next !== base && base.qwenLive ? { ...next, qwenLive: base.qwenLive } : next
  deciders = buildDeciders(config, { base, development, timing })
  goalVerifier = deciders.goalVerifier
  fastProvider = deciders.fastProvider
  fastDecider = deciders.fastDecider
  fastGoalVerifier = deciders.fastGoalVerifier
}
syncDeciders(base)
const index = join(root, 'ui/index.html')
const winURL = pathToFileURL(index).href
const prefs = (file) => ({
  preload: join(root, 'desktop', file),
  sandbox: true,
  contextIsolation: true,
  nodeIntegration: false,
  webSecurity: true,
  backgroundThrottling: false,
  spellcheck: false,
})
let selecting = null
let win,
  overlay,
  control,
  pendingPortal,
  axCollector,
  bridge,
  trayController,
  globalPttController,
  shortcutManager,
  recordingShortcuts = false,
  toggleShortcutHandler = null,
  geometry,
  shortcut = '',
  voiceShortcut = '',
  shortcutConflicts = { toggle: false, voice: false, controlNumbers: false, globalPtt: false, emergencyStop: false }
const primaryInstance = claimSingleInstance(app, () =>
  trayController ? trayController.handleSecondInstance() : revealWindow(win),
)
const speech = new SpeechPool()
const audio = new AudioCoordinator()
const tts = new LocalTts({
  enabled: false,
  onStart() {
    resetBargeInOnset()
    if (!mic || tts.headphones) return
    speech.flush()
    if (onset) onset = new VoiceOnset(timing)
    turns.discardPending()
  },
  onState(state) {
    if (state.speaking) audio.claimOutput({ id: 'local-tts', stop: (reason) => tts.stop(reason) })
    else audio.releaseOutput('local-tts')
    send('ttsState', state)
  },
  onStopLatency(ms) {
    if (process.env.SKYDIVE_TIMINGS === '1') console.info('timing', 'ttsStop', Math.round(ms))
  },
})
const ocr = createOcrReader()
const backgroundBrowser = createBackgroundBrowser(electron)
let mic = false,
  liveMic = false,
  liveRun = 0,
  sharedLive = null,
  openaiRealtime = null,
  liveFrameTimer = null,
  liveFrameController = null,
  testingMic = false,
  standby = false,
  practiceReady = false,
  speechWarmupEnabled = process.env.SKYDIVE_SPEECH_WARMUP !== '0',
  speechPack,
  speechLanguage = 'zh',
  speechPrefsInitialized = false,
  openedMicAt = -Infinity,
  utteranceId = 0,
  onset,
  offlineOnsetId,
  bargeInOnset,
  callId = 0,
  voiceRun = 0
const requests = new Map()
const canvasStarts = new WeakMap()
const decisionScenes = new WeakMap()
const observedFrames = new WeakMap()
const executedActions = new WeakMap()
const send = (op, value) => {
  if (win && !win.isDestroyed()) win.webContents.send('event', op, value)
}
function speechResolveOpts() {
  return {
    voicePath: config.voicePath,
    env: process.env,
    resourcesPath: process.resourcesPath,
    appRoot: root,
  }
}

function speechPacksSnapshot() {
  const list = listSpeechPacks(speechResolveOpts())
  const byId = Object.fromEntries(list.map((item) => [item.id, item]))
  const selection = resolveSpeechSelection({
    pack: speechPack,
    language: speechLanguage,
    packs: byId,
  })
  return { list, byId, selection }
}

function activeSpeechConfig(speed = session.config.speed) {
  const { byId, selection } = speechPacksSnapshot()
  const resolved = byId[selection.effectivePack]
  return {
    path: resolved?.dir,
    pack: selection.effectivePack,
    language: selection.language,
    speed,
    ready: selection.ready,
  }
}

const voiceTest = createVoiceTest({
  speech,
  audio,
  send,
  busy: () => testingMic || mic || ptt.isActive() || control || pendingPortal || session.controller,
  allowMic: () => process.platform !== 'darwin' || systemPreferences.askForMediaAccess('microphone'),
  getConfig: () => {
    const cfg = activeSpeechConfig(session.config.speed)
    return { path: cfg.path, speed: cfg.speed, pack: cfg.pack, language: cfg.language }
  },
})
function restrict(w) {
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  w.webContents.on('will-navigate', (e) => e.preventDefault())
  w.webContents.on('will-attach-webview', (e) => e.preventDefault())
}

function request(op, value, signal) {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const id = ++callId
    const onAbort = () => finish(null, signal.reason)
    const timer = setTimeout(() => finish(null, Error('界面响应超时')), 12000)
    function finish(result, error) {
      clearTimeout(timer)
      requests.delete(id)
      signal?.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else if (result?.error) reject(Error(result.error))
      else resolve(result)
    }
    requests.set(id, finish)
    signal?.addEventListener('abort', onAbort, { once: true })
    send('request', { op, value, id })
  })
}

async function image(signal, compact = false, { hideInk = false } = {}) {
  if (control) {
    control.assertDisplay()
    return snapshot(electron, control, win, session.config.region, signal, compact, { overlay: overlayCaptureGuard })
  }
  let native
  try {
    const box = await request('bounds', hideInk ? { hideInk: true } : null, signal)
    native = await win.webContents.capturePage(box)
  } finally {
    if (hideInk) send('restoreInk')
  }
  if (native.isEmpty()) throw Error('练习画布还未准备好')
  const photo = native.getSize().width > 900 ? native.resize({ width: 900 }) : native
  return 'data:image/jpeg;base64,' + photo.toJPEG(76).toString('base64')
}

function timing(stage, start) {
  const ms = Math.round(performance.now() - start)
  if (process.env.SKYDIVE_TIMINGS === '1') console.info('timing', stage, ms)
  else if (typeof stage === 'string' && stage.startsWith('invalidated')) console.warn('[skydive]', stage, ms + 'ms')
}

function axDisplayMeta(display) {
  if (!display) return null
  const origin =
    display.bounds && typeof screen?.dipToScreenPoint === 'function'
      ? screen.dipToScreenPoint({ x: display.bounds.x, y: display.bounds.y })
      : null
  return {
    id: display.id,
    bounds: display.bounds ? { ...display.bounds } : null,
    scaleFactor: display.scaleFactor ?? 1,
    ...(origin && Number.isFinite(origin.x) && Number.isFinite(origin.y)
      ? { physicalOrigin: { x: Math.round(origin.x), y: Math.round(origin.y) } }
      : {}),
  }
}

function axDisplaysMeta() {
  if (typeof screen?.getAllDisplays !== 'function') return null
  return screen.getAllDisplays().map(axDisplayMeta).filter(Boolean)
}

function axSessionType() {
  if (process.platform !== 'linux') return null
  return isWaylandSession(process.env) ? 'wayland' : 'x11'
}

function resolveAxPid(id) {
  return control?.driver?.focusPid?.(id) ?? null
}

function closeAxCollector() {
  localAx.clear()
  if (axCollector) {
    void axCollector.close()
    axCollector = null
  }
}

function getAxCollector() {
  if (!control || !canUseAxCollector(session.config)) return null
  control.assertUnlocked()
  if (!axCollector) axCollector = createAxCollector()
  return axCollector
}

const localAx = createLocalAxAccess({
  getConfig: () => session.config,
  hasControl: () => Boolean(control),
  assertAuthorized: () => control?.assertDisplay(),
  getFocusToken: () => focusToken(),
  resolvePid: resolveAxPid,
  getArea: () => control?.area ?? null,
  getPanels: () => (win && !win.isDestroyed() ? [win.getBounds()] : []),
  getDisplay: () => axDisplayMeta(control?.display),
  getDisplays: axDisplaysMeta,
  getCollector: getAxCollector,
  sessionType: axSessionType,
})

const controlNumbers = createControlNumberController({
  localAx,
  getConfig: () => session.config,
  getFocusToken: () => focusToken(),
  getArea: () => control?.area ?? null,
  getPanels: () => (win && !win.isDestroyed() ? [win.getBounds()] : []),
  overlay: (a) => mark(a),
})

// Only a digest crosses the observation boundary. Never cache a previous frame as new evidence.
const digest = (value) => createHash('sha256').update(value).digest('hex')
async function observeFrame(task, signal, compact) {
  let after = task.inputAt ?? -Infinity
  const previous = task.history.at(-1)
  const provider = task.config.mode === 'vision' ? selectModel(config, task.config.modelSlot) : null
  const checking =
    task.priorEvidence &&
    previous?.name === 'click' &&
    !task.config.localOcr &&
    (task.flow || task.config.brain === 'dual' || isAxClick(previous))
  const literal = checking && !task.flow && !requiresSave(task.goal) && literalClicks(task)
  const frame = await observeDesktopFrame({
    task,
    signal,
    compact,
    hasControl: !!control,
    digest,
    describeFrame: (sample) => targets.describeFrame(sample),
    allowListUpdate: task.flow && typeof task.flow === 'object'
      ? !task.flow.tail && task.flow.index < task.flow.units.length
      : task.history.length < (literal?.length ?? 0),
    allowDistantChange: Boolean(control && task.config.fastDecision && !task.voice && !task.flow && !literal),
    earlyCheckWait: Boolean(
      task.config.fastDecision &&
        (literal || (typeof task.flow === 'object' && (task.flow?.sequence || task.flow?.started))),
    ),
    canRecordAx: () => Boolean(control && task.config.axTree && session.config.axTree && supportsAxTree()),
    async captureSample() {
      const sample = await captureDesktopSample({
        task,
        provider,
        signal,
        compact,
        recentImage: async (sig, cmp) => {
          const frame = await recentImage(sig, cmp, after)
          after = performance.now()
          const draft = !control && currentDraft(task)
          if (draft?.route === 'vision' && draft.job?.target && draft.job.scene !== digest(frame))
            return image(sig, cmp)
          return frame
        },
        captureWithMeta: async (sig, cmp) => {
          control.assertDisplay()
          const meta = await snapshotWithMeta(electron, control, win, session.config.region, sig, cmp, {
            overlay: overlayCaptureGuard,
          })
          after = performance.now()
          return meta
        },
        focusToken,
        resolvePid: resolveAxPid,
        platform: process.platform,
        sessionType: axSessionType(),
        getPanelBounds: () => win.getBounds(),
        getArea: () => control.area,
        getDisplay: () => axDisplayMeta(control.display),
        getDisplays: axDisplaysMeta,
        assertDisplay: () => control.assertDisplay(),
        getAxCollector,
      })
      return sample
    },
    fallbackCheck(evidence, prev) {
      const flow = task.flow && typeof task.flow === 'object' ? task.flow : null
      const ack = executedActions.get(task.activity)
      const completed =
        flow?.ended && flow.sequence && !flow.tail && flow.index === flow.units.length
          ? flow.completed.at(-1)
          : literal && literal.length === task.history.length && ack?.scene?.literalIndex === literal.length - 1
            ? literal.at(-1)
            : null
      if (
        !task.config.fastDecision ||
        ack?.action !== prev ||
        !completed?.label ||
        completed.gesture !== 'click' ||
        completed.desired ||
        requiresSave(task.goal) ||
        !compareEvidence(task.priorEvidence, evidence, prev, { allowListUpdate: true }).relevant
      ) {
        return false
      }
      task.verifySelection = completed.label
      return true
    },
  })
  if (control && frame) observedFrames.set(task.activity, frame)
  return frame
}

const focusToken = () => control && control.focusToken()
const targets = new ControlIndex({
  focus: focusToken,
  capture: (signal) => image(signal, true),
  describe: (frame) => visualEvidence(electron.nativeImage, frame),
  read: (frame, signal) =>
    indexDeepSeek(
      selectModel(config, 'deepseek'),
      frame,
      signal,
      fetch,
      landmarks(electron.nativeImage, frame),
    ),
  trace(name, value) {
    if (process.env.SKYDIVE_TIMINGS === '1') console.info('timing', name, Math.round(value))
  },
})
const stream = new VisualStream({
  capture: image,
  digest,
  focus: focusToken,
  wants() {
    if (!control || !session.config.continuous || session.state.phase === 'review') return false
    control.assertUnlocked()
    return !!((session.controller && session.task?.flow) || (mic && turns.current && !turns.current.committed))
  },
})
function recentImage(signal, compact = false, after = -Infinity) {
  return stream.active
    ? stream.read(signal, { after, maxAge: after === -Infinity ? 110 : 360, slowMaxAge: 3000 })
    : image(signal, compact)
}
function startStream(turn) {
  if (control && session.config.continuous && !session.config.axTree) stream.start(turn, !session.config.localOcr)
}
const fingerprint = (value) => digest(JSON.stringify(value))

// Reuse only a first-turn proposal belonging to this very speech activity.
// A typed command, a resumed task and a subsequent observation cannot claim it.
function currentDraft(task, round = 1) {
  const draft = turns.current?.draft
  return task.voice && task.rounds === round && draft?.activity === task.activity ? draft : null
}

async function textScene(signal, task) {
  if (!control) {
    const read = () => request('controls', null, signal)
    const controls = task ? await task.observeAfterInput(read, fingerprint) : await read()
    return { controls, id: fingerprint(controls) }
  }
  const frame = task ? await observeFrame(task, signal, false) : await image(signal)
  task?.watchFrame(frame, false)
  const labels = await ocr.scan(frame, signal, config.ocrLang)
  return { labels, id: digest(frame) }
}

function prepareSpeech(turn) {
  const settings = session.config
  if (!settings.incremental || session.state.phase === 'paused') return
  const provider = selectModel(config, settings.modelSlot)
  const route = speechRoute(settings, provider)
  if (!route) return
  const memory = session.memory.slice()
  // If another task was just paused, submit() will change the conversation
  // history. Only prelocate in this case, never plan against old history.
  const interrupted = !!session.task
  return new IncrementalPlan({
    route,
    settings,
    timing,
    focus: () => (control ? focusToken() : 'canvas'),
    stage: (stage) => send('voiceStage', stage),
    preview: (a) => (control ? mark(a) : send('voicePreview', a)),
    async read(signal, intent) {
      // Partial speech only gets local feedback. The committed clause captures
      // its own frame and AX bindings, even if the spoken label is unchanged.
      if (settings.axTree) {
        const collector = getAxCollector()
        if (collector) {
          return captureAxPreview(control, collector, focusToken(), signal, {
            platform: process.platform,
            resolvePid: resolveAxPid,
            display: axDisplayMeta(control.display),
            displays: axDisplaysMeta(),
            sessionType: axSessionType(),
          })
        }
        return
      }
      if (settings.prelocate && intent && !intent.desired) {
        const goal = (intent.gesture === 'mark' ? 'Mark ' : 'Click ') + intent.label
        if (targets.hasCandidate(goal)) {
          const frame = await recentImage(signal, true)
          const indexed = targets.matchesFrame(goal, frame)
          if (indexed || route === 'vision') return { indexed, frame, id: digest(frame) }
        }
      }
      if (route !== 'vision') return textScene(signal)
      const [frame, controls] = await Promise.all([
        recentImage(signal, settings.speed === 'fast'),
        control ? undefined : request('controls', null, signal),
      ])
      return { frame, id: digest(frame), controls }
    },
    plan(goal, scene, signal, activity) {
      if (interrupted) return null
      const draft = {
        goal,
        config: settings,
        history: [],
        rounds: 1,
        memory,
        activity,
        voice: true,
        controls: scene.controls,
      }
      return route === 'text'
        ? textPlan(provider, draft, scene.labels, signal)
        : nativePlanner(settings.modelSlot, provider)(draft, scene.frame, signal)
    },
  })
}

function bindReview(task, frame, earlySignal, plannerFrame = frame) {
  if (task.config.brain !== 'dual' || task.config.guide) return
  let run = null
  try {
    run = nativePlanner(task.config.modelSlot, selectModel(config, task.config.modelSlot))
  } catch {
    run = null
  }
  const view = { ...task, controls: control ? undefined : (task.controls ?? geometry) }
  const fallback = run
    ? visualReviewer(run, view, plannerFrame, task.config.fastDecision ? undefined : earlySignal, timing)
    : async () => {
        throw Error('视觉核验未完成，已取消点击')
      }
  const scene = decisionScenes.get(task.activity)
  const controls = task.controls ?? scene?.controls ?? (!control ? geometry : undefined)
  const labels = scene?.frame === frame ? scene.labels : null
  task.setReviewer(task.config.fastDecision
    ? decisionReviewer(fastDecider, view, frame, controls, fallback, labels, earlySignal, timing)
    : fallback)
}

function tagStep(step, unit, frame) {
  if (step.config.modelSlot !== 'deepseek' || unit.desired || /(?: icon|图标)$/i.test(unit.label))
    return frame
  const map = landmarks(electron.nativeImage, frame, !!step.streamTag)
  if (!map) return frame
  step.landmarks = map.points
  step.label = unit.label
  return map.image
}

// A known step is a fresh interpretation of this scene. Coordinates from
// an earlier click cannot be replayed on a new window or a changed display.
async function unitPlan(task, frame, signal) {
  const flow = task.flow
  const unit = flow.units[flow.index]
  if (!unit) return [{ name: 'done', text: '已完成' }]
  if (unit.gesture === 'other') {
    if (process.env.SKYDIVE_TIMINGS === '1') console.info('timing', 'voiceTailStep', flow.index + 1)
    flow.tail = { goal: unit.goal, offset: task.history.length }
    return null
  }
  if (unit.gesture === 'scroll') return flow.issueWhenReady(unit, [{ name: 'scroll', dy: unit.dy }], signal)
  const step = { ...task, goal: unit.goal, rounds: 1, history: [], unit: true }
  if (!control) {
    const controls = await request('controls', null, signal)
    const target = controls[unit.target]
    if (!target || (unit.desired && controls.selected === unit.target))
      throw Error('无法确认后续步骤，请重新下令')
    bindReview({ ...step, controls }, frame)
    return flow.issueWhenReady(
      unit,
      [{ name: unit.gesture, x: target.x, y: target.y, width: target.width, height: target.height }],
      signal,
      controls,
    )
  }
  // Refresh the sampler, watcher and reviewer together. A timed-out
  // lookup must never donate evidence to its replacement.
  const refresh = async (after) => {
    const next = { ...task, inputAt: after }
    const fresh = await observeFrame(next, signal, true)
    signal.throwIfAborted()
    task.watchFrame(fresh, true)
    if (task.config.fastDecision) {
      const scene = await decisionScene(next, fresh, signal)
      signal.throwIfAborted()
      decisionScenes.set(task.activity, scene)
    }
    return fresh
  }
  const ready = flow.claim(unit, digest(frame))
  if (ready) {
    const { actions, error } = await ready.proposal
    signal.throwIfAborted()
    if (flow.hold) await flow.wait(signal, true)
    signal.throwIfAborted()
    ready.signal.throwIfAborted()
    if (focusToken() !== flow.origin) throw Error('无法确认目标窗口，已取消输入')
    if (!error && performance.now() - ready.start <= 2200) {
      if (ready.reviewer) step.setReviewer(ready.reviewer)
      timing('clauseMatch', ready.start)
      if (flow.index) timing('rollingMatch', ready.start)
      return flow.issueWhenReady(unit, actions, signal)
    }
    // A speculative request may fail before the clause is released.
    // Stop its independent reviewer and use the normal fresh-frame path.
    ready.controller.abort()
    timing('clauseMiss', ready.start)
    if (error && !flow.index) throw error
    frame = await refresh(performance.now())
  }
  let indexed = task.config.prelocate && targets.lookup(unit.goal, frame)
  if (!indexed && flow.index && task.config.prelocate && targets.hasCandidate(unit.goal)) {
    // During a repaint, Chromium may still show the previous review marker.
    // Recheck once against a later frame before paying for another proposal.
    const after = performance.now()
    await new Promise((resolve) => setTimeout(resolve, 105))
    signal.throwIfAborted()
    frame = await refresh(after)
    indexed = targets.lookup(unit.goal, frame)
    if (indexed) timing('targetRecovered', after)
  }
  if (unit.gesture === 'click') {
    const raw = frame
    if (!task.config.axTree && (!indexed || task.config.brain === 'dual')) frame = tagStep(step, unit, frame)
    bindReview(step, task.config.fastDecision ? raw : frame, signal, frame)
  }
  if (indexed) return flow.issueWhenReady(unit, [indexed], signal)
  const run = nativePlanner(task.config.modelSlot, selectModel(config, task.config.modelSlot))
  const actions = await run(step, frame, signal)
  signal.throwIfAborted()
  return flow.issueWhenReady(unit, actions, signal)
}

async function decisionScene(task, frame, signal, tagged = false) {
  const controls = control ? null : await request('controls', null, signal)
  // Text evidence for the saved-receipt guard is optional in native mode.
  // Without it, a Save task stays with the planner for goal verification.
  const save = requiresSave(task.goal)
  // A spoken sequence already binds every step to a fresh screenshot.
  // Do not rescan the first clause's label before each later step.
  const shouldRead = control && !tagged &&
    (save || task.distantChange || (!task.flow?.sequence && !task.flow?.started && voiceLabel(task.goal)))
  const readSignal = shouldRead && AbortSignal.any([signal, AbortSignal.timeout(700)])
  const labels = shouldRead ? await ocr.scan(frame, readSignal, config.ocrLang).catch(() => null) : null
  signal.throwIfAborted()
  const focusedApp = control ? (() => {
    try {
      const token = focusToken()
      const name = token == null ? null : control.driver.focusName?.(token)
      return typeof name === 'string' && name.trim() && name.trim() !== String(token).trim() ? name.trim() : null
    } catch {
      return null
    }
  })() : null
  const state = controls ? {
    theme: controls.themeLabel,
    themeNames: paletteNames[controls.selected],
    title: controls.currentTitle,
    favorite: controls.favorite,
    hasAnnotations: controls.hasAnnotations,
    focusedTarget: controls.focusedTarget,
  } : {
    ...(focusedApp && { focusedApp }),
    ...((save || labels?.length && task.distantChange) && {
      ocrRows: screenRows(labels ?? []).map((row) => row.map(([, text]) => text)),
    }),
  }
  return { frame, state, controls, labels, evidence: task.observedEvidence ?? visualEvidence(electron.nativeImage, frame) }
}

async function planNativeDual(task, scene, native, signal, retried = false) {
  const previous = executedActions.get(task.activity)
  const effect = previous && expectedEffect(previous.action)
  const observation = effect && stepEvidence({ action: previous.action, effect, before: previous.scene, current: scene })
  const plan = (requestSignal, stepFeedback = task.stepFeedback) =>
    task.streamActions(
      (onStreamAction, generation) => native({ ...task, stepFeedback, onStreamAction }, scene.frame, generation),
      requestSignal,
      !!previous,
    )
  const visibleState = {
    ...scene.state,
    ...(previous && { lastAction: previous.action.name }),
    ...(control && { latestScreenAttached: true }),
  }
  const retry = async (requestSignal, stepFeedback) => {
    // A delayed UI update can resolve a contradiction. Rebind the reviewer
    // and risk assessment to the fresh frame before using any new proposal.
    const next = { ...task, inputAt: performance.now(), stepFeedback }
    const frame = await observeFrame(next, requestSignal, task.config.speed === 'fast' && !task.config.localOcr)
    requestSignal.throwIfAborted()
    if (frame === scene.frame) return
    next.watchFrame(frame, task.config.speed === 'fast' && !task.config.localOcr)
    const updated = await decisionScene(next, frame, requestSignal)
    decisionScenes.set(task.activity, updated)
    next.controls = updated.controls ?? undefined
    bindReview(next, frame)
    return planNativeDual(next, updated, native, requestSignal, true)
  }
  return planWithGoalCheck({
    verifier: fastGoalVerifier, task, visibleState, image: scene.frame, plan, signal,
    fallback: control && !task.voice && !task.flow
      ? (requestSignal) => verifyScreenGoal(native, task, scene, requestSignal)
      : undefined,
    outcome: previous && { observation, effect, retry, retried },
  })
}

const walkthroughEngine = new GuidedWalkthrough({
  async observe(signal) {
    const frame = await image(signal, true, { hideInk: !control })
    signal.throwIfAborted()
    const hash = digest(frame)
    if (!control) {
      const controls = await request('controls', null, signal)
      signal.throwIfAborted()
      return { frame, hash, controls, state: {} }
    }
    const provider = session.config.mode === 'vision' ? selectModel(config, session.config.modelSlot) : null
    if (provider?.textOnly) {
      const labels = await ocr.scan(frame, signal, config.ocrLang)
      signal.throwIfAborted()
      const ocrRows = screenRows(labels ?? []).map((row) => row.map(([, text]) => text))
      return { frame, hash, labels, state: { ocrRows } }
    }
    return { frame, hash, state: {} }
  },
  async inspect(context, observation, signal) {
    if (session.config.mode !== 'vision') {
      throw Error('桌面多步引导教学需要视觉模型，请先在设置中连接视觉模型')
    }
    if (session.config.modelSlot === 'valen') {
      throw Error('Valen-Decision 仅支持单步定位，多步引导教学请切换到视觉模型')
    }
    const provider = selectModel(config, session.config.modelSlot)
    if (provider.textOnly) {
      const raw = await textPlan(
        provider,
        {
          goal: context.goal,
          config: { ...session.config, guide: true, speed: 'fast', incremental: false },
          history: [],
          memory: [],
          rounds: 1,
          activity: session.task?.activity,
          walkthrough: context,
          controls: observation.controls,
        },
        observation.labels,
        signal,
      )
      signal.throwIfAborted()
      return sanitizeWalkthroughProposal(raw, {
        language: context.language,
        currentStep: context.currentStep ?? null,
      })
    }
    const planner = nativePlanner(session.config.modelSlot, provider)
    return inspectWalkthroughScreen(
      planner,
      {
        goal: context.goal,
        config: session.config,
        activity: session.task?.activity,
        walkthrough: context,
        controls: observation.controls,
      },
      observation,
      signal,
    )
  },
  overlay(a) {
    if (control) {
      mark(a)
      return
    }
    send('walkthroughMark', a)
  },
  async movePanel(a, signal) {
    if (!control) return
    await control.dodgePanelFor(a, signal)
  },
})

const host = {
  timing,
  focusToken,
  focusName: (focus) => control?.driver.focusName?.(focus),
  walkthrough: {
    shouldStart: (text, cfg) =>
      Boolean(cfg?.guide && !(cfg.mode === 'vision' && cfg.modelSlot === 'valen') && isWalkthroughRequest(text)),
    parseRevision: (text) => parseWalkthroughRevision(text),
    isPause: (text) => isWalkthroughPauseCommand(text),
    cancel: (reason) => walkthroughEngine.cancel(reason),
    run: (options) => walkthroughEngine.run(options),
  },
  backgroundSearch: (req, signal, onProgress) => backgroundBrowser.run(req, signal, onProgress),
  async openAddress({ url, edge }, signal) {
    if (session.config.dryRun) throw Error('预演模式下禁止打开外部链接或应用')
    signal.throwIfAborted()
    try {
      if (!edge || process.platform === 'win32') {
        await shell.openExternal(edge ? 'microsoft-edge:' + url : url)
      } else if (process.platform === 'darwin') {
        await promisify(execFile)('/usr/bin/open', ['-b', 'com.microsoft.edgemac', url], { signal, timeout: 10000 })
      } else {
        const browser = spawn('/usr/bin/microsoft-edge', [url], { detached: true, stdio: 'ignore' })
        await once(browser, 'spawn')
        browser.unref()
      }
    } catch {
      signal.throwIfAborted()
      throw Error(edge ? '无法打开 Microsoft Edge，请检查是否已安装' : '无法打开默认浏览器')
    }
  },
  watchPlanning({ frame, compact, initialFocus, ...options }) {
    // Local only. Reuse the speech sampler when active, but require each
    // acquisition to start after the check. Never start a second video feed.
    const baseline = options.baseline ?? targets.describeFrame(frame)
    return watchPlanning({
      ...options,
      intervalMs: stream.active ? 100 : 500,
      initialFocus: initialFocus === undefined ? focusToken() : initialFocus,
      focus: focusToken,
      baseline,
      evidence: (sample) => sample === frame ? baseline : targets.describeFrame(sample),
      // Match the baseline JPEG quality so compression noise cannot move a target.
      read: (signal) => recentImage(signal, compact, performance.now()),
    })
  },
  discardPlan(task) {
    currentDraft(task)?.cancel()
    task.flow?.discardProposal?.()
    decisionScenes.delete(task.activity)
    observedFrames.delete(task.activity)
    if (stream.active) stream.invalidate()
    mark({ name: 'clearPreview' })
  },
  forget: () => ocr.clear(),
  anchors: () => (control ? null : geometry),
  async locate(command, signal) {
    const labels = await ocr.scan(await image(signal), signal, config.ocrLang)
    return resolveLabel(command, labels)
  },
  previewAnnotation(a) {
    if (!control) return
    mark(a)
    if (a?.x != null && a.name !== 'pointer') {
      mark({ name: 'pointer', state: 'aim', x: a.x, y: a.y, preview: true })
    }
  },
  clearPreview() {
    mark({ name: 'clearPreview' })
  },
  hitTest(request, signal) {
    if (!control || !canUseAxCollector(session.config) || !axCollector) {
      return Promise.resolve({ ok: false, reason: 'ax_unavailable' })
    }
    const st = axSessionType()
    const displays = axDisplaysMeta()
    return axCollector.hitTest(
      {
        ...request,
        display: axDisplayMeta(control.display),
        ...(Array.isArray(displays) ? { displays } : {}),
        ...(st ? { sessionType: st } : {}),
        excludePid: process.pid,
      },
      signal,
    )
  },
  controlNumbers(op, signal) {
    if (op === 'hide') return Promise.resolve(controlNumbers.hide('command'))
    if (op === 'toggle') return controlNumbers.toggle(signal)
    return controlNumbers.show(signal)
  },
  resolveControlNumber(cmd, signal) {
    return controlNumbers.resolveNumber(cmd.number, cmd.gesture, signal)
  },
  resolveControlName(cmd, signal) {
    return controlNumbers.resolveByName(cmd.label, cmd.gesture, signal)
  },
  invalidateControlNumbers(reason) {
    controlNumbers.invalidate(reason)
  },
  onControlNumberActionComplete() {
    controlNumbers.onActionComplete()
  },
  async recheck(before, a, signal, compact) {
    mark({ name: 'clearPreview' })
    await control?.dodgePanelFor(a, signal, targetPadding(control.area, before))
    // Approval may have been open for minutes. Clear the overlay, acquire
    // a fresh frame after approval, and fail closed if the target moved.
    // Do not start a new video stream underneath the approval marker.
    // A cached compositor frame may still contain our own overlay.
    session.update('thinking', '正在核对目标…', { checkingTarget: true })
    const strict = !!(a.messageReview || a.review || isAxClick(a))
    for (const ms of [36, 115, 160]) {
      await new Promise((resolve) => setTimeout(resolve, ms))
      signal.throwIfAborted()
      const frame = await image(signal, compact)
      signal.throwIfAborted()
      const current = visualEvidence(electron.nativeImage, frame)
      if (strict ? inspectTarget(before, current, a) : isTargetStable(before, current, a)) return
      if (process.env.SKYDIVE_TIMINGS === '1') {
        const beforeOk = inspectTarget(before, before, a),
          afterOk = inspectTarget(current, current, a)
        console.info('timing', 'targetCheck', Number(beforeOk) * 10 + Number(afterOk))
      }
    }
    throw new StalePlan('target')
  },
  observeLabel: createLabelObserver(observedFrames, (frame, signal) => ocr.scan(frame, signal, config.ocrLang)),
  assessAction: createActionAssessor(async (task, signal) => {
    let scene = decisionScenes.get(task.activity)
    if (!scene) throw Error('没有当前界面，已取消操作')
    if (control && task.inputAt != null && scene.capturedAfter !== task.inputAt) {
      const freshFrame = await recentImage(signal, true, task.inputAt)
      signal.throwIfAborted()
      scene = await decisionScene(task, freshFrame, signal)
      signal.throwIfAborted()
      scene.capturedAfter = task.inputAt
      decisionScenes.set(task.activity, scene)
    }
    const focusName = scene.state?.focusedApp ?? (task.focus != null ? host.focusName(task.focus) : null)
    return { scene, focusName, decide: fastDecider, provider: fastProvider.name }
  }),
  async revalidatePlan(a, task, signal) {
    const planned = decisionScenes.get(task.activity)
    if (!planned?.evidence) return false
    const verifyTarget = !!control && ['click', 'doubleClick', 'rightClick'].includes(a.name)
    mark({ name: 'clearPreview' })
    if (verifyTarget) await control.dodgePanelFor(a, signal, targetPadding(control.area, planned.evidence))
    return revalidateAction({
      planned, action: a, signal, verifyTarget,
      settle: verifyTarget ? [40, 115, 160] : [0],
      async capture(ms = 0) {
        if (ms) await delay(ms, signal)
        const frame = await image(signal, true)
        signal.throwIfAborted()
        return { frame, evidence: visualEvidence(electron.nativeImage, frame), state: { latestScreenAttached: true } }
      },
      // patched (5.2.7z24 revalidate keep): the voice-only decision model returns [] for non-speech questions, so needs_replan is always 'unknown' — only an explicit 'replan' may invalidate the plan
      review: async (current) => {
        const vote = await checkReplan(fastDecider, {
          goal: task.goal, action: a, planned, current, signal, activity: task.activity,
        })
        return vote === 'replan' ? 'replan' : 'keep'
      },
    })
  },
  recordAction(action, task) {
    executedActions.set(task.activity, { action, scene: decisionScenes.get(task.activity) })
  },
  async plan(task, signal) {
    if (task.live) return planLiveProposal(task, signal)
    if (task.config.mode === 'qwen-live') throw Error('请先连接千问实时会话')
    const flow = task.flow && typeof task.flow === 'object' ? task.flow : null
    let feedback
    if (flow) {
      if (flow.issued)
        flow.acknowledge(task.history.at(-1), control ? null : await request('controls', null, signal))
      if (
        !flow.ended &&
        flow.index >= flow.ready &&
        task.priorEvidence &&
        task.history.at(-1)?.name === 'click'
      ) {
        // Verify the click while the user finishes the next clause. A
        // long pause still requires a fresh frame for the next proposal.
        const at = performance.now()
        const observation = observeFrame(task, signal, true).then((frame) => {
          signal.throwIfAborted()
          flow.observed(task.inputAt, signal)
          return frame
        })
        const [sample] = await Promise.all([observation, flow.wait(signal)])
        signal.throwIfAborted()
        if (performance.now() - at <= 110) feedback = sample
      } else await flow.wait(signal)
      if (flow.finalText) task.useGoal(flow.finalText)
      if (flow.tail) {
        // Keep the live axContext getter until observeFrame registers this frame.
        task.goal = flow.tail.goal
        task.history = task.history.slice(flow.tail.offset)
        task.rounds -= flow.tail.offset
      }
    }
    const started = performance.now()
    const previous =
      !control && task.history.length === 1 && task.history[0].name === 'click' ? currentDraft(task, 2) : null
    const provider = selectModel(config, task.config.modelSlot)
    if (task.config.mode === 'vision' && provider.textOnly) {
      const scene = await textScene(signal, task)
      const { controls, labels } = scene
      signal.throwIfAborted()
      const confirmed = previous?.confirm(task.goal, controls)
      if (confirmed) return confirmed
      const prepared = await currentDraft(task)?.match(task.goal, scene, signal)
      signal.throwIfAborted()
      if (prepared) return prepared
      let completion
      if (controls && !task.config.guide && typeof task.goal === 'string') {
        if (!canvasStarts.has(task.activity)) canvasStarts.set(task.activity, controls)
        completion = canvasGoal(task.goal, canvasStarts.get(task.activity))
      }
      timing(control ? 'screenAndOcr' : 'controls', started)
      const start = performance.now()
      const plan = (requestSignal) => textPlan(provider, { ...task, controls, completion }, labels, requestSignal)
      let actions
      if (task.config.verifyGoal && goalVerifier) {
        const visibleState = controls
          ? {
              theme: controls.themeLabel,
              themeNames: paletteNames[controls.selected],
              title: controls.currentTitle,
              favorite: controls.favorite,
              hasAnnotations: controls.hasAnnotations,
            }
          : labels?.length
            ? { ocrRows: screenRows(labels).map((row) => row.map(([, text]) => text)) }
            : null
        const localCompletion = completion ? canvasGoalMet(completion, controls) : undefined
        actions = await planWithGoalCheck({ verifier: goalVerifier, task, visibleState, localCompletion, plan, signal })
      } else actions = await plan(signal)
      timing('inference', start)
      return actions
    }
    const frame =
      feedback ?? (await observeFrame(task, signal, task.config.speed === 'fast' && !task.config.localOcr))
    timing('capture', started)
    signal.throwIfAborted()
    task.watchFrame(frame, task.config.speed === 'fast' && !task.config.localOcr)
    const index = task.history.length
    if (task.verifySelection) {
      const action = task.history.at(-1)
      const verified = await confirmListSelection(fastDecider, {
        label: task.verifySelection, action, signal, activity: task.activity,
        frame: selectionPanels(electron.nativeImage, executedActions.get(task.activity)?.scene?.frame, frame, action),
      })
      if (!verified) throw Error('未能确认目标变化，请检查屏幕')
      const current = targets.describeFrame(await recentImage(signal, true, performance.now()))
      signal.throwIfAborted()
      const options = { allowListUpdate: true }
      if (!current || !compareEvidence(task.priorEvidence, current, action, options).relevant ||
          compareEvidence(task.observedEvidence, current, action, options).relevant)
        throw new StalePlan('settling')
      return [{ name: 'done', text: '已核对选中状态和列表变化' }]
    }
    const previousStep = executedActions.get(task.activity)?.scene?.literalIndex
    const units = control && (!index || previousStep === index - 1) && !requiresSave(task.goal) && literalClicks(task)
    if (units && index === units.length && task.priorEvidence) {
      // A literal click has no implicit business outcome. Require a driver
      // receipt and two consistent observations, never ask for another click.
      const after = performance.now()
      await delay(56, signal)
      const latest = targets.describeFrame(await recentImage(signal, true, after))
      signal.throwIfAborted()
      const last = task.history.at(-1)
      if (!latest || !compareEvidence(task.priorEvidence, latest, last).relevant ||
          compareEvidence(task.observedEvidence, latest, last).relevant)
        throw new StalePlan('settling')
      return [{ name: 'done', text: '已按指令单击 ' + index + ' 次，界面已更新' }]
    }
    const unit = units?.[index]
    const step = unit && { ...task, goal: unit.goal, unit: true, streamTag: true, rounds: 1, history: [] }
    const annotated = step && tagStep(step, unit, frame)
    const scene = task.config.fastDecision ? await decisionScene(task, frame, signal, !!step?.landmarks) : null
    if (scene) decisionScenes.set(task.activity, scene)
    if (step?.landmarks) {
      scene.literalIndex = index
      // Two independent readers: the planner sees numbered controls and
      // the decision model receives the original, unannotated screenshot.
      const read = AbortSignal.any([signal, AbortSignal.timeout(700)])
      step.tagLabels = ocr.scan(frame, read, config.ocrLang).catch(() => null)
      bindReview(step, frame, signal, annotated)
      const run = nativePlanner(task.config.modelSlot, provider)
      timing('numberedStep', started)
      return task.streamActions((onStreamAction, generation) =>
        run({ ...step, onStreamAction }, annotated, generation), signal)
    }
    // A literal click can be acknowledged locally after actual driver
    // dispatch and a persistent change at that location. Do not infer a
    // higher-level outcome (sent, saved, etc.) from a repaint.
    if (
      flow?.confirmedSingle &&
      task.targetUpdated &&
      task.history.length === 1 &&
      task.history[0].name === 'click' &&
      voiceLabel(task.goal)?.gesture === 'click' &&
      !voiceLabel(task.goal).desired &&
      !task.config.instructions
    ) {
      const started = performance.now()
      await new Promise((resolve) => setTimeout(resolve, 54))
      const stable = await recentImage(signal, true, started + 36)
      signal.throwIfAborted()
      const point = task.history[0]
      const second = visualEvidence(electron.nativeImage, stable)
      if (
        compareEvidence(task.priorEvidence, second, point).target &&
        !compareEvidence(visualEvidence(electron.nativeImage, frame), second, point).target
      ) {
        timing('targetConfirmed', started)
        return [{ name: 'done', text: '已单击，目标区域已更新' }]
      }
    }
    if (flow && !flow.tail && (!flow.ended || flow.sequence)) {
      const actions = await unitPlan(task, frame, signal)
      if (actions) return actions
      task = { ...task, goal: flow.tail.goal, history: [], rounds: 1 }
    }
    if (previous?.expected) {
      const confirmed = previous.confirm(task.goal, await request('controls', null, signal))
      signal.throwIfAborted()
      if (confirmed) return confirmed
    }
    const explicitClick = task.config.fastDecision && voiceLabel(task.goal)?.gesture === 'click'
    bindReview({ ...task, controls: scene?.controls }, frame, explicitClick && !task.history.length ? signal : undefined)
    const draft = currentDraft(task)
    if (flow && task.rounds === 1 && task.config.prelocate) {
      const indexed = targets.lookup(task.goal, frame)
      if (indexed) {
        draft?.cancel()
        return indexed.name === 'mark' ? [indexed, { name: 'done', text: '已标注' }] : [indexed]
      }
    }
    if (draft?.route === 'vision' && !(control && task.config.axTree)) {
      const controls = control ? undefined : await request('controls', null, signal)
      const prepared = await draft.match(task.goal, { id: digest(frame), controls }, signal)
      signal.throwIfAborted()
      if (prepared) return prepared
    }
    const inference = performance.now()
    const native = nativePlanner(task.config.modelSlot, provider)
    const axContext = control && task.config.axTree && !scene ? task.axContext : null
    const view = {
      ...task,
      controls: control ? undefined : (scene?.controls ?? geometry),
      axContext: axContext ?? undefined,
    }
    const actions = scene
      ? await planNativeDual(view, scene, native, signal)
      : await task.streamActions(
          (onStreamAction, generation) => native({ ...view, onStreamAction }, frame, generation),
          signal,
        )
    timing('inference', inference)
    return actions
  },
  async perform(a, cfg, signal, assertFocus, beforePress, verifyAx, reportInputProgress) {
    const started = performance.now()
    if (cfg.desktop) {
      if (!control) throw Error('桌面控制已退出')
      mark({ name: 'clearPreview' })
      await control.dodgePanelFor(a, signal)
      const settle = cfg.mode === 'vision' && !cfg.guide && !session.task?.voice && !session.task?.flow
      const focusBefore = settle && a.name === 'click' ? focusToken() : null
      await control.perform(a, cfg, signal, assertFocus, beforePress, verifyAx, reportInputProgress)
      if (settle) {
        const settleMs =
          a.name === 'type' || (a.name === 'key' && (a.key === 'primary+k' || a.key === 'primary+f'))
            ? 120
            : a.name === 'scroll'
              ? 100
              : a.name === 'click' || a.name === 'move' || a.name === 'rightClick'
                ? 100
                : 0
        // Give desktop UI transitions, smooth scrolling, search popovers and dropdown results a brief window to paint.
        if (settleMs) await delay(settleMs, signal)
        // Switching/opening another app (e.g. via Dock or background window click) takes longer to finish painting.
        if (focusBefore != null && focusToken() !== focusBefore) await delay(140, signal)
      }
      if (stream.active) stream.invalidate()
      timing(a.name === 'scroll' ? `scroll(dy=${a.dy ?? 0},dx=${a.dx ?? 0})` : a.name, started)
      return
    }
    await request('perform', { action: a, speed: cfg.speed }, signal)
    timing(a.name, started)
  },
  preview(a) {
    control?.rememberTarget(a)
    if (a.x != null) {
      mark({
        name: 'mark',
        x: a.x,
        y: a.y,
        shape: 'circle',
        width: 42,
        height: 60,
        color: 'amber',
        label: '待确认',
        preview: true,
      })
      mark({ name: 'pointer', state: 'aim', x: a.x, y: a.y, preview: true })
    }
  },
  cancel(reason) {
    // Retire queued audio too: a question decoded after the correction
    // deadline must not start a new task on an idle session.
    if (reason === 'timeout' && session.task?.awaitingRevision && (mic || ptt.isActive())) stopMic('revision-timeout')
    backgroundBrowser.cancel()
    workflowRunner?.cancelPendingParams()
    session.task?.flow?.cancel?.()
    const draft = turns.current?.draft
    if (draft && session.task?.activity === draft.activity) draft.cancel()
    control?.release()
    mark({ name: 'clearPreview' })
    send('cancel')
  },
  exit: exitControl,
}

function resetBargeInOnset() {
  if (bargeInOnset) bargeInOnset = new VoiceOnset()
}

function stopSpeaking(reason = 'manual') {
  resetBargeInOnset()
  const stopped = audio.stopOutput(reason)
  return tts.stop(reason) || stopped
}

function preferredWarmSpeed() {
  return standby ? 'fast' : session.config.speed
}

// Preload local recognizer weights in the background without opening the mic
// or requesting audio capture permissions.
function warmSpeech(speed = preferredWarmSpeed()) {
  const active = activeSpeechConfig(speed)
  if (
    !speechWarmupEnabled ||
    mic ||
    testingMic ||
    voiceTest.active ||
    !win ||
    win.isDestroyed() ||
    !win.isVisible() ||
    win.isMinimized() ||
    !active.ready
  )
    return false
  const started = performance.now()
  return speech.warm({
    path: active.path,
    speed: active.speed,
    pack: active.pack,
    language: active.language,
    onWarm: () => timing('speechWarm', started),
    onError: () => {},
  })
}

function activeLive() {
  return sharedLive || openaiRealtime
}

function speakState(state) {
  // A review can arrive while the user is already speaking. Playing it
  // would flush the decoder and release the pending guard on TTS start.
  if (activeLive() || ptt.isActive() || turns.acoustic) return
  if (!['done', 'error', 'review'].includes(state.phase)) {
    stopSpeaking('session-' + state.phase)
    return
  }
  void tts.speakStatus(state, win)
}

function escapeSession() {
  if (selecting) return
  stopLive('escape')
  stopSpeaking('escape')
  stopMic('escape')
  session.escape()
}

const guideEscape = createGuideEscape(globalShortcut, escapeSession)
let panelRefresh
function checkPanelOrder(repair) {
  if ((!control && !standby) || selecting || trayController?.isHidden()) return
  try {
    repair(win)
  } catch (error) {
    console.warn('Panel z-order refresh failed', error.message)
  }
}

function refreshPanelOrder() {
  if (process.platform !== 'win32' || (!control && !standby) || panelRefresh) return
  // Defer until the native focus/overlay transition has completed.
  panelRefresh = setTimeout(() => {
    panelRefresh = null
    checkPanelOrder(raiseWindowsPanel)
  }, 35)
}

const session = new Session(host, (state) => {
  // Raise the panel without stealing focus. Enter in the prompt accepts a
  // review, so a key intended for the target app must stay with that app.
  if (['review', 'paused', 'done', 'error'].includes(state.phase)) refreshPanelOrder()
  const needsEscape = control && !control.capabilities.keyState && state.walkthrough?.active && !state.walkthrough.paused
  const registered = guideEscape(needsEscape)
  if (needsEscape && !registered) state = { ...state, walkthrough: { ...state.walkthrough, escapeUnavailable: true } }
  if (state.phase === 'paused') targets.clear()
  if (state.checkingTarget || !['thinking', 'running'].includes(state.phase)) stream.stop()
  else if (state.phase === 'thinking' && session.task?.flow && typeof session.task.flow === 'object') startStream(turns.current)
  speakState(state)
  // Growing the panel before the fresh screenshot would invalidate a valid
  // draft by changing the mask. Only the first planning status stays inline.
  const draft = control && state.phase === 'thinking' && session.task && currentDraft(session.task)
  send(
    'state',
    draft?.route === 'vision' && (draft.job?.scene || session.task.flow?.lookup)
      ? { ...state, compactVoice: true }
      : state,
  )
})

const overlayCaptureGuard = createOverlayCaptureGuard({
  isAlive: () => Boolean(overlay && !overlay.isDestroyed()),
  clearPointer: () => mark({ name: 'pointer', state: 'clear', preview: true }),
  hideWindow() {
    overlay.webContents.send('mark', { name: 'overlayVisibility', hidden: true })
    overlay.setOpacity?.(0)
    overlay.hide?.()
  },
  restoreWindow() {
    overlay.webContents.send('mark', { name: 'overlayVisibility', hidden: false })
    overlay.setOpacity?.(1)
    overlay.showInactive?.()
    refreshPanelOrder()
  },
})

let overlayReady = false
let pendingOverlayMarks = []

function mark(a) {
  if (!a || typeof a !== 'object') return
  overlayCaptureGuard.noteMark(a)
  if (!overlay || overlay.isDestroyed()) return
  if (overlayReady) {
    overlay.webContents.send('mark', a)
  } else {
    if (a.name === 'clear') pendingOverlayMarks = [a]
    else if (a.name === 'clearPreview')
      pendingOverlayMarks = pendingOverlayMarks.filter((item) => !item.preview && item.name !== 'pointer')
    else if (a.name === 'clearControlNumbers')
      pendingOverlayMarks = pendingOverlayMarks.filter((item) => item.name !== 'controlNumbers')
    else pendingOverlayMarks.push(a)
  }
}

function shouldRunWorkflow(text) {
  return workflowRunner && !session.isFollowUp(text) && parseWorkflowTrigger(text)
}

// Only opt-in OCR can use a speculative frame. Neither the partial text
// nor its coordinates are sent to a planner or an input driver.
const preview = new DuplexPreview({
  focus: () => (mic && session.config.localOcr && !['review', 'paused'].includes(session.state.phase) ? focusToken() : null),
  scan: async (signal) => ocr.scan(await image(signal), signal, config.ocrLang),
  mark,
  clear: () => mark({ name: 'clearPreview' }),
})
const turns = new SpeechTurns({
  preview,
  prepare: prepareSpeech,
  holdInput: (owner) => session.holdVoiceInput(owner),
  onBargeIn: (reason) => stopSpeaking('voice-' + reason),
  isEcho: (text) => tts.isEcho(text),
  followUpOwner: (text, fragment) => (fragment || session.isFollowUp(text)) && session.task,
  expireSpeech() {
    speech.flush?.()
    turns.submit('', 'unknown')
  },
  onDiscard: answerDiscardedQuestion,
  classify() {
    if (!session.config.fastDecision) return null
    const id = 'utterance-' + ++utteranceId
    const started = performance.now()
    const task = session.task
    const openedAgo = Math.round(started - openedMicAt)
    openedMicAt = -Infinity
    return async (text, final, signal, activity, readPartial) => {
      // patched (5.2.7z19 voice final only): partial transcripts never reach the decision model or start the voice flow — only the ASR endpoint (end of sentence) is classified
      if (!final) return 'unknown'
      const captured = Math.round(performance.now() - started)
      if (session.state.phase === 'paused') return 'background'
      const input = speechEvidence({
        id, text, final, captured, openedAgo, fullText: readPartial?.(),
        decision: Math.round(performance.now() - started),
        task: task === session.task ? task : null,
        phase: session.state.phase,
      })
      const result = await decideSpeech(fastDecider, input, signal, activity)
      const route = routeSpeech(result, {
        justOpened: openedAgo <= 8000,
        explicitRevision: final && !!task && /^(?:改口\s*[:：]?\s*\S|revise\s*[:：]\s*\S)/i.test(text),
      })
      if (['revise', 'pause', 'stop'].includes(route) && (!task || task !== session.task))
        return 'unknown'
      if (route === 'resume') return 'unknown'
      return route
    }
  },
  createFlow(turn) {
    const settings = session.config
    if (!settings.continuous || !turn.draft || (settings.fastDecision && session.task)) return
    startStream(turn)
    return new VoiceFlow({
      config: settings,
      focus: () => (control ? focusToken() : 'canvas'),
      canLocate: (unit) => {
        const current = stream.peek({ maxAge: 900 })
        return current && targets.matchesFrame(unit.goal, current.frame)
      },
      timing,
      prime: (after) => stream.prime({ after, maxAge: 110 }),
      async prepare(unit, signal, after) {
        if (!control || settings.guide || settings.modelSlot !== 'deepseek' || unit.desired) return
        const rolling = after !== undefined
        if (rolling) {
          if (!stream.active || session.task?.flow !== turn.flow) return
          await stream.read(signal, { after, maxAge: 110 })
          signal.throwIfAborted()
          if (session.task?.flow !== turn.flow || turn.flow.closed || turn.flow.hold) return
        } else if (turn.draft.spent || session.task) return
        const current = stream.peek({ after, maxAge: rolling ? 110 : 800 })
        if (!current || current.focus !== turn.flow.origin ||
            (settings.prelocate && targets.matchesFrame(unit.goal, current.frame))) return
        const draft = {
          goal: unit.goal,
          rounds: 1,
          config: settings,
          history: [],
          memory: [],
          voice: true,
          unit: true,
          activity: turn.draft.activity,
        }
        const frame = tagStep(draft, unit, current.frame)
        if (!draft.landmarks) return
        if (!rolling) turn.draft.spent = true
        else {
          timing('rollingStart', turn.start)
          turn.flow.stage('preparing')
        }
        const plan = nativePlanner(settings.modelSlot, selectModel(config, settings.modelSlot))
        const verify = settings.brain === 'dual' &&
          visualReviewer(plan, draft, frame, settings.fastDecision ? undefined : signal, timing)
        const reviewer = settings.brain === 'dual' && (settings.fastDecision
          ? decisionReviewer(fastDecider, draft, current.frame, undefined, verify, undefined, signal, timing)
          : verify)
        const request = rolling ? AbortSignal.any([signal, AbortSignal.timeout(2200)]) : signal
        const proposal = plan(draft, frame, request).then(
          (actions) => ({ actions }),
          (error) => ({ error }),
        )
        return { hash: current.hash, proposal, reviewer }
      },
      start(text) {
        if (turn !== turns.current || !mic || turn.committed) return turn.flow.cancel()
        turn.draft.cancel()
        session.submit(text, { voice: true, voiceActivity: turn.draft.activity, flow: turn.flow })
      },
      stop: () => session.stop('指令已更改，请核对已执行的步骤'),
      stage: (value) => send('voiceStage', value),
    })
  },
  incomplete: (turn) => {
    if (turn.assess) send('transcript', { text: '请再说一遍，或输入完整指令', final: true, hint: true })
    else session.stop('指令不完整，请补充')
  },
  timing,
  takeover: () => {
    session.takeOver('正在听你的新指令')
  },
  transcript: (text, final) => send('transcript', { text, final }),
  submit: (text, route) => {
    if (route === 'pause') return session.takeOver('语音暂停')
    if (route === 'stop') return session.stop()
    if (route === 'unknown') {
      send('voiceStage', '')
      send('transcript', { text: '请再说一遍，或输入完整指令', final: true, hint: true })
      return
    }
    const draft = turns.current?.draft
    const flow = turns.current?.flow
    const commandText = flow?.finalText || text
    if (shouldRunWorkflow(commandText)) {
      draft?.cancel()
      flow?.cancel?.()
      try {
        workflowRunner.handleCommand(commandText, { voice: true })
      } catch (e) {
        send('error', e.message)
      }
      return
    }
    const result = session.submit(commandText, {
      voice: true,
      voiceActivity: draft?.activity,
      flow,
      route,
    })
    if (draft && session.task?.activity !== draft.activity) draft.cancel()
    return result
  },
  stop: () => session.stop(),
})

// Discarded speech may explain a pause but must never complete an edit.
function answerDiscardedQuestion(reason, text) {
  if (reason === 'cancelled') return session.answerDiscardedQuestion(text)
}

const ptt = new PttSession({
  session,
  onPartial: (text) => send('transcript', { text, final: false, ptt: true }),
  onCommit: (text) => {
    send('voiceStage', '')
    send('transcript', { text: '', final: true, ptt: true })
    if (shouldRunWorkflow(text)) {
      try {
        workflowRunner.handleCommand(text, { voice: true })
      } catch (e) {
        send('error', e.message)
      }
      return
    }
    session.submit(text, { voice: true })
  },
  onDiscard: (reason, text) => {
    send('voiceStage', '')
    const answer = answerDiscardedQuestion(reason, text)
    if (answer) {
      send('transcript', { text: '', final: true, ptt: true })
      return answer
    }
    const hint =
      reason === 'incomplete'
        ? '语音指令不完整，未执行，请按住重新说完整指令'
        : reason === 'cancelled'
          ? '已取消语音输入'
          : ''
    send('transcript', { text: hint, final: true, hint: Boolean(hint), ptt: true })
  },
  onCancel: () => {
    send('voiceStage', '')
    send('transcript', { text: '', final: true, ptt: true })
  },
})

function liveRegionKey() {
  const r = session.config.region
  return r ? `${r.displayId ?? ''}:${r.x},${r.y},${r.width}x${r.height}` : 'full'
}

function stopLiveFrameLoop() {
  if (liveFrameTimer) {
    clearInterval(liveFrameTimer)
    liveFrameTimer = null
  }
  liveFrameController?.abort()
  liveFrameController = null
}

async function captureLiveFrame(force = false) {
  const live = activeLive()
  if (!live?.ready || !live.screenSharing || !control) return
  if (liveFrameController) {
    if (!force) return
    liveFrameController.abort()
  }
  if (live.protocol && !live.protocol.acceptsFrame()) return
  const turnId = live.turnId
  const controller = (liveFrameController = new AbortController())
  try {
    control.assertDisplay()
    const beforeFocus = focusToken()
    const frame = await image(controller.signal, true)
    const afterFocus = focusToken()
    if (controller.signal.aborted || activeLive() !== live || !live.ready || !live.screenSharing) return
    if (beforeFocus !== afterFocus || turnId !== live.turnId) return
    const evidence = visualEvidence(electron.nativeImage, frame)
    return live.sendFrame(frame, {
      displayId: control.display.id,
      regionKey: liveRegionKey(),
      focusToken: afterFocus,
      evidence,
      reliable: Boolean(evidence),
      force,
    })
  } catch {
    if (!controller.signal.aborted && activeLive() === live && live.screenSharing) {
      live.notifyDisplayChanged()
      stopLiveFrameLoop()
    }
  } finally {
    if (liveFrameController === controller) liveFrameController = null
  }
}

function startLiveFrameLoop() {
  stopLiveFrameLoop()
  void captureLiveFrame(true)
  liveFrameTimer = setInterval(() => {
    void captureLiveFrame(false)
  }, activeLive().frameIntervalMs)
  liveFrameTimer.unref?.()
}

async function planLiveProposal(task, signal) {
  signal.throwIfAborted()
  const live = task.live
  const active = activeLive()
  if (task.rounds === 1) {
    if (!active?.isCallCurrent(live)) {
      throw Error('实时语音轮次已失效，已取消操作')
    }
    const hasInput = live.actions.some((a) => !visibleOnly.has(a.name))
    if (hasInput && task.config.mode === 'local') {
      throw Error('纯本地模式下禁止通过云端 Live 执行桌面输入')
    }
    if (hasInput && (!control || !active.screenSharing)) {
      throw Error('未开启画面共享，禁止执行桌面输入')
    }
    if (control) {
      const frame = await observeFrame(task, signal, true)
      signal.throwIfAborted()
      if (
        hasInput &&
        (!live.frameContext?.reliable ||
          live.frameContext.displayId !== control.display.id ||
          live.frameContext.regionKey !== liveRegionKey())
      ) {
        throw Error('无法可靠绑定当前观察帧，已禁用桌面输入')
      }
      if (hasInput) {
        if (live.frameContext.focusToken !== undefined && focusToken() !== live.frameContext.focusToken) {
          throw Error('无法确认目标窗口，已取消输入')
        }
        const currentEvidence = task.observedEvidence ?? visualEvidence(electron.nativeImage, frame)
        if (!live.frameContext.evidence || !currentEvidence) {
          throw Error('无法可靠绑定当前观察帧，已禁用桌面输入')
        }
        for (const a of live.actions) {
          if (visibleOnly.has(a.name) || a.name === 'move') continue
          if (a.x != null && a.y != null && !isTargetStable(live.frameContext.evidence, currentEvidence, a)) {
            throw Error('目标已变化，请重新下令')
          }
          if (
            a.x2 != null &&
            a.y2 != null &&
            !isTargetStable(live.frameContext.evidence, currentEvidence, { x: a.x2, y: a.y2 })
          ) {
            throw Error('目标已变化，请重新下令')
          }
        }
        const firstInput = live.actions.find((a) => !visibleOnly.has(a.name) && a.name !== 'move')
        if (firstInput && compareEvidence(live.frameContext.evidence, currentEvidence, firstInput).body) {
          throw Error('目标已变化，请重新下令')
        }
      }
      task.watchFrame(frame, true)
      if (task.config.fastDecision) {
        const scene = await decisionScene(task, frame, signal)
        signal.throwIfAborted()
        decisionScenes.set(task.activity, scene)
      }
      if (task.config.brain === 'dual' && !task.config.guide) {
        bindReview(task, frame, signal)
      }
    }
    const out = live.actions.map((a) => ({ ...a }))
    if (!hasInput && out.at(-1)?.name !== 'done') {
      out.push({ name: 'done', text: '已标注' })
    }
    return out
  }
  // Post-action observation round: let Session verify screen change before done.
  if (control) {
    await observeFrame(task, signal, true)
    signal.throwIfAborted()
  }
  return [{ name: 'done', text: '已完成实时语音操作' }]
}

function stopLive(reason = 'closed') {
  liveRun++
  stopLiveFrameLoop()
  const live = activeLive()
  sharedLive = null
  openaiRealtime = null
  const hadLiveMic = liveMic
  liveMic = false
  audio.releaseInput('shared-live')
  audio.releaseInput('openai-realtime')
  audio.stopOutput(reason)
  send('liveAudioStop', { reason })
  if (live) live.close(reason)
  if (session.task?.live) session.stop(undefined, reason)
  if (hadLiveMic) send('endMic')
  send('liveState', {
    provider: null,
    state: 'disconnected',
    ready: false,
    screenSharing: false,
    speaking: false,
    micActive: false,
  })
}

async function startLive(options = {}) {
  if (options?.consent !== true) throw Error('请先确认实时会话数据共享说明')
  if (session.config.mode === 'qwen-live' && options.provider !== 'qwen') throw Error('当前桌面仅允许千问实时连接')
  const provider = options.provider || 'gemini'
  if (provider === 'openai') {
    if (options?.consent !== true) throw Error('请先确认 OpenAI Realtime 数据共享说明后再开启')
    const apiKey = resolveOpenAiRealtimeApiKey(config)
    if (!apiKey) throw Error('OpenAI Realtime 需要先配置官方 OpenAI API 密钥')
    const model = options?.model
      ? normalizeOpenAiRealtimeModel(options.model, apiKey)
      : config.openaiRealtimeModel
    if (!model) throw Error('OpenAI Realtime 模型名称无效')
    const voice = options?.voice
      ? normalizeOpenAiRealtimeVoice(options.voice)
      : config.openaiRealtimeVoice
    stopLive('restarting')
    const run = liveRun
    const allowed = process.platform !== 'darwin' || await systemPreferences.askForMediaAccess('microphone')
    if (run !== liveRun) return null
    if (!allowed) throw Error('麦克风权限未开启')
    audio.claimInput({
      id: 'openai-realtime',
      stop: (reason) => stopLive(reason),
    })
    const live = (openaiRealtime = new OpenAiRealtimeSession(
      {
        apiKey,
        model,
        voice,
        inputSampleRate: LIVE_INPUT_SAMPLE_RATE,
        tagFrame: (frame, id) => tagLiveFrame(electron.nativeImage, frame, id),
      },
      {
        onState(status) {
          if (openaiRealtime === live) send('liveState', { provider: 'openai', ...status })
        },
        onAudioChunk(chunk) {
          if (openaiRealtime !== live) return
          audio.claimOutput({
            id: 'openai-realtime-audio',
            stop: (reason) => send('liveAudioStop', { reason }),
          })
          send('liveAudioChunk', chunk)
        },
        onStopAudio(reason, playback) {
          if (playback) {
            audio.releaseOutput('openai-realtime-audio')
            return request('stopLiveAudio', playback, AbortSignal.timeout(500))
          }
          if (audio.outputOwner?.id === 'openai-realtime-audio') audio.stopOutput(reason)
          else send('liveAudioStop', { reason })
        },
        onTranscript(entry) {
          if (openaiRealtime === live) send('liveTranscript', { provider: 'openai', ...entry })
        },
        onText(entry) {
          if (openaiRealtime === live) send('liveTranscript', { provider: 'openai', role: 'model', ...entry })
        },
        onProposeActions(entry) {
          if (openaiRealtime !== live || !live.isCallCurrent(entry)) {
            return { status: 'cancelled', reason: 'stale_turn', executed: false }
          }
          return submitRealtimeProposal(session, entry)
        },
        onError(reason) {
          if (openaiRealtime === live) send('error', reason)
        },
        onClose() {
          if (openaiRealtime !== live) return
          openaiRealtime = null
          stopLiveFrameLoop()
          const hadMic = liveMic
          liveMic = false
          audio.releaseInput('openai-realtime')
          audio.stopOutput('disconnected')
          send('liveAudioStop', { reason: 'disconnected' })
          if (hadMic) send('endMic')
        },
      },
    ))
    try {
      await live.connect()
      if (openaiRealtime !== live) return null
      liveMic = true
      live.setMicActive(true)
      return { sampleRate: LIVE_INPUT_SAMPLE_RATE, provider: 'openai', ...live.status() }
    } catch (e) {
      if (openaiRealtime === live) stopLive('connect_failed')
      throw e
    }
  }
  const settings = liveOptions(config, options, electron.nativeImage, captureLiveFrame)
  const needsMic = !settings.protocol || settings.protocol.inputMode === 'microphone'
  stopLive('restarting')
  const run = liveRun
  const allowed = !needsMic || process.platform !== 'darwin' || await systemPreferences.askForMediaAccess('microphone')
  if (run !== liveRun) return null
  if (!allowed) throw Error('麦克风权限未开启')
  if (needsMic) {
    audio.claimInput({
      id: 'shared-live',
      stop: (reason) => stopLive(reason),
    })
  }
  const live = (sharedLive = new LiveSession(
    settings,
    {
      onState(status) {
        if (sharedLive === live) send('liveState', { provider, ...status })
      },
      onAudioChunk(chunk) {
        if (sharedLive !== live) return
        audio.claimOutput({
          id: 'shared-live-audio',
          stop: (reason) => send('liveAudioStop', { reason }),
        })
        send('liveAudioChunk', chunk)
      },
      onStopAudio(reason) {
        if (audio.outputOwner?.id === 'shared-live-audio') audio.stopOutput(reason)
        else send('liveAudioStop', { reason })
      },
      onTranscript(entry) {
        if (sharedLive === live) send('liveTranscript', { provider, ...entry })
      },
      onText(entry) {
        if (sharedLive === live) send('liveTranscript', { provider, role: 'model', ...entry })
      },
      onProposeActions(entry) {
        if (sharedLive !== live || !live.isCallCurrent(entry)) {
          return { status: 'cancelled', reason: 'stale_turn', executed: false }
        }
        return submitLiveProposal(session, entry)
      },
      onError(reason) {
        if (sharedLive === live) send('error', reason)
      },
      onClose() {
        if (sharedLive !== live) return
        sharedLive = null
        stopLiveFrameLoop()
        const hadMic = liveMic
        liveMic = false
        audio.releaseInput('shared-live')
        audio.stopOutput('disconnected')
        send('liveAudioStop', { reason: 'disconnected' })
        if (hadMic) send('endMic')
      },
    },
  ))
  try {
    await live.connect()
    if (sharedLive !== live) return null
    liveMic = needsMic
    live.setMicActive(needsMic)
    return { sampleRate: needsMic ? LIVE_INPUT_SAMPLE_RATE : null, provider, ...live.status() }
  } catch (e) {
    if (sharedLive === live) stopLive('connect_failed')
    throw e
  }
}

function setLiveScreenShare(options = {}) {
  const live = activeLive()
  const enabled = options?.enabled === true
  if (!enabled) {
    stopLiveFrameLoop()
    live?.setScreenSharing(false, 'user_stopped')
    return live?.status() ?? { provider: null, state: 'disconnected', ready: false, screenSharing: false }
  }
  if (options?.consent !== true) throw Error('请先确认共享选区画面说明后再开启')
  if (!live?.ready) throw Error('请先开启实时语音连接')
  if (!control) throw Error('请先开启桌面控制或桌面标注，再开启画面共享')
  if (session.config.mode === 'local' && !session.config.guide) {
    throw Error('纯本地模式下禁止开启云端画面共享，请切换到视觉模式或开启仅标注模式')
  }
  live.setScreenSharing(true)
  startLiveFrameLoop()
  return { provider: live === openaiRealtime ? 'openai' : 'gemini', ...live.status() }
}

function stopMic(reason = 'mic-stop') {
  voiceTest.stop()
  testingMic = false
  stopSpeaking(reason)
  audio.releaseInput('local-mic')
  // A global hold can be starting while we retire a panel hold or toggle mic.
  const pttId = ptt.currentId()
  ptt.cancel(reason)
  void globalPttController?.cancel(reason, pttId)
  targets.clear()
  stream.stop()
  if (session.task?.flow && typeof session.task.flow === 'object' && session.controller) {
    if (reason === 'mic-restart' || session.voiceHold) session.takeOver()
    else session.stop()
  }
  turns.reset()
  mic = false
  openedMicAt = -Infinity
  onset = null
  bargeInOnset = null
  ++voiceRun
  speech.stop()
  send('endMic')
  trayController?.refreshMenu()
}

// A local decoder can still have queued PCM before the first partial.
function supersedeSpeech({ pause = false } = {}) {
  // stopMic ends running continuous voice tasks. Retire the controller
  // first when the user is keeping this task for a question or takeover.
  if (pause && session.task?.flow) session.takeOver()
  stopSpeaking('superseded')
  if (mic || ptt.isActive()) return stopMic('superseded')
  targets.clear()
  stream.stop()
  turns.reset()
}

function dispose({ keepSpeech = false } = {}) {
  pendingPortal?.abort()
  pendingPortal = null
  backgroundBrowser.cancel()
  void globalPttController?.cancel('dispose')
  stopLive('dispose')
  audio.stopAll('dispose')
  stopMic('dispose')
  if (!keepSpeech) speech.close()
  session.forget()
  closeCodexRuntime()
  controlNumbers.invalidate('scope_changed')
  closeAxCollector()
  control?.close()
  control = null
  if (overlay && !overlay.isDestroyed()) overlay.destroy()
  overlay = null
  overlayReady = false
  pendingOverlayMarks = []
  overlayCaptureGuard.reset()
}

// Reopening the window must never restore desktop sharing or an unfinished task.
function suspendCaptureAndBridge(reason = 'tray-hide') {
  const wasDesktop = !!control
  if (selecting && !selecting.isDestroyed?.()) selecting.destroy()
  if (trayController?.isHidden() || reason === 'quit') {
    bridge?.suspendDesktop?.('应用已隐藏到托盘，桌面访问已暂停，请重新唤出并授权桌面共享')
  } else {
    bridge?.abortDesktop?.('系统休眠或锁屏，桌面访问已暂停，请重新授权桌面共享')
  }
  dispose()
  if (wasDesktop && reason !== 'quit' && win && !win.isDestroyed()) makeStudio()
  session.config = { ...defaults }
  send('configured', session.config)
  if (reason === 'power-suspend') send('powerSuspend')
}

function exitDesktopForDisplay(message) {
  if (!control && !pendingPortal) return
  activeLive()?.notifyDisplayChanged()
  closeSession()
  send('error', message)
}

function exitControl() {
  if (control && process.platform === 'darwin' && trayController.hideToTray('exit-desktop')) return
  closeSession()
}

function closeSession() {
  stopLive('exit')
  if (control) {
    configure({ ...defaults }).catch((e) => send('error', e.message))
  } else if (trayController?.status().trayEnabled) {
    trayController.hideToTray('close-session')
  } else {
    dispose()
    session.config = { ...defaults }
    send('configured', session.config)
    if (shouldMinimizeOnClose(process.platform, shortcut, voiceShortcut, false)) win.minimize()
    else win.hide()
  }
}

function fault(reason) {
  stopLive('fault')
  stopMic()
  session.stop(reason)
  send('error', reason)
}

function checkDesktopStart() {
  assertScreenUnlocked(electron.powerMonitor, process.platform === 'darwin' ? macScreenLocked : undefined)
}

async function chooseRegion(options) {
  if (selecting) return
  checkDesktopStart()
  stopMic()
  session.cancelAnswer()
  if (session.task?.walkthrough) {
    session.stop('正在切换共享区域，引导教学已停止', 'region-picker')
  } else {
    session.takeOver()
  }
  controlNumbers.invalidate('area_changed')
  const request = typeof options === 'string' ? { language: options } : (options ?? {})
  const display = resolveDisplay(screen, request.displayId ?? null)
  const picker = (selecting = new BrowserWindow({
    ...display.bounds,
    frame: false,
    transparent: true,
    hasShadow: false,
    show: false,
    resizable: false,
    skipTaskbar: true,
    enableLargerThanScreen: true,
    webPreferences: prefs('picker.cjs'),
  }))
  restrict(picker)
  picker.setBounds(display.bounds)
  picker.setAlwaysOnTop(true, 'screen-saver')
  const lang = request.language === 'zh' ? 'zh' : request.language === 'es' ? 'es' : 'en'
  const result = Promise.withResolvers()
  function onSelect(event, region) {
    if (event.sender !== picker.webContents || event.senderFrame !== picker.webContents.mainFrame) return
    const current = findDisplayById(screen, display.id)
    if (region && sameDisplayMetrics(current, display)) {
      try {
        viewport(current.bounds, region)
        result.resolve({
          ...region,
          displayId: current.id,
          scale: current.scaleFactor,
          screenWidth: current.bounds.width,
          screenHeight: current.bounds.height,
          screenX: current.bounds.x,
          screenY: current.bounds.y,
        })
      } catch {
        result.resolve(null)
      }
    }
    picker.destroy()
  }
  ipcMain.on('selection', onSelect)
  picker.once('closed', () => {
    ipcMain.off('selection', onSelect)
    selecting = null
    result.resolve(null)
    if (!win.isDestroyed()) win.show()
  })
  picker.webContents.on('render-process-gone', () => picker.destroy())
  try {
    const query = { lang, ...(request.label ? { display: String(request.label).slice(0, 80) } : {}) }
    await picker.loadFile(join(root, 'ui/select.html'), { query })
    if (!picker.isDestroyed()) {
      checkDesktopStart()
      win.hide()
      picker.setBounds(display.bounds)
      picker.show()
      picker.focus()
    }
    return await result.promise
  } finally {
    if (!picker.isDestroyed()) picker.destroy()
  }
}

// The floating panel keeps ONE size for the whole task: resizing it on every status update
// changed which screen pixels the panel covered and made the planner's coordinates look unstable.
const PANEL_FIXED_HEIGHT = 245

function positionPanel(height, display = control?.display ?? screen.getPrimaryDisplay()) {
  const { workArea } = display
  const width = Math.min(510, workArea.width)
  win.setMinimumSize(300, 60)
  win.setResizable(false)
  win.setAlwaysOnTop(true, 'floating')
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  win.setBounds({
    x: workArea.x + (process.platform === 'darwin'
      ? Math.round((workArea.width - width) / 2)
      : Math.max(0, workArea.width - width - 16)),
    y: workArea.y + 14,
    width,
    height: Math.min(PANEL_FIXED_HEIGHT, workArea.height),
  })
}

function makePanel() {
  standby = false
  positionPanel(144, control.display)
  overlay = new BrowserWindow({
    ...control.area,
    frame: false,
    transparent: true,
    focusable: false,
    hasShadow: false,
    skipTaskbar: true,
    show: false,
    enableLargerThanScreen: true,
    webPreferences: prefs('overlay.cjs'),
  })
  restrict(overlay)
  overlay.setBounds(control.area)
  if (process.platform === 'darwin' || process.platform === 'win32') {
    overlay.setContentProtection?.(true)
  }
  overlay.setIgnoreMouseEvents(true, { forward: true })
  overlay.setAlwaysOnTop(true, 'pop-up-menu')
  overlay.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  const currentOverlay = overlay
  overlayReady = false
  pendingOverlayMarks = []
  currentOverlay.loadFile(join(root, 'ui/overlay.html')).then(() => {
    if (overlay === currentOverlay && !currentOverlay.isDestroyed()) {
      currentOverlay.setBounds(control.area)
      currentOverlay.showInactive()
      refreshPanelOrder()
      overlayReady = true
      const queued = pendingOverlayMarks
      pendingOverlayMarks = []
      for (const item of queued) currentOverlay.webContents.send('mark', item)
    }
  }).catch(() => {})
}

function makeStudio(surface) {
  standby = false
  const area = screen.getPrimaryDisplay().workArea
  const intro = surface === 'intro'
  const width = Math.min(intro || surface === 'tools' ? 506 : surface === 'models' ? 620 : 1120, area.width)
  const height = Math.min(intro ? 540 : surface === 'tools' ? 390 : 820, area.height)
  win.setAlwaysOnTop(false)
  win.setVisibleOnAllWorkspaces(false)
  win.setResizable(true)
  win.setMinimumSize(Math.min(680, width), Math.min(620, height))
  win.setBounds({
    x: area.x + Math.round((area.width - width) / 2),
    y: area.y + Math.round((area.height - height) / 2),
    width,
    height,
  })
}

async function configure(options, notify = true) {
  const settings = configureExecution(options, config, deciders, app.isPackaged)
  const { region } = settings
  const targetDisplay = settings.desktop
    ? resolveDisplay(screen, settings.displayId ?? region?.displayId ?? null)
    : null
  if (targetDisplay) settings.displayId = targetDisplay.id
  if (region) {
    if (
      String(targetDisplay.id) !== String(region.displayId) ||
      targetDisplay.scaleFactor !== region.scale ||
      targetDisplay.bounds.width !== region.screenWidth ||
      targetDisplay.bounds.height !== region.screenHeight ||
      (region.screenX != null && targetDisplay.bounds.x !== region.screenX) ||
      (region.screenY != null && targetDisplay.bounds.y !== region.screenY)
    )
      throw Error('请重新框选屏幕区域')
    viewport(targetDisplay.bounds, region)
  }
  const wasDesktop = !!control
  dispose({ keepSpeech: true })
  let effectiveSettings = settings
  let portal
  let pending
  try {
    if (settings.desktop) {
      checkDesktopStart()
      if (process.platform === 'linux' && isWaylandSession() && !settings.dryRun) {
        pendingPortal = pending = new AbortController()
        portal = await openWaylandPortal(electron, targetDisplay, {
          signal: pending.signal,
          expectedDisplayId: targetDisplay.id,
          guide: settings.guide,
          emergencyStopAvailable: hasVerifiedWaylandEmergencyStop(process.env, Boolean(shortcut)),
        })
        pending.signal.throwIfAborted()
        pendingPortal = null
        if (!sameDisplayMetrics(targetDisplay, portal.display)) throw Error('显示器已变化，请重新选择屏幕')
      }
      control = new Control(electron, win, {
        dryRun: settings.dryRun,
        localAx: settings.localAx && axSessionType() !== 'wayland',
        axTree: settings.axTree,
        displayId: targetDisplay.id,
        region,
        guide: settings.guide,
        timing,
        overlay: mark,
        locate: host.locate,
        focus: (id) => {
          localAx.observeFocus(id)
          session.observeFocus(id)
          controlNumbers.observeFocus(id)
        },
        scroll: () => controlNumbers.notifyScroll(),
        escape: escapeSession,
        user: ({ onPanel, changedFocus, duringInput, jitter, keyboardOnly }) => {
          if (
            !shouldTakeOver({
              phase: session.state.phase,
              countdownMs: session.state.countdownMs,
              navigation: Boolean(session.task?.navigation || session.task?.backgroundBrowser),
              guide: Boolean(session.config.guide),
              moveTakeover: Boolean(session.config.moveTakeover),
              onPanel,
              changedFocus,
              duringInput,
              jitter,
            })
          )
            return
          if (keyboardOnly && ptt.isActive() && ptt.currentId() === globalPttController?.activeId())
            return ptt.keyboardTakeover()
          if (!onPanel && (changedFocus || turns.acoustic || (turns.current && !turns.current.committed)))
            supersedeSpeech({ pause: true })
          const live = activeLive()
          const liveActiveAction = Boolean((session.controller && session.task?.live) || live?.pendingCalls.size > 0)
          if (!onPanel && liveActiveAction) live?.interrupt('takeover')
          else if (!onPanel && live?.protocol?.busy) live.interrupt('takeover')
          session.takeOver()
        },
        fault: (reason) => {
          closeSession()
          send('error', reason)
        },
        displayLost: (message) => exitDesktopForDisplay(message),
      }, portal ? () => portal : undefined)
      effectiveSettings = applyControlCapabilitiesToSettings(settings, control.capabilities)
      makePanel()
      if (!trayController?.isHidden()) bridge?.resumeDesktop?.()
    } else if (wasDesktop) makeStudio()
    if (!app.isPackaged && process.env.SKYDIVE_BG_ALLOW_LOOPBACK === '1') {
      effectiveSettings = { ...effectiveSettings, backgroundBrowserAllowLoopback: true }
    }
    session.config = effectiveSettings
    controlNumbers.notifyLocalAxChanged(effectiveSettings.localAx === true)
    if (effectiveSettings.localAx || effectiveSettings.axTree) getAxCollector()?.warmup()
    else closeAxCollector()
  } catch (e) {
    portal?.close()
    if (pending?.signal.aborted && pendingPortal !== pending) throw Error('已取消 Wayland Portal 授权')
    dispose()
    makeStudio()
    session.config = { ...defaults }
    send('configured', session.config)
    throw e
  }
  if (notify) send('configured', effectiveSettings)
  const capabilityNotice = control?.capabilities?.warnings?.length ? control.capabilities.warnings.join('；') : ''
  session.update('idle', capabilityNotice)
  warmSpeech(effectiveSettings.speed)
}

async function startMic(options = false) {
  if (session.config.mode === 'qwen-live') throw Error('请在实时会话中选择麦克风输入')
  const inStudio = typeof options === 'object' && options !== null ? options.inStudio === true : options === true
  const isPtt = typeof options === 'object' && options !== null && options.ptt === true
  const isGlobalPtt = isPtt && options.global === true
  const pttId = isPtt ? options.pttId : null
  if (inStudio && (session.config.mode !== 'local' || control || session.config.guide || session.controller))
    throw Error('请先回到本地练习画布')
  if (isGlobalPtt && (liveMic || (audio.inputOwner && audio.inputOwner.id !== 'local-mic'))) {
    throw Error('实时语音通话进行中，已暂停全局按住说话以避免双重收音')
  }
  stopSpeaking('mic-start')
  liveRun++
  if (mic || ptt.isActive()) stopMic('mic-restart')
  const run = ++voiceRun
  if (isPtt) ptt.begin(pttId, tts.echo.snapshot())
  if (process.platform === 'darwin' && !(await systemPreferences.askForMediaAccess('microphone'))) {
    if (run !== voiceRun) return
    if (isPtt) ptt.cancel('mic-permission-denied')
    throw Error('麦克风权限未开启')
  }
  if (run !== voiceRun) return
  const active = activeSpeechConfig(session.config.speed)
  if (!active.ready) {
    if (isPtt && ptt.currentId() === pttId) ptt.cancel('voice-pack-missing')
    throw Error(
      active.pack === MULTILINGUAL_SPEECH_PACK
        ? '请先下载或导入多语言离线语音包'
        : '运行 npm run voice:install 安装中英语音包',
    )
  }
  audio.claimInput({
    id: 'local-mic',
    stop: (reason) => stopMic(reason),
  })
  const started = performance.now()
  const streamingPack = Boolean(getSpeechPack(active.pack).streaming)
  bargeInOnset = new VoiceOnset()
  offlineOnsetId = streamingPack ? undefined : 0
  if (!isPtt && !inStudio && (!streamingPack || session.config.incremental || session.config.fastDecision)) {
    onset = new VoiceOnset(timing)
  }
  speech.start({
    path: active.path,
    speed: active.speed,
    pack: active.pack,
    language: active.language,
    lookahead:
      isPtt || active.pack !== DEFAULT_SPEECH_PACK
        ? false
        : session.config.continuous
          ? 'continuous'
          : session.config.incremental && !session.config.localOcr,
    onError() {
      if (run !== voiceRun) return
      const message = '语音模型启动失败，请检查模型文件'
      if (!ptt.isActive() && !session.voiceHold && session.state.phase !== 'paused') return fault(message)
      stopMic('decoder-error')
      if (session.state.phase === 'paused') send('transcript', { text: message, hint: true, final: true })
      else send('error', message)
    },
    onReady() {
      if (run !== voiceRun || !mic) return
      timing('speechReady', started)
      send('voiceReady')
    },
    onUnrecognized(onsetId) {
      if (run !== voiceRun) return
      if (isPtt) ptt.unrecognized()
      else if (!inStudio) turns.local('', true, { offline: true, onsetId })
    },
    onText(text, final, onsetId) {
      if (run !== voiceRun || (!mic && !ptt.isActive())) return
      if (isPtt) {
        ptt.onTranscript(text, final, onsetId)
        return
      }
      if (inStudio) {
        if (tts.isEcho(text)) return
        stopSpeaking('voice-speech')
        send('studioTranscript', { text, final })
        return
      }
      // SpeechTurns must see the final transcript to retire an echo's partial draft.
      onset?.transcript(final)
      turns.local(text, final, { offline: !streamingPack, onsetId })
    },
  })
  if (run !== voiceRun) return
  mic = true
  openedMicAt = performance.now()
  if (!isPtt && session.config.prelocate && !inStudio && !session.task) void targets.warm()
  trayController?.refreshMenu()
  return 16000
}

async function commitPttMic(pttId) {
  if (ptt.currentId() !== pttId || ptt.state() !== 'holding') return { committed: false }
  const run = voiceRun
  testingMic = false
  targets.clear()
  stream.stop()
  mic = false
  openedMicAt = -Infinity
  onset = null
  bargeInOnset = null
  send('endMic')
  trayController?.refreshMenu()
  try {
    return await ptt.commit(pttId, { drain: () => speech.drain() })
  } finally {
    if (run === voiceRun) {
      audio.releaseInput('local-mic')
      ++voiceRun
      speech.stop()
    }
  }
}

function permissionHandlers() {
  const profile = win.webContents.session
  const audioOnly = (wc, permission, _origin, details) =>
    wc === win.webContents && permission === 'media' && (mic || liveMic || testingMic || voiceTest.active) && details?.mediaType !== 'video'
  profile.setPermissionCheckHandler(audioOnly)
  profile.setPermissionRequestHandler((wc, permission, callback, details) => {
    callback(!!(audioOnly(wc, permission) && details.mediaTypes?.every((t) => t === 'audio')))
  })
}

async function installSpeechPack(mode, pack) {
  const args = [join(root, 'tools', 'voice-install.mjs'), '--pack', pack]
  const offline = mode === 'offline'
  if (offline) {
    const picked = await dialog.showOpenDialog(win, {
      properties: ['openFile'],
      filters: [{ name: 'Speech Pack (.tar.bz2)', extensions: ['bz2'] }],
    })
    if (picked.canceled || !picked.filePaths?.[0]) return { canceled: true }
    const archive = picked.filePaths[0]
    if (!/\.tar\.bz2$/i.test(archive)) throw Error('请选择 .tar.bz2 格式的离线语音包归档')
    args.push('--archive', archive, '--offline-only')
  }
  const useMirrors = mode === 'mirrors'
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
  if (useMirrors && !base.customVoiceSource) env.SKYDIVE_GITHUB_MIRRORS = 'auto'
  const download = promisify(execFile)(process.execPath, args, {
    env,
    windowsHide: true,
    timeout: 900000,
    maxBuffer: 4 * 1024 * 1024,
  })
  createInterface({ input: download.child.stdout }).on('line', (line) => {
    const match = /^已下载 (\d+\.\d MB(?: \d+%)?)$/.exec(line)
    if (match) {
      voiceProgress = match[1]
      send('voiceProgress', voiceProgress)
    }
  })
  try {
    await download
  } catch (error) {
    if (offline) {
      if (error.stderr?.includes('silero_vad.onnx')) throw Error('离线导入多语言语音包需要同目录下的 silero_vad.onnx')
      if (error.stderr?.includes('校验失败')) throw Error('离线语音归档校验失败，请确认文件完整且为官方语音包')
      throw Error('离线语音归档导入失败，请检查文件后重试')
    }
    // voice-install exits with 2 when the source fails. Local I/O errors can't be fixed by mirrors.
    if (error.code === 2 || error.killed) {
      return { voice: false, offerMirrors: !base.customVoiceSource && !useMirrors }
    }
    throw Error('语音包安装失败，请检查磁盘空间和写入权限')
  }
  const voice = resolveVoicePack(pack, speechResolveOpts())
  if (!voice) throw Error('请检查语音包路径')
  warmSpeech()
  return speechStatus()
}

function speechStatus() {
  const { list: speechPacks, byId, selection } = speechPacksSnapshot()
  const resolvedVoice = byId[selection.effectivePack]
  return {
    voice: selection.ready,
    voiceSource: resolvedVoice?.source || null,
    speechPack: selection.effectivePack,
    speechRequestedPack: speechPack,
    speechLanguage: selection.language,
    speechPacks,
  }
}

function capabilities() {
  const axSupported = supportsAxTree()
  return {
    connection: { ...setup.status(), hasSaved: setup.hasSaved() },
    standby,
    macOnboarding: process.platform === 'darwin',
    updater: updater ? updater.status() : null,
    mcpBridge: bridge ? bridge.status() : null,
    canInstallVoice: !config.voicePath,
    voiceDownload: installing ? voiceProgress : null,
    voiceImporting: installing != null && voiceProgress === null,
    mode: session.config.mode,
    settings: session.config,
    ...modelMenu(config),
    fastDecider: fastProvider ? { name: fastProvider.name, model: fastProvider.model, endpoint: fastProvider.endpoint } : null,
    goalVerifier: goalVerifier ? { name: goalVerifier.name, endpoint: goalVerifier.endpoint } : null,
    defaultVisionSlot: defaultVisionSlot(config),
    ...speechStatus(),
    speechWarmup: speechWarmupEnabled,
    speechWarmupDisabledByEnv: process.env.SKYDIVE_SPEECH_WARMUP === '0',
    tts: tts.status(),
    hotkey: shortcut,
    voiceHotkey: voiceShortcut,
    shortcutConflicts,
    tray: trayController ? trayController.status() : null,
    globalPtt: globalPttController
      ? globalPttController.capability()
      : detectGlobalPttCapability({ platform: process.platform, env: process.env }),
    shortcuts: shortcutManager ? shortcutManager.status() : null,
    controlNumbers: axSupported,
    platform: process.platform,
    linuxSession:
      process.platform === 'linux'
        ? {
            wayland: isWaylandSession(process.env),
            emergencyStop: hasVerifiedWaylandEmergencyStop(process.env, Boolean(shortcut)),
            portalDisabled: isWaylandPortalDisabled(process.env),
          }
        : null,
    controlCapabilities: control?.capabilities ?? null,
    displays: listDisplays(screen),
    backgroundBrowser: { supported: true, experimental: true },
    axTree: {
      supported: axSupported,
      disabledByEnv: process.env.SKYDIVE_AX_TREE === '0',
      platform: process.platform,
      trusted: axSupported
        ? process.platform === 'darwin'
          ? Boolean(systemPreferences.isTrustedAccessibilityClient?.(false))
          : null
        : false,
      wayland: process.platform === 'linux' ? isWaylandSession(process.env) : false,
    },
  }
}

function toggleControlNumbers() {
  if (!win || win.isDestroyed() || selecting || recordingShortcuts || trayController.captureBlocked()) return
  void session.changeControlNumbers('toggle')
}

function setShortcutRecording(active) {
  const want = active === true
  if (recordingShortcuts === want) return recordingShortcuts
  recordingShortcuts = want
  if (want) {
    void globalPttController?.cancel('recording-shortcuts')
    if (shortcut) {
      try {
        globalShortcut.unregister(shortcut)
      } catch {}
    }
    shortcutManager?.setSuspended(true)
  } else {
    if (shortcut && toggleShortcutHandler) {
      try {
        globalShortcut.register(shortcut, toggleShortcutHandler)
      } catch {}
    }
    shortcutManager?.setSuspended(false)
  }
  return recordingShortcuts
}

function register() {
  // Our DMG retains the Electron executable name, so isPackaged alone misses it.
  const macBundle = process.platform === 'darwin' && !process.defaultApp && root === join(process.resourcesPath, 'app')
    ? resolveMacBundlePath(process.execPath) : null
  const requestMacPermission = createMacPermissionRequest({
    systemPreferences, dialog, win, bundle: macBundle,
    available: () => process.platform === 'darwin' && !win.isDestroyed() && win.isVisible() &&
      !trayController.captureBlocked() && !control && !selecting && !session.controller,
  })
  let probing = false
  let verifiedLocal = null
  // Bind a successful image test to this exact connection without retaining the key.
  const localProbeId = ({ provider, baseUrl, model, token }) =>
    digest(JSON.stringify([provider, baseUrl, model, token]))
  let discovering = null
  const valid = (e) =>
    !win.isDestroyed() &&
    e.sender === win.webContents &&
    e.senderFrame === win.webContents.mainFrame &&
    sameWindowUrl(e.senderFrame.url, winURL)
  ipcMain.on('reply', (e, id, value) => {
    if (valid(e)) requests.get(id)?.(value)
  })
  ipcMain.on('pcm', (e, chunk, testId) => {
    if (!valid(e) || !(chunk instanceof Float32Array) || chunk.length > 2400) return
    // A late test packet must never reach Live or the command recognizer.
    if (testId !== undefined) return voiceTest.push(testId, chunk)
    if (tts.isGatingMic()) return
    const live = activeLive()
    const liveOwnerId = live === openaiRealtime ? 'openai-realtime' : 'shared-live'
    if (liveMic && live?.ready && audio.inputOwner?.id === liveOwnerId) {
      try {
        live.pushAudio(chunk)
      } catch {
        stopLive('audio_failed')
        send('error', '实时音频传输失败')
      }
      return
    }
    if (!mic || audio.inputOwner?.id !== 'local-mic') return
    let onsetId
    const bargeOnset = bargeInOnset?.push(chunk)
    if (tts.speaking && bargeOnset) {
      stopSpeaking('voice-onset')
    }
    // Whisper and non-incremental streams may have no partial watchdog.
    // Use the independent playback detector to time a paused continuation.
    if (bargeOnset && !onset && !ptt.isActive() && (turns.followUp || turns.discardSegment)) turns.onset()
    if (onset?.push(chunk)) {
      const { task, controller } = session
      const runId = task?.runId
      // Takeover retires the controller but keeps the original task.
      const active = (afterTakeover = false) => session.task === task && task?.runId === runId &&
        (afterTakeover ? session.state.phase === 'paused' && !session.controller : session.controller === controller)
      if (offlineOnsetId !== undefined) {
        onsetId = ++offlineOnsetId
        if (turns.onset(active, { streaming: false, onsetId, echo: tts.echo.snapshot() })) onset.held()
      } else if (session.config.fastDecision) {
        if (turns.onset(active)) onset.held()
      } else if (controller && !(task?.flow?.started && !task.flow.ended)) {
        session.takeOver('正在听你的新指令')
        onset.held()
      } else if (!controller && (turns.followUp || turns.discardSegment)) {
        // A paused repair still needs the onset when fast routing is off.
        turns.onset()
      }
    }
    if (bargeOnset && ptt.isActive()) onsetId = ptt.onset()
    speech.push(chunk, onsetId)
  })
  ipcMain.handle('control', async (e, op, data) => {
    if (!valid(e)) return
    try {
      if (trayController?.captureBlocked() && (
        ['configure', 'submit', 'controlNumbers', 'trialRunScroll', 'selectRegion', 'liveStart', 'liveSubmit', 'liveScreenShare', 'resume', 'workflowRun', 'workflowDisambiguate'].includes(op) ||
        (op === 'voiceTest' && !data?.stop) ||
        (op === 'testMic' && data) || (op === 'mic' && data && data.action !== 'cancel')
      )) throw Error('应用已暂停，请先唤出窗口')
      switch (op) {
        case 'boot':
          trayController?.setLanguage(data)
          if (!speechPrefsInitialized) speechLanguage = data === 'zh' ? 'zh' : 'en'
          return capabilities()
        case 'expand':
          if (standby) makeStudio()
          break
        case 'macSurface':
          if (process.platform !== 'darwin' || control || selecting) break
          if (data === 'bar') {
            standby = true
            positionPanel(130)
          } else makeStudio(data)
          break
        case 'macHide':
          if (process.platform === 'darwin') trayController.hideToTray('mac-hide')
          break
        case 'macRequestPermission':
        case 'macReauthorize':
          return await requestMacPermission(data?.kind, op === 'macReauthorize', data?.lang)
        case 'testMic':
          // The volume meter runs locally. Keep the PCM / speech planner gate closed.
          if (data === true) stopSpeaking('test-mic')
          testingMic = data === true && !mic && !audio.inputOwner && !control
          return testingMic
        case 'voiceTest':
          if (!Number.isSafeInteger(data?.id)) return false
          if (data.stop) return voiceTest.stop(data.id)
          if (!activeSpeechConfig().ready) return 'missing'
          return await voiceTest.start(data.id)
        case 'stopTts':
          return stopSpeaking('ui-stop')
        case 'setSpeechPrefs': {
          let speechChanged = false
          if (data && typeof data === 'object') {
            if (typeof data.language === 'string') tts.setLanguage(data.language)
            if (typeof data.ttsHeadphones === 'boolean') tts.setHeadphones(data.ttsHeadphones)
            if (typeof data.speechPack === 'string') {
              const nextPack = normalizeSpeechPackId(data.speechPack, speechPack ?? DEFAULT_SPEECH_PACK)
              if (nextPack !== speechPack) {
                speechPack = nextPack
                speechChanged = true
              }
              speechPrefsInitialized = true
            }
            if (typeof data.speechLanguage === 'string') {
              const nextLang = normalizeSpeechLanguage(data.speechLanguage, speechLanguage)
              if (nextLang !== speechLanguage) {
                speechLanguage = nextLang
                speechChanged = true
              }
              speechPrefsInitialized = true
            }
            if (speechChanged) {
              if (voiceTest.active) voiceTest.stop(undefined, { cancelled: true })
              if (mic || ptt.isActive()) stopMic('speech-switch')
              if (!activeSpeechConfig().ready) speech.close()
              else if (speechWarmupEnabled && (standby || control || practiceReady)) warmSpeech()
            }
            if (typeof data.speechWarmup === 'boolean' && process.env.SKYDIVE_SPEECH_WARMUP !== '0') {
              speechWarmupEnabled = data.speechWarmup
              if (!speechWarmupEnabled && !mic && !voiceTest.active) speech.close()
              else if (speechWarmupEnabled && (standby || control || practiceReady)) warmSpeech()
            }
            if (typeof data.ttsEnabled === 'boolean') tts.setEnabled(data.ttsEnabled)
          }
          return {
            speechWarmup: speechWarmupEnabled,
            speechWarmupDisabledByEnv: process.env.SKYDIVE_SPEECH_WARMUP === '0',
            tts: tts.status(),
            ...speechStatus(),
          }
        }
        case 'permissions':
          if (process.platform === 'darwin') return {
            accessibility: systemPreferences.isTrustedAccessibilityClient(false),
            screen: systemPreferences.getMediaAccessStatus('screen') === 'granted',
            microphone: systemPreferences.getMediaAccessStatus('microphone'),
            canRevealApp: Boolean(macBundle),
            canReauthorize: Boolean(macBundle),
          }
          break
        case 'doctor':
          return await runDoctor({ systemPreferences, config, resourcesPath: process.resourcesPath, appRoot: root })
        case 'checkUpdate':
          return await updater.check()
        case 'setAutoUpdate':
          return updater.setAutoCheck(Boolean(data))
        case 'setMcpBridge':
          if (data !== true) cancelExternalMcpTask()
          return await bridge.setDiscovery(data === true)
        case 'applyUpdate': {
          if (control || selecting || session.controller) throw Error('请先退出桌面控制')
          const outcome = await updater.apply()
          if (outcome?.action === 'openExternal' && outcome.url) await shell.openExternal(outcome.url)
          return updater.status()
        }
        case 'revealMacApp':
          // Reveal the running bundle, never a path supplied by the renderer.
          if (macBundle) shell.showItemInFolder(macBundle)
          break
        case 'openSettings':
          if (process.platform === 'win32' && data === 'microphone')
            await shell.openExternal('ms-settings:privacy-microphone')
          if (process.platform === 'darwin' && Object.hasOwn(MAC_SETTINGS_URLS, data))
            await shell.openExternal(MAC_SETTINGS_URLS[data])
          if (
            process.platform === 'darwin' &&
            typeof data === 'string' &&
            Object.values(MAC_SETTINGS_URLS).includes(data)
          ) {
            await shell.openExternal(data)
          }
          break
        case 'openApiKeys':
          if (data === 'openai') await shell.openExternal('https://platform.openai.com/api-keys')
          if (data === 'deepseek') await shell.openExternal('https://platform.deepseek.com/api_keys')
          if (data === 'gemini') await shell.openExternal('https://aistudio.google.com/apikey')
          if (data === 'anthropic') await shell.openExternal('https://console.anthropic.com/settings/keys')
          if (data === 'openrouter') await shell.openExternal('https://openrouter.ai/keys')
          if (data === 'nvidia') await shell.openExternal('https://build.nvidia.com/nvidia/nemotron-3.5-super-vl-120b-a12b')
          break
        case 'discoverLocalModels':
          if (control || selecting) throw Error('请先退出桌面控制')
          if (!discovering) {
            discovering = discoverLocalModels().finally(() => {
              discovering = null
            })
          }
          return await discovering
        case 'reloadLanguage':
          if (control || selecting) return
          dispose()
          session.config = { ...defaults }
          // The renderer cannot navigate. Reload only the existing packaged window.
          win.webContents.reload()
          break
        case 'codexPrepare': {
          if (control || selecting) throw Error('请先退出桌面控制')
          if (!codexBootstrap) return { ok: false, code: 'unsupportedPlatform' }
          const res = await codexBootstrap.prepare({
            useMirrors: data === 'mirrors',
            onProgress: (progress) => send('codexProgress', progress),
          })
          return res.ok
            ? { ok: true, version: res.version, source: res.source, tag: res.tag }
            : { ok: false, code: res.code || 'downloadFailed', offerMirrors: res.offerMirrors === true }
        }
        case 'codexImportArchive': {
          if (control || selecting) throw Error('请先退出桌面控制')
          if (!codexBootstrap) return { ok: false, code: 'unsupportedPlatform' }
          const asset = codexBootstrap.assetInfo()
          const extensions = asset?.archiveType === 'zip' ? ['zip'] : ['gz', 'tgz']
          const picked = await dialog.showOpenDialog(win, {
            properties: ['openFile'],
            filters: [{ name: 'Codex Archive', extensions }],
          })
          if (picked.canceled || !picked.filePaths?.[0]) return { ok: false, code: 'cancelled' }
          const res = await codexBootstrap.importArchive(picked.filePaths[0], {
            onProgress: (progress) => send('codexProgress', progress),
          })
          return res.ok
            ? { ok: true, version: res.version, source: res.source, tag: res.tag }
            : { ok: false, code: res.code || 'checksumMismatch' }
        }
        case 'codexCancelPrepare':
          return codexBootstrap ? codexBootstrap.cancel() : false
        case 'codexStatus':
          return await readCodexStatus()
        case 'codexLogin':
          if (control || selecting) throw Error('请先退出桌面控制')
          return await startCodexLogin({
            onAuthUrl: (url) => shell.openExternal(url),
          })
        case 'codexCancelLogin':
          return cancelCodexLogin()
        case 'testConnection':
          if (control || selecting) throw Error('请先退出桌面控制')
          if (probing) return 'busy'
          probing = true
          try {
            verifiedLocal = null
            const code = await probeConnection(data)
            if (code === 'vision' && (data.provider === 'ollama' || data.provider === 'lmstudio')) {
              verifiedLocal = localProbeId(data)
            }
            return code
          } finally {
            probing = false
          }
        case 'saveConnection':
        case 'unlockConnection':
        case 'clearConnection':
          if (control || selecting) throw Error('请先退出桌面控制')
          if (op === 'saveConnection' && (data.provider === 'ollama' || data.provider === 'lmstudio') &&
              verifiedLocal !== localProbeId(data)) throw Error('Test this local model with an image before saving.')
          verifiedLocal = null
          closeCodexRuntime()
          if (op === 'saveConnection') setup.save(data)
          else if (op === 'unlockConnection') setup.unlock()
          else setup.clear()
          syncDeciders(setup.config)
          await configure({ ...defaults }, false)
          return capabilities()
        case 'importVoice':
        case 'installVoice': {
          if (installing) return await installing
          // A reloaded window may rejoin a download, but must never start one.
          const mode = typeof data === 'string' ? data : data?.mode
          if (mode === 'watch') return speechStatus()
          const pack = parseSpeechPackId(data?.pack ?? speechPack ?? DEFAULT_SPEECH_PACK)
          if (!pack) throw Error('不支持的语音包')
          if (resolveVoicePack(pack, speechResolveOpts())) return speechStatus()
          if (selecting || config.voicePath) throw Error('请检查语音包路径')
          const source = op === 'importVoice' ? 'offline' : mode === 'mirrors' ? 'mirrors' : 'direct'
          voiceProgress = source === 'offline' ? null : ''
          installing = installSpeechPack(source, pack).finally(() => {
            installing = null
            voiceProgress = ''
          })
          return await installing
        }
        case 'displays':
          return listDisplays(screen)
        case 'selectRegion':
          return await chooseRegion(data)
        case 'layout':
          // Never resize the panel while controlling — the dock keeps its fixed 510x245 window.
          break
        case 'anchors':
          geometry = data
          practiceReady = true
          warmSpeech(session.config.speed)
          break
        case 'configure':
          await configure(data)
          break
        case 'localAxSnapshot':
          return await localAx.snapshot(data && typeof data === 'object' ? data : {})
        case 'localAxHitTest':
          return await localAx.hitTest(data && typeof data === 'object' ? data : {})
        case 'localAxState':
          return localAx.getCached()
        case 'localAxClear':
          localAx.clear()
          return true
        case 'liveSubmit':
        case 'submit':
          if (op === 'liveSubmit' || session.config.mode === 'qwen-live') {
            const live = sharedLive
            if (!live?.ready || !live.protocol) throw Error('请先在设置中连接千问实时会话')
            if (typeof data !== 'string' || !data.trim() || data.length > 2500) throw Error('请输入 1 到 2500 个字符')
            if (/^(停止|取消|stop|cancel)$/i.test(data.trim())) return live.interrupt('user_interrupt')
            return await live.protocol.submit(data.trim())
          }
          if (typeof data === 'string') {
            supersedeSpeech({ pause: session.isFollowUp(data) })
            activeLive()?.interrupt('superseded')
            if (shouldRunWorkflow(data)) {
              workflowRunner.handleCommand(data, { voice: false })
            } else {
              session.submit(data)
            }
          }
          break
        case 'workflowList':
          return workflowStore ? workflowStore.list() : []
        case 'workflowLastDraft':
          return session.lastCompletedTask ? extractWorkflowDraft(session.lastCompletedTask) : null
        case 'workflowSave': {
          if (!workflowStore) throw Error('工作流存储未初始化')
          const saved = workflowStore.save(data)
          send('workflowsChanged', workflowStore.list())
          return saved
        }
        case 'workflowDelete': {
          if (!workflowStore) throw Error('工作流存储未初始化')
          const removed = workflowStore.remove(data)
          send('workflowsChanged', removed.workflows)
          return removed
        }
        case 'workflowExport':
          if (!workflowStore) throw Error('工作流存储未初始化')
          return workflowStore.exportJson(Array.isArray(data) ? data : data ? [data] : null)
        case 'workflowImport': {
          if (!workflowStore) throw Error('工作流存储未初始化')
          const rawJson = typeof data === 'string' ? data : data?.json
          const imported = workflowStore.importJson(rawJson, { replace: data?.replace === true })
          send('workflowsChanged', imported.workflows)
          return imported
        }
        case 'workflowRun': {
          if (!workflowRunner) throw Error('工作流运行器未初始化')
          supersedeSpeech()
          activeLive()?.interrupt('superseded')
          const res = data?.fromPending
            ? workflowRunner.submitPendingParams({
                id: data.id,
                params: data.params,
                voice: data.voice === true,
              })
            : workflowRunner.trigger(data?.id, {
                providedParams: data?.params || {},
                voice: data?.voice === true,
                source: data?.source || 'ui',
              })
          return {
            status: res.status,
            workflow: res.workflow,
            ...(res.missing ? { missing: res.missing } : {}),
            voice: res.voice === true,
          }
        }
        case 'workflowDisambiguate':
          if (!data?.candidateId) throw Error('请选择要操作的目标控件')
          session.resolveWorkflowDisambiguation(data.candidateId)
          return { ok: true }
        case 'workflowCancelPending':
          workflowRunner?.cancelPendingParams()
          return { ok: true }
        case 'controlNumbers':
          return session.changeControlNumbers(data?.action)
        case 'openVerifiedSource':
          if (
            typeof data === 'string' &&
            isSafeVerifiedSourceUrl(data, {
              allowLoopbackHttp: Boolean(session.config.backgroundBrowserAllowLoopback),
            }) &&
            session.state.backgroundResult?.sources?.some((s) => s.url === data)
          ) {
            await shell.openExternal(data)
          }
          break
        case 'trialRunScroll': {
          if (!control || control.closed || !session.config.desktop || session.config.dryRun || session.config.guide) {
            throw Error('请先开启真实桌面控制后再实际执行')
          }
          supersedeSpeech()
          activeLive()?.interrupt('superseded')
          const activeControl = control
          const capture = async (signal) => {
            if (process.platform === 'darwin' && systemPreferences.getMediaAccessStatus('screen') !== 'granted') return null
            const frame = await snapshot(electron, activeControl, win, session.config.region, signal, false, {
              overlay: overlayCaptureGuard,
            })
            return digest(frame)
          }
          return await runTrialScroll(session, activeControl, data, capture)
        }
        case 'erase':
          controlNumbers.invalidate('cleared')
          mark({ name: 'clear' })
          break
        case 'stop':
          pendingPortal?.abort()
          controlNumbers.invalidate('stopped')
          stopLive('stop')
          stopMic('stop')
          session.stop()
          mark({ name: 'clear' })
          break
        case 'escape':
          pendingPortal?.abort()
          // Desktop Escape is handled independently by the hardware poll when available.
          if (!control || !control.capabilities?.keyState) escapeSession()
          break
        case 'exit':
          exitControl()
          break
        case 'mic':
          if (data && typeof data === 'object') {
            if (data.action === 'commit') return await commitPttMic(data.pttId)
            if (data.action === 'cancel') {
              if (!ptt.isActive() || ptt.currentId() !== data.pttId) return { cancelled: false }
              stopMic(data.reason || 'ptt-cancel')
              return { cancelled: true }
            }
            if (data.ptt === true) {
              return await startMic({ ptt: true, pttId: data.pttId })
            }
          }
          if (data === true || data === 'studio') return await startMic(data === 'studio')
          stopMic('ipc-stop')
          break
        case 'setTrayPreferences':
          return trayController ? trayController.setPreferences(data) : null
        case 'hideToTray':
          return trayController ? trayController.hideToTray('renderer-hide') : false
        case 'trayStatus':
          return trayController ? trayController.status() : null
        case 'getShortcuts':
          return {
            shortcuts: shortcutManager ? shortcutManager.status() : null,
            globalPtt: globalPttController
              ? globalPttController.capability()
              : detectGlobalPttCapability({ platform: process.platform, env: process.env }),
            hotkey: shortcut,
            voiceHotkey: voiceShortcut,
            shortcutConflicts,
            controlNumbers: supportsAxTree(),
          }
        case 'setShortcuts': {
          if (!shortcutManager) return { ok: false, error: '快捷键管理未就绪' }
          setShortcutRecording(false)
          const result = shortcutManager.update(data)
          return {
            ...result,
            globalPtt: globalPttController ? globalPttController.capability() : null,
            hotkey: shortcut,
            voiceHotkey: voiceShortcut,
            shortcutConflicts,
          }
        }
        case 'resetShortcuts': {
          if (!shortcutManager) return { ok: false, error: '快捷键管理未就绪' }
          setShortcutRecording(false)
          const result = shortcutManager.reset()
          return {
            ...result,
            globalPtt: globalPttController ? globalPttController.capability() : null,
            hotkey: shortcut,
            voiceHotkey: voiceShortcut,
            shortcutConflicts,
          }
        }
        case 'setShortcutRecording':
          return setShortcutRecording(data === true)
        case 'globalPttEvent': {
          if (!globalPttController || !data || typeof data !== 'object') return false
          if (data.action === 'mic-lost' || data.action === 'mic-error' || data.action === 'cancel') {
            return await globalPttController.cancel(data.reason || data.action, data.pttId ?? undefined)
          }
          return false
        }
        case 'liveStart':
          return await startLive(data)
        case 'liveStop':
          stopLive('user_stopped')
          return { provider: null, state: 'disconnected', ready: false, screenSharing: false }
        case 'liveScreenShare':
          return setLiveScreenShare(data)
        case 'liveInterrupt': {
          const live = activeLive()
          live?.interrupt('user_interrupt', data && typeof data === 'object' ? { playedMs: data.playedMs } : undefined)
          return live?.status() ?? { provider: null, state: 'disconnected', ready: false, screenSharing: false }
        }
        case 'livePlaybackEnded':
          activeLive()?.notifyPlaybackEnded(data)
          break
        case 'review':
          stopSpeaking('review')
          // Account for the confirmation click while the panel still owns
          // focus, before resolving the approval and restoring the target.
          if (data.accept === true && data.id === session.approval?.id &&
              process.platform === 'win32' && control?.focusState().panel) control.observe()
          session.review(data.id, data.accept === true)
          break
        case 'pause':
          supersedeSpeech({ pause: true })
          activeLive()?.interrupt('paused')
          session.takeOver()
          break
        case 'resume':
          supersedeSpeech()
          session.resume()
          break
        case 'fault':
          fault(String(data).slice(0, 180))
          break
        case 'reset':
          stopLive('reset')
          stopMic('reset')
          session.forget()
          break
        case 'quit':
          if (trayController?.status().trayEnabled) win.close()
          else if (trayController) trayController.quit()
          else app.quit()
          break
        case 'quitApp':
          if (trayController) trayController.quit()
          else app.quit()
          break
        case 'minimize':
          if (!control) win.minimize()
          break
        case 'maximize':
          if (!control) win.isMaximized() ? win.unmaximize() : win.maximize()
          break
      }
    } catch (e) {
      return { error: e.message }
    }
  })
}

function cancelExternalMcpTask() {
  if (session.task?.external && !session.task.navigation && !session.task.backgroundBrowser) {
    session.stop()
    controlNumbers.invalidate('stopped')
    mark({ name: 'clearPreview' })
    mark({ name: 'clear' })
  }
}

if (!primaryInstance) app.quit()
else app.whenReady().then(async () => {
  const userDataDir = app.getPath('userData')
  setCodexUserDataDir(userDataDir)
  codexBootstrap = createCodexBootstrapController({ userDataDir })
  setup = createSetup({
    safeStorage: electron.safeStorage,
    directory: userDataDir,
    base,
  })
  workflowStore = createWorkflowStore({
    directory: app.getPath('userData'),
  })
  workflowRunner = createWorkflowRunner({
    session,
    store: workflowStore,
    getConfig: () => session.config,
    hasControl: () => Boolean(control),
    assertDisplay: () => control?.assertDisplay(),
    getArea: () => control?.area ?? null,
    getFocusToken: focusToken,
    getFocusName: (token) => control?.driver?.focusName?.(token),
    getLocalAx: () => localAx,
    getCanvasControls: (signal) => request('controls', null, signal),
    locateOcr: (cmd, signal) => host.locate(cmd, signal),
    hasAuthorizedVisionModel: () => {
      if (standby || session.config.mode !== 'vision') return false
      try {
        const provider = selectModel(config, session.config.modelSlot)
        return Boolean(provider && !provider.textOnly)
      } catch {
        return false
      }
    },
    async relocateWithVision({ step, task, signal }) {
      const cfg = task.config
      const provider = selectModel(config, cfg.modelSlot)
      const frame = await image(signal, cfg.speed === 'fast' && !cfg.localOcr)
      signal.throwIfAborted()
      const planner = nativePlanner(cfg.modelSlot, provider)
      const actions = await planner(task, frame, signal)
      signal.throwIfAborted()
      const match = Array.isArray(actions) && actions.length === 1 && actions[0].name === step.name ? actions[0] : null
      if (!match) {
        return {
          status: 'pause',
          reason: 'target_not_found',
          message: `视觉定位未能确认目标“${step.target || step.name}”，已暂停重放。`,
        }
      }
      return { status: 'ready', action: match, controlLabel: step.target || '' }
    },
    async captureEvidence(signal) {
      if (!control) return null
      const frame = await image(signal, session.config.speed === 'fast' && !session.config.localOcr)
      return visualEvidence(electron.nativeImage, frame)
    },
    compareEvidence,
    onEvent: (op, value) => send(op, value),
  })
  updater = createUpdater({
    currentVersion: app.getVersion(),
    directory: app.getPath('userData'),
    isPackaged: app.isPackaged,
    onStatus: (status) => send('updateStatus', status),
    quit: () => app.quit(),
  })
  syncDeciders(setup.config)
  Menu.setApplicationMenu(
    process.platform === 'darwin'
      ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }])
      : null,
  )
  win = new BrowserWindow({
    icon: join(root, 'assets/icon.png'),
    width: 1120,
    height: 820,
    frame: false,
    transparent: true,
    show: false,
    hasShadow: false,
    webPreferences: prefs('preload.cjs'),
  })
  restrict(win)
  if (process.platform === 'win32') {
    // A later native reorder can drop WS_EX_TOPMOST without another blur.
    // Inspect the actual HWND, leaving other topmost windows alone.
    let watch
    const stopWatching = () => {
      clearInterval(watch)
      watch = null
    }
    win.on('blur', () => {
      if (watch || (!control && !standby)) return
      watch = setInterval(() => {
        if (!control && !standby) return stopWatching()
        checkPanelOrder(maintainWindowsPanel)
      }, 400)
      watch.unref()
    })
    for (const event of ['focus', 'hide', 'minimize', 'closed']) win.on(event, stopWatching)
  }
  const { source, unreadable } = setup.status()
  // Size the window before first paint. Only explicit consent constructs Control or an overlay.
  standby = process.platform !== 'darwin' && !unreadable && (source === 'locked' || !!defaultVisionSlot(config))
  if (standby) positionPanel(245)
  else makeStudio(process.platform === 'darwin' ? 'intro' : undefined)
  permissionHandlers()
  register()
  trayController = createTrayController({
    electron,
    app,
    directory: app.getPath('userData'),
    iconPath: join(root, 'assets/icon.png'),
    platform: process.platform,
    argv: process.argv,
    en: !String(app.getLocale?.() || '').toLowerCase().startsWith('zh'),
    hooks: {
      getWindow: () => win,
      isMicOn: () => mic,
      isDesktopActive: () => !!control,
      isSelecting: () => !!selecting,
      hasGlobalShortcut: () => Boolean(shortcut || voiceShortcut),
      canRevealListen: () => Boolean(activeSpeechConfig().ready && !selecting),
      onStopAll: (reason) => suspendCaptureAndBridge(reason),
      onResumeDesktopGate: () => bridge?.resumeDesktop?.(),
      onRevealWindow: () => revealWindow(win),
      onToggleVoice: (wantOn) => {
        if (wantOn === false) stopMic('tray-stop-voice')
        else send('voiceToggle', { fromTray: true })
      },
      onEmergencyStop: () => triggerEmergencyStop('tray-emergency-stop'),
      onStatusChange: (status) => send('trayStatus', status),
      onQuit: () => app.quit(),
    },
  })
  function triggerEmergencyStop(reason = 'emergency-stop') {
    controlNumbers.invalidate('stopped')
    pendingPortal?.abort()
    void globalPttController?.cancel(reason)
    stopLive(reason)
    stopMic(reason)
    session.stop()
    mark({ name: 'clear' })
  }
  toggleShortcutHandler = () => {
    if (!win || win.isDestroyed() || selecting || recordingShortcuts) return
    if (win.isVisible() && !trayController.isHidden()) {
      if (process.platform === 'darwin' || trayController.status().trayEnabled) {
        trayController.hideToTray('shortcut-toggle')
      } else {
        closeSession()
        if (win.isVisible()) win.hide()
      }
    } else {
      trayController.reveal()
    }
  }
  const registered = registerShortcuts(globalShortcut, process.platform, {
    toggle: toggleShortcutHandler,
  })
  shortcut = registered.toggle
  globalPttController = createGlobalPttController({
    platform: process.platform,
    env: process.env,
    isScreenLocked: () =>
      electron.powerMonitor.getSystemIdleState(1) === 'locked' ||
      (process.platform === 'darwin' && macScreenLocked()),
    isCaptureBlocked: () => Boolean(trayController?.captureBlocked() || selecting || recordingShortcuts),
    hasVoicePack: () => activeSpeechConfig().ready,
    isRealtimeActive: () => Boolean(liveMic || (audio.inputOwner && audio.inputOwner.id !== 'local-mic')),
    onStart: async (pttId) => {
      if (!win || win.isDestroyed() || selecting || recordingShortcuts || standby || (!control && !practiceReady)) {
        return false
      }
      const sampleRate = await startMic({ ptt: true, pttId, global: true })
      if (!sampleRate) return false
      // Never focus or activate the Open Skydive window during Global PTT.
      send('globalPttStart', { pttId, sampleRate })
      return true
    },
    onCommit: async (pttId) => await commitPttMic(pttId),
    onCancel: async (reason, pttId) => {
      if (ptt.currentId() === pttId) stopMic(reason)
    },
    onBlocked: (reason, detail) => {
      send('globalPttBlocked', { reason, detail })
    },
    onStateChange: (next) => {
      send('globalPttState', next)
      trayController?.refreshMenu()
    },
  })
  const syncShortcutState = (st) => {
    voiceShortcut = st.registered.voiceToggle
    shortcutConflicts = {
      toggle: registered.conflicts.toggle,
      controlNumbers: st.conflicts.controlNumbers,
      voice: st.conflicts.voiceToggle,
      globalPtt: st.conflicts.globalPtt,
      emergencyStop: st.conflicts.emergencyStop,
    }
    globalPttController.setAccelerator(st.values.globalPtt)
    globalPttController.setEnabled(st.globalPttEnabled)
    send('shortcutsUpdated', {
      shortcuts: st,
      globalPtt: globalPttController.capability(),
      hotkey: shortcut,
      voiceHotkey: voiceShortcut,
      shortcutConflicts,
    })
  }
  shortcutManager = createShortcutManager({
    globalShortcut,
    platform: process.platform,
    env: process.env,
    directory: app.getPath('userData'),
    reservedExternal: () => (shortcut ? [shortcut] : []),
    controlNumbersEnabled: () => supportsAxTree(),
    handlers: {
      controlNumbers: toggleControlNumbers,
      globalPtt: () => {
        if (recordingShortcuts) return
        void globalPttController.trigger()
      },
      voiceToggle: () => {
        if (!win || win.isDestroyed() || selecting || recordingShortcuts) return
        if (globalPttController?.isActive()) {
          void globalPttController.cancel('voice-hotkey')
          return
        }
        if (liveMic || (audio.inputOwner && audio.inputOwner.id !== 'local-mic')) {
          send('globalPttBlocked', { reason: 'realtime-active', source: 'voiceToggle' })
          return
        }
        if (!activeSpeechConfig().ready) {
          send('globalPttBlocked', { reason: 'voice-pack-missing', source: 'voiceToggle' })
          return
        }
        stopSpeaking('voice-hotkey')
        trayController.reveal({ allowListen: false })
        if (!trayController.captureBlocked()) send('voiceToggle')
      },
      emergencyStop: () => {
        if (recordingShortcuts) return
        triggerEmergencyStop('shortcut-emergency-stop')
      },
    },
    onChange: (st) => syncShortcutState(st),
  })
  syncShortcutState(shortcutManager.status())
  win.webContents.on('before-input-event', (_event, input) => {
    if (input.type === 'keyDown' && (input.meta || input.control) && input.key.toLowerCase() === 'q') {
      trayController.quit()
    }
  })
  win.webContents.on('render-process-gone', () => {
    trayController.markQuitting()
    app.quit()
  })
  win.on('close', (event) => {
    if (trayController.handleWindowClose(event)) return
    selecting?.destroy()
    dispose()
  })
  win.on('blur', () => {
    refreshPanelOrder()
    if (recordingShortcuts) setShortcutRecording(false)
  })
  win.on('hide', () => {
    if (recordingShortcuts) setShortcutRecording(false)
    voiceTest.stop(undefined, { cancelled: true })
    stopSpeaking('window-hide')
    if (!mic) speech.close()
  })
  win.on('minimize', () => {
    voiceTest.stop(undefined, { cancelled: true })
    stopSpeaking('window-minimize')
    if (!mic) speech.close()
  })
  win.on('show', () => {
    refreshPanelOrder()
    if (standby || control || practiceReady) warmSpeech()
  })
  win.on('restore', () => {
    refreshPanelOrder()
    if (standby || control || practiceReady) warmSpeech()
  })
  app.on('activate', () => trayController.reveal())
  for (const event of ['display-added', 'display-removed', 'display-metrics-changed']) {
    screen.on(event, (_event, _display, metrics) => {
      send('displays', listDisplays(screen))
      // The menu bar and Dock can change the work area without changing capture coordinates.
      if (metrics?.length === 1 && metrics[0] === 'workArea') return
      selecting?.destroy()
      exitDesktopForDisplay('显示器已变化，已退出桌面控制，请重新选择屏幕')
    })
  }
  electron.powerMonitor.on('suspend', () => {
    trayController.handlePowerSuspend()
    void globalPttController?.handleSystemEvent('power-suspend')
  })
  electron.powerMonitor.on('lock-screen', () => {
    trayController.handlePowerSuspend('lock')
    void globalPttController?.handleSystemEvent('screen-locked')
  })
  electron.powerMonitor.on('resume', () => {
    trayController.handlePowerResume()
  })
  electron.powerMonitor.on('unlock-screen', () => {
    trayController.handlePowerResume('lock')
  })
  electron.powerMonitor.on('resume', () => {
    if (standby || control || practiceReady) warmSpeech()
  })
  bridge = createBridgeController({
    onRevoke: cancelExternalMcpTask,
    handlers: {
      status: () => ({
        desktop: !!control,
        sharing: !!control,
        scope: !control ? 'none' : session.config.region ? 'region' : 'screen',
        region: control && session.config.region
          ? { width: session.config.region.width, height: session.config.region.height }
          : null,
        guide: Boolean(session.config.guide),
        dryRun: Boolean(session.config.dryRun),
        localOcr: Boolean(session.config.localOcr),
        phase: session.state.phase,
        pid: process.pid,
      }),
      observe: (signal) => {
        if (!control) throw Error('请先开启桌面控制或桌面标注')
        control.assertDisplay()
        return snapshot(electron, control, win, session.config.region, signal, false, {
          overlay: overlayCaptureGuard,
        })
      },
      annotate: (a) => {
        if (!control || !overlay || overlay.isDestroyed()) throw Error('请先开启桌面控制或桌面标注')
        control.assertUnlocked()
        mark(a)
      },
      act: (actions, goal) => {
        if (!control) throw Error('请先开启桌面控制或桌面标注')
        control.assertUnlocked()
        session.submitActions(actions, goal, { onAccepted: supersedeSpeech })
        return session.state
      },
      submit: (command) => {
        if (!control) throw Error('请先开启桌面控制或桌面标注')
        control.assertUnlocked()
        session.submitLocalCommand(command, { onAccepted: supersedeSpeech })
        return session.state
      },
      stop: ({ clear }) => {
        stopMic()
        session.stop()
        if (clear) mark({ name: 'clear' })
      },
    },
  })
  try {
    await bridge.startFromEnv()
  } catch (e) {
    console.error('[open-skydive] MCP bridge failed to start:', e?.message || e)
  }
  await win.loadFile(index)
  trayController.handleStartupShow()
  updater.startSchedule()
})
app.on('before-quit', () => {
  trayController?.markQuitting()
})
app.on('window-all-closed', () => app.quit())
app.on('will-quit', () => {
  codexBootstrap?.cancel()
  closeCodexRuntime()
  trayController?.destroy()
  void globalPttController?.dispose()
  shortcutManager?.unregisterAll()
  dispose()
  tts.dispose()
  updater?.dispose()
  bridge?.disposeSync()
  globalShortcut.unregisterAll()
})
