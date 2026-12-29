// Hook Browser: one DevTools protocol command against one tab.

#include "hook/browser/cdp/hook_cdp.h"

#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "base/containers/span.h"
#include "base/files/file_path.h"
#include "base/files/file_util.h"
#include "base/functional/bind.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/location.h"
#include "base/memory/weak_ptr.h"
#include "base/task/sequenced_task_runner.h"
#include "base/task/task_traits.h"
#include "base/task/thread_pool.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "content/public/browser/devtools_agent_host.h"
#include "content/public/browser/devtools_agent_host_client.h"
#include "content/public/browser/web_contents.h"
#include "net/base/mime_util.h"
#include "url/gurl.h"

namespace hook {
namespace {

// The host stops waiting for an answer after 50 seconds (`CDP_WAIT` in
// `crates/hook-core/src/browser.rs`). This gives up before that, so the tool
// gets the browser's own sentence about the page rather than the host's
// "did not answer". A session left attached would keep the user's own DevTools
// from opening on that tab for the rest of the browser's life, which is worse
// than a slow call.
constexpr base::TimeDelta kTimeout = base::Seconds(45);

// Every command this client sends carries this id, and only the frame that has
// it is the answer: the protocol multiplexes events onto the same wire.
constexpr int kCommandId = 1;

std::string SayError(const base::DictValue& error) {
  const std::string* message = error.FindString("message");
  if (!message || message->empty()) {
    return "The browser refused that protocol call.";
  }
  return *message;
}

// One command, one client, one answer. Chrome keeps the client as a raw
// pointer for the life of the attach, so this object owns itself and is gone
// the moment it has answered.
class CdpSession : public content::DevToolsAgentHostClient {
 public:
  CdpSession(const std::string& method,
             base::DictValue params,
             base::OnceCallback<void(CdpReply)> done)
      : method_(method), params_(std::move(params)), done_(std::move(done)) {}

  CdpSession(const CdpSession&) = delete;
  CdpSession& operator=(const CdpSession&) = delete;

  void Start(content::WebContents* contents) {
    // The *page* target, not the tab one: a tab target is browser-only (it
    // carries Target and IO and nothing else), so `Runtime.evaluate` and the
    // page domains would answer "method not found". This is the same host the
    // DevTools window inspects a tab through.
    agent_host_ = content::DevToolsAgentHost::GetOrCreateFor(contents);
    if (!agent_host_) {
      Finish(Refused("That tab cannot be driven."));
      return;
    }
    // A tab has one debugger at a time. While the DevTools window is open on a
    // tab the agent gets a sentence instead of a call that never comes back.
    if (!agent_host_->AttachClient(this)) {
      Finish(Refused(
          "DevTools is attached to that tab. Close its DevTools window and try "
          "again."));
      return;
    }
    attached_ = true;
    timer_.Start(FROM_HERE, kTimeout,
                 base::BindOnce(&CdpSession::OnTimeout,
                                base::Unretained(this)));

    base::DictValue message;
    message.Set("id", kCommandId);
    message.Set("method", method_);
    if (!params_.empty()) {
      message.Set("params", std::move(params_));
    }
    const std::string json = base::WriteJson(message).value_or("{}");
    agent_host_->DispatchProtocolMessage(this, base::as_byte_span(json));
  }

  // content::DevToolsAgentHostClient:
  void DispatchProtocolMessage(content::DevToolsAgentHost* agent_host,
                               base::span<const uint8_t> message) override {
    if (!done_) {
      return;
    }
    const std::string text(reinterpret_cast<const char*>(message.data()),
                           message.size());
    std::optional<base::DictValue> frame =
        base::JSONReader::ReadDict(text, base::JSON_PARSE_RFC);
    if (!frame) {
      return;
    }
    std::optional<int> id = frame->FindInt("id");
    if (!id || *id != kCommandId) {
      return;  // an event, not the answer to this command
    }
    CdpReply reply;
    if (const base::DictValue* error = frame->FindDict("error")) {
      reply.ok = false;
      reply.error = SayError(*error);
    } else {
      // A command that has no result (`Page.enable`, an input event) answers
      // with an empty object, which is a successful call.
      reply.ok = true;
      if (const base::DictValue* result = frame->FindDict("result")) {
        reply.result = result->Clone();
      }
    }
    Finish(std::move(reply));
  }

  void AgentHostClosed(content::DevToolsAgentHost* agent_host) override {
    attached_ = false;
    Finish(Refused("That tab went away before the call finished."));
  }

  base::WeakPtr<CdpSession> GetWeakPtr() {
    return weak_factory_.GetWeakPtr();
  }

  // The caller cancelling a command that will not answer (a dialog opened on
  // the tab, so the renderer is frozen). Answers the command's callback once,
  // like any other end of the call.
  void Cancel(CdpReply reply) { Finish(std::move(reply)); }

  // The agent is the person at this browser. `run_js` is the point of the
  // feature, so the protocol's own policy questions are answered yes: reading a
  // local file the page may open, writing a download, and the unsafe operations
  // a script needs. The trust that matters is the one on the channel token, and
  // that is elsewhere.
  bool IsTrusted() override { return true; }
  bool MayAttachToURL(const GURL& url, bool is_webui) override { return true; }
  bool MayReadLocalFiles() override { return true; }
  bool MayWriteLocalFiles() override { return true; }
  bool AllowUnsafeOperations() override { return true; }
  std::string GetTypeForMetrics() override { return "Other"; }

 private:
  static CdpReply Refused(std::string error) {
    CdpReply reply;
    reply.ok = false;
    reply.error = std::move(error);
    return reply;
  }

  void OnTimeout() {
    Finish(Refused(
        "The page did not answer in time. A script that never finishes, or a "
        "navigation during the call, leaves a command like this unanswered."));
  }

  void Finish(CdpReply reply) {
    if (!done_) {
      return;
    }
    base::OnceCallback<void(CdpReply)> done = std::move(done_);
    weak_factory_.InvalidateWeakPtrs();
    timer_.Stop();
    // The answer goes first: the caller is waiting on it, and detaching cannot
    // change what happened.
    std::move(done).Run(std::move(reply));

    base::SequencedTaskRunner* runner =
        base::SequencedTaskRunner::GetCurrentDefault().get();
    if (attached_ && agent_host_) {
      attached_ = false;
      // Not inline: this runs from the protocol callback that answered the
      // command, and detaching tears down the session that callback is running
      // on. Posted first, so it runs before the delete below on the same
      // sequence.
      runner->PostTask(
          FROM_HERE,
          base::BindOnce(
              [](scoped_refptr<content::DevToolsAgentHost> host,
                 content::DevToolsAgentHostClient* client) {
                host->DetachClient(client);
              },
              std::move(agent_host_), this));
      agent_host_ = nullptr;
    }
    // Not `delete this`: Finish runs from the timer's own callback as well as
    // from the protocol's, and a timer deleted inside its callback is a
    // use-after-free the platform does not protect against.
    runner->DeleteSoon(FROM_HERE, this);
  }

  const std::string method_;
  base::DictValue params_;
  base::OnceCallback<void(CdpReply)> done_;
  scoped_refptr<content::DevToolsAgentHost> agent_host_;
  base::OneShotTimer timer_;
  bool attached_ = false;
  base::WeakPtrFactory<CdpSession> weak_factory_{this};
};

std::string JsonQuote(const std::string& value) {
  std::string out;
  base::JSONWriter::Write(base::Value(value), &out);
  return out;
}

std::string LowerAscii(std::string text) {
  for (char& c : text) {
    if (c >= 'A' && c <= 'Z') {
      c = static_cast<char>(c - 'A' + 'a');
    }
  }
  return text;
}

std::string TrimAscii(std::string text) {
  const auto space = [](char c) {
    return c == ' ' || c == '\t' || c == '\r' || c == '\n';
  };
  size_t first = 0;
  while (first < text.size() && space(text[first])) {
    ++first;
  }
  size_t last = text.size();
  while (last > first && space(text[last - 1])) {
    --last;
  }
  return text.substr(first, last - first);
}

std::string FirstLine(std::string text) {
  const size_t newline = text.find('\n');
  if (newline != std::string::npos) {
    text.resize(newline);
  }
  return TrimAscii(std::move(text));
}

struct UploadFileInfo {
  std::string path;
  std::string name;
  int64_t size = 0;
  std::string mime;
  std::string extension;
};

bool MatchesAccept(const UploadFileInfo& file, const std::string& accept) {
  const std::string wanted = TrimAscii(accept);
  if (wanted.empty()) {
    return true;
  }
  size_t start = 0;
  while (start <= wanted.size()) {
    const size_t comma = wanted.find(',', start);
    std::string token = TrimAscii(wanted.substr(
        start, comma == std::string::npos ? std::string::npos : comma - start));
    token = LowerAscii(std::move(token));
    if (!token.empty()) {
      if (token == "*/*") {
        return true;
      }
      if (token[0] == '.') {
        if (file.extension == token) {
          return true;
        }
      } else if (!file.mime.empty()) {
        if (token.size() > 2 && token.compare(token.size() - 2, 2, "/*") == 0) {
          const std::string prefix = token.substr(0, token.size() - 1);
          if (file.mime.rfind(prefix, 0) == 0) {
            return true;
          }
        } else if (file.mime == token) {
          return true;
        }
      }
    }
    if (comma == std::string::npos) {
      break;
    }
    start = comma + 1;
  }
  return false;
}

// Validates the paths before the browser attaches to the tab, so a typo or a
// directory is answered without touching the page.
bool ReadUploadFiles(const std::vector<std::string>& raw_files,
                     std::vector<UploadFileInfo>* files,
                     std::string* error) {
  if (raw_files.empty()) {
    *error = "Pass at least one file to upload.";
    return false;
  }
  for (const std::string& raw : raw_files) {
    if (raw.empty()) {
      *error = "A file path was empty.";
      return false;
    }
    base::FilePath file_path = base::FilePath::FromUTF8Unsafe(raw);
    if (!file_path.IsAbsolute()) {
      *error = "File paths must be absolute: " + raw;
      return false;
    }
    if (!base::PathExists(file_path)) {
      *error = "File does not exist: " + raw;
      return false;
    }
    if (base::DirectoryExists(file_path)) {
      *error = "That path is a folder, not a file: " + raw;
      return false;
    }
    const std::optional<int64_t> size = base::GetFileSize(file_path);
    if (!size) {
      *error = "Could not read the size of file: " + raw;
      return false;
    }
    UploadFileInfo info;
    info.path = file_path.AsUTF8Unsafe();
    info.name = file_path.BaseName().AsUTF8Unsafe();
    info.size = *size;
    info.extension = LowerAscii(base::FilePath(file_path.Extension()).AsUTF8Unsafe());
    std::string mime;
    if (net::GetMimeTypeFromFile(file_path, &mime)) {
      info.mime = LowerAscii(std::move(mime));
    }
    files->push_back(std::move(info));
  }
  return true;
}

struct UploadReadResult {
  std::vector<UploadFileInfo> files;
  std::string error;
};

UploadReadResult ReadUploadFilesOnThread(std::vector<std::string> raw_files) {
  UploadReadResult result;
  ReadUploadFiles(raw_files, &result.files, &result.error);
  return result;
}

// A dedicated DevTools session for one upload. DOM node/object ids live only
// for the life of the client that obtained them, so resolving the input,
// enabling DOM, setting the files and reading the FileList back all happen
// over this one attach rather than separate browser.cdp calls.
class UploadSession : public content::DevToolsAgentHostClient {
 public:
  UploadSession(bool selector_mode,
                std::string target,
                std::vector<std::string> files,
                base::OnceCallback<void(CdpReply)> done)
      : selector_mode_(selector_mode),
        target_(std::move(target)),
        raw_files_(std::move(files)),
        done_(std::move(done)) {}

  UploadSession(const UploadSession&) = delete;
  UploadSession& operator=(const UploadSession&) = delete;

  void Start(content::WebContents* contents) {
    if (!contents) {
      Finish(Refused("That tab is no longer open."));
      return;
    }
    agent_host_ = content::DevToolsAgentHost::GetOrCreateFor(contents);
    if (!agent_host_) {
      Finish(Refused("That tab cannot be driven."));
      return;
    }
    if (!agent_host_->AttachClient(this)) {
      Finish(Refused(
          "DevTools is attached to that tab. Close its DevTools window and try "
          "again."));
      return;
    }
    attached_ = true;
    timer_.Start(FROM_HERE, kTimeout,
                 base::BindOnce(&UploadSession::OnTimeout,
                                base::Unretained(this)));
    // File stat calls are blocking, and the browser UI thread forbids them.
    base::ThreadPool::PostTaskAndReplyWithResult(
        FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_VISIBLE},
        base::BindOnce(&ReadUploadFilesOnThread, raw_files_),
        base::BindOnce(&UploadSession::OnFilesRead,
                       weak_factory_.GetWeakPtr()));
  }

  void OnFilesRead(UploadReadResult result) {
    if (!done_) {
      return;
    }
    if (!result.error.empty()) {
      Finish(Refused(std::move(result.error)));
      return;
    }
    files_ = std::move(result.files);
    base::DictValue params;
    params.Set("expression", ReplaceTarget(ResolveScript(), target_));
    params.Set("returnByValue", false);
    params.Set("userGesture", true);
    SendStep(Step::kResolve, "Runtime.evaluate", std::move(params));
  }

  void DispatchProtocolMessage(content::DevToolsAgentHost* agent_host,
                               base::span<const uint8_t> message) override {
    if (!done_) {
      return;
    }
    const std::string text(reinterpret_cast<const char*>(message.data()),
                           message.size());
    std::optional<base::DictValue> frame =
        base::JSONReader::ReadDict(text, base::JSON_PARSE_RFC);
    if (!frame) {
      return;
    }
    std::optional<int> id = frame->FindInt("id");
    if (!id || *id != pending_id_) {
      return;
    }
    if (const base::DictValue* error = frame->FindDict("error")) {
      Finish(Refused(SayError(*error)));
      return;
    }
    base::DictValue result;
    if (const base::DictValue* given = frame->FindDict("result")) {
      result = given->Clone();
    }
    OnResult(std::move(result));
  }

  void AgentHostClosed(content::DevToolsAgentHost* agent_host) override {
    attached_ = false;
    Finish(Refused("That tab went away before the upload finished."));
  }

  bool IsTrusted() override { return true; }
  bool MayAttachToURL(const GURL& url, bool is_webui) override { return true; }
  bool MayReadLocalFiles() override { return true; }
  bool MayWriteLocalFiles() override { return true; }
  bool AllowUnsafeOperations() override { return true; }
  std::string GetTypeForMetrics() override { return "Other"; }

 private:
  enum class Step {
    kResolve,
    kValidate,
    kEnableDom,
    kSetFiles,
    kVerify,
  };

  static CdpReply Refused(std::string error) {
    CdpReply reply;
    reply.ok = false;
    reply.error = std::move(error);
    return reply;
  }

  static std::string ReplaceTarget(std::string script,
                                   const std::string& target) {
    const std::string quoted = JsonQuote(target);
    size_t at = 0;
    while ((at = script.find("__TARGET__", at)) != std::string::npos) {
      script.replace(at, std::string("__TARGET__").size(), quoted);
      at += quoted.size();
    }
    return script;
  }

  std::string ResolveScript() const {
    return selector_mode_ ? kSelectorResolveScript : kRefResolveScript;
  }

  void SendStep(Step step, const std::string& method, base::DictValue params) {
    step_ = step;
    pending_id_ = next_id_++;
    base::DictValue message;
    message.Set("id", pending_id_);
    message.Set("method", method);
    if (!params.empty()) {
      message.Set("params", std::move(params));
    }
    const std::string json = base::WriteJson(message).value_or("{}");
    agent_host_->DispatchProtocolMessage(this, base::as_byte_span(json));
  }

  static std::string ExceptionMessage(const base::DictValue& result) {
    const base::DictValue* details = result.FindDict("exceptionDetails");
    if (!details) {
      return std::string();
    }
    if (const base::DictValue* exception = details->FindDict("exception")) {
      if (const std::string* description = exception->FindString("description")) {
        return FirstLine(*description);
      }
    }
    if (const std::string* text = details->FindString("text")) {
      return FirstLine(*text);
    }
    return "The page threw while finding the file input.";
  }

  const base::DictValue* ResultValue(const base::DictValue& result) const {
    const base::DictValue* remote = result.FindDict("result");
    return remote ? remote->FindDict("value") : nullptr;
  }

  void OnResult(base::DictValue result) {
    switch (step_) {
      case Step::kResolve: {
        const std::string exception = ExceptionMessage(result);
        if (!exception.empty()) {
          Finish(Refused(exception));
          return;
        }
        const base::DictValue* remote = result.FindDict("result");
        const std::string* object_id =
            remote ? remote->FindString("objectId") : nullptr;
        if (!object_id || object_id->empty()) {
          Finish(Refused("No file input matched that target on the page."));
          return;
        }
        object_id_ = *object_id;
        base::DictValue params;
        params.Set("objectId", object_id_);
        params.Set("functionDeclaration", kValidateInputScript);
        params.Set("returnByValue", true);
        SendStep(Step::kValidate, "Runtime.callFunctionOn", std::move(params));
        return;
      }
      case Step::kValidate: {
        const std::string exception = ExceptionMessage(result);
        if (!exception.empty()) {
          Finish(Refused(exception));
          return;
        }
        const base::DictValue* value = ResultValue(result);
        if (!value || value->FindBool("ok") != true) {
          Finish(Refused(value && value->FindString("error")
                             ? *value->FindString("error")
                             : "That element is not a file input."));
          return;
        }
        accept_ = value->FindString("accept") ? *value->FindString("accept")
                                              : std::string();
        multiple_ = value->FindBool("multiple").value_or(false);
        if (files_.size() > 1 && !multiple_) {
          Finish(Refused(
              "That file input does not have the multiple attribute, so it "
              "accepts one file."));
          return;
        }
        for (const UploadFileInfo& file : files_) {
          if (!MatchesAccept(file, accept_)) {
            Finish(Refused("File \"" + file.name +
                           "\" does not match the input's accept=\"" + accept_ +
                           "\"."));
            return;
          }
        }
        SendStep(Step::kEnableDom, "DOM.enable", base::DictValue());
        return;
      }
      case Step::kEnableDom:
        // DOM.setFileInputFiles needs the DOM agent enabled in this session.
        SendSetFiles();
        return;
      case Step::kSetFiles:
        // The protocol has accepted the paths and the input has selected them.
        SendVerify();
        return;
      case Step::kVerify: {
        const std::string exception = ExceptionMessage(result);
        if (!exception.empty()) {
          Finish(Refused(exception));
          return;
        }
        const base::DictValue* value = ResultValue(result);
        if (!value || value->FindBool("ok") != true) {
          Finish(Refused(value && value->FindString("error")
                             ? *value->FindString("error")
                             : "The page did not confirm the selected files."));
          return;
        }
        const int count = value->FindInt("count").value_or(0);
        if (count != static_cast<int>(files_.size())) {
          Finish(Refused("The file input selected " + std::to_string(count) +
                         " of " + std::to_string(files_.size()) + " files."));
          return;
        }
        base::ListValue rows;
        for (const UploadFileInfo& file : files_) {
          base::DictValue row;
          row.Set("name", file.name);
          row.Set("size", static_cast<double>(file.size));
          row.Set("path", file.path);
          if (!file.mime.empty()) {
            row.Set("mime", file.mime);
          }
          rows.Append(std::move(row));
        }
        base::DictValue out;
        out.Set("files", std::move(rows));
        out.Set("accept", accept_);
        out.Set("multiple", multiple_);
        CdpReply reply;
        reply.ok = true;
        reply.result = std::move(out);
        Finish(std::move(reply));
        return;
      }
    }
  }

  void SendSetFiles() {
    base::ListValue paths;
    for (const UploadFileInfo& file : files_) {
      paths.Append(file.path);
    }
    base::DictValue params;
    params.Set("files", std::move(paths));
    params.Set("objectId", object_id_);
    SendStep(Step::kSetFiles, "DOM.setFileInputFiles", std::move(params));
  }

  void SendVerify() {
    base::DictValue params;
    params.Set("objectId", object_id_);
    params.Set("functionDeclaration", kVerifyFilesScript);
    params.Set("returnByValue", true);
    SendStep(Step::kVerify, "Runtime.callFunctionOn", std::move(params));
  }

  void OnTimeout() {
    Finish(Refused(
        "The page did not answer the upload in time. Check that the tab is "
        "still open and try again."));
  }

  void Finish(CdpReply reply) {
    if (!done_) {
      return;
    }
    base::OnceCallback<void(CdpReply)> done = std::move(done_);
    weak_factory_.InvalidateWeakPtrs();
    timer_.Stop();
    std::move(done).Run(std::move(reply));

    base::SequencedTaskRunner* runner =
        base::SequencedTaskRunner::GetCurrentDefault().get();
    if (attached_ && agent_host_) {
      attached_ = false;
      runner->PostTask(
          FROM_HERE,
          base::BindOnce(
              [](scoped_refptr<content::DevToolsAgentHost> host,
                 content::DevToolsAgentHostClient* client) {
                host->DetachClient(client);
              },
              std::move(agent_host_), this));
      agent_host_ = nullptr;
    }
    runner->DeleteSoon(FROM_HERE, this);
  }

  static constexpr char kSelectorResolveScript[] = R"JS(
(function(selector) {
  function search(root) {
    var direct = null;
    try {
      direct = root.querySelector(selector);
    } catch (error) {
      throw new Error('Invalid CSS selector: ' + error.message);
    }
    if (direct) return direct;
    var all = root.querySelectorAll('*');
    for (var i = 0; i < all.length; i++) {
      var shadow = all[i].shadowRoot;
      if (shadow) {
        var found = search(shadow);
        if (found) return found;
      }
    }
    return null;
  }
  var element = search(document);
  if (!element) {
    throw new Error('Nothing on the page matches selector ' + JSON.stringify(selector) + '.');
  }
  return element;
})(__TARGET__)
)JS";

  static constexpr char kRefResolveScript[] = R"JS(
(function() {
  var hook = globalThis.__hook;
  if (!hook || typeof hook.byRef !== 'function') {
    throw new Error('There is no snapshot helper on this page. Take a fresh snapshot with browser.run, then name its ref.');
  }
  var element = hook.byRef(__TARGET__);
  if (!element) {
    throw new Error('No element on this page has snapshot ref ' + JSON.stringify(__TARGET__) + '. Take a fresh snapshot with browser.run.');
  }
  return element;
})()
)JS";

  static constexpr char kValidateInputScript[] = R"JS(
function() {
  if (!this || this.tagName !== 'INPUT' || String(this.type).toLowerCase() !== 'file') {
    var found = this && this.tagName ? this.tagName.toLowerCase() : 'that element';
    return { ok: false, error: 'That element is a ' + found + ', not a file input.' };
  }
  return { ok: true, accept: this.accept || '', multiple: !!this.multiple };
}
)JS";

  static constexpr char kVerifyFilesScript[] = R"JS(
function() {
  if (!this || !this.files) {
    return { ok: false, error: 'The element no longer has a file list.' };
  }
  var files = [];
  for (var i = 0; i < this.files.length; i++) {
    var file = this.files[i];
    files.push({ name: file.name, size: file.size, type: file.type || '' });
  }
  return { ok: true, count: files.length, files: files };
}
)JS";

  const bool selector_mode_;
  const std::string target_;
  const std::vector<std::string> raw_files_;
  base::OnceCallback<void(CdpReply)> done_;
  std::vector<UploadFileInfo> files_;
  std::string accept_;
  bool multiple_ = false;
  std::string object_id_;
  scoped_refptr<content::DevToolsAgentHost> agent_host_;
  base::OneShotTimer timer_;
  bool attached_ = false;
  Step step_ = Step::kResolve;
  int next_id_ = 1;
  int pending_id_ = 0;
  base::WeakPtrFactory<UploadSession> weak_factory_{this};
};

}  // namespace

CdpCancel SendCdpCommand(content::WebContents* contents,
                         const std::string& method,
                         base::DictValue params,
                         base::OnceCallback<void(CdpReply)> done) {
  if (!contents) {
    CdpReply reply;
    reply.error = "That tab is no longer open.";
    std::move(done).Run(std::move(reply));
    return CdpCancel();
  }
  // The session deletes itself once it has answered (see Finish).
  CdpSession* session = new CdpSession(method, std::move(params), std::move(done));
  CdpCancel cancel =
      base::BindOnce([](base::WeakPtr<CdpSession> self, CdpReply reply) {
        if (self) {
          self->Cancel(std::move(reply));
        }
      }, session->GetWeakPtr());
  session->Start(contents);
  return cancel;
}

void SendUploadCommand(content::WebContents* contents,
                       bool selector_mode,
                       const std::string& target,
                       std::vector<std::string> files,
                       base::OnceCallback<void(CdpReply)> done) {
  (new UploadSession(selector_mode, target, std::move(files), std::move(done)))
      ->Start(contents);
}

}  // namespace hook