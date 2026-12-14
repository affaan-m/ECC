'use strict';

/**
 * UI Canvas in-page editor: what the inspector learns about an element.
 * Computed style rows, the selection description and the breadcrumb trail.
 * A chunk of the editor script (see uiEditorJs in ./editor.js, which inlines
 * it inside its closure and provides px, selectorFor, snippetFor, labelFor,
 * isTextEditable and RESET_VALUES).
 */

function editorInspectJs() {
  return String.raw`  function sides(cs, prefix, suffix) {
    var t = cs.getPropertyValue(prefix + '-top' + suffix), r = cs.getPropertyValue(prefix + '-right' + suffix);
    var b = cs.getPropertyValue(prefix + '-bottom' + suffix), l = cs.getPropertyValue(prefix + '-left' + suffix);
    if (t === r && r === b && b === l) return t;
    if (t === b && r === l) return t + ' ' + r;
    return t + ' ' + r + ' ' + b + ' ' + l;
  }
  function borderSummary(cs) {
    var width = cs.borderTopWidth;
    if (px(width) === 0 && px(cs.borderRightWidth) === 0 && px(cs.borderBottomWidth) === 0 && px(cs.borderLeftWidth) === 0) return 'none';
    return width + ' ' + cs.borderTopStyle + ' ' + cs.borderTopColor;
  }
  // Corners in shorthand order (top-left, top-right, bottom-right, bottom-left),
  // collapsed like the border-radius shorthand when they match.
  function radiusSummary(cs) {
    var tl = cs.borderTopLeftRadius, tr = cs.borderTopRightRadius, br = cs.borderBottomRightRadius, bl = cs.borderBottomLeftRadius;
    if (tl === tr && tr === br && br === bl) return tl;
    if (tl === br && tr === bl) return tl + ' ' + tr;
    return tl + ' ' + tr + ' ' + br + ' ' + bl;
  }
  function styleReport(el) {
    var cs = getComputedStyle(el);
    var isFlexOrGrid = cs.display.indexOf('flex') >= 0 || cs.display.indexOf('grid') >= 0;
    var rows = [
      ['background-color', cs.backgroundColor],
      ['background-image', cs.backgroundImage === 'none' ? null : cs.backgroundImage],
      ['color', cs.color],
      ['border', borderSummary(cs)],
      ['border-radius', radiusSummary(cs)],
      ['box-shadow', cs.boxShadow],
      ['padding', sides(cs, 'padding', '')],
      ['margin', sides(cs, 'margin', '')],
      ['gap', isFlexOrGrid ? (cs.rowGap === cs.columnGap ? cs.rowGap : cs.rowGap + ' ' + cs.columnGap) : null],
      ['font-size', cs.fontSize],
      ['font-weight', cs.fontWeight],
      ['line-height', cs.lineHeight],
      ['text-align', cs.textAlign],
      ['opacity', cs.opacity],
      ['display', cs.display]
    ];
    var out = [];
    for (var i = 0; i < rows.length; i++) {
      if (rows[i][1] === null || rows[i][1] === undefined || rows[i][1] === '') continue;
      out.push({ property: rows[i][0], value: rows[i][1], inline: el.style.getPropertyValue(rows[i][0]) || '', resettable: Object.prototype.hasOwnProperty.call(RESET_VALUES, rows[i][0]) });
    }
    return out;
  }
  function describe(el) {
    var rect = el.getBoundingClientRect();
    return {
      selector: selectorFor(el), sourceRevision: sourceRevision,
      tag: el.tagName.toLowerCase(),
      id: el.id || '',
      classes: Array.prototype.slice.call(el.classList, 0, 6),
      snippet: snippetFor(el),
      size: { width: Math.round(rect.width), height: Math.round(rect.height) },
      editable: isTextEditable(el),
      isImage: el.tagName === 'IMG'
    };
  }
  function breadcrumbFor(el) {
    var trail = [];
    var node = el;
    while (node && isElement(node) && node !== document.documentElement) {
      trail.unshift({ selector: selectorFor(node), label: labelFor(node) });
      if (node.tagName === 'BODY') break;
      node = node.parentElement;
    }
    return trail.slice(-6);
  }`;
}

module.exports = { editorInspectJs };
