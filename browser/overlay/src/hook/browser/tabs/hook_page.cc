// Hook Browser: reading a tab's text for the chat agent.

#include "hook/browser/tabs/hook_page.h"

#include <memory>
#include <string>
#include <utility>

#include "base/functional/bind.h"
#include "base/json/json_reader.h"
#include "base/location.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/sequenced_task_runner.h"
#include "base/time/time.h"
#include "chrome/common/chrome_isolated_world_ids.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/web_contents.h"
#include "mojo/public/cpp/bindings/callback_helpers.h"

namespace hook {

namespace {

// Walk the DOM and keep the words, with a newline between block elements. It
// deliberately asks the page for nothing but its text: no markup is sent
// anywhere, so a page cannot smuggle HTML into the conversation.
//
// The container is the largest of `article`/`main`/[role=main] when the page has
// one (a docs page, a blog post, a Wikipedia article), and `body` otherwise. The
// usual furniture — nav, sidebars, footers, forms, hidden nodes — is dropped
// while walking rather than stripped afterwards, because that is what keeps a
// 60k-character sidebar out of the answer.
constexpr char kReadScript[] = R"JS(
(function () {
  var skip = 'script,style,noscript,template,svg,canvas,iframe,nav,aside,footer,form,' +
             '[role="navigation"],[role="banner"],[role="contentinfo"],[aria-hidden="true"]';
  var overlaySkip = 'script,style,noscript,template,svg,canvas,iframe,[aria-hidden="true"]';
  var blocks = /^(P|DIV|SECTION|ARTICLE|MAIN|HEADER|FOOTER|LI|UL|OL|DL|DT|DD|TR|TD|TH|TABLE|H[1-6]|BLOCKQUOTE|PRE|FIGURE|FIGCAPTION|ADDRESS|DETAILS|SUMMARY|DIALOG|FORM|FIELDSET)$/;

  function styleHidden(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.hidden) return true;
    if (el.getAttribute('aria-hidden') === 'true') return true;
    if (el.tagName === 'DIALOG' && !el.hasAttribute('open')) return true;
    var style;
    try { style = getComputedStyle(el); } catch (error) { return false; }
    if (!style) return false;
    if (style.display === 'none' || style.visibility === 'hidden' ||
        style.visibility === 'collapse' || style.contentVisibility === 'hidden') {
      return true;
    }
    return parseFloat(style.opacity) === 0;
  }

  function visible(el) {
    if (!el || el.nodeType !== 1 || !el.isConnected) return false;
    if (styleHidden(el)) return false;
    var rect = el.getBoundingClientRect();
    return rect.width >= 1 || rect.height >= 1;
  }

  function matches(el, selector) {
    try { return el.matches(selector); } catch (error) { return false; }
  }

  function childNodesFor(node) {
    if (node.tagName === 'SLOT') {
      var assigned = [];
      try {
        assigned = node.assignedNodes ? node.assignedNodes({flatten: true}) : [];
      } catch (error) {}
      return assigned && assigned.length ? assigned : node.childNodes;
    }
    if (node.shadowRoot) return node.shadowRoot.childNodes;
    return node.childNodes;
  }

  function clean(text, limit) {
    return String(text === null || text === undefined ? '' : text)
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, limit);
  }

  // The composed tree: open shadow roots, slots, custom elements and visible
  // top-layer dialogs. Hidden and closed descendants never contribute.
  function textOf(root, wantHeadings, skipSelector) {
    var out = [];
    var headings = [];
    function walk(node, depth) {
      if (!node) return;
      if (node.nodeType === 3) {
        var words = node.nodeValue;
        if (words && words.trim()) out.push(words.replace(/\s+/g, ' '));
        return;
      }
      if (node.nodeType === 9 || node.nodeType === 11) {
        for (var f = node.firstChild; f; f = f.nextSibling) walk(f, depth);
        return;
      }
      if (node.nodeType !== 1 || depth > 120) return;
      if (styleHidden(node)) return;
      if (matches(node, skipSelector)) return;
      if (node.tagName === 'BR') {
        out.push('\n');
        return;
      }
      var block = blocks.test(node.tagName);
      if (block) out.push('\n');
      if (wantHeadings && /^H[1-6]$/.test(node.tagName) && visible(node)) {
        var label = clean(node.textContent || '', 160);
        if (label) {
          headings.push({
            level: parseInt(node.tagName.substring(1), 10),
            text: label
          });
        }
      }
      var children = childNodesFor(node);
      for (var i = 0; i < children.length; i++) walk(children[i], depth + 1);
      if (block) out.push('\n');
    }
    walk(root, 0);
    var text = out.join('')
        .replace(/[ \t]+/g, ' ')
        .replace(/ ?\n ?/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    return { text: text, headings: headings };
  }

  function isDialog(el) {
    if (el.tagName === 'DIALOG') return el.hasAttribute('open');
    var role = (el.getAttribute('role') || '').toLowerCase();
    if (role === 'dialog' || role === 'alertdialog' ||
        el.getAttribute('aria-modal') === 'true') {
      return true;
    }
    try { return el.matches(':popover-open'); } catch (error) { return false; }
  }

  var overlays = [];
  function collect(node) {
    if (!node) return;
    if (node.nodeType === 9 || node.nodeType === 11) {
      for (var f = node.firstChild; f; f = f.nextSibling) collect(f);
      return;
    }
    if (node.nodeType !== 1 || styleHidden(node)) return;
    if (isDialog(node) && visible(node)) overlays.push(node);
    var children = childNodesFor(node);
    for (var i = 0; i < children.length; i++) collect(children[i]);
  }
  collect(document);

  try { if (document.getAnimations) { /* layout is current enough for the extraction */ } } catch (error) {}

  if (!document.body) return JSON.stringify({ text: '', headings: [] });
  var candidates = ['article', 'main', '[role="main"]'];
  var root = null, best = 0;
  if (overlays.length) {
    // A modal dims the page behind it; read the modal rather than the page.
    for (var o = 0; o < overlays.length; o++) {
      var overlay = overlays[o];
      if (overlay.matches(':modal')) {
        root = overlay;
        break;
      }
    }
  }
  if (!root) {
    for (var i = 0; i < candidates.length; i++) {
      var nodes = document.querySelectorAll(candidates[i]);
      for (var j = 0; j < nodes.length; j++) {
        if (styleHidden(nodes[j])) continue;
        var len = textOf(nodes[j], false, skip).text.length;
        if (len > best) { root = nodes[j]; best = len; }
      }
    }
  }
  if (!root) { root = document.body; }
  var main = textOf(root, true, skip);
  var text = main.text;
  var headings = main.headings;

  // A top-layer dialog can live outside the main container (or inside a form
  // the main pass drops). Add any visible dialog whose text is not already in
  // the page text, and stop when it closes.
  for (var k = 0; k < overlays.length; k++) {
    var part = textOf(overlays[k], true, overlaySkip);
    if (part.text && text.indexOf(part.text) === -1) {
      text = text ? text + '\n\n' + part.text : part.text;
      for (var h = 0; h < part.headings.length; h++) headings.push(part.headings[h]);
    }
  }

  return JSON.stringify({ text: text, headings: headings });
})()
)JS";

constexpr char kSelectionScript[] = R"JS(
(function () {
  return String(window.getSelection() || '');
})()
)JS";

// A page with a JavaScript dialog open, or one stuck in a script of its own,
// never answers ExecuteJavaScriptInIsolatedWorld. The host waits ANSWER_WAIT
// (20 s) for a read, so this answers before that with the reason instead of
// letting the tool time out with no idea which tab was busy.
constexpr base::TimeDelta kReplyTimeout = base::Seconds(12);

// A frame can go away while a script is in flight (the tab is closed, the
// renderer is killed, the page navigates). `WrapCallbackWithDefaultInvokeIfNotRun`
// is what keeps a tool call from hanging on a tab that is already gone.
void OnReadReply(PageReadCallback done,
                 PageRead page,
                 base::Value value) {
  if (!value.is_string()) {
    page.error = "That tab did not return any text.";
    std::move(done).Run(std::move(page));
    return;
  }
  std::optional<base::DictValue> parsed =
      base::JSONReader::ReadDict(value.GetString(), base::JSON_PARSE_RFC);
  if (!parsed) {
    page.error = "That tab did not return any text.";
    std::move(done).Run(std::move(page));
    return;
  }
  if (const std::string* text = parsed->FindString("text")) {
    page.text = *text;
  }
  if (const base::ListValue* headings = parsed->FindList("headings")) {
    page.headings = headings->Clone();
  }
  const std::string capped = CapText(page.text, kMaxPageChars);
  page.truncated = capped.size() != page.text.size();
  page.text = capped;
  page.ok = true;
  std::move(done).Run(std::move(page));
}

}  // namespace

std::string PageUrl(const GURL& url) {
  if (!url.is_valid()) {
    return std::string();
  }
  GURL::Replacements strip;
  strip.ClearRef();
  if (url.has_username() || url.has_password()) {
    strip.ClearUsername();
    strip.ClearPassword();
  }
  return url.ReplaceComponents(strip).possibly_invalid_spec();
}

std::string CapText(std::string text, size_t chars) {
  size_t index = 0;
  size_t count = 0;
  while (index < text.size() && count < chars) {
    const unsigned char lead = static_cast<unsigned char>(text[index]);
    size_t width = 1;
    if (lead >= 0xF0) {
      width = 4;
    } else if (lead >= 0xE0) {
      width = 3;
    } else if (lead >= 0xC0) {
      width = 2;
    }
    index += width;
    ++count;
  }
  if (index < text.size()) {
    text.resize(index);
  }
  return text;
}

void ReadPage(content::WebContents* contents, PageReadCallback done) {
  content::RenderFrameHost* frame =
      contents ? contents->GetPrimaryMainFrame() : nullptr;
  if (!frame) {
    PageRead page;
    page.error = "That tab is no longer open.";
    std::move(done).Run(std::move(page));
    return;
  }

  PageRead page;
  page.title = base::UTF16ToUTF8(contents->GetTitle());
  page.url = PageUrl(contents->GetLastCommittedURL());

  // One answer only: the page's reply or the timeout, whichever comes first.
  auto slot = std::make_shared<PageReadCallback>(std::move(done));
  PageReadCallback reply = base::BindOnce(
      [](std::shared_ptr<PageReadCallback> slot, PageRead answer) {
        if (*slot) {
          std::move(*slot).Run(std::move(answer));
        }
      },
      slot);
  const std::string url = page.url;
  frame->ExecuteJavaScriptInIsolatedWorld(
      base::UTF8ToUTF16(std::string(kReadScript)),
      mojo::WrapCallbackWithDefaultInvokeIfNotRun(
          base::BindOnce(&OnReadReply, std::move(reply), std::move(page)),
          base::Value()),
      ISOLATED_WORLD_ID_CHROME_INTERNAL);
  base::SequencedTaskRunner::GetCurrentDefault()->PostDelayedTask(
      FROM_HERE,
      base::BindOnce(
          [](std::shared_ptr<PageReadCallback> slot, std::string url) {
            if (!*slot) {
              return;
            }
            PageRead late;
            late.url = std::move(url);
            late.error =
                "That tab did not answer within 12 seconds. A JavaScript "
                "dialog or a page stuck in a script of its own is the usual "
                "reason: check the tabs with browser.tabs, answer a dialog "
                "with browser.cdp Page.handleJavaScriptDialog, or close the "
                "tab with browser.close.";
            std::move(*slot).Run(std::move(late));
          },
          slot, url),
      kReplyTimeout);
}

void ReadSelection(content::WebContents* contents, SelectionCallback done) {
  content::RenderFrameHost* frame =
      contents ? contents->GetPrimaryMainFrame() : nullptr;
  if (!frame) {
    std::move(done).Run(std::string());
    return;
  }
  // The tab list must answer even when this tab never does: the selection is
  // context, not the answer, so a late page contributes nothing.
  auto slot = std::make_shared<SelectionCallback>(std::move(done));
  SelectionCallback reply = base::BindOnce(
      [](std::shared_ptr<SelectionCallback> slot, const std::string& selection) {
        if (*slot) {
          std::move(*slot).Run(selection);
        }
      },
      slot);
  frame->ExecuteJavaScriptInIsolatedWorld(
      base::UTF8ToUTF16(std::string(kSelectionScript)),
      mojo::WrapCallbackWithDefaultInvokeIfNotRun(
          base::BindOnce(
              [](SelectionCallback callback, base::Value value) {
                std::string selection =
                    value.is_string() ? value.GetString() : std::string();
                std::move(callback).Run(
                    CapText(std::move(selection), kMaxSelectionChars));
              },
              std::move(reply)),
          base::Value()),
      ISOLATED_WORLD_ID_CHROME_INTERNAL);
  base::SequencedTaskRunner::GetCurrentDefault()->PostDelayedTask(
      FROM_HERE,
      base::BindOnce(
          [](std::shared_ptr<SelectionCallback> slot) {
            if (*slot) {
              std::move(*slot).Run(std::string());
            }
          },
          slot),
      kReplyTimeout);
}

}  // namespace hook