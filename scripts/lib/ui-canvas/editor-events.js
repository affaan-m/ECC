'use strict';

/**
 * UI Canvas in-page editor: DOM event wiring for pointer and keyboard input.
 *
 * A chunk of the editor script (see uiEditorJs in ./editor.js). Pointer
 * events with capture carry every gesture through release, so mouse, pen and
 * touch share one path; touch navigation (./editor-touch.js) gets the first
 * look at each touch. Gesture split:
 *
 *   drag on the selection        move it in place (transform)
 *   Alt-drag on the selection    reorder it among siblings or into a container
 *   drag from unselected space   draw a selection region
 *   drag a handle                scale the selection bounds
 *   Alt-drag a handle            resize one element's CSS layout box
 */

function editorEventsJs() {
  return String.raw`  // ---- DOM events ----------------------------------------------------------------
  var noSelectStyle = document.createElement('style');
  noSelectStyle.setAttribute('data-ecc-ui-canvas', 'noselect');
  var noSelectRules = '[data-ecc-ui-canvas-noselect] *{user-select:none!important;cursor:inherit}';
  noSelectStyle.textContent = noSelectRules;
  document.head && document.head.appendChild(noSelectStyle);

  function capturePointer(node, event) {
    try { if (node && node.setPointerCapture) node.setPointerCapture(event.pointerId); } catch (_e) { /* synthetic or older pointer */ }
  }

  document.addEventListener('pointermove', function (e) {
    if (moveViewTouch(e)) return;
    if (gesture) {
      e.preventDefault();
      e.stopPropagation();
      if (gesture.kind === 'resize') { doResize(e); return; }
      if (gesture.kind === 'scale') { doScale(e); return; }
      if (gesture.kind === 'press') {
        // Track the move that starts the drag too, so a fast flick still lands.
        if (Math.hypot(e.clientX - gesture.x0, e.clientY - gesture.y0) > 4) beginSelectDrag(e);
        return;
      }
      if (gesture.kind === 'move' || gesture.kind === 'nudge') { doDrag(e); return; }
      doSelectDrag(e);
      return;
    }
    if (mode !== 'edit' || editing) return;
    var target = e.target;
    hovered = selectable(target) ? target : null;
    scheduleBoxes();
  }, true);

  document.addEventListener('pointerdown', function (e) {
    if (startViewTouch(e)) return;
    if (mode !== 'edit' || e.button !== 0) return;
    // Cancelling pointerdown also cancels the click's focus; keyboard
    // shortcuts (arrows, Delete, Cmd/Ctrl+G, Escape) need this frame focused.
    if (!document.hasFocus()) { try { window.focus(); } catch (_e) { /* focus refused */ } }
    var path = e.composedPath ? e.composedPath() : [e.target];
    var first = path[0];
    if (editing && editing.el.contains(e.target)) return;
    if (first && first.classList && first.classList.contains('handle') && first.getRootNode() === root) {
      e.preventDefault();
      e.stopPropagation();
      if (editing) commitTextEdit();
      var dir = first.getAttribute('data-dir');
      if (e.altKey && selection.length === 1 && selected !== document.body) startResize(dir, e);
      else startScale(dir, e);
      capturePointer(first, e);
      return;
    }
    if (editing) commitTextEdit();
    // Blank space below a short body still starts a region.
    var target = e.target === document.documentElement ? document.body : e.target;
    if (!selectable(target)) return;
    e.preventDefault();
    e.stopPropagation();
    startSelectPress(target, e);
    capturePointer(e.target, e);
  }, true);

  document.addEventListener('pointerup', function (e) {
    if (finishViewTouch(e)) return;
    if (!gesture) return;
    var g = gesture;
    // Include the release point even if the browser coalesced the last move.
    if (g.kind === 'translate' || g.kind === 'marquee') doSelectDrag(e);
    gesture = null;
    if (g.kind === 'resize') endResize(g);
    else if (g.kind === 'move' || g.kind === 'nudge') endDrag(g);
    else finishSelectGesture(g);
    e.preventDefault();
    e.stopPropagation();
  }, true);
  document.addEventListener('pointercancel', function () { cancelGesture(); endViewTouches(); }, true);
  window.addEventListener('blur', function () { cancelGesture(); endViewTouches(); });
  window.addEventListener('orientationchange', function () { cancelGesture(); endViewTouches(); });

  document.addEventListener('click', function (e) {
    if (viewNavigation && suppressTouchClick) { e.preventDefault(); e.stopPropagation(); return; }
    if (mode !== 'edit') return;
    if (editing && editing.el.contains(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
  }, true);

  document.addEventListener('dblclick', function (e) {
    if (mode !== 'edit') return;
    if (editing && editing.el.contains(e.target)) return;
    if (!selectable(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    select(e.target);
    startTextEdit(e.target);
  }, true);

  document.addEventListener('keydown', function (e) {
    var meta = e.metaKey || e.ctrlKey;
    if (meta && e.key.toLowerCase() === 'i' && !editing) { e.preventDefault(); post({ type: 'uc:toggle-mode' }); return; }
    if (editing) {
      if (e.key === 'Escape') { e.preventDefault(); finishTextEdit(true); }
      else if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); commitTextEdit(); }
      return;
    }
    if (mode !== 'edit') return;
    if (e.key === 'Escape' && gesture) { e.preventDefault(); cancelGesture(); return; }
    if (gesture) return;
    if (meta && e.key.toLowerCase() === 'g') { e.preventDefault(); groupSelection(e.shiftKey); return; }
    if (meta && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
    if (meta && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); return; }
    if (e.key === 'Escape') { if (selected) { e.preventDefault(); deselect(); } return; }
    if (!selected) return;
    if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); removeSelected(); return; }
    if (e.key === 'Enter') {
      e.preventDefault();
      if (e.shiftKey) { if (selected.parentElement && selectable(selected.parentElement)) select(selected.parentElement); }
      else { var kids = elementChildren(selected); if (kids.length) select(kids[0]); else startTextEdit(selected); }
      return;
    }
    if (e.key === 'Tab') {
      e.preventDefault();
      var next = e.shiftKey ? selected.previousElementSibling : selected.nextElementSibling;
      while (next && isOurs(next)) next = e.shiftKey ? next.previousElementSibling : next.nextElementSibling;
      if (next) select(next);
      return;
    }
    var step = e.shiftKey ? 10 : 1;
    if (e.key === 'ArrowLeft') { e.preventDefault(); nudgeSelection(-step, 0); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); nudgeSelection(step, 0); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); nudgeSelection(0, -step); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); nudgeSelection(0, step); }
  }, true);

  document.addEventListener('focusout', function (e) {
    if (editing && e.target === editing.el) setTimeout(function () { if (editing && editing.el === e.target) commitTextEdit(); }, 0);
  }, true);
`;
}

module.exports = { editorEventsJs };
