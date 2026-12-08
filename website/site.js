const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const motionButton = document.querySelector('.motion-toggle');
let motionPaused = reducedMotion.matches;
let stopScreenshotTransition = () => {};
function updateMotion() {
  document.documentElement.classList.toggle('motion-paused', motionPaused);
  motionButton.setAttribute('aria-pressed', String(motionPaused));
  motionButton.innerHTML = `${motionPaused ? 'Resume' : 'Pause'} motion <span aria-hidden="true">${motionPaused ? '▷' : 'Ⅱ'}</span>`;
  if (motionPaused || reducedMotion.matches) stopScreenshotTransition();
}
motionButton.addEventListener('click', () => { motionPaused = !motionPaused; updateMotion(); });
reducedMotion.addEventListener('change', event => { motionPaused = event.matches; updateMotion(); });
updateMotion();

if ('IntersectionObserver' in window && !reducedMotion.matches) {
  document.documentElement.classList.add('js-motion');
  const revealObserver = new IntersectionObserver(entries => {
    entries.forEach(entry => {
      if (entry.isIntersecting) { entry.target.classList.add('visible'); revealObserver.unobserve(entry.target); }
    });
  }, { threshold: 0.06 });
  document.querySelectorAll('.reveal').forEach(element => revealObserver.observe(element));
}

const menuButton = document.querySelector('.mobile-menu-button');
const mobileNavigation = document.querySelector('#mobile-nav');
function closeMenu() { menuButton.setAttribute('aria-expanded', 'false'); mobileNavigation.hidden = true; }
menuButton.addEventListener('click', () => {
  const expanded = menuButton.getAttribute('aria-expanded') !== 'true';
  menuButton.setAttribute('aria-expanded', String(expanded));
  mobileNavigation.hidden = !expanded;
});
mobileNavigation.addEventListener('click', event => { if (event.target.closest('a')) closeMenu(); });
document.addEventListener('keydown', event => { if (event.key === 'Escape' && !mobileNavigation.hidden) { closeMenu(); menuButton.focus(); } });
matchMedia('(min-width: 641px)').addEventListener('change', event => { if (event.matches) closeMenu(); });

const screenshots = {
  welcome: { file: 'screenshots/welcome-dark.png', title: 'Start', alt: 'The actual Agent Git welcome screen in English with its project picker and introductory walkthrough.', caption: 'Open a local repository or explore the built-in sample workspace.' },
  prompt: { file: 'screenshots/prompt-dark.png', title: 'Prompt', alt: 'Agent Git with a task entered in the composer, the Discord connection icon lit, and two Codex Steps in the workspace.', caption: 'Describe the next change. Keep the conversation connected to Discord.' },
  review: { file: 'screenshots/review-dark.png', title: 'Review', alt: 'Agent Git showing three Codex Steps and the newest change in its side-by-side diff editor.', caption: 'A new agent turn becomes a third Step. Review exactly what changed.' },
  steer: { file: 'screenshots/question-dark.png', title: 'Steer', alt: 'Agent Git with selected code attached to the native comment dialog and guidance ready to send to the agent.', caption: 'Select the code and guide the next change, with the exact lines attached.' },
  whatif: { file: 'screenshots/what-if-dark.png', title: 'What if', alt: 'Agent Git showing the conversation fork tooltip on the second Codex Step, with three Steps visible.', caption: 'Try another direction from an earlier Step. Keep the original conversation.' }
};
const tabs = [...document.querySelectorAll('[data-view]')];
const order = Object.keys(screenshots);
let current = 'welcome';
let renderedScreenshot = current;
let screenshotRequest = 0;
let transitionAnimations = [];
let outgoingScreenshot;
const picture = document.querySelector('#product-screenshot');
const screenshotLink = document.querySelector('.screenshot-link');
const screenshotCaption = document.querySelector('#screenshot-caption');
const readyScreenshots = new Set();
const screenshotLoads = new Map();

stopScreenshotTransition = () => {
  transitionAnimations.forEach(animation => animation.cancel());
  transitionAnimations = [];
  outgoingScreenshot?.remove();
  outgoingScreenshot = undefined;
};

function prepareScreenshot(name) {
  if (!screenshotLoads.has(name)) {
    const preload = new Image();
    preload.src = `./assets/${screenshots[name].file}`;
    screenshotLoads.set(name, preload.decode().then(() => {
      readyScreenshots.add(name);
      return true;
    }).catch(() => {
      screenshotLoads.delete(name);
      return false;
    }));
  }
  return screenshotLoads.get(name);
}

function updateScreenshotTabs(name, focus = false) {
  tabs.forEach(tab => {
    const active = tab.dataset.view === name;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
    if (active && focus) tab.focus({ preventScroll: true });
  });
}

function renderScreenshot(name, direction) {
  const shot = screenshots[name];
  const animate = name !== renderedScreenshot && !motionPaused && !reducedMotion.matches && picture.complete && picture.naturalWidth > 0;
  stopScreenshotTransition();
  if (animate) {
    outgoingScreenshot = picture.cloneNode();
    outgoingScreenshot.removeAttribute('id');
    outgoingScreenshot.className = 'screenshot-outgoing';
    outgoingScreenshot.alt = '';
    outgoingScreenshot.setAttribute('aria-hidden', 'true');
    screenshotLink.append(outgoingScreenshot);
  }
  const src = `./assets/${shot.file}`;
  picture.src = src;
  picture.alt = shot.alt;
  document.querySelector('#screenshot-panel').setAttribute('aria-labelledby', `tab-${name}`);
  screenshotLink.href = src;
  screenshotLink.setAttribute('aria-label', `Open the full-size Agent Git ${shot.title.toLowerCase()} screenshot`);
  document.querySelector('#screenshot-fullsize').href = src;
  screenshotCaption.textContent = shot.caption;
  const next = order[(order.indexOf(name) + 1) % order.length];
  document.querySelector('#screenshot-next').innerHTML = `Next: ${screenshots[next].title} <span aria-hidden="true">→</span>`;
  renderedScreenshot = name;
  if (animate) {
    const timing = { duration: 560, easing: 'cubic-bezier(.22,1,.36,1)' };
    transitionAnimations = [
      picture.animate([
        { opacity: .15, transform: `translateY(${direction * 32}px) scale(1.025)` },
        { opacity: 1, transform: 'translateY(0) scale(1)' },
      ], timing),
      outgoingScreenshot.animate([
        { opacity: 1, transform: 'translateY(0) scale(1)' },
        { opacity: 0, transform: `translateY(${-direction * 20}px) scale(.985)` },
      ], { ...timing, fill: 'forwards' }),
      screenshotCaption.animate([
        { opacity: .25, transform: `translateY(${direction * 8}px)` },
        { opacity: 1, transform: 'translateY(0)' },
      ], { ...timing, duration: 420 }),
    ];
    transitionAnimations[0].onfinish = stopScreenshotTransition;
  }
}

function selectScreenshot(name, focus = false) {
  if (!screenshots[name]) return;
  const direction = order.indexOf(name) >= order.indexOf(current) ? 1 : -1;
  const request = ++screenshotRequest;
  current = name;
  updateScreenshotTabs(name, focus);
  if (name === renderedScreenshot || readyScreenshots.has(name)) {
    renderScreenshot(name, direction);
    return;
  }
  // Keep the current picture until the next one is decoded. Only the latest
  // selection may finish a load, so fast scrolling cannot restore a stale page.
  void prepareScreenshot(name).then(ready => {
    if (request !== screenshotRequest) return;
    if (ready) renderScreenshot(name, direction);
    else {
      const restoreFocus = focus && document.activeElement === tabs.find(tab => tab.dataset.view === name);
      current = renderedScreenshot;
      updateScreenshotTabs(current, restoreFocus);
    }
  });
}

// Let the document keep scrolling while the gallery stays in view for each page.
// Native scrolling preserves trackpad inertia, keyboard navigation, and anchor links.
const story = document.querySelector('#screenshot-story');
const stage = story.querySelector('.screenshot-stage');
const desktopStory = matchMedia('(min-width: 761px) and (min-height: 560px) and (hover: hover)');
let storyStep = 0;
let storyRunway = 0;
let scrollFrame = 0;
let previousStoryWidth = 0;
let previousStoryTop = 0;

function updateStoryPage() {
  scrollFrame = 0;
  if (!story.classList.contains('is-scroll-story')) return;
  const progress = -story.getBoundingClientRect().top;
  const bounds = stage.getBoundingClientRect();
  if (bounds.top < innerHeight && bounds.bottom > 0) {
    const index = Math.max(0, Math.min(order.length - 1, Math.round(progress / storyStep)));
    if (current !== order[index]) selectScreenshot(order[index]);
  }
}

function scheduleStoryPage() {
  if (!scrollFrame) scrollFrame = requestAnimationFrame(updateStoryPage);
}

function layoutStory() {
  const enabled = desktopStory.matches && !reducedMotion.matches;
  const previousBounds = story.getBoundingClientRect();
  const wasEnabled = story.classList.contains('is-scroll-story');
  const selectedIndex = order.indexOf(current);
  // Resizing can move the section before this handler runs. Use its last layout
  // position to decide whether the visitor was still inside the pinned gallery.
  const previousProgress = scrollY - previousStoryTop;
  const wasActive = wasEnabled && previousProgress >= -1 && previousProgress <= storyRunway + 1;
  const wasPast = previousBounds.bottom <= 0;
  story.classList.toggle('is-scroll-story', enabled);
  if (!enabled) {
    if (wasActive) {
      window.scrollTo({ top: scrollY + stage.getBoundingClientRect().top - 24, behavior: 'instant' });
    } else if (wasEnabled && wasPast) {
      window.scrollBy({ top: story.getBoundingClientRect().height - previousBounds.height, behavior: 'instant' });
    }
    return;
  }
  const height = innerHeight;
  storyStep = Math.min(320, Math.max(180, Math.round(height * .28)));
  // Center each page on its scroll position, with half an interval at each end.
  storyRunway = storyStep * (order.length - 1);
  story.style.setProperty('--story-height', `${height}px`);
  story.style.setProperty('--story-runway', `${storyRunway}px`);
  // Reserve room for tabs, image attribution, the caption, and breathing space.
  let width = Math.min(story.clientWidth, (height - 190) * 1500 / 931);
  story.style.setProperty('--story-width', `${width}px`);
  const nonImageHeight = [...stage.children].reduce((total, element) => {
    const style = getComputedStyle(element);
    return total + element.getBoundingClientRect().height + parseFloat(style.marginTop) + parseFloat(style.marginBottom);
  }, 48) - picture.offsetHeight;
  width = Math.min(story.clientWidth, Math.max(240, (height - nonImageHeight - 4) * 1500 / 931));
  story.style.setProperty('--story-width', `${width}px`);
  if (wasActive) {
    window.scrollTo({ top: scrollY + story.getBoundingClientRect().top + selectedIndex * storyStep, behavior: 'instant' });
  } else if (wasPast) {
    window.scrollBy({ top: story.getBoundingClientRect().height - previousBounds.height, behavior: 'instant' });
  } else if (!wasEnabled && previousBounds.top < innerHeight && previousBounds.bottom > 0) {
    window.scrollTo({ top: scrollY + story.getBoundingClientRect().top + order.indexOf(current) * storyStep, behavior: 'instant' });
  }
  previousStoryTop = scrollY + story.getBoundingClientRect().top;
  scheduleStoryPage();
}

function chooseScreenshot(name, focus = false) {
  selectScreenshot(name, focus);
  if (!story.classList.contains('is-scroll-story')) return;
  const bounds = stage.getBoundingClientRect();
  if (bounds.top >= innerHeight || bounds.bottom <= 0) return;
  const top = scrollY + story.getBoundingClientRect().top;
  window.scrollTo({ top: top + order.indexOf(name) * storyStep, behavior: 'instant' });
}

window.addEventListener('scroll', scheduleStoryPage, { passive: true });
window.addEventListener('resize', layoutStory);
desktopStory.addEventListener('change', layoutStory);
reducedMotion.addEventListener('change', layoutStory);
if ('ResizeObserver' in window) {
  new ResizeObserver(() => {
    if (story.clientWidth !== previousStoryWidth) {
      previousStoryWidth = story.clientWidth;
      layoutStory();
    }
  }).observe(story);
}
document.fonts.ready.then(layoutStory);
if ('IntersectionObserver' in window) {
  const preloadObserver = new IntersectionObserver(entries => {
    if (!entries.some(entry => entry.isIntersecting)) return;
    order.forEach(name => { void prepareScreenshot(name); });
    preloadObserver.disconnect();
  }, { rootMargin: '800px' });
  preloadObserver.observe(story);
}

for (const tab of tabs) {
  tab.addEventListener('click', () => chooseScreenshot(tab.dataset.view));
  tab.addEventListener('keydown', event => {
    const index = order.indexOf(current);
    const target = event.key === 'ArrowRight' ? (index + 1) % order.length : event.key === 'ArrowLeft' ? (index + order.length - 1) % order.length : event.key === 'Home' ? 0 : event.key === 'End' ? order.length - 1 : -1;
    if (target >= 0) { event.preventDefault(); chooseScreenshot(order[target], true); }
  });
}
document.querySelector('#screenshot-next').addEventListener('click', () => chooseScreenshot(order[(order.indexOf(current) + 1) % order.length]));
selectScreenshot(current);
layoutStory();
