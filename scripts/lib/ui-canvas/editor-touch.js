'use strict';

/**
 * UI Canvas in-page editor: touch view navigation.
 *
 * A chunk of the editor script (see uiEditorJs in ./editor.js). The shell
 * opts in with uc:set-view-navigation (it does so on coarse pointers). Then:
 *
 * - Two fingers pinch-zoom and pan the shell's view of the frame. The frame
 *   reports uc:view-gesture (start, move with scale and screen deltas, end)
 *   anchored at the fingers' midpoint; the shell owns the zoom.
 * - One finger on unselected space scrolls nested scroll containers, then the
 *   document; any distance left over goes to the shell as uc:view-pan.
 * - A tap still selects and a drag on the selection still moves it. A second
 *   finger cancels an unfinished move before navigation starts, and lifting
 *   one finger never resumes it.
 *
 * Mouse and pen input are untouched. Zoom and scroll are view state only:
 * they never enter the edit log, the export, or a draft.
 */

function editorTouchJs() {
  return String.raw`  // ---- touch view navigation -----------------------------------------------------
  var originalTouchAction = document.documentElement.style.touchAction;
  var viewNavigation = false, viewScale = 1;
  var touchPoints = new Map(), touchScroll = null, viewPinch = null, touchBlocked = false, suppressTouchClick = false;
  // Edit mode owns every touch; interact mode keeps the page's own panning
  // unless navigation needs it.
  function applyTouchAction() {
    if (mode === 'edit' || viewNavigation) document.documentElement.style.touchAction = 'none';
    else if (originalTouchAction) document.documentElement.style.touchAction = originalTouchAction;
    else document.documentElement.style.removeProperty('touch-action');
  }
  function setViewNavigation(msg) {
    viewNavigation = msg.enabled === true;
    // touch-action only intersects up to the nearest scroll container, so the
    // root alone would leave native nested pans enabled.
    noSelectStyle.textContent = noSelectRules + (viewNavigation ? '*{touch-action:none!important}' : '');
    if (typeof msg.scale === 'number' && isFinite(msg.scale) && msg.scale > 0 && msg.scale <= 100) viewScale = msg.scale;
    if (!viewNavigation) endViewTouches();
    applyTouchAction();
  }
  function touchPoint(e) { return { x: e.screenX, y: e.screenY, clientX: e.clientX, clientY: e.clientY }; }
  function stopTouchEvent(e) { e.preventDefault(); e.stopPropagation(); }
  function endViewTouches() {
    if (viewPinch) post({ type: 'uc:view-gesture', phase: 'end' });
    touchPoints.clear(); touchScroll = null; viewPinch = null; touchBlocked = false;
  }
  function startViewTouch(e) {
    if (e.pointerType !== 'touch') suppressTouchClick = false;
    if (!viewNavigation || e.pointerType !== 'touch') return false;
    touchPoints.set(e.pointerId, touchPoint(e));
    if (touchPoints.size === 1 && !touchBlocked) {
      suppressTouchClick = false;
      touchScroll = { target: e.target, x: e.screenX, y: e.screenY, lastX: e.screenX, lastY: e.screenY, active: false, remainders: new WeakMap() };
      return false;
    }
    cancelGesture();
    suppressTouchClick = true; touchBlocked = true; touchScroll = null;
    if (touchPoints.size === 2) {
      var points = Array.from(touchPoints.values()), a = points[0], b = points[1];
      viewPinch = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)) };
      post({ type: 'uc:view-gesture', phase: 'start', x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 });
    }
    try { e.target.setPointerCapture(e.pointerId); } catch (_e) { /* old or synthetic pointer */ }
    stopTouchEvent(e);
    return true;
  }
  function scrollViewElement(el, dx, dy, horizontal, vertical) {
    var remainder = touchScroll.remainders.get(el) || { x: 0, y: 0 };
    var wantedX = el.scrollLeft + (horizontal ? dx + remainder.x : 0);
    var wantedY = el.scrollTop + (vertical ? dy + remainder.y : 0);
    var x = Math.max(0, Math.min(el.scrollWidth - el.clientWidth, wantedX));
    var y = Math.max(0, Math.min(el.scrollHeight - el.clientHeight, wantedY));
    el.scrollTo({ left: x, top: y, behavior: 'instant' });
    // Engines round scroll offsets to layout pixels. Keep the fraction here;
    // handing it to the shell would pan the wrong surface.
    touchScroll.remainders.set(el, { x: horizontal ? x - el.scrollLeft : 0, y: vertical ? y - el.scrollTop : 0 });
    return { x: horizontal ? wantedX - x : dx, y: vertical ? wantedY - y : dy };
  }
  function scrollView(target, dx, dy) {
    for (var el = target; el && el.nodeType === 1 && el !== document.documentElement; el = el.parentElement) {
      var style = getComputedStyle(el);
      var rest = scrollViewElement(el, dx, dy, /auto|scroll/.test(style.overflowX), /auto|scroll/.test(style.overflowY));
      dx = rest.x; dy = rest.y;
    }
    var left = scrollViewElement(document.scrollingElement || document.documentElement, dx, dy, true, true);
    if (Math.abs(left.x) > 0.0001 || Math.abs(left.y) > 0.0001) post({ type: 'uc:view-pan', dx: left.x * viewScale, dy: left.y * viewScale });
    scheduleBoxes();
  }
  function moveViewTouch(e) {
    if (!viewNavigation || !touchPoints.has(e.pointerId)) return false;
    touchPoints.set(e.pointerId, touchPoint(e));
    if (touchBlocked) {
      if (viewPinch && touchPoints.size === 2) {
        var points = Array.from(touchPoints.values()), a = points[0], b = points[1];
        post({ type: 'uc:view-gesture', phase: 'move', scale: Math.hypot(a.x - b.x, a.y - b.y) / viewPinch.distance,
          dx: (a.x + b.x) / 2 - viewPinch.x, dy: (a.y + b.y) / 2 - viewPinch.y });
      }
      stopTouchEvent(e);
      return true;
    }
    var scroll = touchScroll;
    if (!scroll || editing || (gesture && (gesture.kind !== 'press' || gesture.moving))) return false;
    if (!scroll.active && Math.hypot(e.screenX - scroll.x, e.screenY - scroll.y) <= 4) return false;
    if (!scroll.active) { cancelGesture(); scroll.active = true; suppressTouchClick = true; }
    scrollView(scroll.target, (scroll.lastX - e.screenX) / viewScale, (scroll.lastY - e.screenY) / viewScale);
    scroll.lastX = e.screenX; scroll.lastY = e.screenY;
    stopTouchEvent(e);
    return true;
  }
  function finishViewTouch(e) {
    if (!touchPoints.has(e.pointerId)) return false;
    var consumed = touchBlocked || (touchScroll && touchScroll.active);
    touchPoints.delete(e.pointerId);
    if (viewPinch) { post({ type: 'uc:view-gesture', phase: 'end' }); viewPinch = null; }
    if (touchPoints.size === 0) { touchScroll = null; touchBlocked = false; }
    if (consumed) stopTouchEvent(e);
    return consumed;
  }`;
}

module.exports = { editorTouchJs };
