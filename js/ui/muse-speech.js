/* MUSE-only speech gate. The shared human speech module remains byte-for-byte main. */
(function (GD) {
  'use strict';
  const { UI, Net, Engine } = GD;
  const Contract = GD.MuseTerminalContract;
  let locked = false;
  let pendingFrame = '';
  const byId = id => document.getElementById(id);
  const isMuse = () => document.body.classList.contains('muse-mode');
  const privateTerms = me => [me && me.role, me && me.secretTeammateName, me && me.knownTeammateName].filter(Boolean);
  function compose() {
    const ids = ['museSpeechStep1','museSpeechStep2','museSpeechStep3','museSpeechStep4'];
    const values = ids.map(id => String(byId(id) && byId(id).value || '').trim());
    const missing = values.map((value,index) => value ? '' : ['立場','證據','推論','保留'][index]).filter(Boolean);
    const publicParts = values.slice(0,3);
    const publicText = publicParts.some(Boolean) ? publicParts.join('。') + '。' : '';
    return { values, missing, publicText };
  }
  function resultMismatch(text, room, me) {
    const round = room && GD.U && GD.U.curRound(room);
    const log = round && round.turnLogs && round.turnLogs[me && me.id];
    const body = String(text || '');
    return !!(log && Array.isArray(log.inspect) && log.inspect.some(item => {
      if (!item || item.displayedReal == null || !item.beastName || !body.includes(String(item.beastName))) return false;
      const saysReal = /真品|是真的|為真|是真/.test(body);
      const saysFake = /贗品|假的|為假|是假/.test(body);
      return item.displayedReal ? saysFake : saysReal;
    }));
  }
  function scan(text, room, me, frameValid) {
    const round = room && GD.U && GD.U.curRound(room);
    return Contract.scanSpeech({
      ownTurn:!!(room && me && room.status === 'discussion' && String(room.currentSpeakerId || '') === String(me.id)),
      frameValid, text, privateTerms:privateTerms(me),
      beastNames:(round && Array.isArray(round.beasts) ? round.beasts : []).map(beast => String(beast && beast.name || '')).filter(Boolean),
      resultMismatch:resultMismatch(text,room,me), identityReveal:false, contradiction:false
    });
  }
  async function submitSpeech(button) {
    if (locked) return;
    const room = Net.room(), me = UI.me();
    if (!room || !me || !isMuse()) return;
    const form = compose();
    if (form.missing.length) {
      UI.toast('MUSE 陳詞未送出，缺項：' + form.missing.join('、'), 'warn');
      const preview = byId('museSpeechParsePreview');
      if (preview) preview.textContent = '閘門拒收；缺項：' + form.missing.join('、');
      return;
    }
    const frameKey = Contract.frameKey(room, me.id);
    const safePublicText = Contract.maskPrivateText(form.publicText, privateTerms(me));
    if (safePublicText !== form.publicText) UI.toast('公開前已自動遮蔽本人私密字詞。', 'warn');
    const checked = scan(safePublicText, room, me, true);
    if (!checked.ok) {
      UI.toast('MUSE 陳詞硬性阻擋：' + checked.blockers.join('、'), 'warn');
      return;
    }
    if (checked.warnings.length) UI.toast('MUSE 陳詞提醒：' + checked.warnings.join('、') + '；仍由你自行判斷。', 'warn');
    if (!window.confirm('確認送出這三句公開陳詞？第四格只作內部檢查，不會公開。')) return;
    const latest = Net.room();
    if (!latest || Contract.frameKey(latest, me.id) !== frameKey) {
      UI.toast('陳詞畫面號已過期，請重新檢查後再送。', 'warn');
      return;
    }
    locked = true;
    if (button) button.disabled = true;
    try {
      const ok = await Net.act(r => Engine.speak(r, me.id, { text:safePublicText, source:'human' }));
      if (ok) {
        ['museSpeechStep1','museSpeechStep2','museSpeechStep3','museSpeechStep4'].forEach(id => { const field=byId(id); if(field) field.value=''; });
        const preview = byId('museSpeechParsePreview');
        if (preview) preview.textContent = '伺服器已回讀：陳詞送出成功。';
        UI.toast('MUSE 陳詞已由伺服器確認收到。', 'ok');
      } else {
        UI.toast('MUSE 陳詞未獲伺服器確認；請檢查連線狀態。', 'warn');
      }
    } catch (error) {
      UI.toast('MUSE 陳詞送出失敗：' + String(error && error.code || error && error.message || 'UNKNOWN'), 'warn');
    } finally {
      locked = false;
      if (button) button.disabled = false;
    }
  }
  function previewSpeech() {
    const room = Net.room(), me = UI.me();
    if (!isMuse()) return { ok:false, blockers:['非 MUSE 模式'], warnings:[], missing:[], publicText:'' };
    const form = compose();
    if (form.missing.length) {
      return { ok:false, blockers:['缺項：' + form.missing.join('、')], warnings:[], missing:form.missing, publicText:form.publicText };
    }
    const safePublicText = Contract.maskPrivateText(form.publicText, privateTerms(me));
    return Object.assign({}, scan(safePublicText, room, me, !!(room && me)), {
      missing:[], publicText:safePublicText
    });
  }
  function capture(event) {
    if (!isMuse()) return;
    const target = event.target && event.target.closest ? event.target.closest('#btnSpeakType,#btnSpeakPass,#publicSubtitleBtn') : null;
    if (!target) return;
    if (target.id === 'btnSpeakType') {
      event.preventDefault(); event.stopImmediatePropagation();
      const send = byId('museSpeechSend');
      submitSpeech(send);
      return;
    }
    if (target.id === 'btnSpeakPass') {
      event.preventDefault(); event.stopImmediatePropagation();
      const room=Net.room(), me=UI.me();
      if (!room || !me || String(room.currentSpeakerId || '') !== String(me.id)) {
        UI.toast('目前不是你的陳詞回合。', 'warn'); return;
      }
      const key=Contract.frameKey(room,me.id);
      if (!window.confirm('確認本輪直接過？')) return;
      const latest=Net.room();
      if (!latest || Contract.frameKey(latest,me.id)!==key) {
        UI.toast('畫面號已過期，請重新確認。', 'warn'); return;
      }
      if (locked) return;
      locked=true; target.disabled=true;
      Promise.resolve(Net.act(r => Engine.speak(r,me.id,{text:'',pass:true,source:'human'})))
        .then(ok => UI.toast(ok ? '已收到直接過的伺服器確認。' : '直接過未獲伺服器確認。',ok?'ok':'warn'))
        .catch(error => UI.toast('直接過失敗：'+String(error && error.code || error && error.message || 'UNKNOWN'),'warn'))
        .finally(() => {locked=false;target.disabled=false;});
      return;
    }
    if (target.id === 'publicSubtitleBtn') {
      const input=byId('publicSubtitleInput');
      const me=UI.me();
      if (!input || !me) return;
      const masked=Contract.maskPrivateText(String(input.value || ''),privateTerms(me));
      if (masked !== input.value) {
        input.value=masked;
        UI.toast('公開字幕送出前已遮蔽本人私密字詞。','warn');
      }
    }
  }
  document.addEventListener('click',capture,true);
  GD.MuseSpeech = { previewSpeech, submitSpeech };
  UI.on('render', () => { pendingFrame = ''; });
  if (typeof GD.MuseTerminalSpeechReady === 'function') GD.MuseTerminalSpeechReady();
})(window.GD);
