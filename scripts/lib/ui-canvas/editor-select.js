'use strict';

/**
 * UI Canvas in-page editor: selection, logical groups and live transforms.
 *
 * A chunk of the editor script (see uiEditorJs in ./editor.js, which inlines
 * it inside its closure and provides the edit log, overlay and helpers).
 *
 * - Click selects. The first click on a grouped element selects its whole
 *   logical group; clicking inside the selection again drills into the exact
 *   element. Shift-click toggles membership.
 * - A drag that starts on unselected space draws a region (either direction)
 *   and selects only fully enclosed components, keeping outermost roots so a
 *   descendant is never transformed twice. Shift adds to the selection.
 * - A drag that starts on the selection moves the actual components in place
 *   through a CSS transform, so flex and grid siblings keep their layout.
 *   The eight handles scale the visual selection bounds the same way.
 *   Pointer capture carries both through release; cancel restores them.
 * - Groups are a shared data-ecc-canvas-group attribute, never a wrapper, so
 *   layouts and selectors stay intact.
 *
 * Transform and group edits store every target's selector with its before
 * and after values, so one record replays, exports and undoes atomically.
 * The transform math (moving the origin to the center and composing through
 * scaled or rotated ancestors) follows the MIT editor these sources share.
 */

function editorSelectJs() {
  return String.raw`  // ---- selection, logical groups and live transforms ---------------------------
  var GROUP_ATTR = 'data-ecc-canvas-group';
  var TRANSFORM_PROPS = ['transform', 'transform-origin', 'display'];
  function selectionBounds(nodes) {
    var boxes = nodes.map(function (el) { return el.getBoundingClientRect(); });
    if (!boxes.length) return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    var left = Math.min.apply(null, boxes.map(function (r) { return r.left; }));
    var top = Math.min.apply(null, boxes.map(function (r) { return r.top; }));
    var right = Math.max.apply(null, boxes.map(function (r) { return r.right; }));
    var bottom = Math.max.apply(null, boxes.map(function (r) { return r.bottom; }));
    return { left: left, top: top, right: right, bottom: bottom, width: right - left, height: bottom - top };
  }
  // Code that assigns selected directly (remove, restore) still yields a
  // consistent one-element selection.
  function syncSelection() {
    if (selected !== (selection[0] || null)) selection = selected ? [selected] : [];
    selection = selection.filter(function (el) { return el.isConnected; });
    selected = selection[0] || null;
  }
  function groupMembers(el) {
    var grouped = el.closest('[' + GROUP_ATTR + ']');
    var id = grouped && grouped.getAttribute(GROUP_ATTR);
    if (!id) return [el];
    return Array.prototype.filter.call(document.querySelectorAll('[' + GROUP_ATTR + ']'), function (node) { return node.getAttribute(GROUP_ATTR) === id && selectable(node); });
  }
  function selectMany(nodes) {
    if (editing && !(nodes.length === 1 && nodes[0] === editing.el)) commitTextEdit();
    var unique = nodes.filter(function (el, i) { return nodes.indexOf(el) === i; });
    selection = unique.filter(function (el) {
      return selectable(el) && el.isConnected && !unique.some(function (other) { return other !== el && other.contains(el); });
    });
    selected = selection[0] || null;
    updateBoxes();
    postSelection();
  }
  function select(el) { selectMany(selectable(el) ? [el] : []); }
  function deselect() { selectMany([]); }

  // ---- transforms ---------------------------------------------------------------
  function individualMatrix(cs) {
    var result = new DOMMatrix();
    if (cs.rotate && cs.rotate !== 'none') result = result.rotate(parseFloat(cs.rotate) || 0);
    if (cs.scale && cs.scale !== 'none') {
      var parts = cs.scale.split(/\s+/).map(Number);
      result = result.scale(parts[0], parts.length > 1 ? parts[1] : parts[0]);
    }
    return result;
  }
  // Linear part of every ancestor transform, so screen deltas map into the
  // element's own coordinate space under scaled or rotated parents.
  function ancestorMatrix(el) {
    var chain = [], node = el.parentElement, result = new DOMMatrix();
    while (node) { chain.unshift(node); node = node.parentElement; }
    chain.forEach(function (parent) {
      var cs = getComputedStyle(parent);
      result = result.multiply(individualMatrix(cs)).multiply(new DOMMatrix(cs.transform === 'none' ? undefined : cs.transform));
      var zoom = parseFloat(cs.zoom);
      if (isFinite(zoom) && zoom > 0) result = result.scale(zoom);
    });
    result = result.multiply(individualMatrix(getComputedStyle(el)));
    result.e = 0; result.f = 0;
    return result;
  }
  function captureTransform() {
    return { bounds: selectionBounds(selection), items: selection.map(function (el) {
      var cs = getComputedStyle(el), rect = el.getBoundingClientRect();
      var matrix = new DOMMatrix(cs.transform === 'none' ? undefined : cs.transform);
      var origin = cs.transformOrigin.split(/\s+/).map(px);
      var width = el.offsetWidth || rect.width, height = el.offsetHeight || rect.height;
      var ox = (origin[0] || 0) - width / 2, oy = (origin[1] || 0) - height / 2;
      // Move the transform origin to the center without changing the rendered page.
      matrix.e += ox - matrix.a * ox - matrix.c * oy;
      matrix.f += oy - matrix.b * ox - matrix.d * oy;
      return { el: el, selector: selectorFor(el), before: captureInline(el, TRANSFORM_PROPS), matrix: matrix,
        parent: ancestorMatrix(el), inline: cs.display === 'inline', cx: rect.left + rect.width / 2, cy: rect.top + rect.height / 2 };
    }) };
  }
  function transformLive(state, dx, dy, sx, sy, degrees, anchorX, anchorY) {
    var bounds = state.bounds;
    var cx = anchorX === undefined ? bounds.left + bounds.width / 2 : anchorX;
    var cy = anchorY === undefined ? bounds.top + bounds.height / 2 : anchorY;
    var delta = new DOMMatrix().rotate(degrees || 0).scale(sx, sy);
    state.items.forEach(function (item) {
      var parent = item.parent, inverse = parent.inverse();
      var local = inverse.multiply(delta).multiply(parent).multiply(item.matrix);
      var point = delta.transformPoint({ x: item.cx - cx, y: item.cy - cy });
      var offset = inverse.transformPoint({ x: point.x + cx + dx - item.cx, y: point.y + cy + dy - item.cy });
      local.e = item.matrix.e + offset.x; local.f = item.matrix.f + offset.y;
      if (![local.a, local.b, local.c, local.d, local.e, local.f].every(isFinite)) return;
      applyInline(item.el, { transform: local.toString(), 'transform-origin': 'center center' });
      // Transforms do not apply to inline boxes.
      if (item.inline) item.el.style.display = 'inline-block';
    });
    updateBoxes();
  }
  function finishTransform(state, action) {
    var targets = state.items.map(function (item) { return { selector: item.selector, before: item.before, after: captureInline(item.el, TRANSFORM_PROPS) }; });
    if (targets.every(function (target) { return JSON.stringify(target.before) === JSON.stringify(target.after); })) return;
    var last = edits.length ? edits[edits.length - 1] : null;
    // Repeated moves, scales or rotations of the same components (arrow keys,
    // inspector sliders) coalesce into one record until a delivery snapshot
    // captures it.
    if (last && !last._exported && last.kind === 'transform' && last.action === action && !last.stale &&
        Date.now() - Date.parse(last.at) < 1500 && last.targets.length === targets.length &&
        targets.every(function (target, i) { return last.targets[i].selector === target.selector && last._targets && last._targets[i] === state.items[i].el; })) {
      targets.forEach(function (target, i) { last.targets[i].after = target.after; });
      last.at = new Date().toISOString();
      redoStack = [];
      postEdits(); postSelection(); scheduleBoxes();
      return;
    }
    var edit = newEdit('transform', state.items[0].el, { action: action, targets: targets });
    edit._targets = state.items.map(function (item) { return item.el; });
    edit._before = targets.map(function (target) { return target.before; });
    record(edit);
  }
  function transformSelection(dx, dy, sx, sy, degrees) {
    if (!selected || selected === document.body) return;
    var state = captureTransform();
    transformLive(state, dx || 0, dy || 0, sx === undefined ? 1 : sx, sy === undefined ? 1 : sy, degrees || 0);
    finishTransform(state, degrees ? 'rotate' : sx !== undefined ? 'scale' : 'move');
  }
  // Inspector size fields scale the visual selection bounds; uc:size keeps
  // resizing the CSS layout box.
  function transformCommand(msg) {
    var finite = function (n) { return typeof n === 'number' && isFinite(n); };
    if (finite(msg.scale) && msg.scale > 0 && msg.scale <= 100) transformSelection(0, 0, msg.scale, msg.scale, 0);
    else if (finite(msg.rotate) && Math.abs(msg.rotate) <= 3600) transformSelection(0, 0, 1, 1, msg.rotate);
    else if (finite(msg.width) || finite(msg.height)) {
      if ((finite(msg.width) && (msg.width < 1 || msg.width > 20000)) || (finite(msg.height) && (msg.height < 1 || msg.height > 20000))) return;
      var bounds = selectionBounds(selection);
      if (!bounds.width || !bounds.height) return;
      transformSelection(0, 0, finite(msg.width) ? msg.width / bounds.width : 1, finite(msg.height) ? msg.height / bounds.height : 1);
    }
  }
  function nudgeSelection(dx, dy) {
    if (selection.length > 1) transformSelection(dx, dy); else nudgeBy(dx, dy);
  }
  function groupSelection(ungroup) {
    if (!selected || selected === document.body || (!ungroup && selection.length < 2)) return;
    if (ungroup && !selection.some(function (el) { return el.hasAttribute(GROUP_ATTR); })) return;
    var id = ungroup ? null : 'g-' + Date.now().toString(36) + '-' + (editSeq + 1);
    var edit = newEdit('group', selected, { action: ungroup ? 'ungroup' : 'group', targets: selection.map(function (el) {
      return { selector: selectorFor(el), before: el.getAttribute(GROUP_ATTR), after: id };
    }) });
    if (applyEdit(edit)) { record(edit); toast(ungroup ? 'Ungrouped' : 'Grouped ' + selection.length + ' components'); }
  }
  function connected(nodes) { return Boolean(nodes) && nodes.every(function (node) { return node && node.isConnected; }); }
  // Transform and group edits: resolve every target or none, so a batch
  // replays atomically and a changed file flags the whole edit stale.
  function applyTargets(edit) {
    var nodes = connected(edit._targets) ? edit._targets : (edit.targets || []).map(function (target) {
      return target && typeof target.selector === 'string' ? resolveForEdit(target.selector, edit.sourceRevision) : null;
    });
    if (!nodes.length || nodes.some(function (node) { return !node; })) return false;
    if (!edit._before) edit._before = nodes.map(function (node) { return edit.kind === 'transform' ? captureInline(node, TRANSFORM_PROPS) : node.getAttribute(GROUP_ATTR); });
    nodes.forEach(function (node, i) {
      var after = edit.targets[i].after;
      if (edit.kind === 'transform') applyInline(node, after || {});
      else if (after) node.setAttribute(GROUP_ATTR, after);
      else node.removeAttribute(GROUP_ATTR);
    });
    edit._targets = nodes;
    edit._el = nodes[0];
    return true;
  }
  function revertTargets(edit) {
    var nodes = connected(edit._targets) ? edit._targets : (edit.targets || []).map(function (target) { return resolveForEdit(target.selector, edit.sourceRevision); });
    if (!nodes.length || nodes.some(function (node) { return !node; })) return false;
    nodes.forEach(function (node, i) {
      var before = edit._before ? edit._before[i] : edit.targets[i].before;
      if (edit.kind === 'transform') applyInline(node, before || {});
      else if (before) node.setAttribute(GROUP_ATTR, before);
      else node.removeAttribute(GROUP_ATTR);
    });
    return true;
  }
  // One inspector action over a multi-selection: per-element edits that
  // share a transaction, undo together, and coalesce while dragging a slider.
  function styleMany(property, value) {
    var nodes = selection.slice();
    var tail = edits.slice(-nodes.length);
    if (tail.length === nodes.length && tail[0].transaction && tail.every(function (edit, i) {
      return !edit._exported && edit.kind === 'style' && edit.property === property && edit._el === nodes[i] && !edit.stale &&
        edit.transaction === tail[0].transaction && Date.now() - Date.parse(edit.at) < 2500;
    })) {
      tail.forEach(function (edit, i) {
        nodes[i].style.setProperty(property, value === null ? RESET_VALUES[property] : value);
        edit.after = value; edit.at = new Date().toISOString();
      });
      redoStack = []; postEdits(); postSelection(); scheduleBoxes();
      return;
    }
    var transaction = 't' + (editSeq + 1) + '-' + Date.now().toString(36);
    batching++;
    try {
      nodes.forEach(function (node) {
        var count = edits.length;
        selection = [node]; selected = node;
        setStyle(property, value);
        if (edits.length > count) edits[edits.length - 1].transaction = transaction;
      });
    } finally { batching--; }
    selection = nodes; selected = nodes[0];
    postEdits(); postSelection(); scheduleBoxes();
  }
  function removeMany() {
    var nodes = selection.slice(), transaction = 't' + (editSeq + 1) + '-' + Date.now().toString(36);
    batching++;
    try {
      nodes.forEach(function (node) {
        var count = edits.length;
        selection = [node]; selected = node;
        removeSelected();
        if (edits.length > count) edits[edits.length - 1].transaction = transaction;
      });
    } finally { batching--; }
    selectMany([]);
    postEdits();
    toast('Removed ' + nodes.length + ' components · Cmd/Ctrl+Z to undo');
  }

  // ---- pointer gestures: press, region, move, scale ----------------------------
  function startScale(dir, event) {
    if (!selected || selected === document.body) return;
    gesture = { kind: 'scale', dir: dir, x0: event.clientX, y0: event.clientY, state: captureTransform(), moved: false };
    document.documentElement.setAttribute('data-ecc-ui-canvas-noselect', '');
  }
  function doScale(event) {
    var g = gesture, bounds = g.state.bounds;
    var dx = event.clientX - g.x0, dy = event.clientY - g.y0;
    var sx = g.dir.indexOf('e') >= 0 ? 1 + dx / bounds.width : g.dir.indexOf('w') >= 0 ? 1 - dx / bounds.width : 1;
    var sy = g.dir.indexOf('s') >= 0 ? 1 + dy / bounds.height : g.dir.indexOf('n') >= 0 ? 1 - dy / bounds.height : 1;
    sx = Math.max(0.02, isFinite(sx) ? sx : 1); sy = Math.max(0.02, isFinite(sy) ? sy : 1);
    if (event.shiftKey && g.dir.length === 2) sx = sy = Math.max(sx, sy);
    // The opposite edge stays put.
    transformLive(g.state, 0, 0, sx, sy, 0, g.dir.indexOf('w') >= 0 ? bounds.right : bounds.left, g.dir.indexOf('n') >= 0 ? bounds.bottom : bounds.top);
    g.moved = true;
  }
  function startSelectPress(el, event) {
    var root = selection.filter(function (node) { return node === el || node.contains(el); })[0] || null;
    gesture = { kind: 'press', el: el, root: root, x0: event.clientX, y0: event.clientY, additive: event.shiftKey, alt: event.altKey,
      moving: Boolean(root) && root !== document.body, previous: selection.slice() };
  }
  function beginSelectDrag(event) {
    var g = gesture;
    if (g.moving && g.alt && !g.additive && selection.length === 1) {
      // Alt-drag keeps the structural reorder: drop between siblings or into a container.
      g.el = g.root;
      g.nudge = false;
      beginDrag(event);
      doDrag(event);
      return;
    }
    if (g.moving) {
      g.kind = 'translate';
      g.state = captureTransform();
      post({ type: 'uc:status', text: 'Moving · release to place · Esc cancels · Alt-drag reorders instead' });
    } else {
      g.kind = 'marquee';
      hoverBox.style.display = 'none';
    }
    document.documentElement.setAttribute('data-ecc-ui-canvas-noselect', '');
    doSelectDrag(event);
  }
  function marqueeSelection(rect) {
    var contained = Array.prototype.filter.call(document.body.querySelectorAll('*'), function (el) {
      if (!selectable(el) || /^(SCRIPT|STYLE|LINK|META|TITLE|NOSCRIPT|TEMPLATE)$/.test(el.tagName)) return false;
      var box = el.getBoundingClientRect(), cs = getComputedStyle(el);
      return box.width > 0 && box.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' &&
        box.left >= rect.left && box.top >= rect.top && box.right <= rect.right && box.bottom <= rect.bottom;
    });
    // A group is selected only when every member is inside the region.
    return contained.filter(function (el) { return groupMembers(el).every(function (member) { return contained.indexOf(member) >= 0; }); });
  }
  function doSelectDrag(event) {
    var g = gesture;
    if (g.kind === 'translate') transformLive(g.state, event.clientX - g.x0, event.clientY - g.y0, 1, 1, 0);
    else if (g.kind === 'marquee') {
      g.rect = { left: Math.min(g.x0, event.clientX), top: Math.min(g.y0, event.clientY),
        right: Math.max(g.x0, event.clientX), bottom: Math.max(g.y0, event.clientY),
        width: Math.abs(event.clientX - g.x0), height: Math.abs(event.clientY - g.y0) };
      place(marqueeEl, g.rect);
    }
  }
  function finishSelectGesture(g) {
    document.documentElement.removeAttribute('data-ecc-ui-canvas-noselect');
    marqueeEl.style.display = 'none';
    if (g.kind === 'translate' || (g.kind === 'scale' && g.moved)) finishTransform(g.state, g.kind === 'scale' ? 'scale' : 'move');
    else if (g.kind === 'marquee') selectMany((g.additive ? g.previous : []).concat(g.rect ? marqueeSelection(g.rect) : []));
    else if (g.kind === 'press') {
      if (g.additive) {
        var members = groupMembers(g.el), removing = members.some(function (member) { return g.previous.indexOf(member) >= 0; });
        selectMany(removing ? g.previous.filter(function (el) { return members.indexOf(el) < 0; }) : g.previous.concat(members));
      } else if (g.el === document.body) deselect();
      else if (!g.moving) selectMany(groupMembers(g.el));
      else if (g.previous.indexOf(g.el) < 0) select(g.el);
    }
    post({ type: 'uc:status', text: '' });
    postSelection();
    updateBoxes();
  }
  // Escape, pointercancel, a lost window or a second finger: every gesture
  // restores the styles it started from and records nothing.
  function cancelGesture() {
    var g = gesture;
    if (!g) return;
    gesture = null;
    document.documentElement.removeAttribute('data-ecc-ui-canvas-noselect');
    document.documentElement.style.cursor = '';
    marqueeEl.style.display = 'none';
    if (g.state) g.state.items.forEach(function (item) { applyInline(item.el, item.before); });
    if ((g.kind === 'resize' || g.kind === 'nudge') && g.inlineBefore) applyInline(g.el, g.inlineBefore);
    if (g.kind === 'move') {
      g.el.style.pointerEvents = '';
      if (!g.el.getAttribute('style')) g.el.removeAttribute('style');
      selBox.classList.remove('dragging');
      ghostEl.style.display = 'none';
      dropEl.style.display = 'none';
    }
    post({ type: 'uc:status', text: '' });
    updateBoxes();
  }`;
}

module.exports = { editorSelectJs };
