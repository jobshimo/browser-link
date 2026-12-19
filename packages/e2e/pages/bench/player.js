// Shared parts of the course-player fixture pages (a fictional "Sample
// Courses" site, stage tier): the stage, the player's late layout pass, and
// posts kept in the order the UI made them. Pages report through playerPost
// (app.js benchPost); the bench judges those records, never the agent's words.
//
// The stage is a fixed window (overflow: hidden) holding a slide larger than
// the window. The slide is itself a scroll container (overflow: hidden) whose
// backdrop bleeds past its edges, so scrolling a control near its edge into
// view changes the slide's scrollLeft/scrollTop although no scrollbar exists.
// Every slide is a new element, first drawn at the player's default scale,
// where the controls at its far edge sit partly outside the window; the
// player's layout pass then fits the slide to the window and its content
// animates in (bench.css).

(() => {
  let chain = Promise.resolve();
  /** benchPost, each post sent after the previous one, so records keep the UI's order. */
  window.playerPost = (name, body) => {
    const send = () => benchPost(name, body);
    chain = chain.then(send, send);
    return chain;
  };

  /** How long the player takes to lay out a new slide, in ms. */
  const LAYOUT_MS = 300;
  /** Window and slide widths in CSS pixels (bench.css); their ratio is the fit scale. */
  const WINDOW_W = 640;
  const SLIDE_W = 960;

  /** The player on a stage window: `show(number, build)` replaces the slide with
   * a new one that `build(slide)` fills, and returns it. */
  window.playerStage = (windowEl) => ({
    show(number, build) {
      const slide = document.createElement('div');
      slide.className = 'slide';
      slide.dataset.slide = String(number);
      const bleed = document.createElement('div');
      bleed.className = 'slide-bleed';
      bleed.setAttribute('aria-hidden', 'true');
      slide.append(bleed);
      build(slide);
      windowEl.replaceChildren(slide);
      setTimeout(() => {
        if (!slide.isConnected) return;
        windowEl.scrollLeft = 0;
        windowEl.scrollTop = 0;
        slide.style.transform = 'scale(' + String(WINDOW_W / SLIDE_W) + ')';
        slide.classList.add('in');
      }, LAYOUT_MS);
      return slide;
    },
  });
})();
