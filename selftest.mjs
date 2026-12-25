import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))
const clientPath = path.join(here, 'client.js')
const source = await readFile(clientPath, 'utf8')
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

function makeButton(label, options = {}) {
  const { visible = true, disabled = false } = options
  const button = {
    label,
    disabled,
    clicks: 0,
    focusCount: 0,
    voiceRow: null,
    getAttribute(name) {
      if (name === 'aria-label') return this.label
      return null
    },
    getBoundingClientRect() {
      return visible
        ? { width: 40, height: 40, top: 100, bottom: 140, left: 100, right: 140 }
        : { width: 0, height: 0, top: 0, bottom: 0, left: 0, right: 0 }
    },
    closest(selector) {
      return selector === '[data-voice-activity]' ? this.voiceRow : null
    },
    focus() { this.focusCount += 1 },
    click() {
      if (!this.disabled) this.clicks += 1
    },
  }
  return button
}

function makeHarness() {
  const start = makeButton('开始录音')
  const stop = makeButton('停止并识别')
  const cancel = makeButton('取消')
  const send = makeButton('发送消息')
  const editor = { focusCount: 0, focus() { this.focusCount += 1 } }
  const scroll = {
    scrollTops: [],
    scrollBys: [],
    clientHeight: 800,
    scrollHeight: 4000,
    scrollTo(options) { this.scrollTops.push(options.top) },
    scrollBy(options) { this.scrollBys.push(options.top) },
  }

  let phase = null
  let activityText = ''
  let buttons = [start, send]
  const draft = { draft: '', draftRev: 0, phase: 'plain' }
  let cancelCount = 0

  function activity() {
    if (!phase) return null
    const row = {
      dataset: { voiceActivity: phase },
      textContent: activityText,
      getAttribute(name) {
        if (name === 'data-voice-activity') return phase
        return null
      },
      getBoundingClientRect() {
        return { width: 300, height: 40, top: 80, bottom: 120, left: 80, right: 380 }
      },
      querySelectorAll(selector) {
        if (selector !== 'button') return []
        if (phase === 'recording') return [cancel, stop]
        return []
      },
    }
    for (const button of [cancel, stop]) button.voiceRow = row
    return row
  }

  const root = {
    sessionId: 'session-test',
    getBoundingClientRect() {
      return { width: 900, height: 700, top: 40, bottom: 740, left: 40, right: 940 }
    },
    getAttribute(name) {
      if (name === 'data-conversation-session') return this.sessionId
      return null
    },
    contains() { return true },
    querySelector(selector) {
      if (selector === '[data-conversation-scroll]') return scroll
      if (selector === '[contenteditable="true"]') return editor
      if (selector === '[data-composer-card]') return root
      return null
    },
    querySelectorAll(selector) {
      if (selector === '[data-conversation-session]') return [root]
      if (selector === '[data-voice-activity]') {
        const row = activity()
        return row ? [row] : []
      }
      if (selector === 'button') return buttons.filter(Boolean)
      return []
    },
  }

  const input = {
    focus() { editor.focus() },
    state: { getSnapshot: () => draft },
  }
  const conversation = {
    input: { for: () => input },
    async cancel() { cancelCount += 1 },
  }
  const sessions = {
    scope() {
      return {
        get(name) { return name === 'conversation' ? conversation : null },
        conversation,
      }
    },
  }

  const gamepad = { a: false, b: false, up: false }
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: callback => setTimeout(callback, 0),
    navigator: {
      getGamepads: () => [{
        buttons: Array.from({ length: 16 }, (_, index) => ({
          pressed: index === 0
            ? gamepad.a
            : index === 1
              ? gamepad.b
              : index === 12
                ? gamepad.up
                : false,
        })),
      }],
    },
    document: {
      visibilityState: 'visible',
      activeElement: null,
      body: { appendChild() {}, contains: () => true },
      hasFocus: () => true,
      addEventListener() {},
      removeEventListener() {},
      querySelectorAll(selector) {
        if (selector === '[data-conversation-session]') return [root]
        return []
      },
      createElement() {
        return { style: {}, dataset: {}, remove() {} }
      },
    },
    window: null,
  }
  sandbox.window = sandbox
  sandbox.globalThis = sandbox
  sandbox.innerWidth = 1280
  sandbox.innerHeight = 800
  sandbox.getComputedStyle = () => ({ display: 'block', visibility: 'visible', opacity: '1' })
  sandbox.addEventListener = () => {}
  sandbox.removeEventListener = () => {}

  let cleanup = null
  const ctx = {
    get(name) {
      if (name === 'sessions') return sessions
      if (name === 'conversation') return conversation
      return null
    },
    effect(fn) { cleanup = fn() },
    on() {},
  }

  vm.createContext(sandbox)
  const loader = { loaded: [] }
  sandbox.__ModuleLoader__ = { load: entry => loader.loaded.push(entry) }
  vm.runInContext(source, sandbox)
  const plugin = loader.loaded[0].factory()
  plugin.apply(ctx)
  const api = sandbox.__DSHGamepadPTT__

  send.click = () => {
    send.clicks += 1
    draft.phase = 'sending'
  }

  return {
    api,
    gamepad,
    draft,
    scroll,
    editor,
    counters: {
      get start() { return start.clicks },
      get stop() { return stop.clicks },
      get send() { return send.clicks },
      get cancel() { return cancelCount },
      get focus() { return editor.focusCount },
    },
    async setRecording() {
      phase = 'recording'
      buttons = [cancel, stop]
      await wait(140)
    },
    async finishTranscription(text, rev) {
      phase = null
      buttons = [send]
      draft.draft = text
      draft.draftRev = rev
      draft.phase = 'plain'
      await wait(450)
    },
    async failTranscription(message) {
      phase = 'feedback'
      activityText = message
      buttons = []
      await wait(260)
    },
    cleanup() { cleanup?.() },
  }
}

const harness = makeHarness()
try {
  // A press starts through the real polling path and DSH voice button.
  harness.gamepad.a = true
  await wait(80)
  assert.equal(harness.counters.start, 1, 'A should click the voice start button')

  // Release before recording starts must wait for the recording phase.
  harness.gamepad.a = false
  await harness.setRecording()
  await wait(180)
  assert.equal(harness.counters.stop, 1, 'A release should click stop after recording starts')

  // Transcript insertion must lead to exactly one send click.
  await harness.finishTranscription('你好', 1)
  assert.equal(harness.counters.send, 1, 'completed transcript should auto-send once')
  await wait(160)
  assert.equal(harness.api.state().ptt, null, 'PTT state should clear after submission')

  // B uses the conversation cancellation service.
  harness.gamepad.b = true
  await wait(60)
  harness.gamepad.b = false
  await wait(60)
  assert.equal(harness.counters.cancel, 1, 'B should cancel the current reply')

  // D-pad and focus actions.
  harness.api.press('up')
  harness.api.press('down')
  assert.deepEqual(harness.scroll.scrollBys, [-144, 144], 'up/down should scroll by 18% of viewport')
  harness.api.press('left')
  assert.equal(harness.counters.focus >= 1, true, 'left should focus composer')
  harness.api.press('right')
  assert.equal(harness.scroll.scrollTops.at(-1), 4000, 'right should jump to latest message')

  const beforeRepeat = harness.scroll.scrollBys.length
  harness.gamepad.up = true
  await wait(650)
  harness.gamepad.up = false
  await wait(40)
  assert.ok(
    harness.scroll.scrollBys.length - beforeRepeat >= 3,
    'holding up should repeat scrolling after the initial delay',
  )

  // Empty/failed recognition must not send.
  const beforeSend = harness.counters.send
  harness.draft.draft = ''
  harness.draft.draftRev = 2
  harness.draft.phase = 'plain'
  harness.api.press('a')
  await wait(40)
  await harness.setRecording()
  harness.api.release('a')
  await wait(180)
  await harness.failTranscription('未识别到语音')
  assert.equal(harness.counters.send, beforeSend, 'failed/empty recognition must not auto-send')

  console.log('gamepad-ptt selftest passed')
} finally {
  harness.cleanup()
}
