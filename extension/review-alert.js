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

  // A soft two-note "叮—叮" instead of the old urgent triple beep: the alarm is
  // long, so it has to stay pleasant after the tenth repetition.
  function burst(ctx, at) {
    [0, .34].forEach((offset, index) => {
      const tone = ctx.createOscillator(), gain = ctx.createGain(), start = at + offset;
      tone.type = 'sine';
      tone.frequency.value = index ? 1318 : 1046;
      gain.gain.setValueAtTime(0, start);
      gain.gain.linearRampToValueAtTime(.16, start + .012);
      gain.gain.exponentialRampToValueAtTime(.0001, start + .42);
      tone.connect(gain);
      gain.connect(ctx.destination);
      tone.start(start);
      tone.stop(start + .45);
    });
  }

  async function ring(id, ctx) {
    const started = Date.now();
    while (session?.id === id && !session.stopped && Date.now() - started < MAX_MS) {
      burst(ctx, ctx.currentTime + .03);
      // Two soft notes, then a quiet gap so it reads as a reminder, not a siren.
      await new Promise(resolve => setTimeout(resolve, 2400));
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
