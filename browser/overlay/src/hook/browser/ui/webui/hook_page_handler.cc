// Hook Browser: the page handler both chrome://hook and chrome://hook-panel
// answer with.

#include "hook/browser/ui/webui/hook_page_handler.h"

#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "base/functional/bind.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/functional/callback_helpers.h"
#include "base/memory/weak_ptr.h"
#include "base/strings/string_util.h"
#include "base/strings/stringprintf.h"
#include "base/task/sequenced_task_runner.h"
#include "base/values.h"
#include "chrome/browser/profiles/profile.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/web_contents.h"
#include "hook/browser/account/hook_account.h"
#include "hook/browser/adblock/adblock_engine.h"
#include "hook/browser/adblock/hook_adblock.h"
#include "hook/browser/service/hook_service.h"
#include "hook/browser/tabs/hook_page.h"
#include "hook/browser/tabs/hook_tabs.h"
#include "hook/common/hook.mojom.h"

namespace hook {

// One page's view of one running turn.
struct HookPageHandler::Observation {
  int id = 0;
  mojo::Remote<mojom::ChatObserver> observer;
  std::unique_ptr<HookStream> stream;
};

namespace {

// What a script call is told when the page has no browser context, or when the
// call could not be made: the envelope shape a script catches, so the script sees
// a failed call instead of a promise that never settles. `why` is the channel's
// own sentence, so a person reading the script's error has the actual reason
// rather than "it did not work".
std::string NoAnswer(const std::string& why) {
  base::DictValue error;
  error.Set("kind", "unavailable");
  error.Set("message", why.empty() ? "Hook is not answering on this computer."
                                   : "Hook is not answering on this computer: " + why);
  base::DictValue envelope;
  envelope.Set("ok", false);
  envelope.Set("error", std::move(error));
  return base::WriteJson(envelope).value_or(
      R"({"ok":false,"error":{"kind":"unavailable","message":"Hook is not answering."}})");
}

mojom::ChatSummaryPtr ToSummary(const base::DictValue& row) {
  mojom::ChatSummaryPtr summary = mojom::ChatSummary::New();
  if (const std::string* id = row.FindString("id")) {
    summary->id = *id;
  }
  if (const std::string* title = row.FindString("title")) {
    summary->title = *title;
  }
  // Rust writes milliseconds as an integer, so accept both number kinds.
  if (std::optional<double> seconds = row.FindDouble("updatedAt")) {
    summary->updated_at = *seconds;
  } else if (std::optional<int> millis = row.FindInt("updatedAt")) {
    summary->updated_at = *millis;
  }
  summary->busy = row.FindBool("busy").value_or(false);
  summary->unsynced = row.FindBool("unsynced").value_or(false);
  if (const std::string* model = row.FindString("model")) {
    summary->model = *model;
  }
  return summary;
}

}

// One sign-in lookup: the view being filled and the page waiting for it. Shared
// because every step is a separate asynchronous answer.
struct SignInLookup {
  mojom::SignInViewPtr view = mojom::SignInView::New();
  HookPageHandler::GetSignInCallback done;
};

namespace {

void FinishSignIn(SignInLookup& lookup) {
  std::move(lookup.done).Run(std::move(lookup.view));
}

// The app's answer, merged into the view. The app is authoritative while it is
// running: it is what will write the account file.
void MergeSignIn(mojom::SignInView* view, const base::DictValue& sign_in) {
  // `signedIn` is deliberately not taken from the app: the account file is what
  // every product reads, and the page has just read it (honouring the test
  // switch). The app's answer is the *flow* — the code, the page it opened, the
  // refusal — and that is what is merged here.
  const auto copy = [&sign_in](const char* key, std::string* field) {
    if (const std::string* value = sign_in.FindString(key)) {
      *field = *value;
    }
  };
  copy("state", &view->state);
  copy("userCode", &view->user_code);
  copy("verificationUrl", &view->verification_url);
  copy("email", &view->email);
  copy("name", &view->name);
  copy("message", &view->message);
}

mojom::ChatMessagePtr ToMessage(const base::DictValue& row) {
  mojom::ChatMessagePtr message = mojom::ChatMessage::New();
  if (const std::string* id = row.FindString("id")) {
    message->id = *id;
  }
  if (const std::string* role = row.FindString("role")) {
    message->role = *role;
  }
  if (const std::string* content = row.FindString("content")) {
    message->content = *content;
  }
  if (const std::string* status = row.FindString("status")) {
    message->status = *status;
  }
  if (const std::string* error = row.FindString("error")) {
    message->error = *error;
  }
  message->hidden = row.FindBool("hidden").value_or(false);
  // Advanced mode draws the way to an answer, not just the answer: the thinking
  // and the calls (each result is a separate `role: "tool"` row, keyed by the
  // call it belongs to). A simple-mode page simply never reads them.
  if (const std::string* reasoning = row.FindString("reasoning")) {
    message->reasoning = *reasoning;
  }
  if (const std::string* tool_call_id = row.FindString("toolCallId")) {
    message->tool_call_id = *tool_call_id;
  }
  if (const base::ListValue* calls = row.FindList("toolCalls")) {
    for (const base::Value& call : *calls) {
      if (!call.is_dict()) {
        continue;
      }
      mojom::ToolCallPtr step = mojom::ToolCall::New();
      if (const std::string* id = call.GetDict().FindString("id")) {
        step->id = *id;
      }
      if (const std::string* name = call.GetDict().FindString("name")) {
        step->name = *name;
      }
      if (const std::string* arguments = call.GetDict().FindString("arguments")) {
        step->arguments = *arguments;
      }
      message->tool_calls.push_back(std::move(step));
    }
  }
  if (const base::DictValue* fold = row.FindDict("compaction")) {
    mojom::CompactionPtr compaction = mojom::Compaction::New();
    compaction->messages = fold->FindInt("messages").value_or(0);
    // Rust writes these as integers, and `FindDouble` does not coerce one: a
    // count that parses as an int has to be read as an int (the same trap
    // `updatedAt` has in `ToSummary`).
    const auto count = [&fold](const char* key) -> double {
      if (std::optional<int> whole = fold->FindInt(key)) {
        return *whole;
      }
      return fold->FindDouble(key).value_or(0);
    };
    compaction->tokens_before = count("tokensBefore");
    compaction->tokens_after = count("tokensAfter");
    message->compaction = std::move(compaction);
  }
  if (const base::ListValue* attachments = row.FindList("attachments")) {
    for (const base::Value& item : *attachments) {
      if (!item.is_dict()) {
        continue;
      }
      mojom::ChatAttachmentPtr attachment = mojom::ChatAttachment::New();
      if (const std::string* id = item.GetDict().FindString("id")) {
        attachment->id = *id;
      }
      if (const std::string* mime = item.GetDict().FindString("mime")) {
        attachment->mime = *mime;
      }
      attachment->width = item.GetDict().FindInt("width").value_or(0);
      attachment->height = item.GetDict().FindInt("height").value_or(0);
      message->attachments.push_back(std::move(attachment));
    }
  }
  if (const base::DictValue* usage = row.FindDict("usage")) {
    mojom::ChatUsagePtr block = mojom::ChatUsage::New();
    // A count can be an int or a double in JSON; mojom keeps doubles, so read
    // either without coercing one into zero.
    const auto number = [&usage](const char* key) -> double {
      if (std::optional<int> whole = usage->FindInt(key)) {
        return *whole;
      }
      return usage->FindDouble(key).value_or(0);
    };
    block->prompt_tokens = number("promptTokens");
    block->completion_tokens = number("completionTokens");
    block->context_tokens = number("contextTokens");
    block->stream_ms = number("streamMs");
    message->usage = std::move(block);
  }
  return message;
}

}  // namespace

HookPageHandler::HookPageHandler(content::WebContents* web_contents,
                                 base::RepeatingClosure on_show_ui,
                                 base::RepeatingClosure on_close_ui)
    : web_contents_(web_contents),
      on_show_ui_(std::move(on_show_ui)),
      on_close_ui_(std::move(on_close_ui)) {}

HookPageHandler::~HookPageHandler() = default;

void HookPageHandler::Bind(mojo::PendingReceiver<mojom::PageHandler> receiver) {
  receiver_.reset();
  receiver_.Bind(std::move(receiver));
}

BrowserService* HookPageHandler::Service() {
  if (!service_ && web_contents_) {
    service_ = BrowserService::For(
        Profile::FromBrowserContext(web_contents_->GetBrowserContext()));
  }
  return service_;
}

HookChannel* HookPageHandler::Channel() {
  if (!service_ && web_contents_) {
    service_ = BrowserService::For(
        Profile::FromBrowserContext(web_contents_->GetBrowserContext()));
  }
  return service_ ? service_->channel() : nullptr;
}

void HookPageHandler::GetTabs(GetTabsCallback callback) {
  std::vector<mojom::TabPtr> tabs;
  for (const HookTab& row : ReadAllTabs()) {
    mojom::TabPtr tab = mojom::Tab::New();
    tab->index = row.index;
    tab->id = row.id;
    tab->active = row.active;
    tab->title = row.title;
    tab->url = row.url;
    tab->domain = row.domain;
    tabs.push_back(std::move(tab));
  }
  std::move(callback).Run(std::move(tabs));
}

void HookPageHandler::ShowUI() {
  if (on_show_ui_) {
    on_show_ui_.Run();
  }
}

void HookPageHandler::CloseUI() {
  if (on_close_ui_) {
    on_close_ui_.Run();
  }
}

void HookPageHandler::GetChannel(GetChannelCallback callback) {
  HookChannel* channel = Channel();
  if (!channel) {
    std::move(callback).Run(false, "This page has no browser context.");
    return;
  }
  channel->Check(base::BindOnce(
      [](GetChannelCallback done, bool available, const std::string& reason) {
        std::move(done).Run(available, reason);
      },
      std::move(callback)));
}

void HookPageHandler::GetSettings(GetSettingsCallback callback) {
  HookChannel* channel = Channel();
  if (!channel) {
    std::move(callback).Run(false);
    return;
  }
  channel->Get("/settings",
                base::BindOnce(
                    [](GetSettingsCallback done,
                       std::optional<base::DictValue> body,
                       const std::string& /*error*/) {
                      // An older host does not have the route. That is the simple
                      // view, not a failure: the page still draws the chat.
                      std::move(done).Run(
                          body && body->FindBool("advancedMode").value_or(false));
                    },
                    std::move(callback)));
}

void HookPageHandler::GetAdblock(GetAdblockCallback callback) {
  Profile* profile =
      web_contents_
          ? Profile::FromBrowserContext(web_contents_->GetBrowserContext())
          : nullptr;
  const adblock::AdblockEngine& engine = adblock::AdblockEngine::Get();
  mojom::AdblockStatsPtr stats = mojom::AdblockStats::New();
  stats->enabled = IsAdblockEnabled(profile);
  stats->version = engine.version();
  stats->blocked_requests = static_cast<double>(BlockedRequestCount());
  stats->host_rules = static_cast<int32_t>(engine.host_count());
  stats->keyword_rules = static_cast<int32_t>(engine.keyword_count());
  std::move(callback).Run(std::move(stats));
}

void HookPageHandler::GetModels(GetModelsCallback callback) {
  HookChannel* channel = Channel();
  if (!channel) {
    std::move(callback).Run(std::string(), "This page has no browser context.");
    return;
  }
  channel->Get("/models",
               base::BindOnce(
                   [](GetModelsCallback done,
                      std::optional<base::DictValue> body,
                      const std::string& error) {
                     if (!body) {
                       // An older host has no such route: no picker, and the
                       // message is not an error worth a banner.
                       std::move(done).Run(std::string(), std::string());
                       return;
                     }
                     const base::DictValue* models = body->FindDict("models");
                     if (!models) {
                       std::move(done).Run(std::string(), error);
                       return;
                     }
                     std::string json;
                     if (!base::JSONWriter::Write(*models, &json)) {
                       std::move(done).Run(
                           std::string(),
                           "Hook sent a model list the page could not read.");
                       return;
                     }
                     std::move(done).Run(std::move(json), std::string());
                   },
                   std::move(callback)));
}

void HookPageHandler::ChooseModel(const std::string& id,
                                  const std::string& model,
                                  ChooseModelCallback callback) {
  HookChannel* channel = Channel();
  if (!channel) {
    std::move(callback).Run(false, "This page has no browser context.");
    return;
  }
  base::DictValue body;
  if (model.empty()) {
    body.Set("model", base::Value());
  } else {
    body.Set("model", model);
  }
  const std::string path =
      id.empty() ? std::string("/model")
                 : base::StringPrintf("/chats/%s/model", id.c_str());
  channel->Post(
      path, body,
      base::BindOnce(
          [](ChooseModelCallback done, std::optional<base::DictValue> /*reply*/,
             const std::string& error) {
            // A refusal arrives as an error sentence with no body
            // (`HookChannel::SendRequest`), which is what the dock shows.
            std::move(done).Run(error.empty(), error);
          },
          std::move(callback)));
}

void HookPageHandler::ListChats(ListChatsCallback callback) {
  HookChannel* channel = Channel();
  if (!channel) {
    std::move(callback).Run({}, "This page has no browser context.");
    return;
  }
  channel->Get("/chats", base::BindOnce(
                             [](ListChatsCallback done,
                                std::optional<base::DictValue> body,
                                const std::string& error) {
                               if (!body) {
                                 std::move(done).Run({}, error);
                                 return;
                               }
                               std::vector<mojom::ChatSummaryPtr> chats;
                               if (const base::ListValue* rows =
                                       body->FindList("chats")) {
                                 for (const base::Value& row : *rows) {
                                   if (row.is_dict()) {
                                     chats.push_back(ToSummary(row.GetDict()));
                                   }
                                 }
                               }
                               std::move(done).Run(std::move(chats),
                                                   std::string());
                             },
                             std::move(callback)));
}

void HookPageHandler::GetChat(const std::string& id, GetChatCallback callback) {
  HookChannel* channel = Channel();
  if (!channel) {
    std::move(callback).Run(nullptr, "This page has no browser context.");
    return;
  }
  channel->Get(
      base::StringPrintf("/chats/%s", id.c_str()),
      base::BindOnce(
          [](GetChatCallback done, std::optional<base::DictValue> body,
             const std::string& error) {
            if (!body) {
              std::move(done).Run(nullptr, error);
              return;
            }
            const base::DictValue* view = body->FindDict("view");
            if (!view) {
              std::move(done).Run(nullptr, "Hook sent no conversation.");
              return;
            }
            const base::DictValue* chat = view->FindDict("chat");
            if (!chat) {
              std::move(done).Run(nullptr, "Hook sent no conversation.");
              return;
            }
            mojom::ChatViewPtr result = mojom::ChatView::New();
            result->chat = ToSummary(*chat);
            if (const base::ListValue* rows = view->FindList("messages")) {
              for (const base::Value& row : *rows) {
                if (row.is_dict()) {
                  result->messages.push_back(ToMessage(row.GetDict()));
                }
              }
            }
            std::move(done).Run(std::move(result), std::string());
          },
          std::move(callback)));
}

void HookPageHandler::ReadImage(const std::string& chat,
                                const std::string& attachment,
                                ReadImageCallback callback) {
  HookChannel* channel = Channel();
  if (!channel) {
    std::move(callback).Run(std::string(), "This page has no browser context.");
    return;
  }
  channel->Get(
      base::StringPrintf("/chats/%s/images/%s", chat.c_str(), attachment.c_str()),
      base::BindOnce(
          [](ReadImageCallback done, std::optional<base::DictValue> body,
             const std::string& error) {
            const std::string* url = body ? body->FindString("url") : nullptr;
            if (!url || url->empty()) {
              std::move(done).Run(
                  std::string(),
                  error.empty() ? "That picture could not be read." : error);
              return;
            }
            std::move(done).Run(*url, std::string());
          },
          std::move(callback)));
}

namespace {

// A text-and-error answer for a settings call: the JSON the host sent, or the
// sentence saying why there is none. The page parses the JSON itself, the same
// way the host wrote it.
template <typename Done>
void RunJson(Done done,
             std::optional<base::DictValue> body,
             const std::string& error,
             const char* missing) {
  if (!body) {
    std::move(done).Run(std::string(),
                        error.empty() ? std::string(missing) : error);
    return;
  }
  std::string json;
  if (!base::JSONWriter::Write(*body, &json)) {
    std::move(done).Run(std::string(),
                        "Hook sent an answer the page could not read.");
    return;
  }
  std::move(done).Run(std::move(json), std::string());
}

}  // namespace

void HookPageHandler::GetPreferences(GetPreferencesCallback callback) {
  HookChannel* channel = Channel();
  if (!channel) {
    std::move(callback).Run(std::string(), "This page has no browser context.");
    return;
  }
  channel->Get(
      "/settings",
      base::BindOnce(
          [](GetPreferencesCallback done,
             std::optional<base::DictValue> body, const std::string& error) {
            RunJson(std::move(done), std::move(body), error,
                    "Hook did not answer.");
          },
          std::move(callback)));
}

void HookPageHandler::SetPreferences(const std::string& patch,
                                     SetPreferencesCallback callback) {
  HookChannel* channel = Channel();
  if (!channel) {
    std::move(callback).Run(std::string(), "This page has no browser context.");
    return;
  }
  std::optional<base::DictValue> parsed =
      base::JSONReader::ReadDict(patch, base::JSON_PARSE_RFC);
  if (!parsed) {
    std::move(callback).Run(std::string(),
                            "The settings to change could not be read.");
    return;
  }
  channel->Post(
      "/settings", *parsed,
      base::BindOnce(
          [](SetPreferencesCallback done,
             std::optional<base::DictValue> body, const std::string& error) {
            RunJson(std::move(done), std::move(body), error,
                    "Hook did not answer.");
          },
          std::move(callback)));
}

void HookPageHandler::SettingsAction(const std::string& action,
                                     const std::string& body,
                                     SettingsActionCallback callback) {
  HookChannel* channel = Channel();
  if (!channel) {
    std::move(callback).Run(std::string(), "This page has no browser context.");
    return;
  }
  base::DictValue payload;
  if (!body.empty()) {
    std::optional<base::DictValue> parsed =
        base::JSONReader::ReadDict(body, base::JSON_PARSE_RFC);
    if (!parsed) {
      std::move(callback).Run(std::string(),
                              "The settings request could not be read.");
      return;
    }
    payload = std::move(*parsed);
  }
  base::DictValue request;
  request.Set("action", action);
  request.Set("body", std::move(payload));
  channel->Post(
      "/settings/action", request,
      base::BindOnce(
          [](SettingsActionCallback done,
             std::optional<base::DictValue> reply, const std::string& error) {
            RunJson(std::move(done), std::move(reply), error,
                    "Hook did not answer.");
          },
          std::move(callback)));
}

void HookPageHandler::GetChatContext(const std::string& id,
                                     GetChatContextCallback callback) {
  HookChannel* channel = Channel();
  if (!channel) {
    std::move(callback).Run(nullptr, "This page has no browser context.");
    return;
  }
  channel->Get(
      base::StringPrintf("/chats/%s/context", id.c_str()),
      base::BindOnce(
          [](GetChatContextCallback done, std::optional<base::DictValue> body,
             const std::string& error) {
            if (!body) {
              // An older host has no such route: no meter, not an error.
              std::move(done).Run(nullptr, std::string());
              return;
            }
            const base::DictValue* context = body->FindDict("context");
            if (!context) {
              std::move(done).Run(nullptr, error);
              return;
            }
            mojom::ChatContextPtr result = mojom::ChatContext::New();
            const auto number = [&context](const char* key) -> double {
              if (std::optional<int> whole = context->FindInt(key)) {
                return *whole;
              }
              return context->FindDouble(key).value_or(0);
            };
            result->used_tokens = number("usedTokens");
            result->window_tokens = number("windowTokens");
            result->threshold_percent = number("thresholdPercent");
            result->auto_fold = context->FindBool("auto").value_or(false);
            std::move(done).Run(std::move(result), std::string());
          },
          std::move(callback)));
}

void HookPageHandler::CreateChat(CreateChatCallback callback) {
  HookChannel* channel = Channel();
  if (!channel) {
    std::move(callback).Run(std::string(), "This page has no browser context.");
    return;
  }
  channel->Post(
      "/chats", base::DictValue(),
      base::BindOnce(
          [](CreateChatCallback done, std::optional<base::DictValue> body,
             const std::string& error) {
            if (!body) {
              std::move(done).Run(std::string(), error);
              return;
            }
            const std::string* id = body->FindString("chatId");
            std::move(done).Run(id ? *id : std::string(),
                                id ? std::string() : "Hook created nothing.");
          },
          std::move(callback)));
}

namespace {

// One message on its way to the host: the text, and the frame that describes
// the page it is about.
void PostSend(HookChannel* channel,
              const std::string& id,
              const std::string& text,
              const std::string& context,
              mojom::PageHandler::SendMessageCallback done) {
  base::DictValue body;
  body.Set("text", text);
  body.Set("context", context);
  channel->Post(
      base::StringPrintf("/chats/%s/send", id.c_str()), body,
      base::BindOnce(
          [](mojom::PageHandler::SendMessageCallback finished,
             std::optional<base::DictValue> reply, const std::string& error) {
            std::move(finished).Run(reply.has_value(), error);
          },
          std::move(done)));
}

// What "this page" means in the message the agent receives: which tab id, its
// title, its address, and the words the user highlighted. Cheap and stable, so
// it can travel with every message; the page's *text* does not, because that is
// tens of thousands of tokens the model may never need. It asks for that with
// `browser.read` (see hook/browser/service/hook_service.cc).
std::string ContextFrame(content::WebContents* active,
                         const std::string& selection) {
  const std::vector<HookTab> tabs = ReadAllTabs();
  const std::string active_id = active ? TabIdFor(active) : std::string();

  std::vector<std::string> lines;
  lines.push_back("Browser: Hook Browser");
  for (const HookTab& row : tabs) {
    if (!active_id.empty() && row.id == active_id) {
      lines.push_back("Tab: " + row.id);
      if (!row.title.empty()) {
        lines.push_back("Title: " + row.title);
      }
      if (!row.url.empty()) {
        lines.push_back("URL: " + row.url);
      }
      if (!selection.empty()) {
        // The backend caps the whole frame at 4000 characters; an address and a
        // title are worth more than the fourth paragraph of a highlight.
        lines.push_back("Selected: \"" + CapText(selection, 1500) + "\"");
      }
      return base::JoinString(lines, "\n");
    }
  }
  // No selected tab to describe (a window with no pages open): say what the
  // browser has instead of inventing a page.
  lines.push_back(base::StringPrintf("Tabs open: %zu", tabs.size()));
  return base::JoinString(lines, "\n");
}

}  // namespace

void HookPageHandler::SendMessage(const std::string& id,
                                  const std::string& text,
                                  SendMessageCallback callback) {
  HookChannel* channel = Channel();
  if (!channel) {
    std::move(callback).Run(false, "This page has no browser context.");
    return;
  }
  // The tab this message is about. `ActiveTabIn` answers for a page that is a
  // tab; the side panel is not one (its WebContents belongs to the panel view),
  // so it falls back to the most recently active window's tab — which is the
  // window the user is typing in.
  content::WebContents* active = ActiveTabIn(web_contents_.get());
  if (!active) {
    active = ActiveTab();
  }
  if (!active) {
    PostSend(channel, id, text, ContextFrame(nullptr, std::string()),
             std::move(callback));
    return;
  }
  // The highlight is read first, because it is part of the message: a turn that
  // started without it would answer about the wrong words.
  ReadSelection(
      active,
      base::BindOnce(
          [](base::WeakPtr<HookPageHandler> handler, std::string id,
             std::string text, SendMessageCallback done,
             const std::string& selection) {
            if (!handler) {
              std::move(done).Run(false, "This page went away.");
              return;
            }
            HookChannel* channel = handler->Channel();
            if (!channel) {
              std::move(done).Run(false, "This page has no browser context.");
              return;
            }
            content::WebContents* tab = ActiveTabIn(handler->web_contents_);
            if (!tab) {
              tab = ActiveTab();
            }
            PostSend(channel, id, text, ContextFrame(tab, selection),
                     std::move(done));
          },
          weak_factory_.GetWeakPtr(), id, text, std::move(callback)));
}

void HookPageHandler::StopMessage(const std::string& id,
                                  StopMessageCallback callback) {
  HookChannel* channel = Channel();
  if (!channel) {
    std::move(callback).Run(false, false, std::string(),
                          "This page has no browser context.");
    return;
  }
  channel->Post(
      base::StringPrintf("/chats/%s/stop", id.c_str()), base::DictValue(),
      base::BindOnce(
          [](StopMessageCallback done, std::optional<base::DictValue> reply,
             const std::string& error) {
            if (!reply) {
              // A null reply is the channel's own sentence: the request never
              // got an answer (no Hook, the owner's machine unreachable, a
              // timeout). The page clears its spinner and says it.
              std::move(done).Run(false, false, std::string(),
                                  error.empty() ? "Hook did not answer."
                                                : error);
              return;
            }
            const bool ok = reply->FindBool("ok").value_or(false);
            const bool stopped = reply->FindBool("stopped").value_or(false);
            const std::string* owner = reply->FindString("owner");
            const std::string* message = reply->FindString("error");
            std::move(done).Run(ok, stopped, owner ? *owner : std::string(),
                                message ? *message
                                        : (ok ? std::string() : error));
          },
          std::move(callback)));
}

void HookPageHandler::ObserveChat(
    const std::string& id,
    mojo::PendingRemote<mojom::ChatObserver> observer) {
  HookChannel* channel = Channel();
  if (!channel) {
    mojo::Remote<mojom::ChatObserver> refused(std::move(observer));
    refused->OnChatEnd("No Hook is running on this computer.");
    return;
  }

  auto observation = std::make_unique<Observation>();
  observation->id = next_observation_++;
  observation->observer.Bind(std::move(observer));
  observation->observer.set_disconnect_handler(base::BindOnce(
      // Posted, never run inside the disconnect: the handler drops the observer
      // that is being told it is gone.
      [](base::WeakPtr<HookPageHandler> self, int id) {
        if (!self) {
          return;
        }
        base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
            FROM_HERE, base::BindOnce(&HookPageHandler::OnStreamEnd, self, id,
                                      std::string()));
      },
      weak_factory_.GetWeakPtr(), observation->id));

  const int id_of_stream = observation->id;
  observation->stream = channel->Open(
      base::StringPrintf("/chats/%s/events", id.c_str()),
      base::BindRepeating(&HookPageHandler::OnStreamFrame,
                          weak_factory_.GetWeakPtr(), id_of_stream),
      base::BindOnce(&HookPageHandler::OnStreamEnd,
                     weak_factory_.GetWeakPtr(), id_of_stream));
  observations_.push_back(std::move(observation));
}

HookPageHandler::Observation* HookPageHandler::FindObservation(int id) {
  for (const auto& observation : observations_) {
    if (observation->id == id) {
      return observation.get();
    }
  }
  return nullptr;
}

void HookPageHandler::OnStreamFrame(int id, const std::string& frame) {
  if (Observation* observation = FindObservation(id)) {
    observation->observer->OnChatEvent(frame);
  }
}

void HookPageHandler::OnStreamEnd(int id, const std::string& error) {
  Observation* observation = FindObservation(id);
  if (!observation) {
    return;
  }
  if (observation->observer.is_connected()) {
    observation->observer->OnChatEnd(error);
  }
  // Dropping it cancels the request, which is also what the host reads as "the
  // page is no longer watching this turn".
  std::erase_if(observations_,
                [id](const std::unique_ptr<Observation>& entry) {
                  return entry->id == id;
                });
}

void HookPageHandler::RegisterCodeRunner(
    mojo::PendingRemote<mojom::CodeRunner> runner) {
  // The browser's own page is the only place a Worker can exist, so a page that
  // can run one says so. A browser with the panel closed has no runner and the
  // host falls back to its own sandbox (`hook-core/src/browser_run.rs`).
  if (BrowserService* service = Service()) {
    service->code()->Register(std::move(runner));
  }
}

void HookPageHandler::RunCall(const std::string& run_id,
                              const std::string& name,
                              const std::string& args,
                              uint32_t timeout_ms,
                              RunCallCallback callback) {
  HookChannel* channel = Channel();
  if (!channel) {
    std::move(callback).Run(NoAnswer("this page has no browser context"));
    return;
  }
  base::DictValue body;
  body.Set("name", name);
  // The arguments travel as the JSON text the script produced, so the host
  // validates the same bytes the script wrote rather than a re-encode of them.
  base::Value parsed = base::JSONReader::Read(args, base::JSON_ALLOW_TRAILING_COMMAS)
                            .value_or(base::Value());
  body.Set("args", std::move(parsed));
  // A host call is not bounded by the channel's default request timeout: the
  // host answers a call that ran past the run's deadline itself, and a call in
  // flight can legitimately take minutes (shell.run, jobs.wait). The page passes
  // the run's remaining budget plus slack (its limits.timeout_ms, which is the
  // host's own clock with time left over), and that is a backstop above the
  // host's answer -- never a ceiling under it. A page that passes nothing gets
  // the default backstop. HookChannel::SendRequestTo does not mark the host dead
  // on a timeout, so a slow call can only ever fail this one call.
  const base::TimeDelta timeout =
      timeout_ms > 0 ? base::Milliseconds(timeout_ms) : base::Seconds(30);
  channel->Post(
      base::StringPrintf("/browser/runtime/%s/call", run_id.c_str()),
      std::move(body),
      base::BindOnce(
          [](RunCallCallback done, std::optional<base::DictValue> reply,
             const std::string& error) {
            if (!reply) {
              std::move(done).Run(NoAnswer(error));
              return;
            }
            // The route's `ok` is the request; `answer` is the script's own
            // envelope, which the page hands to the script unread.
            const base::Value* answer = reply->Find("answer");
            if (!answer) {
              std::move(done).Run(NoAnswer("the answer was missing"));
              return;
            }
            std::string text;
            if (!base::JSONWriter::Write(*answer, &text)) {
              std::move(done).Run(NoAnswer("its answer could not be read"));
              return;
            }
            std::move(done).Run(std::move(text));
          },
          std::move(callback)),
      timeout);
}

void HookPageHandler::FinishRun(const std::string& task_id,
                                const std::string& answer) {
  HookChannel* channel = Channel();
  if (!channel) {
    return;
  }
  std::optional<base::Value> parsed =
      base::JSONReader::Read(answer, base::JSON_ALLOW_TRAILING_COMMAS);
  if (!parsed || !parsed->is_dict()) {
    return;
  }
  channel->Post(
      base::StringPrintf("/browser/tasks/%s", task_id.c_str()),
      std::move(*parsed).TakeDict(),
      base::BindOnce([](std::optional<base::DictValue>, const std::string&) {}));
}

void HookPageHandler::GetSignIn(GetSignInCallback callback) {
  auto lookup = std::make_shared<SignInLookup>();
  lookup->done = std::move(callback);
  // Re-read on every call, not from the gate's cache: the page polls this while
  // the app waits for an approval, and the same cache is what the navigation
  // gate consults. Refreshing it here is what lets the reload after approval
  // through, and it notices a sign-out just as quickly.
  account::RequestSignedIn(
      base::BindOnce(&HookPageHandler::OnSessionKnown,
                     weak_factory_.GetWeakPtr(), lookup),
      /*force=*/true);
}

void HookPageHandler::OnSessionKnown(std::shared_ptr<SignInLookup> lookup,
                                     bool signed_in) {
  lookup->view->signed_in = signed_in;
  lookup->view->state = signed_in ? "signed_in" : "signed_out";

  HookChannel* channel = Channel();
  if (!channel) {
    FinishSignIn(*lookup);
    return;
  }
  channel->Check(base::BindOnce(&HookPageHandler::OnChannelChecked,
                                weak_factory_.GetWeakPtr(), lookup));
}

void HookPageHandler::OnChannelChecked(std::shared_ptr<SignInLookup> lookup,
                                       bool available,
                                       const std::string& reason) {
  lookup->view->available = available;
  if (!available && !reason.empty()) {
    // The reason is what a person needs: no host anywhere, a host that would not
    // start, a channel file this browser cannot read. The card draws it.
    lookup->view->message = reason;
  }
  HookChannel* channel = Channel();
  if (!available || !channel) {
    FinishSignIn(*lookup);
    return;
  }
  channel->Get("/auth/status",
               base::BindOnce(&HookPageHandler::OnAuthStatus,
                              weak_factory_.GetWeakPtr(), lookup));
}

void HookPageHandler::OnAuthStatus(std::shared_ptr<SignInLookup> lookup,
                                   std::optional<base::DictValue> body,
                                   const std::string& error) {
  if (body) {
    if (const base::DictValue* sign_in = body->FindDict("signIn")) {
      MergeSignIn(lookup->view.get(), *sign_in);
    }
  }
  FinishSignIn(*lookup);
}

void HookPageHandler::StartSignIn(StartSignInCallback callback) {
  HookChannel* channel = Channel();
  if (!channel) {
    mojom::SignInViewPtr view = mojom::SignInView::New();
    std::move(callback).Run(std::move(view),
                            "This page has no browser context.");
    return;
  }
  channel->Check(base::BindOnce(&HookPageHandler::OnStartChannelChecked,
                                weak_factory_.GetWeakPtr(),
                                std::move(callback)));
}

void HookPageHandler::OnStartChannelChecked(StartSignInCallback callback,
                                             bool available,
                                             const std::string& reason) {
  HookChannel* channel = Channel();
  if (!available || !channel) {
    mojom::SignInViewPtr view = mojom::SignInView::New();
    view->state = "signed_out";
    std::move(callback).Run(
        std::move(view),
        "Start Hook to sign in. The browser borrows its account from the Hook "
        "app on this computer.");
    return;
  }
  channel->Post("/auth/start", base::DictValue(),
                base::BindOnce(&HookPageHandler::OnStartReply,
                               weak_factory_.GetWeakPtr(),
                               std::move(callback)));
}

void HookPageHandler::OnStartReply(StartSignInCallback callback,
                                   std::optional<base::DictValue> body,
                                   const std::string& error) {
  mojom::SignInViewPtr view = mojom::SignInView::New();
  view->available = true;
  if (body) {
    if (const base::DictValue* sign_in = body->FindDict("signIn")) {
      MergeSignIn(view.get(), *sign_in);
    }
  }
  std::move(callback).Run(std::move(view),
                          body ? std::string() : error);
}

void HookPageHandler::CancelSignIn() {
  HookChannel* channel = Channel();
  if (!channel) {
    return;
  }
  channel->Post("/auth/cancel", base::DictValue(),
                base::BindOnce([](std::optional<base::DictValue>,
                                  const std::string&) {}));
}

}  // namespace hook
