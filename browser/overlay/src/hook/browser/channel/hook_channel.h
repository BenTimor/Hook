// Hook Browser: the client for the Hook host's loopback channel.
//
// A `chrome://` renderer may not make this request itself — Chromium terminates
// the renderer for a cross-scheme URLLoader — so the browser process makes it and
// the page sees the answer over mojom. That is also why the token never reaches
// the page: it is read here, from the shared descriptor, and used here.
//
// Which process answers is this file's business after all. The host this
// browser starts itself (`browser/host/hook_host.h`, `hook-host`) is the one the
// dock is meant to talk to: it is the process that owns the tabs
// (`Capabilities::browser`), keeps its chats in the browser's own folder and is
// Hook Browser's socket on the relay. So a request starts that host when its
// descriptor is missing or dead, and only settles for another product's channel
// — the app in the tray, Workspace — when it cannot be started. Each product
// publishes its own descriptor (`browser-channel.<product>.json`), and this
// browser reads its own first.
//
// The descriptor is read on a thread pool: the page asks for it as soon as it
// loads, which can be inside the browser's startup tasks, where the UI thread is
// not allowed to block on a file.
//
// The endpoint is `crates/hook-core/src/channel.rs`. When the sidecar from
// docs/browser-host.md exists, it publishes the same routes and this file does
// not change.

#ifndef HOOK_BROWSER_CHANNEL_HOOK_CHANNEL_H_
#define HOOK_BROWSER_CHANNEL_HOOK_CHANNEL_H_

#include <optional>
#include <set>
#include <string>
#include <vector>

#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/time/time.h"
#include "base/values.h"
#include "hook/browser/channel/hook_descriptor.h"

class Profile;

namespace hook {

// One reply: the parsed body, or a sentence for the page.
using ChannelReply =
    base::OnceCallback<void(std::optional<base::DictValue> body,
                            const std::string& error)>;

// What a stream is, from the outside: an open request the browser moves around
// and destroys. Everything that knows about it being an HTTP response lives in
// the .cc.
class HookStream {
 public:
  HookStream() = default;
  HookStream(const HookStream&) = delete;
  HookStream& operator=(const HookStream&) = delete;
  virtual ~HookStream() = default;
};

// One `data:` line of the host's stream, as JSON.
using StreamFrame = base::RepeatingCallback<void(const std::string& frame)>;
// `` when the stream ended by itself, a sentence when it was cut off.
using StreamEnd = base::OnceCallback<void(const std::string& error)>;

class HookChannel {
 public:
  explicit HookChannel(Profile* profile);
  HookChannel(const HookChannel&) = delete;
  HookChannel& operator=(const HookChannel&) = delete;
  ~HookChannel();

  // Whether a Hook host is actually answering: the descriptor exists *and*
  // `/health` replies, so a descriptor left behind by a killed app reads as "not
  // running" instead of failing on the first real request. When the browser's
  // own host is not answering, this also starts it (`host::EnsureRunning`)
  // unless a switch turned that off, and falls back to another product's channel
  // only if it cannot be started; the answer is the same either way.
  // Asynchronous, because reading the descriptor may happen while the browser
  // still forbids blocking work, and because a host takes a second to publish
  // its channel.
  using AvailableCallback =
      base::OnceCallback<void(bool available, const std::string& reason)>;
  void Check(AvailableCallback done);

  // One request, answered over mojom. `timeout` is a backstop for that one
  // caller, not a verdict on the host: a request that runs past it fails with
  // a sentence and the channel stays on the host — no port is refused and no
  // host is started (`docs/browser-host.md`, "A slow request is not a dead
  // host"). 30 s covers every route; the page's host-call route passes the
  // run's remaining budget instead, which can be minutes (`RunCall`).
  void Get(const std::string& path, ChannelReply done,
           base::TimeDelta timeout = base::Seconds(30));
  void Post(const std::string& path, const base::DictValue& body,
            ChannelReply done, base::TimeDelta timeout = base::Seconds(30));

  // A long-lived GET: one response the host keeps open and writes frames into.
  //
  // What the page needs from a turn is a sentence at a time, and asking for the
  // whole conversation three times a second was the old way to get it
  // (`/chats/<id>/events`, `stream_chat` in `crates/hook-core/src/channel.rs`).
  // The browser process holds the response and the page handler pushes each
  // frame over mojom, so the page never polls.
  //
  // `frame` gets the payload of every `data:` line; `end` runs once, with an
  // empty string when the stream finished and a sentence when it was cut off.
  // Destroying the returned object cancels the request, which is how a page
  // that has finished with the turn stops it.
  std::unique_ptr<HookStream> Open(const std::string& path,
                                   StreamFrame frame,
                                   StreamEnd end);

 private:
  // Loads the descriptors (cached for a few seconds) and then runs `ready` —
  // starting the browser's own host first when it is not answering. `own_tried`
  // is per call, not a member: two pages asking at once each get their own
  // attempt, so the second still launches after the first one's launch failed.
  void WithDescriptor(base::OnceClosure ready, bool own_tried);
  void OnDescriptorsRead(base::OnceClosure ready,
                         bool own_tried,
                         std::vector<ChannelDescriptor> descriptors);

  // Leaves `ready` free to run: it launches the browser's own host only
  // when nothing answers for it. A descriptor that exists is probed with a
  // short `/health` timeout before anything is started — a file outlives a
  // killed host, and only a failed probe says the host is gone — and a host
  // whose probe answers is adopted in the launcher instead (`host::Adopt`).
  // A call that already tried, or a switch that turned launching off, passes
  // straight through. The launcher coalesces and remembers the answer, so this
  // is cheap when called again.
  void EnsureOwnHost(base::OnceClosure ready, bool own_tried);
  void OnOwnHostEnsured(base::OnceClosure ready,
                        bool started,
                        const std::string& reason);
  // The short probe `EnsureOwnHost` runs before it may launch anything: a
  // reply adopts the host, a failure is the one thing that starts it again.
  void OnOwnProbeForUse(base::OnceClosure ready,
                        const std::string& port,
                        int pid,
                        std::optional<base::DictValue> reply,
                        const std::string& error);
  void LaunchOwnHost(base::OnceClosure ready);

  // The browser's own descriptor, when the list holds one that is usable.
  const ChannelDescriptor* OwnDescriptor() const;
  // True when the browser's own descriptor is there and has failed a probe.
  bool OwnRefused() const;
  // Notes that `port` answered a request. A reply is proof the host is there
  // whatever it said, and only the browser's own port is remembered past the
  // reply: it is what spares the next call a probe.
  void NoteAnswered(const std::string& port);
  // The sentence for "nothing answers": the own host's failure first, because
  // that is the one this browser can do something about.
  std::string NoChannelReason() const;

  // Points `port_`/`token_` at `descriptors_[candidate_]`. False when that one is
  // unusable, in which case `error_` says why.
  bool AdoptCandidate();

  void Probe(AvailableCallback done, bool own_tried);
  void OnHealthReply(AvailableCallback done,
                     bool own_tried,
                     const std::string& port,
                     bool own,
                     int pid,
                     std::optional<base::DictValue> reply,
                     const std::string& error);
  // Tries the next descriptor in the list, and says why nothing answered when
  // the list runs out.
  void ProbeNext(AvailableCallback done, bool own_tried);

  // `Check`'s way back after starting its own host: the descriptor is new, so
  // probe again; a failed launch falls through to the other products.
  void OnOwnHostStartedForCheck(AvailableCallback done,
                                bool started,
                                const std::string& host_reason);

  void SendRequest(const std::string& method,
                   const std::string& path,
                   const std::string& payload,
                   base::TimeDelta timeout,
                   ChannelReply done);
  // The same, to an explicit port and token: the own host's probe must not go
  // to the candidate `port_` may have moved on to.
  void SendRequestTo(const std::string& port,
                     const std::string& token,
                     const std::string& method,
                     const std::string& path,
                     const std::string& payload,
                     base::TimeDelta timeout,
                     ChannelReply done);

  raw_ptr<Profile> profile_;
  // Every descriptor that exists, most preferred first, and the one requests go
  // to. A host that was killed leaves its file behind, so a dead entry is skipped
  // for the next product's rather than reported as "Hook is not running".
  std::vector<ChannelDescriptor> descriptors_;
  size_t candidate_ = 0;
  // Ports whose `/health` probe failed. A killed host leaves its descriptor
  // behind, and the browser prefers its own: without this, every real request
  // went to the dead port while the live app's descriptor sat next in the list,
  // and the panel said "Hook is not listening" to someone looking at Hook.
  // Only a failed probe puts a port here — a request that timed out or could
  // not connect is that caller's answer and nothing more, so a host busy with a
  // long call is never declared dead — and a successful probe or reply forgets
  // it.
  std::set<std::string> refused_;
  // The browser's own port and when it last proved it answers: a successful
  // `/health` probe, or any reply to a request sent there. A descriptor
  // outlives its host, so this together with the probe is what says the own
  // host is really there — and it spares the next call a probe while it is
  // fresh.
  std::string own_answered_port_;
  base::TimeTicks own_answered_at_;
  std::string port_;
  std::string token_;
  std::string error_;
  // Why the browser's own host could not be started (`host::EnsureRunning`'s
  // sentence: not installed, would not start, did not publish). Empty once it
  // started, and the reason a failed check prefers over a generic one.
  std::string own_failure_;
  base::TimeTicks read_at_;

  base::WeakPtrFactory<HookChannel> weak_factory_{this};
};

}  // namespace hook

#endif  // HOOK_BROWSER_CHANNEL_HOOK_CHANNEL_H_
