window.__ModuleLoader__.load({
  id: '@local/dsh-gamepad-ptt',
  factory() {
    'use strict'

    const BUTTON = Object.freeze({
      A: 0,
      B: 1,
      UP: 12,
      DOWN: 13,
      LEFT: 14,
      RIGHT: 15,
    })

    const TIMING = Object.freeze({
      POLL_MS: 16,
      PTT_TICK_MS: 100,
      DPAD_DELAY_MS: 380,
      DPAD_REPEAT_MS: 110,
      START_TIMEOUT_MS: 10_000,
      TRANSCRIBE_TIMEOUT_MS: 180_000,
      DRAFT_STABLE_MS: 260,
      SUBMIT_VERIFY_MS: 900,
    })

    const VOICE_START_RE = /(开始录音|听写|语音输入|打开语音|Start recording|Dictate|voice input|microphone|Record voice|Enregistr|Grabar|Запис|音声|録音|録音を開始)/i
    const VOICE_STOP_RE = /(停止并识别|Stop and transcribe|Detener y transcribir|Arrêtez et transcrivez|Stoppen Sie und transkribieren|Остановись и перепиши|Parar e transcrever|停止して文字起こし)/i
    const VOICE_INSERT_RE = /(插入文字|Insert text|Insertar texto|Insérer le texte|Text einfügen|Вставить текст|Inserir texto|テキストを挿入)/i
    const STOP_GENERATION_RE = /^(停止生成|Stop generating|Detener generaci|Arrêter la génération|Generierung stoppen|Остановить генерацию|Parar gera|生成を停止)/i
    const SEND_LABEL_RE = /^(发送消息|排队发送|插话发送|Send message|Queue message|Steer message|Enviar mensaje|mensaje de cola|Redirigir mensaje|Envoyer le message|Message de file|Guider avec|Nachricht senden|Warteschlangennachricht|Mit Nachricht|Отправка сообщения|Сообщение в очереди|Направить сообщение|Enviando mensagem|Mensagem de fila|Orientar com mensagem|メッセージを送信|メッセージをキュー|実行中の指示)/i

    let ctxRef = null
    let pollTimer = 0
    let pttTimer = 0
    let toastTimer = 0
    let toastEl = null
    let disposed = false
    let ptt = null

    // key: gamepadIndex:button -> { down, since, lastRepeat }
    const held = new Map()

    function now() {
      return Date.now()
    }

    function ariaLabel(el) {
      return String(el?.getAttribute?.('aria-label') || el?.textContent || '').trim()
    }

    function isVisible(el) {
      if (!el || typeof el.getBoundingClientRect !== 'function') return false
      const rect = el.getBoundingClientRect()
      if (rect.width < 3 || rect.height < 3) return false
      if (rect.bottom < 0 || rect.top > window.innerHeight || rect.right < 0 || rect.left > window.innerWidth) return false
      const style = window.getComputedStyle ? window.getComputedStyle(el) : null
      if (style && (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0)) return false
      return true
    }

    function isBlockingModalOpen() {
      const dialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"], [data-modal-open="true"]')
      for (const dialog of dialogs) {
        if (isVisible(dialog)) return true
      }
      return false
    }

    function activeConversationRoot() {
      const roots = [...document.querySelectorAll('[data-conversation-session]')].filter(isVisible)
      if (roots.length === 0) return null

      const activeSession = document.activeElement?.closest?.('[data-conversation-session]')
      if (activeSession && roots.includes(activeSession)) return activeSession

      let best = roots[0]
      let bestArea = 0
      for (const root of roots) {
        const rect = root.getBoundingClientRect()
        const area = Math.max(1, rect.width * rect.height)
        if (area > bestArea) {
          bestArea = area
          best = root
        }
      }
      return best
    }

    function sessionIdOf(root) {
      if (!root) return null
      const own = root.getAttribute?.('data-conversation-session')
      if (own) return own
      return root.querySelector?.('[data-conversation-session]')?.getAttribute('data-conversation-session') || null
    }

    function service(name) {
      if (!ctxRef) return null
      try {
        return (typeof ctxRef.get === 'function' ? ctxRef.get(name) : null) || ctxRef[name] || null
      } catch {
        return null
      }
    }

    function bridgeFor(root) {
      const id = sessionIdOf(root)
      const sessions = service('sessions')
      const rootConversation = service('conversation')
      let scope = null
      let conversation = null
      let input = null

      if (id && sessions && typeof sessions.scope === 'function') {
        try { scope = sessions.scope(id) || null } catch { scope = null }
      }

      if (scope) {
        try {
          conversation = (typeof scope.get === 'function' ? scope.get('conversation') : null)
            || scope.conversation
            || null
        } catch {
          conversation = null
        }
        try {
          if (conversation?.input?.for) input = conversation.input.for(scope)
        } catch {
          input = null
        }
        if (!input && rootConversation?.input?.for) {
          try { input = rootConversation.input.for(scope) } catch { input = null }
        }
      }

      if (!conversation) conversation = rootConversation
      return { id, sessions, scope, conversation, input }
    }

    function readDraft(root, input) {
      try {
        const snapshot = input?.state?.getSnapshot?.()
        if (snapshot && typeof snapshot.draft === 'string') {
          return {
            text: snapshot.draft,
            rev: Number.isFinite(snapshot.draftRev) ? snapshot.draftRev : null,
            phase: typeof snapshot.phase === 'string' ? snapshot.phase : null,
          }
        }
      } catch {
        // Fall back to the visible Lexical editor below.
      }

      const editor = root?.querySelector?.('[contenteditable="true"]')
      return {
        text: editor ? String(editor.innerText || editor.textContent || '') : '',
        rev: null,
        phase: null,
      }
    }

    function findVoiceActivity(root) {
      if (!root) return null
      const rows = [...root.querySelectorAll('[data-voice-activity]')].filter(isVisible)
      return rows[rows.length - 1] || null
    }

    function findVoiceStartButton(root) {
      if (!root) return null
      const buttons = [...root.querySelectorAll('button')].filter(button => (
        isVisible(button) && !button.disabled
      ))

      // DSH's voice button always carries a localized aria-label. Do not guess
      // an icon-only neighbor: a wrong composer button could have side effects.
      return buttons.find((button) => {
        const label = ariaLabel(button)
        if (!label || VOICE_STOP_RE.test(label) || VOICE_INSERT_RE.test(label)) return false
        return VOICE_START_RE.test(label)
      }) || null
    }

    function findVoiceStopButton(root, activity) {
      const scope = activity || findVoiceActivity(root)
      if (!scope) return null
      const buttons = [...scope.querySelectorAll('button')].filter(isVisible)
      const labelled = buttons.find(button => VOICE_STOP_RE.test(ariaLabel(button)))
      if (labelled) return labelled
      const phase = scope.getAttribute('data-voice-activity')
      if (phase === 'recording' && buttons.length > 0) return buttons[buttons.length - 1]
      return null
    }

    function findVoiceInsertButton(root, activity) {
      const scope = activity || findVoiceActivity(root)
      if (!scope) return null
      return [...scope.querySelectorAll('button')]
        .find(button => isVisible(button) && VOICE_INSERT_RE.test(ariaLabel(button))) || null
    }

    function findStopGenerationButton(root) {
      if (!root) return null
      const buttons = [...root.querySelectorAll('button')].filter(button => (
        isVisible(button) && !button.disabled && !button.closest('[data-voice-activity]')
      ))
      return buttons.find(button => STOP_GENERATION_RE.test(ariaLabel(button))) || null
    }

    function findSendButton(root) {
      if (!root) return null
      const card = root.querySelector('[data-composer-card]') || root
      const buttons = [...card.querySelectorAll('button')].filter(button => (
        isVisible(button) && !button.disabled && !button.closest('[data-voice-activity]')
      ))

      const labelled = buttons.find(button => SEND_LABEL_RE.test(ariaLabel(button)))
      if (labelled) return labelled

      // At successful transcription the last enabled primary button in the
      // composer card is DSH's send/queue/steer button.
      for (let i = buttons.length - 1; i >= 0; i -= 1) {
        const label = ariaLabel(buttons[i])
        if (STOP_GENERATION_RE.test(label)) continue
        if (VOICE_START_RE.test(label) || VOICE_STOP_RE.test(label)) continue
        return buttons[i]
      }
      return null
    }

    function clickButton(button) {
      if (!button || button.disabled) return false
      try {
        button.click()
        return true
      } catch (error) {
        console.warn('[gamepad-ptt] button click failed', error)
        return false
      }
    }

    function cancelVoiceAttempt(root) {
      try {
        const activity = findVoiceActivity(root)
        if (!activity) return
        const stop = findVoiceStopButton(root, activity)
        if (stop) {
          clickButton(stop)
          return
        }
        const cancel = [...activity.querySelectorAll('button')]
          .find(button => isVisible(button) && /(取消|Cancel|Cancelar|Annuler|Abbrechen|Отмена|Cancelar|キャンセル)/i.test(ariaLabel(button)))
        if (cancel) clickButton(cancel)
      } catch (error) {
        console.warn('[gamepad-ptt] voice cleanup failed', error)
      }
    }

    function notify(message, kind = 'info', ttl = 4200) {
      try {
        if (!toastEl) {
          toastEl = document.createElement('div')
          toastEl.setAttribute('data-dsh-gamepad-ptt-toast', '')
          toastEl.style.cssText = [
            'position:fixed', 'left:50%', 'bottom:96px', 'transform:translateX(-50%)',
            'z-index:2147483647', 'pointer-events:none', 'max-width:min(680px,80vw)',
            'padding:8px 14px', 'border-radius:10px', 'font:13px/1.45 system-ui,sans-serif',
            'color:var(--dsw-alias-label-primary,#e8e8e8)',
            'background:var(--dsw-alias-bg-elevated,rgba(28,28,32,.94))',
            'border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.14))',
            'box-shadow:0 10px 32px rgba(0,0,0,.32)', 'opacity:0', 'transition:opacity .16s ease',
          ].join(';')
          document.body?.appendChild(toastEl)
        }
        toastEl.textContent = message
        toastEl.dataset.kind = kind
        toastEl.style.opacity = '1'
        window.clearTimeout(toastTimer)
        toastTimer = window.setTimeout(() => {
          if (toastEl) toastEl.style.opacity = '0'
        }, ttl)
      } catch {
        // UI notification is best effort.
      }
    }

    function draftsMatch(a, b) {
      return String(a || '').trim() === String(b || '').trim()
    }

    function beginPushToTalk() {
      if (ptt) return
      if (isBlockingModalOpen()) {
        notify('请先关闭 DSH 弹窗，再使用手柄语音。')
        return
      }

      const root = activeConversationRoot()
      if (!root) {
        notify('没有找到当前 DSH 对话窗口。')
        return
      }

      const bridge = bridgeFor(root)
      const draft = readDraft(root, bridge.input)
      if (draft.phase && !['plain'].includes(draft.phase)) {
        notify('输入框正在发送或处理，请稍候再按住 A。')
        return
      }

      const startButton = findVoiceStartButton(root)
      if (!startButton) {
        notify('没有找到 DSH 麦克风按钮；请确认语音输入插件已启用且当前会话可输入。')
        return
      }

      ptt = {
        root,
        bridge,
        baseText: draft.text,
        baseRev: draft.rev,
        endRequested: false,
        stopClicked: false,
        submitClicked: false,
        submitAttempts: 0,
        submitVerifyAt: 0,
        stableSince: 0,
        startedAt: now(),
        stopAt: 0,
      }

      if (!clickButton(startButton)) {
        ptt = null
        notify('无法启动 DSH 语音录音。')
      }
    }

    function endPushToTalk() {
      if (!ptt) return
      ptt.endRequested = true
    }

    function failPushToTalk(message) {
      if (message) notify(message, 'error', 6000)
      ptt = null
    }

    function submitTranscript(p, draft) {
      if (p.submitClicked) return
      if (draft.phase && draft.phase !== 'plain') return

      const sendButton = findSendButton(p.root)
      if (!sendButton) {
        notify('识别文字已进入输入框，但没有找到可用的发送按钮。', 'error', 6000)
        ptt = null
        return
      }

      p.submitClicked = true
      p.submitAttempts += 1
      p.submitVerifyAt = now()
      clickButton(sendButton)
    }

    function tickPushToTalk() {
      if (!ptt || disposed) return
      const p = ptt
      const elapsed = now() - p.startedAt

      if (!document.body?.contains?.(p.root)) {
        cancelVoiceAttempt(p.root)
        failPushToTalk('当前对话页面已切换，本次手柄语音状态已重置。')
        return
      }

      const activity = findVoiceActivity(p.root)
      const phase = activity?.getAttribute('data-voice-activity') || null

      if (!p.stopClicked) {
        if (phase === 'transcribing') {
          p.stopClicked = true
          p.stopAt = now()
          return
        }

        if (p.endRequested) {
          if (phase === 'recording') {
            const stopButton = findVoiceStopButton(p.root, activity)
            if (stopButton) {
              p.stopClicked = true
              p.stopAt = now()
              clickButton(stopButton)
            }
          } else if (phase === 'feedback') {
            const insertButton = findVoiceInsertButton(p.root, activity)
            if (insertButton) {
              clickButton(insertButton)
              return
            }
            failPushToTalk(ariaLabel(activity) || '语音输入未能开始或已结束。')
            return
          } else if (elapsed > TIMING.START_TIMEOUT_MS) {
            cancelVoiceAttempt(p.root)
            failPushToTalk('麦克风启动超时；请检查 DSH 语音设置和浏览器麦克风权限。')
          }
        } else if (elapsed > TIMING.START_TIMEOUT_MS && !activity) {
          cancelVoiceAttempt(p.root)
          failPushToTalk('DSH 语音录音没有启动；请先在 DSH 中确认麦克风可用。')
        }
        return
      }

      if (phase === 'feedback') {
        const insertButton = findVoiceInsertButton(p.root, activity)
        if (insertButton) {
          clickButton(insertButton)
          return
        }
        const message = String(activity.textContent || '').replace(/\s+/g, ' ').trim()
        failPushToTalk(message || '语音识别失败，文字未自动发送。')
        return
      }

      const draft = readDraft(p.root, p.bridge.input)
      const changed = p.baseRev !== null && draft.rev !== null
        ? draft.rev !== p.baseRev || !draftsMatch(draft.text, p.baseText)
        : !draftsMatch(draft.text, p.baseText)

      if (changed && (!draft.phase || draft.phase === 'plain')) {
        if (!p.stableSince) p.stableSince = now()
        if (now() - p.stableSince >= TIMING.DRAFT_STABLE_MS) {
          submitTranscript(p, draft)
        }
        return
      }

      if (p.submitClicked) {
        if (draft.phase && ['sending', 'submitting', 'adjudicating', 'claimed'].includes(draft.phase)) {
          ptt = null
          return
        }
        if (draftsMatch(draft.text, p.baseText)) {
          ptt = null
          return
        }
        if (now() - p.submitVerifyAt > TIMING.SUBMIT_VERIFY_MS) {
          if (p.submitAttempts < 2) {
            // One guarded retry if the first click did not enter DSH's submit plane.
            p.submitClicked = false
            submitTranscript(p, draft)
          } else {
            failPushToTalk('识别文字已保留，但自动发送未被 DSH 接受；请手动按发送。')
          }
        }
        return
      }

      if (p.stopAt && now() - p.stopAt > TIMING.TRANSCRIBE_TIMEOUT_MS) {
        failPushToTalk('语音识别超时；识别文字保留在输入框中，可手动发送。')
      }
    }

    async function stopCurrentReply() {
      const root = activeConversationRoot()
      if (!root) return
      const bridge = bridgeFor(root)

      try {
        if (bridge.conversation?.cancel && bridge.scope) {
          await bridge.conversation.cancel()
          return
        }
      } catch (error) {
        console.warn('[gamepad-ptt] conversation.cancel failed, using DOM fallback', error)
      }

      const button = findStopGenerationButton(root)
      if (button) clickButton(button)
    }

    function scrollConversation(direction) {
      if (isBlockingModalOpen()) return
      const root = activeConversationRoot()
      if (!root) return
      const scrollport = root.querySelector('[data-conversation-scroll]') || root
      const amount = Math.max(120, Math.round(scrollport.clientHeight * 0.18))
      scrollport.scrollBy({ top: direction * amount, behavior: 'auto' })
    }

    function focusComposer() {
      if (isBlockingModalOpen()) return
      const root = activeConversationRoot()
      if (!root) return
      const bridge = bridgeFor(root)
      try {
        bridge.input?.focus?.()
      } catch {
        // DOM fallback below.
      }
      const editor = root.querySelector('[contenteditable="true"]')
      if (editor) editor.focus({ preventScroll: true })
    }

    function jumpToLatest() {
      if (isBlockingModalOpen()) return
      const root = activeConversationRoot()
      if (!root) return
      const scrollport = root.querySelector('[data-conversation-scroll]') || root
      const jump = () => {
        scrollport.scrollTo({ top: scrollport.scrollHeight, behavior: 'auto' })
      }
      jump()
      requestAnimationFrame(jump)
      window.setTimeout(jump, 120)
    }

    function dispatchPress(action) {
      switch (action) {
        case 'a': beginPushToTalk(); break
        case 'b': void stopCurrentReply(); break
        case 'up': scrollConversation(-1); break
        case 'down': scrollConversation(1); break
        case 'left': focusComposer(); break
        case 'right': jumpToLatest(); break
        default: break
      }
    }

    function dispatchRelease(action) {
      if (action === 'a') endPushToTalk()
    }

    function resetHeldAndReleasePtt() {
      held.clear()
      if (ptt?.endRequested === false) endPushToTalk()
    }

    function pollGamepads() {
      if (disposed) return
      if (document.visibilityState !== 'visible' || !document.hasFocus?.()) {
        resetHeldAndReleasePtt()
        return
      }

      const pads = navigator.getGamepads ? navigator.getGamepads() : []
      const activeKeys = new Set()

      for (let padIndex = 0; padIndex < pads.length; padIndex += 1) {
        const pad = pads[padIndex]
        if (!pad?.buttons) continue

        for (const [name, index] of Object.entries(BUTTON)) {
          const key = `${padIndex}:${index}`
          const down = pad.buttons[index]?.pressed === true
          activeKeys.add(key)
          const previous = held.get(key)

          if (down && !previous) {
            const record = { down: true, since: now(), lastRepeat: now(), action: name.toLowerCase() }
            held.set(key, record)
            dispatchPress(record.action)
          } else if (down && previous) {
            const action = previous.action
            const repeatable = action === 'up' || action === 'down'
            if (repeatable) {
              const t = now()
              if (t - previous.since >= TIMING.DPAD_DELAY_MS && t - previous.lastRepeat >= TIMING.DPAD_REPEAT_MS) {
                previous.lastRepeat = t
                dispatchPress(action)
              }
            }
          } else if (!down && previous) {
            held.delete(key)
            dispatchRelease(previous.action)
          }
        }
      }

      for (const key of held.keys()) {
        if (!activeKeys.has(key)) {
          const previous = held.get(key)
          held.delete(key)
          if (previous) dispatchRelease(previous.action)
        }
      }
    }

    function onGamepadConnected(event) {
      const id = event.gamepad?.id ? `：${event.gamepad.id}` : ''
      notify(`手柄已连接${id}。A 按住说话，B 停止生成，方向键导航。`, 'success', 5200)
    }

    function start(ctx) {
      ctxRef = ctx
      disposed = false
      window.addEventListener('gamepadconnected', onGamepadConnected)
      window.addEventListener('blur', resetHeldAndReleasePtt)
      document.addEventListener('visibilitychange', resetHeldAndReleasePtt)
      pollTimer = window.setInterval(pollGamepads, TIMING.POLL_MS)
      pttTimer = window.setInterval(tickPushToTalk, TIMING.PTT_TICK_MS)

      const api = {
        version: '1.0.0',
        press: dispatchPress,
        release: dispatchRelease,
        tick: tickPushToTalk,
        state: () => ({
          ptt: ptt ? {
            endRequested: ptt.endRequested,
            stopClicked: ptt.stopClicked,
            submitClicked: ptt.submitClicked,
            startedAt: ptt.startedAt,
          } : null,
          held: [...held.values()].map(item => item.action),
        }),
        elements: {
          activeConversationRoot,
          findVoiceStartButton,
          findVoiceStopButton,
          findSendButton,
          findStopGenerationButton,
        },
      }
      window.__DSHGamepadPTT__ = api
      return stop
    }

    function stop() {
      disposed = true
      window.clearInterval(pollTimer)
      window.clearInterval(pttTimer)
      window.removeEventListener('gamepadconnected', onGamepadConnected)
      window.removeEventListener('blur', resetHeldAndReleasePtt)
      document.removeEventListener('visibilitychange', resetHeldAndReleasePtt)
      try {
        if (ptt && !ptt.stopClicked) cancelVoiceAttempt(ptt.root)
      } catch {
        // Best effort microphone cleanup during plugin disposal.
      }
      resetHeldAndReleasePtt()
      if (toastEl?.parentNode) toastEl.parentNode.removeChild(toastEl)
      toastEl = null
      try { delete window.__DSHGamepadPTT__ } catch { window.__DSHGamepadPTT__ = undefined }
    }

    return {
      inject: [],
      apply(ctx) {
        const cleanup = start(ctx)
        try {
          ctx.effect?.(() => cleanup, 'gamepad-ptt: gamepad polling and push-to-talk')
        } catch {
          ctx.on?.('dispose', cleanup)
        }
      },
    }
  },
})
