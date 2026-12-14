'use strict';

/**
 * UI Canvas shell: touch view navigation, as a chunk of the shell client
 * script (see uiClientJs in ./ui.js, which inlines it inside its closure and
 * provides $, frame, viewportEl, actual, layoutStage and postToFrame).
 *
 * On coarse pointers (phones, tablets, touch screens) the shell turns on
 * uc:set-view-navigation in the editor and shows zoom out, the shown scale,
 * zoom in and Fit (#zoomCtl) in the status bar. The editor reports pinches as
 * uc:view-gesture (anchored at the fingers' midpoint, in frame CSS pixels)
 * and leftover one-finger scrolling as uc:view-pan; the shell zooms the
 * device and scrolls the stage. Zoom never reloads the frame and never
 * reaches the edit log, the export or a draft. Mouse editing is unchanged.
 */

function navigationClientJs() {
  return String.raw`  // --- touch view navigation -------------------------------------------------------
  const coarsePointer = window.matchMedia ? window.matchMedia('(any-pointer: coarse)') : null;
  let viewNavigation = Boolean(coarsePointer && coarsePointer.matches);
  let viewZoom = 1;
  let fitScale = 1;
  let viewPinch = null;
  let panRemainder = { x: 0, y: 0 };
  let sentNavigation = '';
  const zoomBar = $('zoomCtl');
  const zoomReadout = $('zoomPct');
  $('zoomOutBtn').addEventListener('click', () => zoomBy(1 / 1.25));
  $('zoomInBtn').addEventListener('click', () => zoomBy(1.25));
  $('zoomFitBtn').addEventListener('click', () => fitView());
  const clampZoom = value => Math.max(0.25, Math.min(4 / (fitScale || 1), value));
  // Called by layoutStage with the fitted scale; returns the zoom on top of it.
  function viewZoomFor(fit) {
    fitScale = fit;
    return viewNavigation ? clampZoom(viewZoom) : 1;
  }
  function syncNavigation() {
    zoomBar.hidden = !viewNavigation;
    zoomReadout.textContent = Math.round(actual.scale * 100) + '%';
    viewportEl.classList.toggle('zoomed', viewNavigation && viewZoom > 1.001);
    const state = viewNavigation + ':' + actual.scale;
    if (frameReady && state !== sentNavigation) {
      sentNavigation = state;
      postToFrame({ type: 'uc:set-view-navigation', enabled: viewNavigation, scale: actual.scale });
    }
  }
  function frameAnchor(x, y) {
    const rect = frame.getBoundingClientRect();
    return { x, y, clientX: rect.left + x * actual.scale, clientY: rect.top + y * actual.scale };
  }
  // Zoom so the frame point (x, y) lands at (clientX, clientY) in the shell.
  function zoomTo(value, anchor) {
    viewZoom = clampZoom(value);
    layoutStage();
    const rect = frame.getBoundingClientRect();
    viewportEl.scrollBy(rect.left + anchor.x * actual.scale - anchor.clientX, rect.top + anchor.y * actual.scale - anchor.clientY);
  }
  function zoomBy(factor) {
    const outer = viewportEl.getBoundingClientRect();
    const rect = frame.getBoundingClientRect();
    const clientX = outer.left + viewportEl.clientWidth / 2, clientY = outer.top + viewportEl.clientHeight / 2;
    zoomTo(viewZoom * factor, { x: (clientX - rect.left) / actual.scale, y: (clientY - rect.top) / actual.scale, clientX, clientY });
  }
  function fitView() {
    viewPinch = null;
    viewZoom = 1;
    panRemainder = { x: 0, y: 0 };
    layoutStage();
    viewportEl.scrollTo(0, 0);
  }
  const finite = value => typeof value === 'number' && Number.isFinite(value);
  function navigateView(msg) {
    if (!viewNavigation) return;
    if (msg.type === 'uc:view-pan') {
      if (!finite(msg.dx) || !finite(msg.dy)) return;
      const maxX = viewportEl.scrollWidth - viewportEl.clientWidth, maxY = viewportEl.scrollHeight - viewportEl.clientHeight;
      const x = Math.max(0, Math.min(maxX, viewportEl.scrollLeft + msg.dx + panRemainder.x));
      const y = Math.max(0, Math.min(maxY, viewportEl.scrollTop + msg.dy + panRemainder.y));
      viewportEl.scrollTo({ left: x, top: y, behavior: 'instant' });
      panRemainder = { x: x - viewportEl.scrollLeft, y: y - viewportEl.scrollTop };
      return;
    }
    if (msg.phase === 'end') { viewPinch = null; return; }
    if (msg.phase === 'start' && finite(msg.x) && finite(msg.y)) {
      panRemainder = { x: 0, y: 0 };
      viewPinch = Object.assign(frameAnchor(msg.x, msg.y), { zoom: viewZoom });
    } else if (msg.phase === 'move' && viewPinch && finite(msg.scale) && msg.scale > 0 && finite(msg.dx) && finite(msg.dy)) {
      zoomTo(viewPinch.zoom * msg.scale, { x: viewPinch.x, y: viewPinch.y, clientX: viewPinch.clientX + msg.dx, clientY: viewPinch.clientY + msg.dy });
    }
  }
  if (coarsePointer && coarsePointer.addEventListener) {
    coarsePointer.addEventListener('change', () => { viewNavigation = coarsePointer.matches; if (!viewNavigation) viewZoom = 1; layoutStage(); });
  }
`;
}

module.exports = { navigationClientJs };
