// Hook Browser: the helpers run_js gives an agent.
//
// One file. It is embedded into hook-core with include_str!, prepended to
// every run_js expression, and installed into the page as globalThis.__hook
// on first use. The point is that a model writes three lines against a
// documented object instead of rebuilding a DOM recipe every turn - and that
// the recipes live here, where they can be read, reviewed and changed without
// a Chromium rebuild.
//
// Nothing here is *trusted* input: el.click() dispatches an untrusted event,
// and a page that checks event.isTrusted will ignore it. The trusted path is
// browser_cdp with Input.dispatchMouseEvent / Input.dispatchKeyEvent, and
// the tool description says so.
//
// Refs: snapshot() numbers the interactive elements it found (e1, e2, ...)
// and keeps the mapping here, so click('e3') in the *next* call finds the
// same element. A ref belongs to one document: after a navigation it is gone and
// a fresh snapshot() is the answer.

(function () {
  'use strict';

  var VERSION = 4;
  var MAX_ELEMENTS = 200;
  var MAX_NAME = 120;
  var MAX_HITS = 20;
  var MAX_ERRORS = 20;

  // e12 -> Element, and Element -> 12. Both, so a snapshot keeps refs stable
  // across calls and a row can name the element it describes.
  var refs = new Map();
  var numbers = new WeakMap();
  var nextRef = 1;
  var errors = [];

  var INTERACTIVE =
    'a[href],button,input,select,textarea,summary,[role],[onclick],' +
    '[contenteditable=""],[contenteditable="true"],' +
    '[tabindex]:not([tabindex="-1"]),dialog[open],' +
    '[role="dialog"],[role="alertdialog"],[aria-modal="true"]';

  var SKIP_TEXT = 'script,style,noscript,template,svg,canvas,iframe';
  var BLOCK = /^(P|DIV|SECTION|ARTICLE|MAIN|HEADER|FOOTER|LI|UL|OL|DL|DT|DD|TR|TD|TH|TABLE|H[1-6]|BLOCKQUOTE|PRE|FIGURE|FIGCAPTION|ADDRESS|DETAILS|SUMMARY|DIALOG|FORM|FIELDSET)$/;

  function computedHidden(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.hidden) return true;
    if (el.getAttribute('aria-hidden') === 'true') return true;
    if (el.tagName === 'DIALOG' && !el.hasAttribute('open')) return true;
    var style;
    try {
      style = getComputedStyle(el);
    } catch (error) {
      return false;
    }
    if (!style) return false;
    if (style.display === 'none' || style.visibility === 'hidden' ||
        style.visibility === 'collapse' || style.contentVisibility === 'hidden') {
      return true;
    }
    if (parseFloat(style.opacity) === 0) return true;
    return false;
  }

  // Walk every DOM parent up and out of open shadow roots. A node hidden by a
  // shadow host is hidden, even though closest() cannot see across the boundary.
  function hiddenInTree(el) {
    for (var node = el; node; ) {
      if (node.nodeType === 1 && computedHidden(node)) return true;
      if (node.parentNode) node = node.parentNode;
      else if (node.host) node = node.host;
      else break;
    }
    return false;
  }

  function visible(el) {
    if (!el || el.nodeType !== 1 || !el.isConnected) return false;
    if (hiddenInTree(el)) return false;
    var rect = el.getBoundingClientRect();
    if (rect.width < 1 && rect.height < 1) return false;
    return true;
  }

  // The composed tree: open shadow roots and slot assigned nodes in their
  // rendered order. The host's light children are reached through its slots,
  // never walked twice.
  function walkComposed(root, onElement, onText) {
    var stop = false;
    function walk(node) {
      if (!node || stop) return;
      if (node.nodeType === 3) {
        if (onText && onText(node) === false) stop = true;
        return;
      }
      if (node.nodeType === 9 || node.nodeType === 11) {
        for (var f = node.firstChild; f && !stop; f = f.nextSibling) walk(f);
        return;
      }
      if (node.nodeType !== 1) return;
      if (computedHidden(node)) return;
      if (onElement && onElement(node) === false) {
        stop = true;
        return;
      }
      if (node.tagName === 'SLOT') {
        var assigned = [];
        try {
          assigned = node.assignedNodes ? node.assignedNodes({flatten: true}) : [];
        } catch (error) {}
        var children = assigned && assigned.length ? assigned : node.childNodes;
        for (var i = 0; i < children.length && !stop; i++) walk(children[i]);
        return;
      }
      if (node.shadowRoot) {
        for (var s = node.shadowRoot.firstChild; s && !stop; s = s.nextSibling) walk(s);
        return;
      }
      for (var c = node.firstChild; c && !stop; c = c.nextSibling) walk(c);
    }
    walk(root);
  }

  function number(el) {
    var known = numbers.get(el);
    if (known) return known;
    var n = nextRef++;
    numbers.set(el, n);
    refs.set('e' + n, el);
    return n;
  }

  function refOf(el) {
    return el ? 'e' + number(el) : null;
  }

  function matches(el, selector) {
    try {
      return el.matches(selector);
    } catch (error) {
      return false;
    }
  }

  function queryDeep(selector, root) {
    var found = null;
    walkComposed(root || document, function (el) {
      if (matches(el, selector)) {
        found = el;
        return false;
      }
    });
    return found;
  }

  // A ref, a CSS selector (also inside open shadow roots), an Element, or
  // nothing. A string that looks like a ref is tried as one first; a page is
  // allowed to have #e3 as well.
  function resolve(target) {
    if (target === null || target === undefined || target === '') return null;
    if (typeof target !== 'string') return target;
    if (refs.has(target)) return refs.get(target);
    return queryDeep(target);
  }

  function byRef(id) {
    return typeof id === 'string' && refs.has(id) ? refs.get(id) : null;
  }

  function clean(text, limit) {
    return String(text === null || text === undefined ? '' : text)
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, limit);
  }

  function renderedText(root) {
    var out = [];
    function walk(node) {
      if (!node) return;
      if (node.nodeType === 3) {
        var words = node.nodeValue;
        if (words && words.trim()) out.push(words.replace(/\s+/g, ' '));
        return;
      }
      if (node.nodeType === 9 || node.nodeType === 11) {
        for (var f = node.firstChild; f; f = f.nextSibling) walk(f);
        return;
      }
      if (node.nodeType !== 1) return;
      if (computedHidden(node)) return;
      if (matches(node, SKIP_TEXT)) return;
      if (node.tagName === 'BR') {
        out.push('\n');
        return;
      }
      var block = BLOCK.test(node.tagName);
      if (block) out.push('\n');
      if (node.tagName === 'SLOT') {
        var assigned = [];
        try {
          assigned = node.assignedNodes ? node.assignedNodes({flatten: true}) : [];
        } catch (error) {}
        var children = assigned && assigned.length ? assigned : node.childNodes;
        for (var i = 0; i < children.length; i++) walk(children[i]);
      } else if (node.shadowRoot) {
        for (var s = node.shadowRoot.firstChild; s; s = s.nextSibling) walk(s);
      } else {
        for (var c = node.firstChild; c; c = c.nextSibling) walk(c);
      }
      if (block) out.push('\n');
    }
    walk(root);
    return out.join('')
      .replace(/[ \t]+/g, ' ')
      .replace(/ ?\n ?/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function isDialog(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.tagName === 'DIALOG') return true;
    var role = (el.getAttribute('role') || '').toLowerCase();
    if (role === 'dialog' || role === 'alertdialog' ||
        el.getAttribute('aria-modal') === 'true') {
      return true;
    }
    try {
      return el.matches(':popover-open');
    } catch (error) {
      return false;
    }
  }

  function isModal(el) {
    try {
      return el.matches(':modal');
    } catch (error) {
      return el.tagName === 'DIALOG' && el.hasAttribute('open');
    }
  }

  function modalInTree(el) {
    for (var node = el; node; ) {
      if (node.nodeType === 1 && isDialog(node) && isModal(node)) return true;
      if (node.parentNode) node = node.parentNode;
      else if (node.host) node = node.host;
      else break;
    }
    return false;
  }

  function visibleDialogs() {
    var out = [];
    walkComposed(document, function (el) {
      if (!isDialog(el) || !visible(el)) return;
      out.push({
        tag: el.tagName.toLowerCase(),
        role: roleOf(el),
        name: nameOf(el),
        modal: isModal(el),
        text: clean(renderedText(el), 1000)
      });
    });
    return out;
  }

  function nameOf(el) {
    var label = el.getAttribute('aria-label') || el.getAttribute('alt') ||
      el.getAttribute('title');
    if (!label && el.labels && el.labels.length) label = renderedText(el.labels[0]);
    if (!label && el.innerText) label = el.innerText;
    if (!label && el.shadowRoot) label = renderedText(el);
    if (!label && el.value !== null && el.value !== undefined) {
      label = String(el.value);
    }
    if (!label) label = el.getAttribute('placeholder') || el.getAttribute('name');
    return clean(label, MAX_NAME);
  }

  function roleOf(el) {
    var explicit = el.getAttribute('role');
    if (explicit) return explicit;
    var tag = el.tagName;
    if (tag === 'A') return 'link';
    if (tag === 'BUTTON') return 'button';
    if (tag === 'SELECT') return 'select';
    if (tag === 'TEXTAREA') return 'textbox';
    if (tag === 'SUMMARY') return 'summary';
    if (tag === 'DIALOG') return 'dialog';
    if (tag === 'INPUT') {
      var type = (el.type || 'text').toLowerCase();
      if (type === 'submit' || type === 'button' || type === 'reset') return 'button';
      if (type === 'checkbox' || type === 'radio') return 'checkbox';
      return 'textbox';
    }
    if (el.isContentEditable) return 'textbox';
    return tag.toLowerCase();
  }

  function scrollState() {
    var document_height = Math.max(
      document.documentElement ? document.documentElement.scrollHeight : 0,
      document.body ? document.body.scrollHeight : 0
    );
    var max = Math.max(0, Math.round(document_height - innerHeight));
    return { y: Math.round(scrollY), max: max, at_bottom: Math.round(scrollY) >= max - 2 };
  }

  function viewport() {
    return {
      width: innerWidth,
      height: innerHeight,
      dpr: devicePixelRatio || 1
    };
  }

  // What an agent needs to decide what to do next on a page it has not seen:
  // the interactive elements in composed reading order, including open shadow
  // roots, slots, custom elements and visible top-layer dialogs.
  function snapshot(options) {
    options = options || {};
    var limit = Math.min(options.limit || 120, MAX_ELEMENTS);
    var selector = options.selector || INTERACTIVE;
    var elements = [];
    var seen = new Set();
    walkComposed(document, function (el) {
      if (!matches(el, selector) || seen.has(el) || !visible(el)) return;
      seen.add(el);
      var row = {
        ref: refOf(el),
        tag: el.tagName.toLowerCase(),
        role: roleOf(el),
        name: nameOf(el),
        visible: true
      };
      var disabled = el.disabled || el.getAttribute('aria-disabled') === 'true';
      if (disabled) row.disabled = true;
      if (el.tagName === 'A' && el.href) row.href = el.href;
      if (isDialog(el)) {
        row.dialog = true;
      }
      if (modalInTree(el)) row.modal = true;
      var type = (el.type || '').toLowerCase();
      var checkable = (el.tagName === 'INPUT' && (type === 'checkbox' || type === 'radio')) ||
        roleOf(el) === 'checkbox' || roleOf(el) === 'radio' || roleOf(el) === 'switch';
      if (checkable) {
        row.checked = ('checked' in el) ? !!el.checked : el.getAttribute('aria-checked') === 'true';
      }
      if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') {
        row.input = type || el.tagName.toLowerCase();
        if (el.name) row.field = el.name;
        if (el.value !== undefined && el.value !== null && el.value !== '') {
          row.value = clean(el.value, 120);
        }
        if (el.tagName === 'SELECT') {
          row.options = Array.prototype.slice.call(el.options, 0, 30).map(function (option) {
            return clean(option.text, 80);
          });
        }
      } else if (el.isContentEditable) {
        row.input = 'contenteditable';
        var editable = clean(renderedText(el), 120);
        if (editable) row.value = editable;
      } else if (el.tagName !== 'BUTTON' && el.value !== undefined &&
                 el.value !== null && el.value !== '') {
        row.value = clean(el.value, 120);
      }
      if (!row.href && el.href) row.href = el.href;
      elements.push(row);
      if (elements.length >= limit) return false;
    });
    return {
      url: location.href,
      title: document.title,
      ready: document.readyState,
      scroll: scrollState(),
      viewport: viewport(),
      elements: elements,
      count: elements.length
    };
  }

  // Where the words are, with the element that holds them - the thing a
  // character offset cannot say. Walks shadow roots, slots and visible dialogs.
  function find(needle, options) {
    options = options || {};
    var pattern;
    if (needle instanceof RegExp) {
      pattern = needle;
    } else if (options.regex) {
      pattern = new RegExp(String(needle), 'i');
    } else {
      var escaped = String(needle).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      pattern = new RegExp(escaped, 'i');
    }
    var limit = Math.min(options.limit || 10, MAX_HITS);
    var hits = [];
    walkComposed(document, null, function (node) {
      var text = node.nodeValue;
      if (!text || !pattern.test(text)) return;
      var parent = node.parentElement;
      if (!parent || !visible(parent)) return;
      if (matches(parent, 'script,style,noscript,template')) return;
      hits.push({
        ref: refOf(parent),
        tag: parent.tagName.toLowerCase(),
        text: clean(text, 200),
        context: clean(renderedText(parent), 300)
      });
      if (hits.length >= limit) return false;
    });
    return { query: String(needle), hits: hits, count: hits.length };
  }

  function text(target) {
    var el = target === undefined || target === null ? document.body : resolve(target);
    if (!el) return '';
    return renderedText(el);
  }

  function scrollIntoView(el) {
    try {
      el.scrollIntoView({ block: 'center', inline: 'center' });
    } catch (error) {
      el.scrollIntoView();
    }
  }

  function click(target, options) {
    options = options || {};
    var el = resolve(target);
    if (!el) {
      throw new Error('Nothing on the page matches ' + JSON.stringify(String(target)) + '.');
    }
    scrollIntoView(el);
    if (el.focus) {
      try {
        el.focus({ preventScroll: true });
      } catch (error) {
        el.focus();
      }
    }
    if (options.double) {
      el.dispatchEvent(new MouseEvent('dblclick', {
        bubbles: true, cancelable: true, composed: true, view: window
      }));
    } else {
      el.click();
    }
    return {
      ok: true,
      ref: refOf(el),
      tag: el.tagName.toLowerCase(),
      name: nameOf(el),
      trusted: false
    };
  }

  // A value a framework actually notices: the native setter, then the events
  // React and Vue listen for. el.value = x alone leaves half the web unchanged.
  function setValue(el, value) {
    var tag = el.tagName;
    if (tag === 'SELECT') {
      el.value = value;
      return;
    }
    var proto = tag === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    var descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor && descriptor.set) descriptor.set.call(el, value);
    else el.value = value;
  }

  var VALUE_ECHO = 500;

  // Line endings and the non-breaking spaces editors paste in are not what a
  // caller means by "the text"; everything else is compared exactly.
  function normalizeText(value) {
    return String(value === null || value === undefined ? '' : value)
      .replace(/\r\n?/g, '\n')
      .replace(/\u00a0/g, ' ');
  }

  // The DOM's reading of a contenteditable: text as written, <br> as a line
  // break, block children as lines. Chrome's innerText is not used because it
  // renders an empty block (<div><br></div>, how an editor stores a blank line)
  // as two newlines, so "a\n\nb" would read back as "a\n\n\nb".
  function editableText(el) {
    var BLOCK = /^(P|DIV|SECTION|ARTICLE|MAIN|HEADER|FOOTER|LI|UL|OL|DL|DT|DD|TR|TD|TH|TABLE|H[1-6]|BLOCKQUOTE|PRE|FIGURE|FIGCAPTION|ADDRESS|DETAILS|SUMMARY|DIALOG|FORM|FIELDSET)$/;
    function inline(node) {
      if (node.nodeType === 3) return node.nodeValue || '';
      if (node.nodeType !== 1) return '';
      var tag = node.tagName;
      if (tag === 'BR') return '\n';
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TEMPLATE') return '';
      var out = '';
      for (var child = node.firstChild; child; child = child.nextSibling) out += inline(child);
      return out;
    }
    var lines = [];
    var current = '';
    // Whether a line is open (a block opened one even when it is empty).
    var hasLine = false;
    var hasContent = false;
    function endLine() {
      lines.push(current);
      current = '';
      hasLine = false;
    }
    function appendText(text) {
      var parts = String(text).split('\n');
      current += parts[0];
      for (var i = 1; i < parts.length; i++) {
        endLine();
        current = parts[i];
      }
      if (current !== '') hasContent = true;
    }
    for (var node = el.firstChild; node; node = node.nextSibling) {
      if (node.nodeType === 3) {
        appendText(node.nodeValue || '');
        continue;
      }
      if (node.nodeType !== 1) continue;
      if (node.tagName === 'BR') {
        endLine();
        continue;
      }
      if (BLOCK.test(node.tagName)) {
        var body = inline(node);
        // A block holding only a <br> is the editor's empty line, not a break.
        if (body === '\n') body = '';
        if (current !== '' || hasLine) endLine();
        var blockParts = body.split('\n');
        for (var b = 0; b < blockParts.length - 1; b++) {
          lines.push(blockParts[b]);
          if (blockParts[b] !== '') hasContent = true;
        }
        current = blockParts[blockParts.length - 1];
        hasLine = true;
        if (current !== '') hasContent = true;
        continue;
      }
      appendText(inline(node));
    }
    if (hasLine || current !== '') lines.push(current);
    // A field holding nothing but placeholder line breaks (a lone <br> or one
    // or two empty blocks) is empty.
    if (!hasContent && lines.length <= 2) return '';
    return normalizeText(lines.join('\n'));
  }

  // What a field holds now: what the answer reports and what "matches" is
  // compared against. A contenteditable's text is read from its DOM (see
  // editableText), because its textContent has no line breaks at all.
  function readField(el, kind) {
    if (kind === 'contenteditable') return editableText(el);
    return normalizeText(el.value === null || el.value === undefined ? '' : String(el.value));
  }

  function echoText(text) {
    if (text.length <= VALUE_ECHO) return { value: text, truncated: false };
    return { value: text.slice(0, VALUE_ECHO), truncated: true };
  }

  // What kind of field an element is, or a sentence saying why it cannot take
  // text. Shared by fill() and type() so a checkbox or a <select> is refused
  // with the same clear error either way.
  function fieldKind(el, verb) {
    if (el.isContentEditable) return 'contenteditable';
    var tag = el.tagName;
    if (tag === 'INPUT') {
      var type = (el.type || 'text').toLowerCase();
      if (/^(file|checkbox|radio|submit|button|reset|hidden|image|range|color)$/.test(type)) {
        throw new Error('That input is type "' + type + '" and cannot be ' + verb + ' as text.');
      }
      return type;
    }
    if (tag === 'TEXTAREA') return 'textarea';
    throw new Error('That element is a ' + tag.toLowerCase() +
      ' and cannot be ' + verb + ': use a text input, textarea or contenteditable field.');
  }

  function checkWritable(el, verb) {
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') {
      throw new Error('That field is disabled, so it cannot be ' + verb + '.');
    }
    if (el.readOnly || el.getAttribute('aria-readonly') === 'true') {
      throw new Error('That field is read-only, so it cannot be ' + verb + '.');
    }
    if (el.getAttribute('contenteditable') === 'false') {
      throw new Error('That field is contenteditable="false", so it cannot be ' + verb + '.');
    }
  }

  function targetElement(target, options) {
    options = options || {};
    var el;
    if (options.refOnly) {
      el = typeof target === 'string' && refs.has(target) ? refs.get(target) : null;
    } else if (options.selectorOnly) {
      el = queryDeep(String(target));
    } else {
      el = resolve(target);
    }
    if (!el) {
      throw new Error('Nothing on the page matches ' + JSON.stringify(String(target)) + '.');
    }
    return el;
  }

  function focusField(el) {
    scrollIntoView(el);
    if (el.focus) {
      try {
        el.focus({ preventScroll: true });
      } catch (error) {
        el.focus();
      }
    }
  }

  function fireInput(el, data, inputType) {
    el.dispatchEvent(new InputEvent('input', {
      bubbles: true, composed: true, data: data, inputType: inputType || 'insertText'
    }));
  }

  function fireBeforeInput(el, data, inputType) {
    var event;
    try {
      event = new InputEvent('beforeinput', {
        bubbles: true, cancelable: true, composed: true, data: data, inputType: inputType
      });
    } catch (error) {
      event = new Event('beforeinput', { bubbles: true, cancelable: true, composed: true });
    }
    return el.dispatchEvent(event);
  }

  function fireChange(el) {
    el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
  }

  function selectContents(el) {
    var doc = el.ownerDocument || document;
    var win = doc.defaultView || window;
    var selection = win.getSelection ? win.getSelection() : null;
    if (!selection) return false;
    try {
      var range = doc.createRange();
      range.selectNodeContents(el);
      selection.removeAllRanges();
      selection.addRange(range);
      return true;
    } catch (error) {
      return false;
    }
  }

  function collapseToEnd(el) {
    var doc = el.ownerDocument || document;
    var win = doc.defaultView || window;
    var selection = win.getSelection ? win.getSelection() : null;
    if (!selection) return false;
    try {
      var range = doc.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
      return true;
    } catch (error) {
      return false;
    }
  }

  function inputCaretToEnd(el) {
    try {
      var length = el.value === null || el.value === undefined ? 0 : String(el.value).length;
      if (typeof el.setSelectionRange === 'function') el.setSelectionRange(length, length);
    } catch (error) {
      // Number and email inputs refuse setSelectionRange; focus already put the
      // caret at the end of what they hold.
    }
  }

  // The last resort for a contenteditable when the editing pipeline refuses:
  // put the node in at the caret ourselves.
  function insertNodeAtCaret(el, node) {
    var doc = el.ownerDocument || document;
    var win = doc.defaultView || window;
    var selection = win.getSelection ? win.getSelection() : null;
    if (!selection || selection.rangeCount === 0) {
      el.appendChild(node);
      return true;
    }
    try {
      var range = selection.getRangeAt(0);
      if (!el.contains(range.startContainer)) {
        el.appendChild(node);
        return true;
      }
      range.deleteContents();
      range.insertNode(node);
      range.setStartAfter(node);
      range.collapse(true);
      selection.removeAllRanges();
      selection.addRange(range);
      return true;
    } catch (error) {
      el.appendChild(node);
      return true;
    }
  }

  // The fallback for a document that refuses execCommand: rebuild the field as
  // text nodes with a <br> between lines. A trailing newline needs one more
  // <br>, or its empty last line has nothing to sit on.
  function rebuildEditable(el, text) {
    var doc = el.ownerDocument || document;
    while (el.firstChild) el.removeChild(el.firstChild);
    var lines = normalizeText(text).split('\n');
    for (var i = 0; i < lines.length; i++) {
      if (i) el.appendChild(doc.createElement('br'));
      if (lines[i]) el.appendChild(doc.createTextNode(lines[i]));
    }
    if (lines.length > 1 && lines[lines.length - 1] === '') el.appendChild(doc.createElement('br'));
    collapseToEnd(el);
  }

  // Put text into a contenteditable the way selecting all and typing would:
  // the browser's own editing pipeline, so a newline becomes a real block or
  // <br> and editors (Gmail, ProseMirror, Lexical, Quill, Draft) see an edit
  // instead of a raw text node whose newlines render as spaces. Returns true
  // when the editor took the text.
  function replaceEditable(el, text) {
    var doc = el.ownerDocument || document;
    var before = readField(el, 'contenteditable');
    selectContents(el);
    var done = false;
    try {
      done = doc.execCommand('insertText', false, text);
    } catch (error) {
      done = false;
    }
    // execCommand can say yes and leave the old text: compare, do not trust it.
    if (!done || (normalizeText(text) !== before && readField(el, 'contenteditable') === before)) {
      rebuildEditable(el, text);
      fireBeforeInput(el, text, 'insertText');
      fireInput(el, text, 'insertText');
      return true;
    }
    return false;
  }

  // One character through the editing pipeline in a contenteditable. False when
  // the document refused it or it changed nothing, so the caller can fall back.
  function insertEditableChar(el, doc, ch, enter) {
    var snapshot = null;
    try {
      snapshot = el.innerHTML;
    } catch (error) {}
    var done = false;
    try {
      done = doc.execCommand(enter ? 'insertLineBreak' : 'insertText', false, enter ? null : ch);
    } catch (error) {
      done = false;
    }
    if (!done) return false;
    if (snapshot !== null) {
      try {
        if (el.innerHTML === snapshot) return false;
      } catch (error) {}
    }
    return true;
  }

  function insertEditableFallback(el, ch, enter) {
    var doc = el.ownerDocument || document;
    var inputType = enter ? 'insertLineBreak' : 'insertText';
    if (enter) {
      insertNodeAtCaret(el, doc.createElement('br'));
      fireInput(el, null, inputType);
    } else {
      insertNodeAtCaret(el, doc.createTextNode(ch));
      fireInput(el, ch, inputType);
    }
    return true;
  }

  // One character into an <input> or <textarea>. execCommand('insertText') at
  // the caret is the native path (it fires beforeinput/input itself); when it
  // refuses — a shadow-root field, a type that has no editing commands — the
  // character is appended with the native value setter and the same events.
  function insertFieldChar(el, ch) {
    var doc = el.ownerDocument || document;
    var before = el.value === null || el.value === undefined ? '' : String(el.value);
    var done = false;
    try {
      done = doc.execCommand('insertText', false, ch);
    } catch (error) {
      done = false;
    }
    var after = el.value === null || el.value === undefined ? '' : String(el.value);
    if (done && after !== before) return true;
    setValue(el, before + ch);
    fireInput(el, ch, 'insertText');
    return true;
  }

  // The answer both fill() and type() give: what the field actually holds now
  // (value, length), what was asked for, and whether the two agree. A field
  // that truncated or reformatted the text is never a plain success.
  function fieldResult(el, kind, requested) {
    var actual = readField(el, kind);
    var wanted = normalizeText(requested);
    var shown = echoText(actual);
    var result = {
      ok: true,
      ref: refOf(el),
      tag: el.tagName.toLowerCase(),
      input: kind,
      length: actual.length,
      expected: wanted.length,
      matches: actual === wanted,
      value: shown.value
    };
    if (shown.truncated) result.value_truncated = true;
    if (!result.matches) {
      result.note = 'The field does not hold the requested text after the write. Some editors truncate or reformat what they accept: value is what it holds now.';
    }
    return result;
  }

  // Fill a text field: replace its whole content. An <input> or <textarea> gets
  // the native value setter plus input and change events that React/Vue/Angular
  // controls see; a contenteditable is replaced through the editing pipeline so
  // newlines become real blocks/<br> (see replaceEditable). This is also what
  // makes a long description one call instead of a huge run_js.
  function fill(target, value, options) {
    options = options || {};
    var el = targetElement(target, options);
    var text = value === null || value === undefined ? '' : String(value);
    var kind = fieldKind(el, 'filled');
    checkWritable(el, 'filled');
    focusField(el);
    if (kind === 'contenteditable') {
      replaceEditable(el, text);
    } else {
      setValue(el, text);
      fireInput(el, text, 'insertText');
    }
    fireChange(el);
    return fieldResult(el, kind, text);
  }

  // Type into a field one character at a time, as a person would: keydown for
  // the character, the editing pipeline for the insertion (beforeinput/input),
  // then keyup. What the field already holds stays; the caret goes to the end
  // of it first (use fill() to replace the content). A newline is Enter /
  // insertLineBreak in a textarea or contenteditable. A keydown a page cancels
  // skips the character; a beforeinput it cancels is left to the page, as it
  // would be for real typing.
  function type(target, value, options) {
    options = options || {};
    var el = targetElement(target, options);
    var text = value === null || value === undefined ? '' : String(value);
    var kind = fieldKind(el, 'typed into');
    checkWritable(el, 'typed into');
    focusField(el);
    if (kind === 'contenteditable') collapseToEnd(el);
    else inputCaretToEnd(el);
    var doc = el.ownerDocument || document;
    var before = readField(el, kind);
    var chars = Array.from ? Array.from(text) : text.split('');
    var insertedText = '';
    var typed = 0;
    var skipped = 0;
    for (var i = 0; i < chars.length; i++) {
      var ch = chars[i];
      if (ch === '\r') continue;
      var enter = ch === '\n';
      var keyInit = {
        key: enter ? 'Enter' : ch,
        bubbles: true, cancelable: true, composed: true
      };
      if (enter) {
        keyInit.keyCode = 13;
        keyInit.which = 13;
      }
      var allowed = el.dispatchEvent(new KeyboardEvent('keydown', keyInit));
      var done = false;
      if (allowed) {
        var inputType = enter ? 'insertLineBreak' : 'insertText';
        if (kind === 'input' && enter) {
          // A single-line input has no newline to insert: Enter is the key
          // press and nothing more, as it is for a keyboard.
          done = false;
        } else if (!fireBeforeInput(el, enter ? '\n' : ch, inputType)) {
          // The page took the edit itself and cancelled the default, as an
          // editor does with a real beforeinput. Do not insert a second time:
          // the read-back below is what proves whether it landed.
          done = true;
        } else if (kind === 'contenteditable') {
          done = insertEditableChar(el, doc, ch, enter) || insertEditableFallback(el, ch, enter);
        } else if (kind === 'textarea') {
          done = insertFieldChar(el, enter ? '\n' : ch);
        } else {
          done = insertFieldChar(el, ch);
        }
      }
      if (done) {
        typed++;
        insertedText += enter ? '\n' : ch;
      } else {
        skipped++;
      }
      el.dispatchEvent(new KeyboardEvent('keyup', keyInit));
    }
    fireChange(el);
    var result = fieldResult(el, kind, before + insertedText);
    result.typed = typed;
    if (skipped) result.skipped = skipped;
    return result;
  }

  var KEY_CODES = {
    Enter: 13, Escape: 27, Tab: 9, Backspace: 8, Delete: 46,
    ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, ' ': 32
  };

  // Untrusted keys do not type text, but they do drive the handlers pages
  // install (keydown for Enter, Escape to close a dialog), which is what an
  // agent reaching for this wants.
  function press(key, options) {
    options = options || {};
    var el = resolve(options.on) || activeElementDeep() || document.body;
    if (!el) throw new Error('There is nothing on the page to send a key to.');
    var init = { key: key, bubbles: true, cancelable: true, composed: true };
    init.code = key;
    if (KEY_CODES[key] !== undefined) {
      init.keyCode = KEY_CODES[key];
      init.which = KEY_CODES[key];
    }
    if (options.ctrl) init.ctrlKey = true;
    if (options.shift) init.shiftKey = true;
    if (options.alt) init.altKey = true;
    if (options.meta) init.metaKey = true;
    el.dispatchEvent(new KeyboardEvent('keydown', init));
    el.dispatchEvent(new KeyboardEvent('keyup', init));
    // Enter in a field is a form submit for most people, and a synthetic key
    // event never does it.
    if (key === 'Enter' && options.submit !== false && el.form) {
      try {
        el.form.requestSubmit();
      } catch (error) {
        el.form.submit();
      }
    }
    return { ok: true, key: key, trusted: false };
  }

  function scroll(options) {
    if (typeof options === 'number') options = { by: options };
    options = options || {};
    if (options.to === 'bottom') {
      window.scrollTo(0, document.documentElement.scrollHeight);
    } else if (options.to === 'top') {
      window.scrollTo(0, 0);
    } else if (options.target || options.ref || options.selector) {
      var el = resolve(options.target || options.ref || options.selector);
      if (el) scrollIntoView(el);
    } else if (typeof options.by === 'number') {
      window.scrollBy(0, options.by);
    } else if (typeof options.y === 'number') {
      window.scrollTo(0, options.y);
    } else {
      window.scrollTo(0, document.documentElement.scrollHeight);
    }
    return scrollState();
  }

  // Waits inside the page, which is one round trip instead of the host polling.
  // A navigation ends it, because the document it runs in is gone.
  async function waitFor(what, options) {
    options = options || {};
    var timeout = options.timeout_ms || options.timeout || 10000;
    var started = Date.now();
    var check;
    if (typeof what === 'function') {
      check = what;
    } else {
      var value = String(what);
      if (/^(sel|css):/.test(value)) {
        var selector = value.replace(/^(sel|css):/, '');
        check = function () { return !!queryDeep(selector); };
      } else if (/^(url|href):/.test(value)) {
        var fragment = value.replace(/^(url|href):/, '');
        check = function () { return location.href.indexOf(fragment) !== -1; };
      } else {
        check = function () {
          return renderedText(document.body).indexOf(value) !== -1;
        };
      }
    }
    while (Date.now() - started < timeout) {
      var matched = false;
      try {
        matched = !!check();
      } catch (error) {
        matched = false;
      }
      if (matched) {
        return { ok: true, waited_ms: Date.now() - started, url: location.href };
      }
      await new Promise(function (done) { setTimeout(done, 100); });
    }
    throw new Error(
      'Waited ' + timeout + 'ms for ' + JSON.stringify(String(what)) +
      ' and it never appeared. The page is at ' + location.href + '.'
    );
  }

  function activeElementDeep() {
    var active = document.activeElement;
    while (active && active.shadowRoot && active.shadowRoot.activeElement) {
      active = active.shadowRoot.activeElement;
    }
    return active;
  }

  function state() {
    var active = activeElementDeep();
    return {
      url: location.href,
      title: document.title,
      ready: document.readyState,
      scroll: scrollState(),
      viewport: viewport(),
      focused: active
        ? { tag: active.tagName.toLowerCase(), name: nameOf(active), ref: visible(active) ? refOf(active) : null }
        : null,
      dialogs: visibleDialogs()
    };
  }

  // A cross-origin frame cannot be looked into; saying so is better than an
  // exception that reads like a bug in the tool.
  function frames() {
    var out = [];
    for (var i = 0; i < window.frames.length; i++) {
      var frame = window.frames[i];
      var row = { index: i, name: '' };
      try {
        row.url = frame.location.href;
        row.name = frame.name || '';
      } catch (error) {
        row.crossOrigin = true;
      }
      out.push(row);
    }
    return out;
  }

  function remember(kind, message) {
    errors.push({ kind: kind, message: clean(message, 400), at: Date.now() });
    if (errors.length > MAX_ERRORS) errors.shift();
  }

  try {
    addEventListener('error', function (event) {
      remember('error', event && event.message ? event.message : 'A script on the page failed.');
    });
    addEventListener('unhandledrejection', function (event) {
      var reason = event ? event.reason : '';
      remember('rejection', reason && reason.message ? reason.message : reason);
    });
  } catch (error) {
    // A page that will not take a listener still gets the helpers.
  }

  globalThis.__hook = {
    // Keep this line in step with RUNTIME_VERSION in browser.rs; the test
    // there fails when the two drift apart.
    version: 4,
    snapshot: snapshot,
    find: find,
    text: text,
    click: click,
    type: type,
    fill: fill,
    press: press,
    scroll: scroll,
    waitFor: waitFor,
    state: state,
    frames: frames,
    errors: function () { return errors.slice(); },
    resolve: resolve,
    byRef: byRef,
    ref: refOf,
    sleep: function (ms) {
      return new Promise(function (done) {
        setTimeout(done, Math.min(Number(ms) || 0, 30000));
      });
    }
  };
})();