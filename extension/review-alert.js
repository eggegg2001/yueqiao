// Offscreen player for the manual-review alarm. It keeps beeping until the user
// deals with the task, so a paper that needs review cannot be missed while the
// sidebar is closed or the grading tab is in the background.
(() => {
  // Chrome closes an offscreen document after 30s without audio, so the loop must
  // keep producing sound; the cap only stops a runaway alarm on a forgotten tab.
  const MAX_MS = 10 * 60 * 1000;
  let session = null;
  let context = null;

  async function ensureContext() {
    if (!context || context.state === 'closed') context = new AudioContext();
    await Promise.race([context.resume(), new Promise((_, reject) => setTimeout(() => reject(Error('浏览器未允许播放提示音')), 2000))]);
    if (context.state !== 'running') throw Error('浏览器未允许播放提示音');
    return context;
  }

  // One burst is three short tones, the same shape as before.
  function burst(ctx, at) {
    for (let i = 0; i < 3; i++) {
      const tone = ctx.createOscillator(), gain = ctx.createGain(), start = at + i * .3;
      tone.type = 'sine';
      tone.frequency.value = 1100;
      gain.gain.setValueAtTime(0, start);
      gain.gain.linearRampToValueAtTime(.2, start + .008);
      gain.gain.setValueAtTime(.2, start + .13);
      gain.gain.linearRampToValueAtTime(0, start + .16);
      tone.connect(gain);
      gain.connect(ctx.destination);
      tone.start(start);
      tone.stop(start + .17);
    }
  }

  async function ring(id, ctx) {
    const started = Date.now();
    while (session?.id === id && !session.stopped && Date.now() - started < MAX_MS) {
      burst(ctx, ctx.currentTime + .03);
      // 900ms of tones, then a 1.1s pause so the alarm reads as urgent, not shrill.
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
  }

  async function play(id) {
    // Starting has to be reported now, not when the alarm ends: the caller waits
    // for a reply and the ring can last minutes.
    const ctx = await ensureContext();
    session = { id, stopped: false };
    void ring(id, ctx).finally(() => {
      // The alarm is over; release the audio context. The service worker closes
      // this document when it stopped the alarm, otherwise Chrome reaps it after
      // the usual 30 seconds of silence.
      context?.close().catch(() => {});
      context = null;
    });
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id || message?.target !== 'review-alert') return false;
    if (message.type === 'STOP_REVIEW_ALERT') {
      // One alarm at a time: a new paper replaces the ring of the previous one.
      if (session) session.stopped = true;
      respond({ ok: true });
      return true;
    }
    if (message.type !== 'PLAY_REVIEW_ALERT' || typeof message.eventId !== 'string') return false;
    if (session) session.stopped = true;
    play(message.eventId).then(() => respond({ ok: true }), error => respond({ ok: false, error: error.message }));
    return true;
  });
})();
