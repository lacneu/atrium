# Changelog

## [0.106.1] — The status after a resumed run, and delegated answers kept whole

Corrective release. No breaking changes. Deploy the Convex functions before the bridge, as
usual. No schema change and no data migration.

- **"Finishing up…" no longer stays on once the agent works again.** When the gateway reported
  that a run was finishing, then started a tool, delivered an item or started the run again,
  the conversation kept reading "Finishing up…" while the agent was working. It goes back to
  "Generating…" as soon as the gateway resumes work — once, and never over a pending approval,
  a question, a retry back-off or a compaction.
- **A delegated answer stays one answer, however long.** On a projected conversation, the
  bubbles of one delegation chain read as one answer. A chain longer than the part of the
  conversation each update looked at, or a bubble written late from the transcript and placed
  earlier, could cut that answer in two; a message placed inside a chain could leave the part
  after it joined to the part before. Groups are now recomputed over the conversation as it is
  displayed, from the message before the earliest one written to the end — in several steps on
  a long or heavy conversation — and a message sent later than it was first shown also
  regroups the place it leaves. Deleting or regenerating a delegated answer starts at its real
  first bubble again.
- **Regrouping a conversation of very large messages stays within Convex's limits.** Every
  document an update reads, and every one it rewrites, now counts toward one budget kept under
  the 16 MiB a transaction may read; what does not fit continues in the next step instead of
  failing.

## [0.106.0] — A reply streams on OpenClaw 2026.10.33 as the Control UI shows it

Display release for instances on OpenClaw 2026.10.33; nothing changes on 2026.9.36. No
breaking changes. **Deploy the Convex functions before the bridge**: the bridge now sends, with
the text of a reply being written, fields only the new functions accept. The schema gains
optional fields on messages, live texts and transcript rows, and one index on transcript rows,
built at deploy. No data migration is needed. Reload the pages left open across the deploy: an
older page shows a settled reply whole, but can show a reply being written on 2026.10.33
imperfectly until it is reloaded.

- **A reply streams on 2026.10.33 the way the OpenClaw Control UI shows it.** That gateway
  removes from the live stream the part of a reply it has just recorded, and publishes the
  recorded line first. Atrium used to rebuild one continuous text from both, and some orders of
  events lost or repeated part of a reply. It now reads the recorded lines on the
  conversation's own connection, in the gateway's order, and shows them, then the live text
  exactly as the gateway sends it. A line and the text that replaces it change together, so no
  part of a reply shows twice or goes missing while it streams — whichever part of the reply
  the gateway records first. Gateways before 2026.10.33 keep the previous display, unchanged.
- **A very long reply keeps streaming on 2026.10.33.** Once the text being written passes
  400 KB, that reply shows its recorded lines and the live text without waiting for them, so a
  part being recorded can disappear for a moment until its line is stored. The finished reply
  is whole, and the next reply streams as above.
- **Copies of a reply on 2026.10.33 carry the whole answer.** The archive export, the Markdown
  export, the downloads and a fork take a finished reply as the conversation shows it — its
  recorded lines, its attachments and its own text — and a group's Copy, Read aloud and quote
  read it whole.

## [0.105.2] — OpenClaw 2026.10.33 corrections

Corrective release for instances on OpenClaw 2026.10.33; nothing changes on 2026.9.36. No
breaking changes. Deploy the Convex functions before the bridge, as usual: the schema gains
optional fields on messages and on deletion records. No data migration is needed. How a
reply streams while it is written is unchanged from 0.105.1.

- **The answer to a message sent while the agent is working lands after that message.** On
  2026.10.33 the gateway publishes such a message twice, and only the second copy says that
  it redirects the running turn. Atrium could miss that second copy and show the answer in
  the bubble before the message, sometimes split over two bubbles. It now keeps the second
  copy, and a message once marked that way stays marked.
- **Deleting part of the reply to a message sent during a turn deletes that part only.** On
  2026.10.33 such a reply streams under one run while its transcript is recorded under
  another. Atrium now reads the bubble under the run its transcript carries: deleting one of
  its parts no longer brings that part back or takes the part that was kept with it, and the
  bubble shows its recorded lines and their reasoning while it is still running. While the
  gateway has not said where a deleted part starts, Atrium places none of the ambiguous
  lines. If the gateway never says it (2026.10.33 does not guarantee it), or the deleted part
  began before this release, the deleted text is not shown again and the kept part keeps the
  text it ended with.
- **A failure message that quotes a name you chose no longer decides how Atrium reacts.**
  2026.10.33 failure messages repeat operator-chosen values, such as an MCP server name, an
  agent harness runtime, a profile or container name, a plugin id or a model login command.
  A value like "econnreset" could make a failure look temporary and get it retried
  automatically. Atrium now stops reading at the start of any such value: the failure is
  shown unclassified, never under a wrong, automatically retried class.
- **A file the gateway refuses for a moment is fetched again.** 2026.10.33 answers "not
  found" for a media file whenever the session's permissions change during the read, which
  its autonomous skill review does often. Atrium took that as a gateway without the media
  route and refused the file for good. It now asks again a bounded number of times, and the
  warning no longer tells a supported gateway to switch to a shared folder.
- **A child agent that runs out of time while asking a question is shown as timed out**, not
  interrupted.
- **A YouTube card plays only the video that was clicked.** If the reply changes while a
  video plays and the card is reused for another video, that other video no longer starts
  playing on its own, even for a moment. It waits for its own click.

Validated on the live bench on OpenClaw 2026.10.33, with Hermes 0.21.7, in token
authentication: the full catalogue passed on 2026-11-26 (GO 32/32) on this release's code, and
so did the send-while-busy family (GO 12/12), which covers a message sent while the agent is
working.

## [0.105.1] — OpenClaw 2026.10.33 is supported

The tag 0.105.0 was pushed but its release stopped at the type check (a test outside the
shipped code reached a bridge module whose types only the bridge installs); nothing was
published but the bridge image. 0.105.1 is the same code with that test kept out of the root
type check, and is the release to deploy.

Gateway support release. Atrium now supports OpenClaw 2026.10.33, the next extended-stable
release (published upstream on 2026-11-18), beside the 2026.9 line, which stays supported as
it was: both are validated ceilings of their own line, and nothing changes for an instance
that stays on 2026.9.36. **Deploy the Convex functions before the bridge**: the bridge sends
new ingest fields (the reason and time of a provider wait, the run a child agent timed out
on) that only the new functions accept. No data migration on the Atrium side.

- **OpenClaw 2026.10.33 is validated.** Full live suite GO on the published distribution
  image `openclaw-2026.10.33-r9`, both ways a child agent's result can come back exercised. The gateway's reply to a send, its
  failure wording, the status of a child agent and the shape of a question changed with this
  release; the bridge reads both generations.
- **The versions between the two validated releases are not claimed.** OpenClaw 2026.10.1 to
  2026.10.10 and 2026.9.37 were never run on the bench. An instance on one of them keeps the
  "not validated" banner and the capabilities of 2026.9.36, exactly as before this release;
  the compatibility view shows them as beyond validation.
- **A YouTube video an agent embeds is shown as a video card.** From 2026.10.33 an agent may
  write `[embed url="…" /]` for a video. Atrium shows a thumbnail, a Play button, the title
  and an "Open on YouTube" link; the player loads only after a click, from
  `youtube-nocookie.com`, in a sandboxed frame. Any other `https` address becomes a plain
  link. This works on every gateway version and whether widgets are on or off.
- **A provider wait says why, and until when.** While the gateway waits before retrying a
  model call, the status line names the reason — rate limit reached, provider overloaded,
  provider error, provider temporarily unavailable — and, on 2026.10.33, the time of the next
  attempt.
- **A question may offer more than four options.** A 2026.10.33 agent can ask a question with
  up to 64 options; Atrium shows them all and answers with the option's own value. A longer
  list is refused rather than cut.
- **A child agent that ran out of time is shown as timed out on 2026.10.33.** That gateway
  records such a child as "interrupted", the word it also uses after a restart; Atrium reads
  the run's own end and shows the timeout, as on 2026.9.36.
- **A message sent during a turn no longer gets its reply twice.** On 2026.10.33 a queued
  message is streamed under one run id and written to the transcript under another, which
  produced two bubbles; the gateway states the link between the two and Atrium now treats
  them as one run.
- **The reply no longer blanks just before it ends on 2026.10.33.** That gateway withdraws
  from its live stream the text it has already recorded in the transcript, a few tens of
  milliseconds before the turn ends. Atrium read it as the text being taken back: the reply
  gave way to the waiting indicator, then came back whole. The text now stays on screen until
  something replaces it.
- **Failures are named again on 2026.10.33.** That release rewrote most of its failure
  messages (storage unavailable, session busy, model not found, provider needs a break,
  interrupted request…); Atrium recognises the new wording beside the 2026.9 one, so a
  failed turn keeps its specific explanation instead of a generic one.
- **An allowed command that did not run says so.** When the gateway invalidates an approval
  the user has just granted, the command is refused and never runs; the card kept showing
  "Allowed". It now opens on its own and reads "Allowed, not run", says the gateway
  invalidated the authorization before the command started, and that asking the agent again
  is the way to have it run. Read from the gateway's own approval event, on 2026.9.36 too.
  Each occurrence leaves a trace (no command text) so its frequency can be measured.
- **A child agent's result that comes back privately shows its plan.** On 2026.10.33 the
  turn in which the parent takes a child's result can be private: the gateway streams nothing
  of it. Atrium shows that turn's reply once it is recorded, and the plan it updated now
  advances instead of staying at its first step.
- **No "Sources" card for a search that found nothing.** A knowledge search that returned no
  result was shown as one context source; such a reply is no longer counted as a source, on
  stored messages too.

**Moving a gateway to 2026.10.33.** Use the image `openclaw-2026.10.33-r9`. The gateway
migrates its state at first start, and the migration is one-way: a state opened by
2026.10.33 cannot be opened by 2026.9.36 again, so take a snapshot of the state volume
first. Before the upgrade, check two things on the gateway host: every file of the state
directory is readable by the gateway's user (one unreadable file, a root-owned backup for
instance, stops the start), and the volume has free space for the migration, which copies
the databases. Upgrade Atrium (Convex, then the bridge) before the gateway.

**Known limits.** The upstream defect where an exec approval is granted and then refused
(openclaw/openclaw#170994) is still present in every published release, 2026.10.33
included, and happens more often there: the gateway invalidates a pending approval whenever
its global access revision moves, which session creation, worker placement and the
2026.10.33 background skill review all do. Atrium now says that the command did not run; it
cannot prevent it. A turn in which the parent takes a child's result privately shows no text
until it is recorded, has no Stop button, and its end is inferred from the transcript. A
message sent during a turn can still show its reply twice when the bridge restarts or
reconnects at a precise moment: the gateway keeps the link between the two run ids in memory
only. A question the agent presents as an advanced form is shown as a plain
list of options, not as a form (a free answer beside 64 options is accepted). Some 2026.10.33 failure messages are not classified yet and
fall back to the generic explanation. The thumbnail of a video card is fetched from YouTube
as soon as the message is displayed, before any click. Not exercised on the bench, so read
in the gateway's sources only: a provider retry, a question with more than four options, a
restart in the middle of a turn, and a video embedded by an agent.

## [0.104.4] — A child agent's status updates no longer refuse one another

Reliability release for delegated work. No schema change, nothing to migrate. **Deploy the
Convex functions before the bridge**: the bridge uses a new ingest operation
(`upsertSubAgentBatch`). A bridge that meets functions without it falls back to the previous
one-by-one writes, so the other order degrades instead of failing.

- **Updates about the same child agent are no longer refused under load.** While a child agent
  worked, the bridge sent each of its status updates as a separate write to the same row, several
  at once; the database refused the ones that collided, and the row could lag or miss a step.
  The bridge now keeps one write in flight per child. What arrives meanwhile waits in order and
  goes out as a single ordered batch, applied in one transaction.
- **A child's final status is never overtaken.** A batch stops at the first update that ends the
  child's run; the bridge sends what follows one by one, in order.
- **A stalled write no longer holds the others.** Every write from the bridge to Convex is
  bounded in time for the whole exchange, and a batch answered without a count of what was
  applied is treated as failed and retried.
- **A bridge that stops finishes its pending child updates first**, within its five-second
  limit, instead of leaving the last ones unsent.
- **The card for a message the gateway dropped says only what is established.** When the
  gateway accepts a message sent during a turn and then never hands it to the agent, the card
  and the diagnosis no longer claim that later turns never read it.

**Known limits.** A dropped message is still not resent automatically; resend it by hand. One
other writer of the same row (the status read back from the gateway) does not go through the
queue.

## [0.104.3] — Reasoning is read as it comes into view

Frontend release: only the interface changes. Nothing to migrate; the bridge and the Convex
functions are those of 0.104.0. It corrects 0.104.2, which opened every thought by default.

- **A long conversation with reasoning shown no longer reads every thought at once.** With
  thoughts open by default, 0.104.2 read the text of each thought of the loaded conversation
  when it opened, far off screen included — thousands of simultaneous reads on a long one. A
  thought is now read when it comes within one screen of what is visible, and what was read
  stays in place when it scrolls away.
- **A folded reasoning zone stays folded.** A zone the reader had folded could open again by
  itself while the reply was still being written, and in one layout folding a zone folded
  another. A zone is now known by the thoughts it holds, and a thought that joins a folded zone
  stays folded with it.
- **The "Reasoning" header no longer goes missing** when the first element of a zone turns out
  to show nothing (a note that was only a widget reference).
- **An action line with a failed call no longer ends with a check.** The collapsed line of a
  group where a command failed shows the failure mark of its card instead.

**Known limits.** The reader's fold choices last while the page is open, not across a reload.
Reading on approach was measured in a browser on a rendering bench with the application's own
components (27 reads at opening instead of 3,000), not on a conversation served by a gateway,
and not in Safari.

## [0.104.2] — A turn's reasoning and actions read as one thread, open by default

Frontend release: only the interface changes. Nothing to migrate; the bridge and the Convex
functions are those of 0.104.0. The `v0.104.1` tag was placed on the 0.104.0 commit and
published nothing: 0.104.2 follows 0.104.0.

- **Reasoning is shown without a click.** When a conversation shows the model's reasoning, the
  thoughts of a reply are open by default, while the reply is written and afterwards. They used
  to fold as soon as the answer started, so each one had to be opened by hand.
- **One thread for the work of a turn.** The thoughts and the actions of a reply sit along a
  single thin line, under one "Reasoning" header that folds the whole zone (folded, it gives
  the number of steps). A thought is plain muted text, with no icon, title or chevron of its
  own. An action — a command, a file read, a search — is one light line without a box, with
  the icon of its kind on the line; it stays closed and opens on a click.
- **The answer stands apart.** The line ends before the answer, which starts at the bubble's
  left edge in full-contrast text; everything behind the line is the agent's work.

**Known limits.** A single thought can no longer be folded on its own, only its zone. Each
thought on view is now read from the server, where only an opened one used to be: on a very
long conversation with reasoning shown this reads more, and was not measured. The action line
of a group with a failed call still ends with a check next to "1 failed". Checked in a browser
on a real conversation at computer and phone widths for the action lines; the thoughts
themselves were checked on a rendering bench with the application's own components, not on a
conversation served by a gateway.

## [0.104.0] — The reply's live text comes from the gateway's chat stream, and a turn cut by a restart says so

Feature and reliability release, with one privacy fix and a frontend made for phones and
tablets. The bridge, the Convex functions and the frontend all change. The Convex schema gains a table (`lateFinalWrites`, with indexes `by_chat` and
`by_chat_key`), an index (`transcriptRows.by_chat_recovers`), two message-part kinds
(`model_fallback`, `gateway_notice`) and five optional fields (`messages.resumeChain`,
`messages.interruption`, `transcriptRows.recoversRunId`, and `attachmentMaxBytes` /
`attachmentMaxImageBytes` on each target of `bridgeHealth`); nothing needs migrating. **Deploy
Convex first — schema and functions together, the frontend with them — then the bridge image.**
The bridge calls five new ingest operations (`modelFallback`, `gatewayNotice`,
`gatewaySeqReportTrace`, `completeSettledText`, `appendLateFinalKeyed`) and adds two optional
fields to `resumeStreams` (`restartExpectedMs`, `shutdown`). While the bridge is being replaced, a
0.103.6 bridge keeps working against the new Convex. The new bridge also runs against 0.103.6's
Convex, without breaking a turn but without these: no fallback marker and no notice line (the
fallback's notice is dropped all the same), a reply closed on an error is not completed by the
text that follows, a late final is written in one attempt as before, an interrupted turn is asked
about once and then after five minutes as before, and nothing tells the reader it was
interrupted. Validated on the live bench on OpenClaw 2026.9.36, with Hermes 0.21.7, in token
authentication: the full catalogue passed twice on 2026-11-21 (GO 32/32 both times) on the frame
work of this release; the full catalogue passed again on 2026-11-22 (GO 32/32) on this release's
final bridge and Convex functions. A turn cut by a restart, one cut by a stop, one steered and then
cut, and one cut right after a work note were each replayed live there and settled as described
below, and the interrupted bubble was checked on screen. What only automated tests cover is listed
under the known limits.

**Privacy fix.** Up to 0.103.6 included, text the gateway deliberately keeps out of what it
displays — its internal runtime context — could appear in a reply's bubble while the reply was
streaming. Atrium wrote the live text from the gateway's raw assistant stream, which carries that
context, and did not remove it; the gateway strips it only from its chat stream. The bubble's live
text now comes from the chat stream alone, as in the gateway's own Control UI, so the raw stream
is never written. The text was shown to the people reading that conversation, during the stream.
How often this happened in real deployments was not measured. The fix is in the bridge: it applies
once the bridge image is deployed.

**Live text**

- **The bubble's live text comes from the gateway's chat stream only.** It is the text the
  gateway's own Control UI shows, on every supported OpenClaw version. A reply made of several
  items is no longer replaced by its last item while it streams.
- **A rewrite the gateway declares shortens the bubble instead of being refused.** When the
  gateway replaces, rewrites or retracts text it had streamed, the bubble follows; Atrium used to
  refuse the shorter text and keep the old one until the end of the turn. A stale frame still
  cannot take text back.
- **A dropped chat frame is caught up.** When the gateway drops a chat delta for a slow
  connection, the bridge re-reads the reply from the gateway instead of leaving the bubble behind
  (at most eight re-reads per run, two seconds apart).
- **Text that arrives with or after an error close completes the bubble.** The text a gateway
  puts on an `error` or `aborted` end of turn is read — the answer buffered when a provider
  sign-out aborts a reply, for instance — and a bubble closed on a lifecycle error receives the
  text its run still sends afterwards.
- **Several sends by the `message` tool in one turn are added, not replaced.** An agent that
  sent two messages from its own turn showed the first until the turn ended whenever the second
  was shorter. Each send is now added below the previous one.
- **A reply is no longer trimmed or swallowed after a steered turn.** Present since 0.95.0: once
  a turn had been cut by a steering message, the next turn's reply lost its beginning when it
  started with the same words as the cut turn's first part, and was not shown at all when it was
  only those words. Each turn now starts clean.
- **A late final is no longer lost on a transient write failure.** A final the gateway sends
  after its turn was settled was written in a single attempt. It is now written again on a
  failure, and a repeat can never open a second bubble.

**A turn interrupted by the gateway**

- **A turn the gateway cut and then resumed says so.** When a restart or a stop cuts a turn,
  OpenClaw resumes it on its own once it is back, under a new run. Atrium showed an empty reply
  holding only tool cards, then the continuation in a separate bubble, with nothing linking them.
  The interrupted bubble now carries a notice — the gateway announced a restart, or a stop, cut
  the turn, and the agent resumed it on its own — the tool calls the cut left without a result
  read "interrupted" instead of completed — their activity group no longer ends with a check —
  and the continuation is shown right after, in the same group. It is never presented as an error, nor as a reason to send again.
- **After a connection closes mid-turn, Atrium keeps asking the gateway until it answers.** It
  asked once, then waited for the five-minute safety net. It now asks again on the Control UI's
  own reconnection pace (0.8 s, growing to 15 s), starting after the delay an announced restart
  gives, for ten minutes after the last close. On the bench a turn cut by a restart settled about
  20 seconds after the cut instead of five minutes, one cut by a stop within a minute of the
  gateway being back, and a turn that survived a frozen gateway resumed streaming a second after
  the thaw.
- **A message sent while the gateway restarts is named for what it is.** A send that fails
  inside the window of an announced restart shows "Gateway restarting" instead of a plain
  disconnection.
- **A gateway that stops is told apart from one that restarts.** A stop gives no return time:
  the reader's message and the error label ("Gateway stopped") say so, instead of announcing a
  restart.

**What the gateway states about a run**

- **A model fallback is marked on the reply it concerns.** When the gateway answers with another
  model than the one selected, the bubble shows "Fallback active", with the model that answered
  and the one selected, and "Fallback cleared" once the session is back on its selected model.
  Only model names are kept. Unlike the Control UI, which shows it for a few seconds, the marker
  stays on the bubble.
- **Gateway notices are shown as notices, not as part of the answer.** A usage line or a
  diagnostic the gateway sends beside a reply was appended to the reply's text. On OpenClaw
  2026.9.6 and later it is shown as a notice line under the reply (up to eight per bubble).
- **Tool cards, compaction and retries follow what the gateway says.** A tool card is no longer
  closed while its arguments are still being written or while it is under review. A compaction
  the gateway skipped because there was nothing to compact is no longer reported as a failed one,
  and a compaction the gateway ran on its own is no longer described as one Atrium asked for
  before sending. Every provider retry the gateway reports shows "Provider busy, retrying…",
  with its attempt count when the gateway gives one. An approval nobody can be asked for no
  longer holds the turn as "awaiting approval".
- **A checklist closed by Atrium no longer hides the plan that follows it.** Present since
  0.100.0: once the last sub-agent of a delegation finished, the checklist Atrium closed on its
  own was dated in the wrong unit and stayed in view over any plan a later run published in the
  same bubble.
- **A tool card whose result passed while the connection was closed is recorded as completed.**
  The conversation already showed it correctly; feedback reports, diagnostics and exports read
  it as still running. Bubbles composed before this release are corrected the next time they
  are composed.
- **A media delivery no longer marks the turns that follow it.** After a turn that delivered
  generated media, every later turn of the conversation was treated as one too: a retryable
  provider failure was shown as a non-retryable one, and was not retried.

**Connection**

- **A connection the gateway no longer feeds is closed and recovered.** A connection that stays
  silent past twice the gateway's heartbeat is probed, and closed if the probe gets no answer —
  about 75 to 105 seconds in all. A turn in flight then takes the recovery above instead of
  waiting on a dead connection.
- **The model list follows the gateway's catalogue.** When the gateway says its model catalogue
  changed, the conversation's model picker is refreshed, without waiting for a configuration
  change.
- **A file over the gateway's per-attachment limit is refused before it is sent.** OpenClaw
  2026.8.1 and later announce a size limit per attachment, lower for images. An image over it is
  refused when you add it to the message, with both sizes; a send that carries one fails at once
  as "Attachment too large" instead of being uploaded and then refused by the gateway. With
  shared-filesystem delivery, a non-image file over the limit goes by reference instead.
- **The gateway's own sequence report is no longer counted as lost frames.** The `framesLost`
  figure of the pressure trace had no other source and is gone; the report is traced as
  `openclaw.gateway_seq_report`. `openclaw.frame_gap` now only means frames the gateway dropped
  for a connection of the bridge.

**Phones and tablets**

- **Atrium is usable on a phone and on a tablet.** Under 768 px of width — or on a low screen
  used with a finger — the sidebar becomes a drawer, the main bars offer 44 px touch targets,
  and the tables, the calendar and the project page switch to a stacked layout when their
  content no longer fits; on a phone the project page is browsed one level at a time. This
  only changes the frontend.
- **Menus, dialogs and the composer stay within the visible screen, on-screen keyboard
  included.** Every layer is bounded by the room actually visible, the expanded composer stays
  above the keyboard with its send bar in view, and the queued messages stay in view while the
  layout moves.
- **A dialog gives the focus back to the control that opened it.** No dialog of the app did,
  on a computer either.
- **Also visible on a computer:** text smaller than 12 px is raised to 12 px, "Reply to a
  block…" and "Bookmark a block…" are in a reply's "⋯" menu, and the calendar has an "Agenda"
  button.

**Known limits.**

- A turn the gateway cuts and never resumes shows no notice, as before: only the gateway's own
  recovery states an interruption. The continuation appears once it is settled, ten to twenty
  seconds on the bench, not as it streams. If the gateway never comes back, the bubble stays open
  and Atrium goes on asking on its periodic cycle.
- There is no live text without the gateway's chat stream: when the gateway drops chat frames,
  the bubble waits for the re-read or for the final. If the dropped frame was itself a rewrite,
  the bubble can keep the earlier text until the final.
- While a run's own text streams, the messages its agent sent with the `message` tool leave the
  bubble; the settled bubble shows them all.
- Gateway notices are not marked before OpenClaw 2026.9.6 and still join the reply there. A
  notice that is a turn's only reply stays that reply.
- Attachment limits are known only while a connection to that instance is open, and follow a
  change of the gateway's configuration within about a minute; until then nothing is refused
  early. Gateways before 2026.8.1 announce none. A file whose bytes are not a recognised image
  but which is declared as one is still refused by the gateway after the send.
- Covered by automated tests only, not replayed on the live bench: a notice line other than a
  model fallback, the completion of a bubble closed on an error, the rewritten late final,
  several `message` sends in one turn, and the refusal of an oversized image in the composer.
- The phone and tablet layouts were checked in a browser at phone and tablet sizes, not on
  physical devices. A control removed after its dialog closed (a deleted row) does not get the
  focus back. In landscape on a small phone with the keyboard open, very little of the page
  stays visible above the composer.
- A connection closed for silence while no turn is running is reopened at the next message. A
  gateway that answers requests but no longer emits events keeps its connection.

**Rollback:** redeploy the 0.103.6 bridge image and keep Convex on 0.104.0: its schema only adds a
table, an index, part kinds and optional fields, and its functions accept every call a 0.103.6
bridge makes. This brings back the bridge's half: live text written from the raw assistant stream
— the privacy defect above included — a shorter rewrite refused, no fallback marker, notices
appended to the reply, no silence watch, no early refusal of an oversized attachment. What Convex
does stays: it keeps asking the gateway after a close, and a turn the gateway resumed still says
so, without naming a restart or a stop. Do **not** redeploy Convex 0.103.6 once 0.104.0 has run:
its schema rejects the documents that carry the new fields and part kinds, so that deploy fails.

## [0.103.6] — Every frame the gateway can send during a turn, known for each version

Maintenance release. Only the bridge changes; Convex and the frontend are those of 0.103.5, and
nothing needs migrating: deploy the bridge image. Validated on the live bench on OpenClaw
2026.9.36, with Hermes 0.21.7, in token authentication; every agent frame the run captured is in
the inventory described below.

- **Atrium knows every agent frame each supported OpenClaw version can send during a turn.** The
  content of an agent frame — its stream, its phase, the keys of its data — has no schema
  upstream, and Atrium checked it against lists written by hand. It is now derived from the
  gateway's own source for each supported version (2026.9.36 today) and shipped with it, every
  emission classified as read by the bridge or deliberately ignored. Adding a version refuses
  until each emission it brings is classified, and a report lists what moved between two
  versions; the analysis refuses what it cannot evaluate rather than guess, and its known limits
  are written down with the checks that cover them.
- **The bridge's drift detector knows what the gateway may send.** Its known streams, phases and
  data keys now come from that inventory instead of a hand-written list: a frame the gateway
  legitimately sends no longer counts as drift, and an unexpected one still does.
- **Drift reports no longer carry an unknown name in clear.** When a gateway sends a frame, a
  field or a value the bridge does not know, the drift report records it under a keyed digest
  rather than the name itself, which can be personal (a person's name used as a key). With
  `BRIDGE_INGEST_SECRET` set — every deployment has it — the digest is stable across restarts and
  across a deployment's bridges, so one unknown value stays one row of the report; without it
  (tests, development), it changes with each process.
- **The protocol coverage shown in the Bridge settings is checked against what the bridge
  actually reads.** Forty-eight fields declared unread were in fact read and now show as handled,
  among them the fields of an approval snapshot that tell which conversation it belongs to, and
  the reasons given for the others were corrected where they were wrong.
- **An approval card answers only the request the gateway holds under its kind.** A command or
  plugin card that the gateway records as a system-agent approval is refused, instead of being
  checked against the system agent: consistent data never produces that mismatch.

**Rollback:** redeploy the 0.103.5 bridge image. Convex is unchanged, so nothing else moves.

## [0.103.5] — Approvals after a reconnection and past ten minutes, safe from Atrium's background work

Patch release. The bridge and the Convex functions change; the frontend does not. The Convex
schema gains a table (`agentRequestResolutions`), an index
(`agentRequests.by_instanceName_and_status_and_kind_and_expiresAt`) and five optional fields
(`agentRequests.expiredLocally`, `agentRequests.closedByGateway`, `outbox.utilityHoldSince`,
`outbox.utilityJob`, `chats.convertHeldAt`); nothing needs migrating. **Deploy Convex first —
schema and functions together — then the bridge image.** While the bridge is being replaced, a
0.103.4 bridge keeps working against the new Convex, and what Convex decides alone already applies
to it: background jobs wait while an approval is pending on an OpenClaw instance, and keep the
instance they were asked for. The new bridge also runs against 0.103.4's Convex, but without the
Convex half of these fixes: a decision that reaches Atrium before its card is recorded is lost and
the card stays pending until it expires, a request Atrium closed on its own does not reopen, and
background jobs are neither held during an approval nor kept to their instance. Validated on the
live bench on OpenClaw 2026.9.36, with Hermes 0.21.7, in token authentication; the trusted-proxy
session claim was validated in trusted-proxy authentication.

- **A pending approval comes back after a reconnection.** The gateway announces an approval
  once, to the connections open at that moment, and may skip a slow one. A card missed that way,
  or lost while the bridge was reconnecting, never came back, and the agent waited for an answer
  nobody could give. Each time a conversation's connection opens or reopens, Atrium now reads
  the gateway's pending approvals (commands, plugins, system agent), as the OpenClaw Control UI
  does, and raises the missing cards of that conversation. An approval already answered never
  comes back, and a card whose approval was decided before Atrium could show it is closed with
  the gateway's own verdict instead of staying open. A request that reaches Atrium only after its
  deadline is shown expired, and nobody is notified. If the gateway refuses a list (a missing
  permission), the bridge logs which list and why, and goes on.
- **An approval decided during a reconnection no longer stays pending.** When the decision
  reached Atrium before the approval's card was recorded — the previous connection still writing
  it, or two connections writing it at once — the card appeared pending and stayed so until it
  expired. Convex now keeps the decision for an hour, and every write of that request records one
  card, already decided, without a notification. A decision Convex cannot record at once is
  written again on a bounded schedule, even after the connection closes, without asking the
  gateway again; and a turn resumed after a reconnection is no longer held by an approval already
  decided.
- **An answer given while the connection to the gateway was down no longer closes the request.**
  If you answered an approval or a question while the conversation's connection was away or
  closing, Atrium marked the request expired without asking the gateway, and kept it closed even
  once the gateway listed it again as still waiting — the agent then waited for an answer nobody
  could give. Only the gateway's own reply now closes a request: while it still waits, the card
  stays open and asks you to try again, and a request Atrium closed itself — on its own clock, or
  on a missing connection before this release — is shown again, answerable, when the gateway
  lists it as still waiting before its deadline. A request the gateway closes while your answer
  is on its way closes with the gateway's word, even when your answer then fails.
- **Waiting for an approval no longer gives up after 10 minutes.** Atrium stopped waiting for a
  decision after 10 minutes, while the gateway keeps a command approval open for 30: an answer
  given between the two reached a turn Atrium had already closed. The wait now follows the
  deadline each request announces, plus a short margin, and the gateway's 30-minute default
  when a request names none.
- **"Awaiting approval" follows OpenClaw 2026.9.36's own signal.** 2026.9.36 reports the wait on
  the run itself (`waiting-approval`, then `approval-resolved`). Atrium reads it, besides the
  older approval stream, so the turn shows it is waiting for your decision and its silence clock
  stops while you decide — also for a turn resumed after a reconnection.
- **An attempt the gateway may still retry no longer ends the answer in error.** Agents that run
  through a command-line backend or ACP report a failed attempt before OpenClaw retries it or
  falls back to another model. Atrium ended the turn on that report and showed an error, even
  when the retry then answered. A turn now ends on an error only when the gateway marks it as
  final — the rule the gateway itself applies — and otherwise on the gateway's own end of the
  run. Agents on the default runtime already mark every such report as final, so nothing changes
  for them. The protection against a turn that never ends is unchanged.
- **A command you allow is no longer refused because of Atrium's own background work.**
  OpenClaw abandons an approval waiting for your decision as soon as a session is created on the
  gateway, and each of Atrium's background jobs starts one: a conversation's summary, the fetch of
  the documents a reply cites, an agent-file curation, the PDF preview of an Office file. A
  command you had allowed could then end refused as `approval-request-failed`. These jobs now wait
  while an approval is pending on the same OpenClaw instance, and a summary also waits while the
  conversation it summarizes is still working (an answer in progress, a sub-agent running). An
  approval holds them until the gateway settles it, or until a minute past its deadline, the time
  Atrium itself keeps an unanswered request open. Atrium reads that deadline on its own clock, as
  the OpenClaw Control UI does on its own: the minute covers a gateway clock running up to that
  much behind; with a gateway further behind, the jobs can start again while the gateway still
  waits. Jobs start on their own once nothing holds them — so a preview or a document fetch asked
  for during an approval can take that much longer to appear. A job still held 35 minutes after it
  began waiting is withdrawn, never sent: a summary is attempted again after the conversation's
  next answer, while a preview, a document fetch or a curation ends as failed. The messages of
  your conversations are never held, and Hermes instances are not concerned. A held job is traced
  once, as an `openclaw.dispatch` event with `dispatchStatus: "deferred"` and its reason
  (`approval_pending` or `source_busy`); a withdrawn one with `dispatchStatus: "cancelled"` and
  its reason (`approval_still_pending`, `source_still_busy` or `target_changed`).
- **A background job is never sent to another instance than the one it was asked for.** Each
  job now keeps the instance and agent it was asked for, and is withdrawn unsent if its hidden
  conversation no longer points there when it is about to leave. That conversation is also no
  longer moved to another instance while one of its jobs is in progress: the move waits for the
  next job. In 0.103.4, a PDF preview asked for a file of another instance at the very moment a
  first conversion was leaving could send the first file to that other instance's converter.
- **With trusted-proxy authentication, a new connection no longer breaks a pending approval.**
  On the first message of each gateway connection — a new conversation, a reconnection, the
  bridge restarting, a conversation left idle for 15 minutes — the bridge claimed the
  conversation's session for its owner by asking the gateway to create it, even when it already
  existed. The gateway counts that request as a session creation, so any approval pending on the
  gateway failed the same way. The bridge now creates the session only when the gateway does not
  have it, and reads who owns an existing one from the gateway, as before. Token authentication
  never sent this request.

**Known issue.** An approval needed by a sub-agent is not shown in the conversation that started
it. When an agent delegates work to a sub-agent and that sub-agent needs your approval to run a
command, no card appears, and the sub-agent waits for a decision Atrium cannot give until its
request expires. The gateway delivers such approvals to the parent conversation only through a
channel Atrium does not read yet.

**Known issue, not new in this release.** An approval you grant can still end with the command
refused as `approval-request-failed` when something other than Atrium's background work creates a
session on the same gateway while the approval is pending: the first message of another
conversation, in Atrium or in another client; a new session in the OpenClaw Control UI; a
sub-agent being started; a scheduled task running. The gateway treats any new session as a change
of access rights and abandons the pending wait, even though you allowed the command. It applies to
every command approval. This is an OpenClaw defect, reported upstream; Atrium cannot prevent it on
its own.

**Rollback:** redeploy the 0.103.4 bridge image and keep Convex on 0.103.5: its schema only adds a
table, an index and optional fields, and its functions accept every call a 0.103.4 bridge makes.
This undoes the bridge's half only: a missed card does not come back, an answer given during a
connection outage closes its request again, the approval wait stops at 10 minutes, a retried
failure shows an error again, and with trusted-proxy authentication a new connection can again
break a pending approval. What Convex decides stays, whatever the bridge: background jobs still
wait while an approval is pending on an OpenClaw instance, are still withdrawn 35 minutes after
they began waiting, and still keep the instance they were asked for — a bridge rollback does not
lift that wait. Do **not** redeploy Convex 0.103.4 once 0.103.5 has run: its schema rejects the
documents that carry the new fields, so that deploy fails.

## [0.103.4] — A long conversation of heavy turns opens again

Patch release (hotfix). The Convex functions and the frontend change; the bridge and the
schema do not, and nothing needs migrating. Deploy the Convex functions, then the frontend.
Either half works with the other half of 0.103.3 during the rollout.

- **A long conversation no longer fails to open.** The conversation view loads the most
  recent 200 messages with everything they carry (tool results, rows, files). On a long
  conversation of heavy turns this added up past the backend's per-request read limit
  (16 MiB): the request failed, the page showed its error screen, and retrying failed the
  same way. Nothing was lost — only the read failed. The view now stops reading
  before that limit: it shows the most recent messages that fit, complete, and leaves the
  older ones out, exactly as it already did past 200 messages. Your messages and their
  content stay stored; only how many of them the page loads at once changes.
- **A single turn too heavy to load on its own still opens.** When the most recent message
  alone exceeds the budget, it is shown with its text but without its attachments, tool
  cards and rows, rather than failing the page.
- **The export says how many messages it holds.** The "export limited to the most recent
  messages" note now gives the number the export contains. For a conversation past 200
  messages it reads exactly as before; for a shorter window cut by the read limit it no
  longer claims 200.
- **Branching and the diagnostics hold the same bound.** Branching such a conversation
  into a new chat copies the most recent history that fits (reported as truncated, as a
  branch past 200 messages already was) instead of failing; the branch point is always
  copied. The `chat-state` and `diagnose_chat` diagnostics read the same bounded window
  and report `windowTruncated` (and `partsOmitted` on a turn shown without its parts).

**Rollback:** redeploy the 0.103.3 Convex functions and frontend. No data changes in
either direction; a heavy conversation fails to open again after a rollback.

## [0.103.3] — Prepare a bridge credential before retiring the one in use

Patch release. The Convex backend gains an opt-in provisioning API; existing
provisioning clients and bridge credentials keep working. Deploy the updated
Convex schema and functions before an installer uses staged rotation. The release
does not enable automatic rotation or deploy an installer by itself.

- **Replace a bridge credential without revoking the running bridge's key first.**
  Provisioning an existing instance with `stageBridgeSecret: true` returns a new
  secret once and a rotation handle, while the old credential remains valid. The
  candidate cannot authenticate yet. After saving it in durable encrypted storage,
  the installer calls `seal` to activate it alongside the predecessor, deploys it,
  and independently verifies the bridge is working. Only then does `retire` remove
  the exact old credential. Seal and retirement can be replayed safely with the
  same instance, handle and authenticated service identity. See
  [staged replacement](docs/INSTANCE_PROVISIONING.md#staged-replacement).
- **Interrupted provisioning cannot silently replace a working credential.** A
  normal provision replay rechecks for an existing credential inside the write
  transaction rather than overwriting a key installed concurrently. Expected
  staged-rotation conflicts return stable HTTP 409 errors across Convex calls;
  unexpected failures return a generic error rather than internal details.
- **Recovery stays explicit.** Do not retry an uncertain staging request: its
  plaintext cannot be returned again. Pending rotations do not expire
  automatically. Administrator replacement or revocation invalidates the pending
  handle; the existing `rotateBridgeSecret` recovery still revokes the old key
  immediately and can disconnect the bridge. The staged protocol preserves
  credential continuity, not zero downtime for arbitrary gateway changes. The
  installer remains responsible for encrypted storage, deployment and verification
  before retirement.
- **Vulnerabilities are reported without hiding broken scans.** CI retains npm
  and container vulnerability reports and severity summaries for 90 days. Findings,
  including high and critical ones, warn without blocking CI; scanner failures,
  malformed reports, functional failures and container-policy violations still
  block it. A green build does not mean vulnerability-free or risk-accepted.

## [0.103.2] — OpenClaw 2026.9.36 supported, and images rebuilt on fixed Node.js and go-jose

Patch release. OpenClaw 2026.9.36, the latest maintenance release of the extended-stable line,
is supported, validated on the live bench alongside Hermes 0.21.7. The bridge and the frontend
images change; Convex stays on 0.103.1 and nothing needs migrating. Deploy the new bridge and
frontend images, in either order.

**OpenClaw 2026.9.36 is supported.** It continues the 2026.9.33 line with fixes only (2026.9.34
and 2026.9.35 included). Its protocol additions are ones Atrium does not use — a new Control UI
capability, and a new label for where a timeout struck (`tool_execution`) — and its event
catalogues are identical to 2026.9.33's, so Atrium reads it exactly as it reads 2026.9.33: same
features, same behaviour. An instance on 2026.9.36 no longer shows the "newer than validated"
notice; 2026.9.34 and 2026.9.35, never benched on their own, now sit inside the supported range
too. The OpenClaw 2026.10 releases are newer and not yet validated, so they keep the notice.

One behaviour is new in 2026.9.36 and shown differently by Atrium: a run stopped because a tool
took too long now ends as *interrupted*, and the OpenClaw Control UI tells you to resume it and
check the tool's effect before repeating it. Atrium does not show that advice: it shows the end of
the run as the gateway's live events report it. The live bench does not exercise this case.

**Before upgrading a gateway: Node.js 24.22.1 or newer.** From 2026.9.34, OpenClaw refuses to
start on an older Node.js (`openclaw requires Node >=24.22.1 <25, or >=26.12.1`). The official
image already ships 24.22.1. A custom gateway image that installs its own Node.js must be
rebuilt with 24.22.1 or newer, or the gateway will not start after the upgrade. On the bench
the upgrade from 2026.9.33 needed no migration of the stored state: the gateway started on it
as is. Going back to 2026.9.33 afterwards is a downgrade OpenClaw refuses by default once
2026.9.36 has written its configuration — keep a copy of the gateway's state before upgrading.

**Container images rebuilt on fixed Node.js and go-jose.** The image supply-chain gate started
rejecting both images on 2026-10-30 after new advisories were published — our code did not change.
The bridge image ran Node.js 22.23.2, affected by CVE-2026-111497 (critical, actively exploited)
and two high-severity issues; it now runs Node.js 22.23.4. The frontend image's Caddy server
carried go-jose 4.1.4 (GHSA-mgcc-cww5-fp2q, high); it is now built with go-jose 4.1.6. The
frontend's build stage also moves to Node.js 24.22.2 (Node is not part of the published frontend
image). Pull the new bridge and frontend images; nothing to migrate.

**Rollback.** Redeploy the 0.103.1 bridge and frontend images (the frontend image then carries
the go-jose advisory again). A 0.103.1 bridge keeps working with a 2026.9.36 gateway: it reads it
with the 2026.9.33 profile and shows the "newer than validated" notice.

## [0.103.1] — Switching conversation mid-answer, and dictating without stopping

Patch release. **Only the frontend changes**: Convex and the bridge stay on 0.103.0, nothing to
migrate. Deploy the frontend.

**Switching conversation while an answer is coming no longer replaces the page with an error.**
Clicking another conversation in the sidebar right after sending a message could show *Une
erreur est survenue — Réessayer* instead of the conversation clicked; *Réessayer* or a reload
brought it back. The thread view is shared by every conversation, and for an instant a bubble
of the conversation being left could be drawn against the new one's (shorter) list; the error
that read raised took the whole page down. Each bubble now absorbs that instant on its own: it
draws nothing for a moment and the conversation clicked appears. Any other error is reported
as before, and a bubble that keeps failing still reaches the error page rather than vanishing.
This was not new in 0.103.0 — 0.102.1 behaves the same way.

**Dictation keeps listening until you stop it.** The browser ends a recognition session on its
own — after a silence, at its own session limit, on a network hiccup. The microphone button then
stayed lit while nothing was heard any more, and dictating meant turning it off and on again.
Atrium now opens a new session at once and carries on: what you dictate keeps landing in the
message, a phrase the browser had not finished is kept, and nothing is written twice. A pause to
think does not end it: only about a minute and a half of complete silence does. The button goes
off — with a short message — only when dictation really cannot go on (microphone refused or
unavailable, a browser engine that keeps stopping without hearing anything, or one that will not
start again), so one click always starts it again. A recognition still producing words is never
cut short. Stopping it lets the browser settle the last phrase — as long as it keeps making
progress, up to 5 seconds of silence and 20 seconds in all — and keeps the phrase shown if it
never does; turning the
microphone back on at once keeps that phrase too, exactly once — as does bringing a detached
dictation back into the composer (*Récupérer ici*) or releasing it while it still listens, and
detaching a dictation keeps the phrase it was recognising. The same applies
to the detached composer.

**Send while dictating.** The send button stays available during a dictation as soon as anything
is shown — even a phrase still being recognised, including just after you stopped the microphone
while the browser settles it (the phrase stays shown until then). Sending (button or Enter) sends exactly what the
composer shows at that moment, phrase in progress included, stops the dictation, and clears the
composer as any send does; nothing heard afterwards can slip into the next message or another
conversation. The microphone stays off afterwards. The detached composer's *Envoyer* works the
same way instead of asking to stop the microphone first; if that send is refused (conversation
unavailable, queue full), the detached draft keeps every word that was shown, the phrase in
progress included. Words still being recognised from one conversation, or from a dictation you
already sent or stopped, never land in another conversation or in the next message.

**Rolling back** is redeploying the 0.103.0 frontend.

## [0.103.0] — See the model's reasoning, apart from the agent's notes and the answer

Minor release. Convex, the frontend and the bridge change. Deploy **Convex first, then the
frontend, then the bridge**. The schema gains optional fields (a conversation's
`showReasoning`, an instance's and an agent's `showReasoningDefault`, a reasoning part's
`nature`, a row's reasoning signature and work-note fact) and one table,
`transcriptRowReasoning`, that keeps a row's reasoning apart from its text.

**Show reasoning.** A new setting, *Afficher le raisonnement*, in a conversation's advanced
settings: when it is on, Atrium shows the reasoning the model provides, in a *Réflexion*
block of the bubble — muted, set off by a rule, folded as soon as the answer begins, and
open again on a click. An administrator sets its default once per instance, and only the
agents that differ need an exception (Settings ▸ Platform ▸ Chat defaults ▸ *Raisonnement*: a switch for
the instance, then the list of exceptions, each shown or hidden; a new one is picked from a
searchable list, so an instance with a hundred agents stays readable). A conversation can
override both, and its setting says whether the value it inherits is the agent's or the
instance's. A changed default holds at once for what every conversation that inherits it
shows, and from its next turn for the session. It is an Atrium setting: the gateway's
configuration is not written. For an OpenClaw conversation the bridge
sets the session's `reasoningLevel` from it before each turn, the Control UI's own condition
for showing reasoning; once a session is known not to show reasoning, a conversation that
hides it costs no extra call (a session not yet described gets one `reasoningLevel: off`
patch on its first turn, since nothing proves its state before). For Hermes nothing is written to the gateway: its
only reasoning setter also rewrites the instance's global display configuration, so Atrium
keeps or drops what the gateway already sends (`message.complete.reasoning`).

**Three natures, told apart.** The model's reasoning (*Réflexion*), the agent's work notes
between its actions, and the answer each have their own look. OpenClaw's work notes now show
while the run goes on, among the tool cards, as soon as the gateway completes them (they used
to appear only once the run had ended, as part of the answer); once settled, the rows that
hold them are shown as notes. Hermes' interim messages are work notes, now placed where the
agent wrote them.

**What is shown, and what is kept.** OpenClaw shows a reasoning once its transcript row
arrives, above that row — between two tool cards when the model reasoned between them — as
the Control UI does; live reasoning comes in a later release. A model whose reasoning is
encrypted (most turns of gpt-6.1-sol) leaves an empty block, and Atrium shows nothing for it.
The reasoning is stored only while the conversation shows it, and never enters the answer's
text: no export, fork, feedback report, metadata API, search, notification or spoken reply
carries it. A row's reasoning is read when its block is opened, one at a time, never with the
conversation: a conversation full of long reasonings opens like any other, and a corrected
reasoning is the one shown. Hermes' reasoning is kept up to 16 KiB per message; a longer one
says it was cut. A reasoning the gateway cut to 8 000 characters is read again in full, like
a cut answer; when it cannot be, its block says it is cut. A work note alone in the part of a
run before a steered message stays shown with tool work hidden, and a cut note says so. A provider block that only *looks* like text (`reasoning`, `redacted_thinking`)
can no longer leak into an answer.

**Rolling back** is redeploying the **bridge, then the frontend** of 0.102.1, and keeping
Convex on 0.103.0. Its schema only adds optional fields and its functions only optional
arguments, so it accepts every call a 0.102.1 bridge or frontend makes, and a 0.102.1 bridge
ignores the `reasoningLevel` it is sent. Do **not** redeploy Convex 0.102.1 once 0.103.0 has
run: its schema rejects the documents that carry the new fields (any reasoning setting
written, any reasoning kept), so that deploy fails, and this release ships no tool to remove
them first.

## [0.102.1] — An OpenClaw run ends when the gateway says so, never on a clock

Patch release. Convex, the frontend and the bridge change. Deploy **Convex first, then the
frontend, then the bridge**. The schema gains one optional field (`messages.projectedTurn`).

**A long silence no longer turns a running answer into an error.** Production, 2026-10-25:
one model call streamed a tool call for seventeen minutes, and the arguments of a tool call
in progress produce no event a client sees. Every read of the transcript said the run was
active, yet the stuck-stream watchdog, which closes a bubble nothing has written to for
12 minutes, marked it "orphaned" — and when the gateway retried the call and the run
answered two minutes later, the answer landed under the error card. The OpenClaw Control
UI has no such clock: a run ends on the gateway's terminal, or on a read of the gateway's
state that finds it over (`chat-history-stream.ts:187-215`), and it re-reads that state on
every reconnection. Atrium now does the same for every OpenClaw conversation: the watchdog
no longer closes a projected bubble, whatever its silence. The bridge that runs the turn
marks the bubble as an OpenClaw one when it opens it, so this holds from a new
conversation's first answer, even before any read of its transcript succeeded.

**What the watchdog covered is now asked of the gateway, on every cycle.** Each time an
OpenClaw instance answers Atrium's periodic agent discovery, Atrium looks at every OpenClaw
answer still running on it and asks the gateway about each one nobody is already following:
still running, it streams on; over, it is settled from the conversation's transcript. The
same question is asked at once when the bridge restarts or a conversation's socket closes,
to save a cycle — but the cycle is what guarantees it, so an early, lost or refused
question costs a cycle, never an answer. The gateway's answer is applied: still running, the bubble streams on;
no longer running, the transcript is read and settles it from the run's own rows, and only
what that read leaves open is closed. "No longer running" needs a proof — an idle session,
or the gateway's exact list of active runs without this one; an active session whose list
the gateway withholds (it does while a run's identity is incomplete) proves nothing. No
answer is never taken for "over", and an answer is closed only once its end was actually
read from the transcript and stored: while the instance cannot be reached, or its
transcript cannot be read, the bubble stays running, the conversation shows the instance
unavailable, and the next cycle asks again. In a conversation that switches agents between
turns, an earlier agent's answer still running is read on its own, without disturbing the
current one. The question goes to the instance and agent the turn was sent to, under the
answer's own session; when Atrium cannot tell where to ask, the answer stays running —
being unable to ask is never taken for an end. The read that settles it starts where
Atrium's reads of that session stopped; when the gateway cannot answer from there, it
takes the newest page, as the Control UI does. The run's final answer is in that page, and
it now shows in the bubble even when rows in between were never read (before, such a
bubble kept only what had streamed live). During the deployment, a bridge not yet updated
answers without saying why: that answer closes nothing either — the bubble is settled once
its bridge is updated.
When the gateway cannot yet say, the bridge keeps listening to that conversation, so the
run's end settles the bubble when it comes. The deliberate reconcile of the diagnostic API (`reconcile_chat`) asks the
same question for an OpenClaw bubble instead of closing it.

**Stop is always offered while a turn runs**, including when the instance is unavailable —
it settles the bubble in Convex whatever the bridge answers. It used to disappear with the
greyed-out send button.

**A bubble already marked "orphaned" — or "connection lost" by a restart sweep — is
corrected by the end of its own run.** The run's
terminal, or the settle of its transcript rows, now replaces the watchdog's error with the
answer (status, text, error cleared). Only the same run: another run's terminal leaves it as
it is, and a user's Stop or a gateway error — which are terminals — still win. A bubble
closed before this release whose run has already ended is not revisited by itself; an
operator can ask for it once with the internal mutation
`stuckStreams:reprojectOrphanedBubble` (`{ "messageId": "…" }`), which re-projects the run
from its stored rows and does nothing unless the bubble is such an orphan and the run is
known over.

**Hermes is unchanged.** A Hermes conversation is not projected, and the watchdog remains its
safety net, as before.

**Dependencies.** `zod` 4.6.6 (high-severity advisory GHSA-mrhx-c7xc-m3w5).

**Rolling back** is redeploying 0.102.0 (bridge, then frontend, then Convex). Nothing is
migrated.

## [0.102.0] — OpenClaw conversations always follow the session transcript

Minor release. Convex, the frontend and the bridge change. Deploy **Convex first, then the
frontend, then the bridge**. The schema does not change: the fields only the old path wrote
stay readable, and are removed in a later release.

**The transcript projection is no longer a setting for OpenClaw.** Since 0.101.1 an OpenClaw
instance has drawn its conversations from the gateway's session transcript (`on`), as the
OpenClaw Control UI does, and `off` and `shadow` were kept as a way back. That way back is
gone: every OpenClaw instance runs the projection, and a stored `off` or `shadow` is ignored
(read as `on`). The admin API still accepts the value, without effect; a save from the
Bridge or Injections tab drops it. **Hermes is unchanged**: a Hermes instance was never
projected, and its bubbles are still written from the live stream.

**The old live-stream path is removed from the bridge.** It had not run on a production
OpenClaw instance since 0.101.1. What goes: the timers that closed a turn on an empty or
truncated final, on a "sent" acknowledgement or on a deferred `finishing`; the rule that
read an acknowledgement's wording; the transcript polling (`sessions.get`) after a socket
drop or a long silence; the hold of a send while a delivery run was live; files taken from
the live stream or from a sub-agent's frames. A turn ends on the gateway's terminal or on
the transcript's own fact, and a file reaches a bubble only through the transcript row that
carries it.

**What an operator may notice — little, on an instance that was already `on`.** Two
corners used the old path even then, and no longer do: a session the bridge had just
opened (after a restart, before its first send), and a gateway whose handshake did not
report a version. In both, a connection lost in the middle of a turn no longer ends the
turn as "connection lost" after polling the transcript: the bubble stays as the run left it
and the next read of the transcript (the reconnect, or the stuck-stream net's resume)
settles it, as it already did for every other projected turn. A delivery run (a sub-agent's
announce, a requester-settle, a background task) always opens its own bubble, grouped with
its delegation chain, even in a conversation Convex cannot attribute to an instance;
bubbles merged by earlier releases are still shown as they are, and a gateway replay of
such a merge is still recognised.

**Supported gateways are unchanged.** The projection needs nothing beyond OpenClaw 2026.8.2,
the supported minimum: the two newer parameters it uses are already sent only to gateways
that accept them (`chat.history` `maxBytes` from 2026.9.2, `chat.abort`
`discardPendingInput` from 2026.9.7).

**Dependencies.** The lockfiles take the security fixes published since 0.101.4: DOMPurify
(critical, pulled in through the Markdown renderer `streamdown`, now 2.7.1, which no longer
bundles Mermaid — Atrium never enabled Mermaid diagrams) and the MCP server's
`@modelcontextprotocol/sdk` (1.32.1).

**Rolling back** is redeploying 0.101.4 (bridge, then frontend, then Convex). Nothing is
migrated: a stored `off` or `shadow` applies again under 0.101.4.

## [0.101.4] — A sub-agent shows the status the gateway gives it

Patch release. Convex, the frontend and the bridge change. Deploy **Convex first, then the
frontend, then the bridge**. The schema only gains optional fields.

**A sub-agent that timed out no longer reads "done".** A child cut off by its time limit, or
that failed, was killed, or was interrupted, showed a check mark: Atrium derived its status
from the child's last frame, and a run cut off ends with an ordinary final. The OpenClaw
Control UI derives nothing. It reads the child's session row from the gateway and shows the
row's status (`session-status.ts:17-37`). Atrium now does the same, in every projection mode:
the bridge reads the row (`sessions.describe`) when the gateway announces a change to that
child, when its event connection (re)subscribes, and when a child run ends; a new conversation
socket lists the parent's children first (`sessions.list` filtered by `spawnedBy`, as the
Control UI does, page after page, with another pass when rows move between pages) and
applies every row it returns, however old; each child it follows is then read once more, so a
child the gateway corrected while the bridge was disconnected shows its real end. A child whose
session the gateway deleted (`cleanup: "delete"`) no longer stays "running": when the row is
gone — the gateway says so when the row is read, including for the children a complete child
list no longer has — the card takes the end the child's own frames reported (a later one still
replaces a stand-in), and a held send is released.
Convex records the row as read and orders two reads by the gateway's own sampling clock
(`snapshotAt`): an older read never replaces a newer one. Once a row has been read, frames no
longer change the status; the child's answer, files and tools still come from its frames.

**The card says what the Control UI says.** Timed out ("délai dépassé"), failed, killed
("arrêt forcé"), interrupted, queued, idle — with the Control UI's tones: a timeout or a kill
reads as a failure, an interruption as stopped. A child cut off by the limit its spawn declared
still names that limit ("dépassé son délai de 20 s"). After "Interagir" on a finished child,
the card follows that turn, as the Control UI's row does.

**A sub-agent the reader stopped reads "stopped".** It no longer shows a check mark when the
gateway records the stopped run as finished, and a row read while the stop is still travelling
does not bring the "working" state back. The protection holds for the stopped run only: after
"Interagir", the new run shows as running, then with its own end; the stopped run's report
stays out. Each Stop protects the run it stops, however many Stop / "Interagir" cycles came
before.

## [0.101.3] — Long answers are shown in full

Patch release. Convex, the frontend and the bridge change. Deploy **Convex first, then the
frontend, then the bridge**. The schema only gains optional fields.

**A long answer is no longer cut at 8,000 characters.** In projection `on`, a reply is shown
from the conversation's transcript, and the gateway serves each text of that transcript cut at
8,000 characters, ending with "...(truncated)..." (production feedback, 2026-10-19). The gateway
marks such a message as cut, and the OpenClaw Control UI then asks for the whole message. Atrium
now does the same: the bridge asks the gateway for the full message once, and the reply shows
its whole text. A message longer than Atrium's own limit (768 KiB per message) stays cut.

**A cut that remains is said plainly.** If the full message cannot be retrieved, the answer
shows the part that arrived, followed by a note saying the message was cut by the gateway. The
"...(truncated)..." marker, which read like part of the answer, is no longer shown.

**Answers already cut are repaired.** The first time the bridge serves a conversation after it
starts, it reads the conversation's latest messages once more and replaces any answer stored cut
with its full text. This covers the most recent messages of each conversation, not its whole
history. An answer stored whole is never replaced by a cut version of the same message, even
when the bridge cannot reach the gateway; and the bridge asks for each message at most once
while it runs.

Outside projection `on` (`off`, `shadow`), nothing changes.

## [0.101.2] — A message the gateway did not acknowledge is sent again, once

Patch release. Convex, the frontend and the bridge change. Deploy **Convex first, then the
frontend, then the bridge**. The schema does not change.

**A send that timed out is no longer simply lost.** When the gateway did not acknowledge a
message within 20 seconds, Atrium showed "Délai dépassé" and the reader had to send it again,
in an emergency too (production feedback, 2026-10-19). Atrium now asks the gateway whether it
received the message, with the same question the OpenClaw Control UI asks (its input
receipts). If it did, nothing is sent again and the reply arrives as usual. If it did not,
Atrium sends it once more, with the same identity and the same attachments; the gateway
answers a repeated identity with the run it already holds, so a message never runs twice. If
the gateway cannot answer, or the second send times out too, the failure stays on screen and
the reader can send it again. **This resend is a deliberate departure from the Control UI**,
which never resends on its own: it parks an uncertain send and waits for the reader to retry
it (`chat-outbox-drain.ts:190-198`). It is listed with Atrium's other deliberate departures in
`docs/UPSTREAM_INTERPRETATION.md` §7.

**The activity summary counts what the Control UI counts.** Routine work — `sessions_yield`, a
`process` poll, a native wait, the plan tools — is no longer counted ("1 command · 1 other
operation" for a hand-off, not "2 other operations"). A command that exits with a nonzero code
is counted as failed. An `exec` interrupted after its code started other calls stays in the
count instead of disappearing once the reply settles. Each rule is the Control UI's own
(`projectAgentActivityItem`).

**A rebuilt tool card shows a failure the Control UI shows.** A card rebuilt from the
transcript read only one spelling of the error flag. It now decides as OpenClaw does: the error
flag first, then the result's structured details (`isToolResultError`: a failure status such as
`forbidden`, `denied` or `unavailable`, `ok: false`, a timeout, an error field), and the output
text ("Tool not found", or a JSON `error` or `status: "error"`) only for a result that has no
details. A refused `sessions_send` now shows as failed, and a command that exits 0 while
printing an error-shaped JSON stays a success. A failure the live stream reported is no longer
turned into a success when the transcript row arrives without one.

**The waiting line goes when you write again, while the sub-agent runs too.** 0.101.1 said
the line disappears as soon as you write again; while the sub-agent was still running, it came
back. It now stays gone. The line going out at the end of the agent's run, even when Atrium
cannot reread the conversation, holds for a run that has a reply bubble; a resume the agent
keeps silent goes out with the gateway's next report that nothing runs.

**Rejected transcript writes say why.** A rejected transcript write was traced only as "the
handler threw". The trace now carries the class of the error — a write conflict, a platform
limit, a refused value, or another error — and a hashed reference to the conversation, never
its id or any content.

**Fewer device-token requests.** 0.101.1 stopped asking Convex again for a device token it had
confirmed, but only within one connection: every short connection of the bridge (discovery, the
transcript reader, the session events) started over, and Convex was still asked every two
minutes per instance. The confirmation is now shared by every connection of the bridge to the
same instance: once confirmed, a token is not asked about again until something changes.

## [0.101.1] — Cleaner replies in projection `on`, and new OpenClaw instances start in `on`

Patch release, after the first days of projection `on` in production. Convex, the frontend and
the bridge all change. Deploy them in that order: **Convex first, then the frontend, then the
bridge.** The schema only gains optional fields.

**One block per run of tools.** A reply shown from its transcript drew one card per tool, because
a code-mode turn writes one row per call: four "Ran a command" cards in a row, then the
delegation, then the wait. Consecutive tool rows are now one collapsible block, as in the
OpenClaw Control UI. Its summary counts the operations by family, for example "1 commande ·
2 autres opérations". The counting and the wording are the Control UI's own. While a reply is
still being written, its block already reads that way.

**A tool called from code sits under the call that ran it.** When an agent runs code that itself
calls a tool (`sessions_spawn`, `message`, a command), that tool's card is now nested under the
`exec` that ran it, and that `exec` is not counted a second time in the summary. This is the
Control UI's rule (`groupToolCalls`, copied with its upstream test). Open the `exec` card to see
the calls it made. This works live and once the reply is settled.

**No more duplicate cards.** When a delegated run finishes, the gateway sends the end of each
code-mode `exec` a second time. Atrium drew a second card for each one. Now each tool shows once,
in every projection mode. While a delegated run is still being written, the card it sends live
now carries the call's id, so it merges with the same call read from the transcript. In `off` and `shadow`, this removal is the only change on screen.

**The waiting indicator ends when the agent resumes.** After a delegation, a dashed, animated
note ("… terminé — l'agent rédige la réponse…") stayed under the reply for up to three minutes,
then pasted the sub-agent's raw answer ("fichier prêt") into the parent bubble. In projection
`on`, one quiet, static line now says the agent is waiting. It shows while the sub-agent still
runs, or while the gateway says the agent is working on its reply. It disappears as soon as the
agent's resume appears in the conversation, or as soon as you write again. No fixed delay
decides: a resume the agent keeps silent leaves no line behind, and the end of the agent's run
puts the line out at once, even when Atrium cannot reread the conversation afterwards. The sub-agent's raw
answer is never pasted into the parent bubble, as in the Control UI.

**A repeated answer no longer reads "no response".** When a resume repeated, word for word, a
text already shown in the same reply, the repeat is hidden, as before. Its bubble used to say
"The agent acted but returned no answer". It no longer does.

**New OpenClaw instances start in projection `on`.** An OpenClaw instance with no
`transcriptProjection` setting now runs `on`. `off` and `shadow` remain available: set them
explicitly. Instances that already have a value are unchanged. Hermes instances are never
projected.

**Fewer device-token traces.** The bridge asked Convex to store its device token again on every
new gateway connection, about once every two minutes per instance. Each request left an
`openclaw.device_token.promote` trace saying `unchanged`, and those traces buried the useful ones.
The bridge now stops asking once Convex has confirmed the token with exactly the same details.
When the gateway starts sending the token's issue time, the bridge passes it on, so Convex can
accept the next rotation. An unchanged token writes
nothing, and is traced at most once an hour per instance. A changed token and a failure are
always traced.

**On a phone,** an activity block's summary now wraps instead of being cut off.

**Dependencies.**

- Resolve proxy-addr 2.0.8 without changing its dependency graph, fixing the
  official critical IP-spoofing advisory GHSA-jqcg-44mw-7w3h. The function
  deployer includes development dependencies; reject critical advisories in
  that complete graph in both Node CI jobs as well as retaining the stricter
  high/critical production dependency gate.

- Resolve Seroval 1.6.9 and source-map-js 1.2.2 in the dependency lockfile.
  Keep the rest of the dependency graph unchanged. Reject high and critical
  application dependency advisories in both Node CI jobs before merge.

## [0.101.0] — The transcript decides what a reply shows, and OpenClaw 2026.9.33

Minor release. With the transcript projection switched `on` for an instance, a reply is now
rendered from the gateway's own transcript rows — its text, its files and its tool cards —
exactly as the OpenClaw Control UI shows them. OpenClaw 2026.9.33, the extended-stable
release, is supported, validated on the live bench alongside Hermes 0.21.7. Convex, the
frontend and the bridge all change. Deploy them in that order: **Convex first, then the
frontend, then the bridge.** Nothing changes for an instance until its projection is
switched on (`transcriptProjection: on` in the instance's configuration); `off` and `shadow`
behave exactly as in 0.100.1.

**Files sent during a delegation are no longer lost.** When an agent delegated a task, waited
for it, and then sent its result through the `message` tool — a case reported in production
in October — the first message and its file never reached the conversation: only the closing
summary did. They existed in the gateway's transcript only. With the projection `on`, Atrium
reads that transcript: both messages are shown, and the file appears under the message that
sent it.

**Every file of a reply is copied once, from the gateway, by its identity.** A file the
transcript names is fetched through the gateway's own download (`artifacts.download`) for a
managed file, or its media route for a `MEDIA:` reference, and stored once with its checksum.
Nothing is taken any more from the live stream, the outbound folder or a sub-agent's delivery
while the projection is `on`. A file the gateway no longer holds, or one over the size limit,
is shown as such ("file expired on the gateway", "file too large") instead of disappearing.
Copies interrupted by a restart are resumed automatically, instance by instance: an
unreachable gateway no longer holds back the copies of the others. A copy reported twice, for example
after a network retry, keeps its file, and a failure reported after a successful copy changes
nothing. A file appears under its message as soon as its
copy is made, while the reply is still being written. An `https:` reference in a reply is
shown from its address, as the Control UI shows it; Atrium never downloads it.

**A reply is shown row by row.** Each row of the transcript appears in the order the gateway
displays it: its text, the files it carries just below, then its tool cards. A reply born
from the transcript alone — a delegated result, a run the browser never followed live — is
complete, with its files and its cards. A run that only used tools is shown by its cards. A
row the gateway wrote without naming a run stays visible next to the reply it follows. A retry
(`:retry-N`) gets its own bubble in the delegation's group instead of overwriting the previous
attempt.

**No duplicate on screen.** When the same file is sent twice in one delegation chain (two
messages, two gateway copies of the same bytes), or a message only repeats one already shown,
the reader sees it once. Both are still stored; only the display withholds the repeat, and
`diagnose_chat` names every withheld item.

**Errors come from the transcript.** A run that fails or times out shows the error the gateway
recorded for it ("Request timed out before a response was generated…"), even when the live
stream carried no text.

**A row the gateway never kept is not shown.** A row published live but absent from the
transcript once it is read again (an aborted attempt the gateway discarded) is withdrawn, and
a bubble made only of such rows goes with it. `diagnose_chat` counts them.

**OpenClaw 2026.9.33 is supported.** It is cut from 2026.9.9 and carries fixes only. Its
protocol package and event catalogues are identical to 2026.9.9, and Atrium reads it exactly as
it reads 2026.9.9: same features, same behaviour. An instance on 2026.9.33 no longer shows the
"newer than validated" notice. Despite its number, 2026.9.33 is not older than 2026.9.9:
Atrium compares versions by number, so it counts as the newer one. The OpenClaw 2026.10 releases
are newer still and not yet validated, so they keep the notice. Upgrading a gateway from 2026.9.9
to 2026.9.33 needed no migration of its stored state on the bench: the gateway started on the
existing state as is.

**Models.** OpenAI no longer serves `gpt-5.5` to Codex sign-ins made with a ChatGPT account:
every turn then fails with "The 'gpt-5.5' model is not supported when using Codex with a
ChatGPT account". This is independent of Atrium and of the gateway version. A gateway, an agent
or a Hermes preset (including Hermes' mixture-of-agents models) still set to `gpt-5.5` must be
moved to a model the account serves; the bench now runs on `gpt-6.1-sol`.

**A reply reads the same however it reached Atrium.** A reply and the delivery notice that
follows it are shown together and complete, whether the bridge sent their text in one post or
in several, in either order. Before, a notice with no run of its own could lose its text and
hide the whole reply until the next reload.

**What the transcript says shows as soon as it arrives.** While a reply is still running, its
cards, files and widgets already follow the transcript. A tool the transcript reports as
failed shows as failed, even if the live stream left it "running". A remote image appears
right away, not at the end of the reply. A widget appears as soon as its result is in the
transcript. The messages the transcript already holds, a delivery notice included, show at
once in their place. Only the message still being written comes from the live stream, and it
is never shown twice, a progress note included, and several progress notes of one message
keep their order. A tool card rebuilt from the transcript (a run missed while the bridge was
disconnected, for example) shows its arguments and its result, with the same limits as a card
seen live. This holds even when the transcript arrived
before the reply's bubble opened, or before a follow-up message split the reply in two. Text keeps its spacing exactly, so an indented code example stays a code example. A file
sent twice is shown once, even in a reply with dozens of tool cards.

**Exported, imported and branched conversations look the same.** A reply shown row by row keeps
everything it shows when the conversation is exported and imported again, or branched: the
order of its rows, its copied files, its remote links (a `MEDIA:https://…` attachment stays a
link), the files that expired or were refused (with their reason), its widgets, its tool
cards with their inputs and outputs, the "not shown" notice of a very long reply, and the
duplicates it hides. The archive format moves to version 4, and archives from earlier
versions are still read. A file whose copy was still in progress at export time stays
shown as pending, and is never retried from the copy.

**Tool cards survive a bridge upgrade mid-conversation.** In a reply whose first messages were
written by an older bridge and the next ones by the new one, each message keeps its own cards:
the older messages keep the cards seen live, the newer ones show theirs, and a card is never
shown twice.

**A rebuilt tool card masks what the Control UI masks.** The gateway stores its transcript with
credentials already masked. On top of that, the Control UI masks a tool's arguments again when it
shows them: `Authorization:`, `Cookie:` and `Set-Cookie:` headers, `Bearer` tokens, API keys,
passwords and private keys. Atrium now does the same, using the Control UI's own masking code copied
unchanged from 2026.9.33. It applies to the one-line preview of a card rebuilt from the transcript
and to its full input. A tool result is shown as stored, as in the Control UI. Cards seen live,
and conversations whose projection is `off` or `shadow`, show exactly what they showed before.
The bridge's debug logs (`BRIDGE_DEBUG=1`) are masked the same way. A tool call from an older
format, identified only by `callId`, now shows its arguments and its result on a rebuilt card, as
in the Control UI. A tool call with no identifier at all keeps its card too: each result is
paired with its call by name and order, as in the Control UI.

**Code examples stay code, as in the Control UI.** A `MEDIA:` line inside any Markdown code
block (fenced, indented by four spaces or a tab, or indented inside a list) is shown as text,
never as an attachment. The Markdown reading is now the same parser the gateway uses. Remote
references follow the gateway's address rules exactly. For example, a reference to a bare IPv6
address stays text. Metadata the gateway injects (a leading `[Thu 2026-03-12 07:00 UTC]`
timestamp, its context blocks, its delivery hints) is no longer shown when an agent repeats it.
A message made only of such metadata shows nothing, and the text used by export and search no
longer contains it, even when the live stream had already shown it. Likewise, when the
transcript's version of a reply differs from what was streamed live, the transcript's version
replaces it.

**Very long replies.** A reply of hundreds of messages shows all of its files, including those
on its last messages. Past the display limits (400 messages, 256 files, 512 tool cards and 16
widgets per reply), the reply ends with a notice giving how many items are not shown, instead of
showing files that never load.
The bridge gains four dependencies for this (`mdast-util-from-markdown`,
`mdast-util-gfm-table`, `micromark-extension-gfm-table`, `ipaddr.js`); the web app gains the first three.

**Widgets in a reply rebuilt from the transcript.** A reply Atrium rebuilds from the
transcript, for example one sent while the bridge was down, shows its inline widgets as the
Control UI does, with the `[embed]` tag hidden beside the widget. A widget is shown only if the
conversation's own session created it: its `show_widget` result is in that session's
transcript, including when the agent ran it in code mode. A document from another
conversation, even one named in a reply, is never registered, never shown and never served.
An `[embed]` example inside code, including a code block in a quote, stays text, both in the
bridge and on screen.

**Known limits.**
- When an instance is switched from `on` back to `shadow` or `off`, turns follow the previous
  path again, and a file may appear twice once, at the switch: the copy the transcript made
  and the one the live path attaches. The display still shows identical bytes once within a
  delegation group; storage keeps both.
- On an instance left `off`, the previous path keeps its known intermittent defect: a file or
  a first message sent through the `message` tool after a delegation can still be missing.
  Switching the instance `on` is the fix.
- Hermes conversations are unchanged: the projection applies to OpenClaw instances only.
- Custom masking patterns (`logging.redactPatterns`) are applied by the gateway itself, to the
  transcript it stores. Atrium shows what the gateway stored: a value saved before its pattern
  was added stays visible, exactly as in the Control UI. The same goes for the secret values the
  gateway masks from memory (OAuth and MCP credentials).

## [0.100.1] — Clearer diagnostics when a reply's text is refused as a regression

Patch release. No behaviour change: the reply a user reads is decided exactly as before.
Convex and the bridge both change. Deploy Convex first, then the bridge; either order is
safe (an older Convex ignores the fields the new bridge adds, and an older bridge sends
none of them — its refusals are still counted, without a producer).

**A refused stream write now says which frame produced it.** Atrium refuses a live update
that would shorten a reply already on screen. When that happened, every refused update
wrote its own `snapshot_regression` trace — 25 for one turn in production — and none of
them said where the update came from. The first refusal of a reply is now traced once, with
the producer of the refused update and of the text that was kept (`snapshotSource`,
`keptSource`: a closed list of the bridge's frame paths, `other` for anything unknown). Later
refusals are only counted, and when the reply ends — finalize, the stuck-stream watchdog,
the boot sweep, a deletion — one `snapshot_regression_summary` trace gives the count, the
largest gap, the producers seen and the time span. Lengths and names only, never text.

## [0.100.0] — OpenClaw 2026.9.9, and a gateway that cannot store a file says so

Minor release. OpenClaw 2026.9.9 is supported, validated on the live bench alongside Hermes
0.21.7. Nothing to reconfigure. Convex and the bridge both change: deploy Convex first, then
the bridge (an older Convex ignores what the new bridge adds; an older bridge simply sends
less), and the frontend with Convex.

**Compacting a conversation that has not started yet behaves as it did on 2026.9.8.** OpenClaw
2026.9.9 refuses to compact a session it has no record of, where 2026.9.8 answered "nothing to
compact". Atrium read the new refusal as a failure: "Compact the session" on a conversation
whose first message had not been sent showed an error blaming a missing agent, and the check
Atrium runs before each send on a nearly full conversation could let through a message 2026.9.8
held back. Atrium now reads that refusal as the old answer — but only when the gateway itself
answered it and named the very conversation Atrium asked about — so both paths behave exactly
as before. A missing conversation is also never reported as a missing agent any more.

**An attachment the agent's server cannot store gets a clear card.** When the gateway receives a
message with a file but cannot save the file to its own disk, it refuses the turn. Atrium
reported that as a generic failure and showed the bridge as unhealthy, although the bridge and
the link were fine. The card now says the agent's server could not save the attachment, that
nothing was lost, and that the message can be sent without the file or reported to an
administrator. The bridge stays green, the refusal is never retried automatically, and the
diagnostic tools name it as an attachment problem pointing at the gateway host. A full disk on
that host is still reported as the storage problem it is.

**Unrecognised gateway refusals leave a trace.** When the gateway refuses a send for a reason
Atrium does not recognise, the dispatch trace now records its shape: the gateway's error code
and the names of the fields it attached, never its text or their values. Both come from closed
lists of the codes and field names the gateway's protocol declares: any other code is recorded
as `other`, and an unlisted field name is only counted, never written. Until now that reason
lived only in the bridge's log and was lost on the next deploy.

**OpenClaw 2026.9.9 is supported.** Its protocol package and event catalogues are identical to
2026.9.8; the compaction refusal above is the one change Atrium reads.

## [0.99.0] — Hermes 0.21.7, and "Skip" means skip again

Minor release. Hermes 0.21.7 is supported, validated on the live bench alongside OpenClaw
2026.9.8. Nothing to reconfigure. Only the bridge changes: deploy it as usual.

**"Skip" on a Hermes question tells the agent you skipped it, not that you cancelled.** From
Hermes 0.21.6, every question an agent asks arrives as a set of one to five questions, and an
answer that names none of them means "cancel everything". Skipping a question in Atrium sent
exactly that, so the agent was told the user had cancelled rather than that the question was
passed. Atrium now answers each question of the set with an empty answer, which Hermes reports
to the agent as skipped. The agent decides how to carry on, as it did on Hermes 0.21.5. The
card still reads "Skipped" for you. Earlier Hermes versions read the same answer as a skip, so
nothing changes there.

**Hermes 0.21.7 is supported.** Its published REST contract is identical to 0.21.5's, and
0.21.6 shares it byte for byte. The official Docker image reports its version normally. An
installation that cannot name its own version (no install stamp, no git checkout) reports
"unknown": Atrium then treats it as the oldest supported Hermes and says the version is
unknown, rather than guessing. Two new Hermes requests are deliberately not used: the
Desktop app's setup cards are declined at once, so the agent never waits on them, and the new
"approvals cancelled" broadcast is ignored, because Atrium already closes those cards when
Hermes withdraws a request or when the turn ends.

**Upgrade note — one-way.** On first start, Hermes 0.21.7 migrates its configuration (schema
46 → 50) and keeps a copy of the old file under `backups/config/`. Going back to 0.21.5 needs a
copy of the Hermes data directory taken before the upgrade.

## [0.98.1] — Conversations open again

Patch release. Frontend only: no Convex deploy, no bridge change.

**Every conversation page showed "Something went wrong" in 0.98.0.** The composer's read of the
follow-up state (queued messages, agent working) subscribed again on every render, and React
stopped the page after too many renders, on every instance whatever its `transcriptProjection`.
The subscription is now stable, and a test renders it so this cannot come back unnoticed.

## [0.98.0] — The agent's own queue in the composer, and honest usage telemetry

Minor release, the fourth step of the transcript redesign you can see. Like 0.97.0 it changes
nothing in conversations unless an OpenClaw instance's `transcriptProjection` is `on`; an
instance at `off` or `shadow` shows conversations exactly as in 0.97.0. **`on` stays opt-in and
is not for production yet.** The usage telemetry change below applies to every instance.
Deploy Convex before the bridge (the bridge now names a missing usage reading, which an older
Convex does not keep), and the frontend with Convex. To roll back the conversation changes, set
the instance back to `shadow`: messages waiting in the agent's queue are shown in the
conversation again, as in 0.97.0.

**Messages the agent has queued wait above the composer, not in the conversation.** On
OpenClaw 2026.9.7 and later, a message you send while the agent works can be accepted and held
in the agent's own queue (the `followup` and `collect` queue modes). Atrium now shows it where
OpenClaw's Control UI does: as a card above the composer, next to the messages Atrium itself is
holding, marked "Queued by the agent". It moves into the conversation when the agent takes it
up. A message is either in the conversation or above the composer, never both. In a
conversation with several agents, each agent's queue only ever moves that agent's messages. If
the agent holds messages sent from somewhere else, one line says how many. If Atrium cannot
read the agent's queue, the composer simply shows nothing about it; the conversation keeps
working.

**You can withdraw a message the agent has queued.** The card has a withdraw button when the
agent's gateway supports it (OpenClaw 2026.9.7 and later). The agent never answers a withdrawn
message; it stays in the conversation marked "Cancelled". A message the agent has queued
cannot be edited, as in the Control UI.

**"The gateway was busy" is no longer shown as a failure to resend.** When the gateway
interrupts a turn because its database was busy (OpenClaw 2026.9.7 and later), the turn may
have run anyway. On a projected instance Atrium re-reads the conversation, shows what the agent
recorded, and marks the turn in amber, "Interrupted — the gateway was busy", asking you to check
before sending again. It is never resent automatically.

**Usage telemetry says when a reading is missing, and why.** The per-turn context-pressure
record (`chat.gateway_pressure`, read through the observability API) used to store empty
token counts for many turns without saying why. The cause is OpenClaw's: a run the gateway
starts itself, such as a sub-agent's delivery, comes with no usage reading at all. A record now
carries its counts only when they were measured; otherwise it says `telemetryStatus: "missing"`
(or `"partial"`), which counts are missing, and the cause — the gateway started the run, the
pre-send reading was unavailable, the session had no usage yet, or the fill could not be
derived. A send whose pre-send reading failed says so (`presend_describe_unavailable`) instead
of blaming the session. A missing reading also gives the gateway version and the output tokens
the run reported, and no text the gateway chose: the agent is the conversation's, and the run's
announced model is not recorded. Recording it costs the observability endpoint no extra reads.
A complete record is unchanged, plus `telemetryStatus: "present"`.

**"The agent is working" no longer outlives the gateway's own word.** On a projected instance
the "working" indicator and the hold on Atrium's queue came from the last read that said a run
was active; a later read that said nothing about it (a reset of the read cursor, for example)
kept that old statement alive for another 15 minutes. Each fact now expires 15 minutes after
Atrium received the read that stated it — measured on Atrium's clock, never the bridge's — and
so does the agent's queue above the composer.

**Also in this version:**
- OpenClaw's `waiting_for_state` startup status is not shown: no OpenClaw release emits it
  yet.
- Two items of the redesign are deferred, with the reasons recorded: showing a sub-agent that
  OpenClaw marked `interrupted` after a gateway restart (Atrium does not read that status yet,
  and such a sub-agent still ends as "no activity" after 20 minutes), and subscribing the
  conversation connection to sessions one by one.

**Known limits:**
- A message the agent took out of its queue goes back to its place in the conversation by the
  time you sent it. OpenClaw's Control UI places it where the session recorded it, so the two
  differ only when you sent it before the agent's first visible reply to the previous message.
- A complete usage record still carries the model name the gateway reported for the session
  before the turn, as in 0.97.0.
- If a bridge's clock runs ahead of Atrium's, the conversation's transcript reads are ignored
  as out of date until the clocks agree again. This has been the case since 0.92.0, in every
  mode.

## [0.97.0] — One answer per delegation, built from the session transcript

Minor release, the third step of the transcript redesign you can see. Like 0.96.0 it changes
nothing unless an OpenClaw instance's `transcriptProjection` is `on`; an instance at `off` or
`shadow` behaves exactly as in 0.96.0. **`on` stays opt-in and is not for production yet.**
Deploy Convex before the bridge (the bridge now sends, with each transcript row, the
sub-agents it launched, which an older Convex refuses), and the frontend with Convex. To roll
back, set the instance back to `shadow`: deliveries merge into their parent again as in
0.96.0, except into a bubble that a delivery opened while `on` was active — a delivery that
belongs there gets a bubble of its own instead, and keeps it when the gateway runs it again or
when `on` is switched back. The groups already shown stay shown.

**A delegation still reads as one answer — now decided from what the session recorded.** When
the agent hands work to a sub-agent or starts a background task (an image generation, say), its
result arrives later as a run of its own. Until now Atrium reopened the earlier answer and
wrote the result into it, deciding live whether that was safe; the decision depended on what
had already arrived and in which order. On a projected instance each run now keeps its own
bubble, with its own text, tool cards, plan, files and sources, and Atrium shows consecutive
bubbles of one delegation as a single answer: one name, one avatar, one row of actions, and
Copy takes the whole answer. Which bubbles belong together is computed from facts the gateway
writes — the sub-agent launch recorded in the transcript, the delivery's own identifier, the
task the turn started — and recomputed whenever a fact arrives. Nothing depends on timing any
more: a delivery shown before its launch was read joins its answer as soon as it is, and the
gateway's "all sub-agents have finished" wake-up, which sometimes landed in a bubble of its
own, now always joins its delegation.

**Your messages keep their place.** If you write while a sub-agent works, its result comes in
its own bubble under your message, in the order the session recorded it — as in OpenClaw's
Control UI — instead of being written back into the answer above.

**When there is no proof, nothing is merged.** A delivery Atrium cannot tie to its delegation
with certainty — its launch was never recorded, two runs claim it, it was started by a run
Atrium did not follow — is shown in a bubble of its own. A wrong merge is worse than two
bubbles.

**The sub-agent cards sit under the run that launched them.** The transcript's launch record
now decides where a sub-agent's card appears; the bridge's guess is only used until that record
is read.

**Also in this version:**
- A delivery that brought nothing to show is no longer labelled "The delivery finished without
  bringing anything" on a projected instance: a run with nothing to show opens no bubble, and
  one that only used tools keeps its tool cards.
- A delivery the gateway runs again after it failed resumes its own bubble, never a second one.
- Switching an instance to `on` keeps what 0.96.0 already wrote: a delivery 0.96.0 merged into
  its answer, or showed in a bubble of its own, is still recognized when the gateway runs it
  again, and lands where it already is — never as a second answer.
- A delivery whose first attempt showed nothing, and whose answer the session records later,
  gets its answer back in one bubble — also when the gateway retries it, and also after a
  rollback to `shadow`.
- An automatic retry or re-send of a failed reply never takes a delivery's bubble for the
  answer to your last message: it is left in place, and the gateway's own retry resumes it.
- Deleting or regenerating a delegation's answer acts on the whole answer, from its first
  bubble, as it did on the merged bubble; Read aloud, Report and the header's quote take the
  whole answer too. Branching from it still keeps the whole answer.
- A sub-agent's card is placed from the launch record of the instance that runs it only, and
  waits for the launching run's bubble when the record is read first.

**Known limitations of `on` in this version:**
- A background task's delivery joins its answer only when Atrium followed the run that started
  the task live: the transcript does not keep the task's identifier, so a task started from
  another client is shown on its own.
- A delegation is grouped among the most recent bubbles of a conversation (the last 24); an
  older delegation keeps the grouping it had.
- An exported or forked conversation shows a delegation as its separate bubbles.
- Each run of a delegation keeps its own plan card, so a delegation that updates its plan from
  several runs shows several plan cards in its answer.
- After a rollback to `shadow`, deliveries follow 0.96.0's rules again, with 0.96.0's own
  limits: a delivery 0.96.0 had shown in a bubble of its own that failed, and that the gateway
  runs again while `shadow` is active, opens a new bubble (as in 0.96.0); switching `on` back
  makes later replays find their bubble.
- A delivery bubble left empty and holding more than 256 recorded transcript entries is kept
  (empty) rather than removed.
- The limitations listed for `on` in 0.96.0 are unchanged: a run that only used tools and that
  Atrium did not follow live still gets no bubble; a part of an answer rebuilt after a late
  "message added while the agent worked" can still be attached to the wrong bubble of the same
  run; live adoption of a run Atrium did not start is still limited to the cases of 0.95.0; and
  deleting stays deliberately over-careful.

## [0.96.0] — The bubbles come from the session transcript

Minor release, the second step of the transcript redesign you can see. Like 0.95.0 it changes
nothing unless an OpenClaw instance's `transcriptProjection` is `on`; an instance at `off` or
`shadow` behaves exactly as in 0.95.0. **`on` stays opt-in and is not for production yet:** keep
production instances at `off` or `shadow` until a dedicated hardening campaign for `on` has run
(see the known limitations below). Deploy Convex before the bridge (the bridge sends rows
carrying their text, which an older Convex refuses), and the frontend with Convex. To roll back,
set the instance back to `shadow`: the bubbles already written stay ordinary messages, and
nothing the projection had already planned writes after the switch (or after the conversation
moves to another instance).

**What a conversation shows is what the agent's session recorded.** On a projected instance the
live stream is now only a preview. When a run of the session is over — its terminal arrived, or
the gateway reports the session idle — Atrium reads the run's rows back from the session
transcript and rewrites its bubble from them, in the same message: no flicker, no second bubble.
Whatever the live stream missed or doubled is corrected there: a reply cut by the gateway's
display limit shows whole, a part of an answer repeated after a bridge restart disappears, and a
text the agent sent with its `message` tool is in the bubble of the run that sent it.

**A reply appears even when nothing was streamed for it.** A run Atrium did not follow live —
an answer to a message whose acknowledgement was lost, a run started by another client, a run
that delivered its answer only through a tool — gets its bubble from the transcript once it is
over, placed right after the message it follows in the session.

**A bubble opens when the agent starts doing something.** Sending no longer creates an empty
bubble that waits for the reply: the bubble appears with the run's first words or first tool
card, and a run that ends with nothing to show leaves none. While the agent works without
having shown anything yet, the composer still says so — it now reads the gateway's own
"a run is active" fact — and a message you chose to queue waits until the gateway reports the
session free, or until it reports your earlier message cancelled. If the bridge goes away and
no report ever comes, the queued message leaves once that fact is too old to trust (15
minutes), instead of waiting for the next reply.

**A long transcript read is never half-stored.** The bridge sends what a read's rows say ahead
of the read, in pieces Convex can store in one go, and only then the read itself; Convex refuses
anything larger instead of keeping part of it, and the bridge splits and sends again. A read
whose text could not all be stored is read again from the same place — no answer is lost or
shortened, however much the agent wrote at once.

**Deleting an answer deletes what Atrium kept of it.** On a projected instance Atrium keeps a
copy of what each transcript row says, to rebuild bubbles from it. Deleting a message now deletes
the copy of every row of that answer — including rows read while it was still streaming, and rows
that arrive afterwards — as does the cleanup of a summarizer or curator conversation and the
deletion of a conversation; a later read never brings it back, and the deleted answer is never
rebuilt — not from the transcript, and not by a late or replayed live stream of the same run,
whatever the instance's mode. Deleting your own message takes its answer with it the same
way, even when that answer had no bubble yet — including the answer to a message you added while
the agent was working, and the answers to every earlier attempt of a message that was sent again. A conversation the transcript was never read for
does no extra work when you delete messages.

**Work you stopped stays stopped.** A sub-agent result that arrives after you pressed Stop
is not shown live (as before), and it is not rebuilt from the transcript afterwards either.

**A turn ends when the gateway says so, never on a timer.** On a projected instance the bridge
no longer closes a turn after waiting a fixed time for a reply that might come (the waits after
an empty final, a cut final, a short acknowledgement, a "finishing" or an ended lifecycle), and
no longer reads the words of a reply to decide anything. A turn ends on the run's terminal, or
when the transcript shows the run is over. A long silence makes the bridge ask the gateway;
it never ends the turn by itself. A bridge that loses its connection mid-turn no longer polls
the transcript for nine minutes: the bubble is settled from the transcript the next time the
conversation is read (on the next send, or when the stuck-stream check asks the bridge).

**The three limitations of `on` listed in 0.95.0 are fixed:**
- a delegated run that waits for a sub-agent (`sessions_yield`), then answers with its `message`
  tool and a sentence of its own, now shows both in its bubble;
- an input whose acknowledgement was lost no longer loses its answer: the answer's bubble comes
  from the transcript;
- a bubble resumed after a bridge restart no longer repeats part of the earlier answer.

A bubble that holds several runs (a sub-agent's result merged into its parent's answer) is rebuilt
from the transcript only once every one of those runs has been read back whole; until then it
keeps what it shows. A sub-agent result that failed and that the gateway runs again resumes its
bubble as in 0.95.0. A reply rebuilt from the transcript after its run failed shows the
provider's reason (for example insufficient credits) once the live stream reports it.

**Known limitations of `on` in this version:**
- A run that only used tools and that Atrium did not follow live gets no bubble yet: its tool
  cards are built from the live stream only.
- A delegation chain is still merged into one bubble by the live path (0.95.0's rules); building
  that grouping from the transcript is the next step.
- When two instances expose the same agent id and therefore share a session key for one
  conversation, only the first instance that writes that session gets it projected (unchanged).
- Deleting is deliberately over-careful. Deleting an answer also discards what Atrium kept of the
  rest of that run after it — including a later part the agent wrote after you deleted the
  answer — and, when the transcript had not yet shown where the deleted part began, possibly of
  the earlier parts of the same run too. Those earlier bubbles keep what they show but are no
  longer rebuilt from the transcript.
- When the transcript reveals a message you added while the agent was working only late, a part
  of the answer rebuilt afterwards can be attached to the wrong bubble of the same run (display
  placement only — nothing deleted comes back).
- A run cut by more than 1 000 messages added while it worked is never rebuilt (its bubbles keep
  what was streamed), and past 1 000 deletion marks on one run the whole run counts as deleted.
- A file job (a document conversion, a documentary fetch, a summary, a curation) whose answer
  the transcript closed waits for the run's own end, its uploads in flight and a bounded grace
  before it is judged; a job can therefore take a few minutes longer to settle than with `off`.

## [0.95.0] — Send while the agent works, like OpenClaw's Control UI

Minor release, and the first step of the transcript redesign you can see.

**The new way of sending is opt-in, per instance, and we recommend leaving it off for now.** It
runs only for a conversation whose turns go to an OpenClaw instance whose `transcriptProjection`
is `on` (for a conversation that picks the agent turn by turn, the instance of its current
route; for an older conversation bound to nothing, its owner's default agent). Nothing turns it
on by itself: an instance left at `off` or `shadow` sends exactly as in 0.94.0. **Keep production
instances at `off` (or `shadow`) until the next step of the redesign**; use `on` only on an
instance you are evaluating. In this version the bubbles of a
turn that receives messages while it works are still cut and placed live, as the frames arrive;
the next step of the redesign builds them from the session transcript itself, which is what
makes this mode dependable across bridge restarts and repeated interruptions. Deploy Convex before the bridge — the bridge sends new
fields and calls new writes that an older Convex refuses — and the frontend with Convex. To
roll back, set the instance back to `shadow`: nothing new is used, and the bubbles already
written stay ordinary messages.

**A message sent while the agent works goes to the agent at once.** Until now Atrium held it
until the turn ended and the agent was free, then sent it as a new turn. On a projected
instance it now goes immediately, the way OpenClaw's own Control UI sends it: with the
session's queue mode, which by default injects it into the turn in progress ("steer"), so the
agent takes it into account without finishing first. A gateway configured otherwise (follow-up,
collect, interrupt) is followed. The composer shows what Enter will do while the agent works
and offers the three choices explicitly — steer now, queue it until the agent is free, or
interrupt the agent and send — plus a personal default (the agent's mode, steer or queue);
⌘/Ctrl+Enter does the other of queue and steer. Queued messages wait in Atrium's queue as
before and can still be edited or withdrawn there.

**The answer lands where it belongs.** When a message is steered into the turn in progress, the
agent's bubble is cut at that point: what the agent did before stays above your message, and
what it answers comes below it — instead of an answer appearing above the question it
answers. When the gateway queues a message behind the turn, the run that answers it gets its own
bubble, after it, instead of being folded into the previous answer. A run that ends with
nothing to show leaves no bubble, as in the Control UI, instead of an "empty response" error.
When the gateway adds a final sentence after a run's first terminal (OpenClaw 2026.9.8 writes
"The tool run finished, but no final summary was produced…" for a tool-only run), it is shown in
that run's bubble.

**Each message says what the agent did with it.** A discreet line under your message tells you
when the agent added it to the turn in progress, when it waits in the agent's own queue, and when
the agent cancelled or interrupted it. On OpenClaw 2026.9.7 and later, a message waiting in the
agent's queue can be withdrawn from there.

**No message runs twice.** Atrium no longer re-sends a message by itself after a turn that ended
without a reply — the gateway had received that message, and re-sending it ran it a second time
(the case reported on 2026-09-30). On a projected instance an automatic retry now happens only
when the gateway refused the message before accepting it (a session gone, archived, or still
initializing), and never when Atrium has any trace that the gateway received it. The other
mechanisms that held or delayed a send to work around the same problem are off on a projected
instance: the wait while a sub-agent works, the wait for a delivery run to end, the pause before
a queued message leaves, and the re-parking of a send that found the conversation busy.

**A bridge restart no longer loses the turn in progress.** When the bridge restarts during a
turn, the bubble used to stay frozen and, five minutes later, end as "connection lost" — even
when the agent went on and answered. On a projected instance Atrium first asks the bridge
whether the agent is still working on it; if so, the bubble resumes and receives the rest of the
answer. The same happens when you send a message into that conversation right after a restart.

**Stop works like the Control UI's.** Stop now targets the run that is actually working, and
when no run of the conversation is in progress here it stops the session and clears what the
gateway still had queued for it.

**Known limitation, with `on` as with `off`.** When the agent waits for a sub-agent
(`sessions_yield`) and, once its result is in, sends the answer with its `message` tool and then
ends with a sentence of its own, the bubble shows only that last sentence. The text sent with the
tool is in the session transcript, and OpenClaw's Control UI shows it, but Atrium does not: the
gateway runs that resumption itself without sending Atrium the tool's arguments, and Atrium only
looks a delivered text up in the transcript when the run ends with nothing else to show. This is
not new in 0.95.0 (an `off` instance reads that run the same way); building the bubbles from the
transcript, the next step, removes it.

**Known limitations of `on` in this version.** These are why `on` stays off in production until
the next step, which replaces live bubble placement with bubbles built from the transcript:
- If the gateway accepts a message sent while the agent works but its acknowledgement is lost,
  and the gateway still cannot confirm the message after three checks, the bridge stops waiting
  for it. The answer may then not appear, although the agent did the work.
- After a bridge restart in a turn whose bubble was cut (by a steered message, or by more than
  50 cuts in a single run), the resumed bubble may show part of the earlier answer again.
- When two instances expose the same agent id and therefore share a session key for one
  conversation, only the first instance that writes that session gets it projected.

## [0.94.0] — Session events and the input guard, in shadow

Minor release. Nothing on screen changes. Apart from the anomaly detector fix at the end,
everything new here runs only for an instance whose `transcriptProjection` is `shadow` (or
`on`, which still behaves as `shadow`), and it never creates, edits or finishes a bubble.
Deploy Convex before the bridge — the bridge posts new fields and a new kind of transcript
write that an older Convex refuses (the bridge logs the refusal and carries on). The frontend
is unchanged.

**The transcript is now also read when the gateway says it changed.** For a projected instance
the bridge opens one extra gateway connection — one per instance, only while a projected
conversation is open, closed shortly after the last one — that subscribes to the gateway's
session events, as OpenClaw's Control UI does. A new message in a conversation's session, a
reset, a compaction, a change in what the gateway holds for that session, or the end of a run,
now triggers the same bounded transcript read that the end of a turn already did, and a message
the Control UI would apply directly is recorded at once. This connection declares the
`session-scoped-events` capability, so the gateway sends it none of the turn traffic (replies,
tool activity) it fans out to the conversation sockets, and nothing it receives ever reaches
the code that builds bubbles. The previous refusal to subscribe was about subscribing the
conversation's own socket, which mixed these events into a turn's frames; that socket still
does not subscribe. If the connection drops, it reconnects with a backoff and every open
conversation reads its transcript again.

**What the gateway holds for each send is recorded.** Every transcript read now asks the
gateway about the sends whose fate is not settled yet, and records its answer: an input it has
received but not yet run (and, from 2026.9.7, whether it waits in the gateway's own queue), one
cancelled or interrupted, one consumed — or none at all for a send it acknowledged. Identities
only, never the text of a message.

**`diagnose_chat` measures two more things.** The projection report adds I4 — an error card on
a turn whose run left a visible answer in the transcript (the case of a reply that existed
while Atrium showed a failure), not counted when the gateway itself says that run failed — and
a guard measure: an input the gateway holds while Atrium's queue says the send failed (a retry
would run it twice) or was never sent, an automatic retry of a message whose first send the
gateway already holds (the same input run twice), and a sent input the gateway, asked after
acknowledging it, holds no trace of. Both enter the verdict like the other gaps, and every
lookup they cannot complete makes the result "consistent in window", never "consistent".

**The anomaly detector no longer fights the traces it reads.** Every five minutes the detector
scanned the recent trace window inside a database transaction that any new trace invalidated.
Under steady traffic it failed repeatedly and was retried in a loop, re-reading up to 5,000
traces each time; on a busy backend this coincided with other requests timing out. The window
is now read without a transaction that can be invalidated, and only the anomaly records are
written in one. A detection scanned before a newer one has been applied is discarded whole, so
an overlapping run can neither close an alert whose condition still holds nor lower its
severity. What it detects is unchanged.

## [0.93.0] — OpenClaw 2026.9.7 and 2026.9.8 supported

Support release, corrective throughout. No breaking changes in Atrium — but read the upgrade
notes at the end of this entry before moving a gateway: 2026.9.7 refuses every conversation
until its agent databases are migrated. OpenClaw 2026.9.7 and 2026.9.8 enter the validated
range, each proved on the live bench, and 2026.9.8 becomes the validated ceiling; 2026.9.6
stays validated and was proved again with the same gateway-reading code. Everything below was
needed for 2026.9.7; 2026.9.8, a reliability hotfix of 2026.9.7 with the same wire contract,
needed nothing more. The bridge changes, Convex receives two shared patterns (below), the
frontend is unchanged. Deploy the bridge and Convex together.

**Replies stream again on 2026.9.7.** 2026.9.7 changed how it streams a reply, without any
negotiation: a connection now receives the reply's whole text once, then only what was added
to it. Read the old way, the live reply froze on its first words until the turn ended. The
bridge now rebuilds the full text on each connection before anything reads it, exactly as
OpenClaw's own Control UI does, so every reply grows as it did on 2026.9.6 — and nothing
changes on 2026.9.6, where every frame still carries the whole text. If a piece of the stream
is ever missing, the bridge does not paste the next fragment onto the wrong text: it re-reads
the reply in progress from the gateway, and the final answer, which always arrives whole,
replaces it.

**A busy gateway is named again.** 2026.9.7 reports a turn interrupted by contention on its
own database with a new structured class and a fixed sentence that no longer mentions the
database. Atrium read neither, so the card fell back to an unexplained error. It is now the
"gateway storage busy" card, as on 2026.9.6, and it is still never retried automatically —
the gateway itself says the turn may already have run.

**Generated images are delivered into their answer again on 2026.9.7.** 2026.9.7 names a
background media task differently — the task's id is now the generation's own run id — so the
run that delivers the finished image was no longer recognised as that task's delivery: the
"working in the background" indicator never settled and the delivery was not merged into the
answer that asked for it. Both id shapes are now recognised, by the bridge and
by Convex.

**Background-task checks no longer ask a gateway that cannot answer.** 2026.9.7 removed its
task registry calls. On such a gateway the bridge no longer sends them and answers that there
is nothing to report, as it does for a provider with no registry; a background task's
indicator settles from its delivery or its time limit, as before. Older gateways are asked as
before.

**Upgrade note — one-way, and not automatic.** 2026.9.7 moves each agent's database from
schema 23 to 24 and, unlike 2026.9.6, does not migrate it at startup: the gateway refuses to
open any conversation ("…uses schema version 23; stop active agents and run openclaw doctor
--fix…") until `openclaw doctor --fix` has run with the gateway stopped. Going back to
2026.9.6 afterwards needs a snapshot of the gateway's state taken before the upgrade. A
distribution image that drops the database file's birth time from its identity (a workaround
for kernels without `statx`) cannot run 2026.9.7: 2026.9.7 requires that field, and every
conversation setting then fails with "Agent database operation belongs to another native
owner". The bench validation ran on a build without that workaround.

**Upgrade note for 2026.9.8 — one-way, automatic.** 2026.9.8 keeps schema 24, so it is the
same migration, and on an image whose entrypoint runs `openclaw doctor --fix` before every
start (the official image, and the distribution image built for 2026.9.8) a 2026.9.6
gateway migrates at its first start, keeping a backup of each database beside it. Take a
snapshot of the state first all the same: going back still needs it. Stop the old container
gracefully and give it time (its own stop budget is 330 seconds): a gateway that is killed
keeps its ownership lease, and the new one is refused ("Another Gateway owner lease is still
active") for up to five minutes. The distribution image's reworked birth-time workaround for
kernels without `statx` was exercised on the bench with `statx` denied to the gateway, and
every scenario passed. One gateway behaviour changes with no change in Atrium: a
sub-agent, delivery or follow-up run that produces no answer no longer ends silently — the
gateway asks again, then reports an incomplete turn.

## [0.92.0] — OpenClaw 2026.8.2 minimum, and the session transcript read back in shadow

**Operator-facing change: the minimum supported OpenClaw is now 2026.8.2.** It is the first
release whose session transcript says which run produced each reply and which running turn
a message was steered into, and whose `chat.history` resumes from a cursor — the facts the
redesign of how replies are attached to bubbles rests on. Below it a reply can only be placed
by timing and wording guesses, and those guesses are what this redesign retires; keeping a
frozen copy of them for older gateways was declined. What changes for a gateway older than
2026.8.2: its turns are refused before anything is sent, with a card that says the gateway
must be upgraded (`gateway_version_unsupported`); no version-gated control is offered; and
Settings ▸ Bridge badges the connection "below the supported minimum". A gateway whose
version could not be read is not refused. 2026.5.19 → 2026.7.1 leave the validated list
(production runs 2026.9.6). **Check every instance's gateway version before deploying.**
Deploy Convex, the bridge and the frontend together.

**The session transcript, read back in shadow.** A new per-instance setting,
`transcriptProjection` (`off` by default), lets the bridge read the gateway's own transcript
after each run, the way OpenClaw's Control UI does: on every run that ends in the
conversation's session, on a `chat.send` acknowledged `ok`, and — for a run that ended with
no message — again at 100, 400, 1500 and 3000 ms. Each read resumes from where the previous
one stopped (one tail page of 80 rows the first time, then only what changed), at most one
read runs per conversation with one queued behind it, and what was read is stored as
identities only: the transcript row's id and order, the run that wrote it, the send that
started it, never its text. In `shadow` nothing on screen changes. It is set through the
admin API and needs OpenClaw 2026.8.2 or later.

**Every send now has one identity, known before the gateway answers.** Convex computes the
key each `chat.send` carries — the same value the bridge always derived from the gateway
session and the message — stores it on the queued send and on the user's message, and the
bridge confirms the key it actually sent. It stays bound to the gateway session on purpose:
the gateway deduplicates sends by key across all its sessions, so one key reused on another
session would be answered from the first.

**`diagnose_chat` measures the distance between the bubbles and the transcript.** For a
conversation read back in shadow, the report now carries `projection`: a run with visible
output that has no bubble, or two; a finished bubble whose run wrote nothing durable; a user
message of the transcript with no user bubble, or two — as counts with run ids, send ids and
positions, never text. It is the measurement the next steps of the redesign are judged on.

**The trash moves to your personal settings.** The rarely used Trash link no longer takes room
at the bottom of the conversation list: deleted conversations are now under **Settings ›
Personal › Deleted conversations**, with the same 30-day notice, restore, permanent delete and
empty actions. Old `/trash` links open the new tab. The administrators' view of every user's
trash is unchanged.

## [0.91.4] — Attachments a sandboxed agent can read on shared-fs instances

Corrective release. No breaking changes, one deployment check (below). Deploy Convex and the
frontend; the bridge is unchanged.

**A file the gateway can carry is sent as a native attachment, even in shared-fs mode.** On an
instance whose inbound media mode is `shared-fs`, every document, recording or other non-image file
used to be written by the bridge to the shared volume and quoted to the agent as a path. That path
is not an attachment to the gateway: it records no media for the turn, stages nothing into a
sandbox, extracts nothing for the model. An agent whose file tools are confined — a Docker sandbox,
or `tools.fs.workspaceOnly` — was refused by its own `read` tool ("Path escapes sandbox root") and
reached the file only if it thought of a shell. Such a file now rides the gateway's own attachment
path whenever the WebSocket frame can carry it, beside any photos (which keep their room first): the
gateway stores it, copies it into the sandbox workspace when the agent has one, and puts the text of
a text or PDF file straight into the prompt. Only a file the frame cannot carry (above ~18 MiB at
the default 25 MiB frame) is still streamed to the shared volume and referenced by path, as is an
image format no model decodes (SVG, TIFF, HEIC…), which the gateway would otherwise hand to the
model as an image. Inline instances are unchanged. On a Hermes instance in `shared-fs` mode, a small
file now reaches the agent through Hermes' own attachment staging (WebSocket transport) instead of
being refused; the REST transport still refuses attachments, as before.

**Deployment check: nothing read-only over the gateway's `media/inbound`.** That directory is
OpenClaw's own attachment store; every native upload is saved there first. The shared-fs guide used
to suggest mounting Atrium's `published/` directory read-only over it, which makes every native
upload fail (`Failed to save intercepted media to disk`) — Control UI uploads included, and now
Atrium's small files on shared-fs instances. If your gateway has that mount, replace it: the agent
reads Atrium's files at `/home/node/.openclaw/media/inbound/published` (the bridge's default
received-files path), and the guide now shows how to harden that child alone.

## [0.91.3] — Error labels from the gateway's structured facts, and no generic wrapper as a headline

Corrective release. No breaking changes. Deploy the bridge, Convex and the frontend together.

**A failure is named from what the gateway structured before what it wrote.** When a turn fails,
the gateway can say why in structured fields beside its message — the failure reason, the HTTP
status, the kind of provider failure — and, in a summary of every model it tried, a reason after
each attempt. Atrium read only the sentences. It now reads those fields first and the wording only
when they say nothing, so a rate limit, a billing refusal, an unknown model, a provider error, a
context overflow or a refused credential is named the same way however the gateway phrased it, and
a summary is read attempt by attempt — a paused credential on one model no longer hides a refused
one on the next.

**A refused credential is no longer always "access expired".** The gateway's re-authentication hint
follows any credential refusal: an expired or revoked token, but also a missing permission, an
unsupported region or a deactivated workspace or key. The card now tells them apart. A refused
**permission** says that the provider blocks this agent's account, that reconnecting the same
account will not help, and that an administrator needs to check its rights with the provider. A
refusal that names neither says the credential was refused without a reason and that an
administrator needs to look. The "access expired, reconnect" card is kept for an expired or revoked
token, including an expired OAuth login (the gateway's "Model login expired"). Messages stored by
0.91.2 under the expired card with a permission refusal in their text now show the right one. Each
of these, a billing refusal and an unknown model raises a critical anomaly on the first occurrence,
naming the agent; the Anomalies tab shows read-only commands for the two new credential cases.

**A generic gateway message is never the headline.** The gateway wraps any failed compaction in
"Context is too large and auto-compaction could not recover this turn", whatever the real cause,
and keeps the cause only when its verbose failure details are on; it has other generic sentences
("Something went wrong while processing your request", "Agent failed before reply: …"). When the
cause inside is recognised, the card names it and the wrapper's advice to compact or start over is
no longer shown under it. When there is none, the card says so — "Compaction failed; the gateway did
not pass on an identifiable cause", or the same for the turn — with no compaction or branching
action. In both cases the gateway's full text sits behind a "Details" disclosure with a copy
button, as in the gateway's own Control UI. Messages already stored render the same way.

**A rate limit is no longer offered compaction.** Some providers report a rate limit in words that
read like an overflow ("too many tokens, please wait", a tokens-per-minute limit). Atrium now applies
the gateway's own exclusions — tokens per minute or per day, rate limits, quotas, billing — before
calling a failure a context overflow, on new turns and on stored messages alike.

**A provider logged out on the gateway ends the turn with that reason.** When an operator removes a
provider's login on the gateway, the runs using it are stopped. Atrium showed them as "Stopped",
as if the reader had pressed Stop; the card now says the agent's access to the provider was removed
and that an administrator needs to reconnect it.

**Smaller corrections.** A provider error body that quotes its own message (`401 {"message": "…token
has been revoked"}`) is read for that message instead of being discarded with operator-chosen
values. A delegated sub-agent whose token or session "expired" is no longer counted as a timeout.
A proxy's 403 on the bridge's own connection is not mistaken for a provider refusal.

## [0.91.2] — A revoked provider credential named as such, slash commands sent as typed

Corrective release. No breaking changes. Deploy the bridge, Convex and the frontend together.

**A revoked or expired provider credential is no longer shown as "context too large".** When the
model provider refuses an agent's credential (an HTTP 401 on a revoked or expired token), the
gateway wraps the failure in its generic headline for a failed compaction — "Context is too large
and auto-compaction could not recover this turn" — and adds a re-authentication hint. Atrium
recorded these turns with no cause, so the reader saw advice to compact or start over that could not
help, and nothing told an administrator what to fix. Atrium now recognises the gateway's own
re-authentication hint and the provider's 401 refusal (never a value an operator chose, such as a
model name or a session key) and names the failure. The message card says that the agent's access to
the model provider has expired, that an administrator needs to reconnect it, and that sending the
message again will not change anything until then; the gateway's sentence and its commands are kept
off the card. Messages already stored with that text get the same card. The failure is never retried
automatically. The first occurrence raises a critical anomaly that names the agent, its instance and
the provider. The Anomalies tab shows read-only commands to see which profiles that agent uses and in
which order (`openclaw models auth list --provider <provider> --agent <agent>` and
`openclaw models auth order get --provider <provider> --agent <agent>`), asks to check that neither
the agent nor the conversation's session points to an expired profile, and to reconnect the shared
login only if that shared profile itself has expired. It never suggests logging in for one agent
alone, which would give that agent a separate copy of the credential. A sub-agent that
fails this way is classed the same way instead of as an API error or a timeout. A credential that
is only temporarily paused by the gateway keeps its own, separate message.

**Slash commands reach the gateway exactly as typed.** Atrium added its own text to every message —
instructions for delivering files, the list of files received, the earlier conversation when a
session was new, the quoted passage of a reply, earlier agents' answers in a chain — and the
gateway read all of it as the command's arguments: `/knowledge` answered "unknown subcommand", and
`/knowledge once graph` received dozens of extra words. A command — a message that opens with a
command name the way the gateway reads one (`/new`, `/knowledge once graph`, `/compact: …`) — is now
sent unchanged, by the bridge and by Convex, with OpenClaw and with Hermes. A message that merely
opens with a path (`/tmp/report.txt, what is in it?`) is an ordinary message and keeps everything,
files included. A command is never compacted first nor withheld for a full session — `/compact`
and `/new` are what a full session needs — and the next ordinary message still receives the
conversation history. Because a file can
only reach the agent as text added to the message on some instances, a command sent with files is
refused before anything is sent, and the composer says to remove the files or send them separately.

**Gateway pressure telemetry says why it is empty.** A turn the gateway starts on its own — a
report from a delegated task, a voice consultation — has no measurement of the session taken before
it, so its pressure figures are empty. The trace now says where its figures come from (a
measurement before the send, or none) and who started the turn (Atrium or the gateway), so an empty
figure no longer reads as lost data. Earlier measurements are never reused for such a turn.

**A write refused by Convex can be traced to its cause.** When Convex refused or did not answer a
write the bridge made while reading the gateway, the bridge's protocol report filed it under a bare
error name. It now records which write it was and how it failed (an HTTP status, or a timeout),
without its content, and every entry of the report says when it was first and last seen. Convex
records the same refusals on its side (`openclaw.ingest.rejected`: the write and the status), so
the two can be matched.

## [0.91.1] — Widgets locked to their own frame, agent access revoked at once, oversized messages refused cleanly

Corrective release. No breaking changes. Deploy the bridge, Convex and the frontend together.

**A message too large for the gateway is refused with a clear reason.** A file at the size
limit together with a long pasted text could exceed what the gateway accepts in one request, and
the gateway then closed the connection, so the turn failed for no stated reason. Atrium now
measures every request before sending it — a turn, a participant's message, a message to a
sub-agent. If conversation history was added, it is dropped first. If the message and its files are
still too large, nothing is sent and the card (or the sub-agent panel) says so: shorten the text, or
send fewer or smaller files.

**Widgets can no longer reach other addresses through media or navigation.** A widget could start an
audio or video download from any HTTPS address, or send its own frame to another address, and put
data it had read into that address. Widgets now play only media they carry themselves, and Atrium no
longer lets a widget frame leave its page, in both isolation modes. Images, scripts, styles and fonts
still load from the same public libraries as before — a widget can still put text in those requests;
docs/WIDGETS.md says exactly what remains reachable.

**Participants in a shared conversation get widgets too.** When a participant speaks under their own
name, the agent can now answer them with a widget, as it does for the conversation's owner — and
the widget is kept even if the conversation's widget setting changed during a voice call.

**Widgets keep working during a voice call.** Starting a voice call in a conversation that had
not sent anything yet in this session opened the conversation's connection without widgets. Every
message typed during the call then ran without them, and the agent pinned a board to the gateway's
own dashboard instead, which Atrium cannot show. The call, and every other operation that can open
that connection (session settings, reset, compaction, knowledge and permission choices, messages
to a sub-agent), now opens it with the conversation's widget setting. If the setting is changed
during a call, the change still waits for the call to end, and the bridge log now says when a
message ran without widgets for that reason. A message sent at the very moment a call starts, or
while a sub-agent is still answering a question, is no longer cut off by that change.

**A widget shown by a sub-agent is announced in its panel.** When a sub-agent answers a message
sent from its panel (Interact) with a widget, the panel — which shows text only — now displays the
answer's text with a note that a widget was shown, instead of raw code or nothing. A message to a
sub-agent that could not be sent no longer leaves the conversation waiting for its reply. After a
sub-agent's answer fails with an error it may still recover from, a new message to it waits up to
two minutes (the panel says to try again in a moment), so the recovered answer is not lost. For
the same reason, a voice call or a message to another agent waits while a sub-agent is still
answering: the message card says to send again once it has answered.

**A widget at the end of a very long answer opens.** In an answer with many steps, a widget could
show as unavailable. Widgets already shown are fixed automatically in the background.

**Knowledge settings follow the owner's current access.** A conversation could still show — and
change — the knowledge sources of an agent its owner no longer has access to, for example after
the agent was moved to another group. It now shows nothing for such an agent, like the rest of the
conversation.

**Removing agents no longer stalls on large groups or many users.** Clearing the members' settings
for an agent removed from a group — one agent or hundreds at once — now happens in small steps in the
background, and so does removing an agent that many people or group members had access to. Deleting
an instance used by a large group completes. Adding an agent back to a group waits a few seconds until
its cleanup is done. A change that names thousands of agents is recorded in the audit log in full,
over several entries.

**Removing an agent takes effect at once, for everyone.** While its former access was still being
cleared in the background, some users and group members could keep using the removed agent, and an
agent rediscovered and enabled during that time took the old access back with it — including in the
conversations it had been added to, where participants could still address it. Removal now revokes
all of it immediately. Giving the agent to someone again, or adding it back to a conversation, waits
a few seconds until the clearing is done (the message says so): before, such an assignment could look
successful and then silently disappear.

**The audit log says which agents changed.** Restricting a group member's agents, or changing their
default agent, now records which agents were added or removed and the default before and after.

**Deleting an instance also removes its widgets' registrations**, so an instance re-created under
the same name starts clean.

## [0.91.0] — Agents can show interactive widgets in their answers

Feature release for OpenClaw instances (gateway 2026.9.6 or later). No breaking changes; operators
should read the deployment note.

**Agents can answer with interactive widgets.** An OpenClaw agent can now show a small interactive
page — a chart, a calculator, a form — right inside its answer, as it does in the OpenClaw Control
UI. The widget stays in the conversation after a reload. A button in a widget can send a message to
the agent, which appears as a normal message from you. Widgets are written by the agent, so Atrium
runs them in an isolated frame: they have no access to your session or your other conversations,
and no network access beyond loading scripts, styles and fonts from a few public libraries.

**Widgets are on by default and can be turned off.** Administrators switch widgets on or off per
instance (Settings › Instances) and can require a confirmation before a widget sends a message.
The owner of a conversation can turn widgets off for it from the composer's **+** menu or the
conversation menu; the change applies from the next message. Hermes instances have no widgets.

**A widget is only shown in the conversation it was made in.** Its content is served only to people
who can read that conversation. A widget referred to from another conversation, or carried by an
imported archive, is not shown, and neither is a widget made from another client (such as the
OpenClaw Control UI) in the same agent session.

**A branch whose first message carries a file keeps the conversation.** On OpenClaw 2026.7.1 or
later, the first message of a branched conversation — or of an agent switch — now gives the agent
the earlier conversation together with the attached file. Before, the agent answered that message
without any of it, and the branch never got its history afterwards. Older gateways still receive
the file alone, as before.

**A widget copied into a branch of a multi-instance conversation opens.** It showed as unavailable.

**Saving the Bridge or Prompt injections settings no longer resets voice settings.** Saving either
tab silently put the instance's voice and talk settings back to their defaults.

**New kinds of gateway content are recorded instead of silently dropped.** Content types and agent
streams Atrium does not know yet now show up in the protocol drift report of the operator tools.

**Deployment note.** Deploy the bridge, Convex and the frontend together. Widgets work with no extra
setup. An optional hardened mode serves the sandbox page bundled in the frontend image on a dedicated
hostname — set `WIDGET_SANDBOX_ORIGIN` (see `docs/WIDGETS.md`). On every OpenClaw gateway, the widget
sandbox port (gateway port + 1, or `mcp.apps.sandboxPort`) must be free inside the gateway's
container network: if something else holds it, every widget shows as unavailable.

## [0.90.0] — Group managers can bring their own agents in

Feature release. No breaking changes for users; administrators should read the deployment note before upgrading.

**A group manager can make a newly created agent available to their group.** An administrator
can already name one or more members of a group as its managers (Settings › Groups, with the
"manage groups" permission). A manager now sees, in their group, the agents that have just been
created on an instance the group uses — for example by an agent-building agent — and can
**reserve** one for the group: it becomes available to the group's members (subject to any
per-member limits set by the manager or an administrator) and is offered to them only — not to
other groups, nor to users who belong to no group (guests a member invites into one of their
conversations reach it through that member, as with any of the member's agents) — and while it
is reserved it never becomes an instance's default agent. Only an administrator can open it more
widely or move it to another group. Agents that already existed before this version are never
offered for reservation, even if they disappear and are discovered again: they stay in the
administrators' hands. (An instance that is deleted and created again starts fresh: its agents
count as new.)

**Managers work within their group only.** A manager can share with the group only agents
reserved for it; an agent an administrator shared, once the manager removes it, can only be
shared again by an administrator. Managers no longer see the whole user directory or every agent
of every instance. To bring someone into the group, a manager now sends an invitation request by
email; an administrator approves or declines it, and the manager is told the outcome. Managers
can still remove members (other than managers) and unshare agents, except when that would take a
member out of their last group, or stop an administrator's direct agent grants to a member from
limiting that member; re-sharing an agent that would start applying such grants is refused too.
These cases need an administrator.

**Per-member access and a default agent for the group.** A manager can limit a member to some of
the group's agents and choose that member's default agent, without affecting what the member has
in other groups. A limit set by an administrator can only be widened by an administrator, and a
manager cannot change their own access or another manager's. Groups can now have a default agent.

**Group and reservation changes are recorded.** Every change a group manager makes, every
reservation, claim and invitation decision, agent activation and deactivation, agent removal and
every direct agent grant to a user are now written to the audit log, whoever makes them.

**Deployment note.** Deploy Convex (`npx convex deploy`) and the frontend together (the bridge is
unchanged):
new tables and indexes, no manual migration. An older frontend would call functions that are now
reserved to administrators. **Before rolling Convex back below this version, disable every reserved
agent** (Settings › Instances): older code ignores reservations and would expose those agents to everyone who
belongs to no group. Do not lift the reservations instead — lifting one opens an enabled agent to
everyone outside a group already. Older code also ignores the per-member limits managers and
administrators set in a group (restricted members get the whole group back) and the rule that
keeps a member limited to nothing when an administrator's direct grants and a manager's limit do
not overlap (such a member would get the whole group).

## [0.89.1] — Long delegation chains stay in one answer

Corrective release, from production reports on OpenClaw 2026.9.6. No breaking changes; see the
deployment note.

**A long chain of delegations stays in one answer.** Reported in production: an agent working
autonomously for hours — delegating to sub-agents, waiting, then delegating again — filled the
conversation with a dozen empty answers instead of one. A single delegated task that Atrium
could only place approximately was enough to split its whole batch off into a new answer, and
every later step then followed it. Atrium now records which answer each step of a chain wrote
to and joins the next step there on certain evidence only, so every step of the chain joins the
answer that started it. When the evidence is missing — a step whose delivery was lost — it
opens a separate answer rather than risk merging into the wrong one, and the rest of the chain
follows that answer.

**A silent step in the middle of a delegation chain is not shown as a failure.** When an agent
picked up the results of its sub-agents, did some bookkeeping and delegated again without
writing anything, that step was shown as a red "The agent finished without a usable response" card, although
the work was carrying on. It now stays quiet while the agent keeps delegating or a sub-agent is
still running, and such a card is withdrawn if the chain resumes after it. A chain that ends with
nothing to show still says so.

**A message the gateway dropped says so, and that it is safe to send again.** When a message
was sent at the very moment an agent picked up delegated work in the same conversation, the
gateway discarded the message and failed with an unexplained error. The card now explains that
nothing was processed and asks you to send the message again. Failures reported as "all models
failed" are now classified by their real cause, not by the name of a model, and the
automatic retry no longer runs when another reply was being written at the same time — it could
have discarded that reply; the card says so.

**A delegated task that went quiet is told apart from one that timed out.** A task Atrium saw no
activity from — which may have run unseen, for example during a connection loss, or never
started — now says exactly that, instead of claiming it ran out of time. A real timeout is still
reported as one.

**Diagnostics no longer call a stalled hand-off healthy.** An answer that only says what the
agent is about to do, followed by a delegated task that died with nothing after it, is now
reported as a lost hand-off in the operator tools.

**Deployment note.** Deploy the bridge together with Convex (`npx convex deploy`: one new index
on messages, no migration).

## [0.89.0] — A trash for conversations, files that really go away, and a bridge that no longer freezes

Feature release with urgent corrective fixes, from production incidents and reports on OpenClaw
2026.9.6. No breaking changes, but deleting a conversation changes meaning and the Compose file
changes two backend defaults — read the deployment note. **Upgrade the bridge promptly.**

### Conversations and files

**Deleting a conversation moves it to a trash for 30 days.** It disappears everywhere — the
conversation list, search, folders, notifications — and people it was shared with lose access
at once. Its owner can restore it (participants get their seats back), delete it permanently,
or empty the trash, from the new **Trash** link at the bottom of the conversation list.
Administrators see every trash in **Settings › Trash**, and their restores and purges are
audit-logged. Deleting a folder moves its conversations to the trash; a conversation whose folder
is gone comes back at the root. After 30 days (`CHAT_TRASH_RETENTION_DAYS`), a daily job purges
it. Deleting an account still purges its conversations immediately.

**A purge now removes everything that belonged to the conversation, files included.** Deletion
used to leave rows behind (document renditions, voice-session handles, delivery timings, some
notifications) and never released a single stored file. The purge now covers every linked record
and resumes where it stopped if it is interrupted. A file is released only when nothing else uses
it any more — another conversation, a branch that shares it, a document attachment, a rendition,
a chart logo, an upload that can still be sent, an import in progress — and deleting a single
message releases its files the same way. Support reports and audit trails are kept.

**A released file waits a week before it is deleted.** Every release goes through a 7-day
quarantine (`BLOB_QUARANTINE_DAYS`); a daily job deletes a file only if nothing references it
again by then, so a mistake stays recoverable for a week. On first deployment, a one-time
background job indexes the files of existing messages; nothing leaves the quarantine until it
has finished.

**Files that were never released can be cleaned up.** **Settings › Trash › Orphaned files**
analyses the stored files nothing references any more — uploads never sent, leftovers of older
deletions — as a dry run first, then puts them in quarantine on request. Temporary conversations
Atrium uses to fetch documents and convert files now clean up after themselves.

**Reclaiming the disk space itself.** A self-hosted Convex backend never deletes a file's bytes,
only its record. The new `deploy/gc/atrium-blob-gc` tool, run by the operator, removes the bytes
of files whose record is gone — on the volume or in an S3 bucket. It is a dry run by default,
deletes only what two successive runs found orphaned after a grace period, re-checks just
before deleting, and shares an exclusive lock with restores. See
`docs/installation/BACKUP.md` §6.

### Backups and hosting

**What any backup system needs to know about Atrium is documented.**
`docs/installation/BACKUP.md` now lists what Atrium stores and where, what can be excluded, how
to take a consistent copy of the database while it runs (and which common methods fail with this
backend), how long purged data lingers before it can leave the backups, and how to restore and
qualify a restore. `docs/installation/MIGRATION.md` describes moving a deployment — including one
on Convex Cloud — to a self-hosted server with export and import. An opt-in
`deploy/compose/docker-compose.s3.yml` shows how to keep files in S3-compatible object storage.

**The Convex backend stops cleanly and keeps less history.** In the Compose file and the Helm
chart, the backend is now stopped with the signal it understands, instead of being killed after
60 seconds on every stop, restart or backup that stops containers. It also keeps superseded and
deleted database rows for 2 days instead of 14 (upstream's self-hosted value), which bounds how
long purged data lingers.

### Reliability

**The bridge no longer freezes on some tool outputs.** Reported in production: the chat became
unavailable for everyone for about twenty minutes, twice, with the bridge running at 100 % CPU
and answering nothing. The bridge looks for delivered file paths in every tool result, and the
pattern it used could take exponentially long on a long run of text without spaces containing
many slashes — base64 data, a long list of paths, a long URL. That check is now linear and only
runs on text that can contain a delivered path, with exactly the same results.

**A frozen bridge restarts itself and says why.** If the bridge ever stops responding for more
than a minute, it now writes where it was stuck to its log and exits, so the container restarts
it instead of leaving the chat unavailable until someone intervenes. Shorter stalls, over five
seconds, are logged too. Tunable with `BRIDGE_WATCHDOG_WARN_MS` and `BRIDGE_WATCHDOG_EXIT_MS`
(`0` disables the exit).

**A bridge that stops answering is shown as unreachable.** The health check Atrium runs on the
bridge now gives up after ten seconds. A frozen bridge used to leave Settings showing "Bridge
operational" with an ever older check time; it is now reported as unreachable at the next
check.

**An agent that keeps failing shows it while it works.** Requested in production: from the
conversation list you could not tell an agent making progress from one going round in circles on
a problem. While a turn is running, Atrium now watches its tool calls. After three failed calls in
a row, the same tool failing again and again, or two minutes without activity after a failure,
the conversation's activity bar turns amber. It shows the reason on hover, for example "The agent
is retrying: 4 failures of view_image". The status line of the answer being written says the same.
A long turn that simply works is never flagged, and the signal clears as soon as the turn ends or
a call succeeds again. Nothing is flagged while the agent waits for you, compacts its context or
waits for a sub-agent.

**A failed sub-agent is visible without unfolding the list.** When an answer delegated to several
sub-agents and one failed without the agent recovering from it, a line under the folded list now
names that task and why it failed.

**Two gateway failures are named instead of misread.** When the gateway's disk is full, the card
now says the gateway's storage is saturated. When the gateway has closed an agent's database to
new work — after a restart, during maintenance or after finding a problem — a new card says so and
that only the gateway's operator can reopen it. The second failure was reported as a lost
connection, and turned the bridge red although it was working. It is now read from the gateway's
structured refusal, and it is no longer disguised as "execution permissions not applied" or
"knowledge choice not applied" when it happens while those are being set. Neither is retried
automatically, since the same refusal would come back.

**Deployment note.** Deploy the bridge together with Convex, and run `npx convex deploy` before
serving the new frontend: new tables and indexes, no manual migration — the indexing of existing
message files runs by itself in the background. New optional settings on the Convex deployment:
`CHAT_TRASH_RETENTION_DAYS` (default 30) and `BLOB_QUARANTINE_DAYS` (default 7); on the bridge:
`BRIDGE_WATCHDOG_WARN_MS` and `BRIDGE_WATCHDOG_EXIT_MS`. If you use Atrium's Compose file or Helm
chart, the backend's document retention drops to 2 days on the next recreate; set
`CONVEX_DOCUMENT_RETENTION_DELAY=1209600` (Compose) or
`convexBackend.documentRetentionDelaySeconds: 1209600` (Helm) to keep 14 days. Deployments that
use their own stack definition should set `stop_signal: SIGINT` and `DOCUMENT_RETENTION_DELAY`
themselves. To reclaim disk space, schedule `atrium-blob-gc` as described in BACKUP.md §6, in
dry-run mode first.

## [0.88.1] — The error card says what the retry really did

Corrective release, from production reports on OpenClaw 2026.9.6. No breaking changes; see
the deployment note.

**An error card no longer claims a retry that never ran.** Reported in production: a turn
that ended without an answer showed "It was retried automatically" — but the retry had
stepped aside because another reply was still being written in the conversation, and it
never ran. The card now states what actually happened: the retry did not run and why, or it
ran and did not succeed either, counted against the attempts the original error allowed.
When no retry is attempted, the card says nothing about one. The headlines of the other
errors that can be retried — a provider's internal error, a session conflict, an archived or
vanished session — no longer promise a retry either; they invite you to send your message
again if no answer follows, and the line under them says what really happened.

**A retry never erases work the turn had already delegated.** A turn during which the agent
delegated — a sub-agent appeared in the conversation after the question, even one that
failed at once, or one is still running — is no longer retried automatically: running it
again could repeat that work or delete its record. The card says so, and the delegated work
stays where it was.

**Deployment note.** Deploy Convex (`npx convex deploy`: two new optional fields and one
new index, no migration). The bridge is unchanged from 0.88.0.

## [0.88.0] — Choose which knowledge an agent searches

Feature release: knowledge sources become something you choose, per agent and per
conversation. It also carries two corrective fixes from production reports on OpenClaw
2026.9.6. No breaking changes; see the deployment note.

**The composer's "+" is a menu.** It offers to add a file, to add an image, and — for an
agent with the `openclaw-knowledge` plugin — to turn each of its knowledge sources on or off
for this conversation, or to go back to the agent's default. The conversation's owner
chooses; participants see the choice but cannot change it. The choice follows the
conversation to every session Atrium opens for it, and to a branch you fork from it.

**What a turn searches is what you chose, or it does not run.** Before a message leaves,
the bridge puts the owner's choice on the session and checks what the plugin will actually
search. If a source the owner turned off would be searched, the turn is withheld with a
named reason instead of being sent. If the operator has since removed one of the chosen
sources, the turn runs with the ones that remain and says which were dropped.

**Administrators set each agent's default.** The chat defaults settings gain a "Knowledge per
agent" card: for each agent, the sources it searches by default and how knowledge reaches it
— on every message, only when the question is about the knowledge base, as a tool the agent
calls itself, or off. Only the sources the gateway's operator allows are offered. The default is written to the gateway's own configuration, guarded
against concurrent edits: a default changed on the gateway meanwhile, a source no longer
allowed there, or a configuration change the plugin has not applied yet is refused with its
reason rather than overwritten. The card lists every agent of an instance, a page at a time.

**A turn that ends empty because a sub-agent was stopped now says so.** Reported in
production: an agent handed its answer to a sub-agent, the gateway stopped that sub-agent,
and the bubble stayed empty with no explanation — a stopped child was shown as a calm
"stopped". When you did not press Stop yourself, the bubble now states the failure.

**A delegation the gateway refused to start is named as such.** Reported in production: a
sub-agent the gateway refused to create was recorded as running, held the conversation for
fifteen minutes — a message sent meanwhile waited behind it — and was then shown as having
exceeded its time limit. It is now closed at once and its card reads that the delegation
could not start. Sub-agents already recorded this way keep their old label.

**Deployment note.** Deploy the bridge together with Convex (`npx convex deploy`: new
tables and an index, no migration). The knowledge controls need OpenClaw 2026.9.6 and the
`openclaw-knowledge` plugin on the gateway; they stay hidden where the plugin is absent.
Editing an agent's default from Atrium needs `openclaw-knowledge` 4.1.0 or later — with
4.0.x it is allowed only for an agent that has its own list of allowed sources, since
writing the default would otherwise narrow that list too.

## [0.87.2] — The 0.87.1 fixes, as images

Packaging release. The container images of 0.87.1 were not published: the release was cut
while the live-bench run that attests the gateway-reading code for OpenClaw 2026.9.6 was
still finishing, so the tagged commit carried the attestation of the previous build and the
image pipeline refused it. 0.87.2 carries the fresh attestation and publishes the images.
It contains exactly the changes described under 0.87.1 — nothing else.

**Upgrading.** If you run the npm packages, 0.87.1 and 0.87.2 are the same. If you run the
container images, go straight from 0.87.0 to 0.87.2, and follow the 0.87.1 deployment note
(`npx convex deploy` together with the new bridge).

## [0.87.1] — A delegation inside a delegation stays in its bubble

Corrective release, from two production reports on OpenClaw 2026.9.6. No breaking changes;
see the deployment note.

**An agent that delegates again after a first delegation keeps one answer.** Reported in
production: the agent handed work to a sub-agent and waited, picked up the result in the
same bubble, then delegated again and waited again — and that second result opened a new,
separate answer. The second sub-agent was never recognised: on a continuation the gateway
does not send Atrium the delegation's result, only the sub-agent's own first frames, which
Atrium now reads to recognise it. The whole exchange now stays in the bubble of the
question, however many times the agent delegates and waits, including several sub-agents
started at once.

**A sub-agent that runs out of time says so plainly.** When a delegated sub-agent reaches
the time limit it was started with, its card now reads "The sub-agent exceeded its N s
limit without answering" instead of the gateway's raw English message — whose advice to
raise a configuration setting did not apply when the limit came from the delegation
itself. The gateway's own sentence stays available in the sub-agent's details.

**A failure the agent recovered from no longer brands the answer as failed.** When a
sub-agent failed and the agent went on — answering, or delegating again successfully — the
answer no longer shows "delegated to a sub-agent that failed". A failure the agent received
but did not act on still shows.

**Deployment note.** Deploy the bridge together with Convex (`npx convex deploy`: one new
optional field on sub-agents, no migration). A delegation already in flight
during the upgrade may still open a separate answer.

## [0.87.0] — Execution permissions, chosen in the conversation

Feature release: on OpenClaw, a conversation's owner now chooses what the agent may do on
its machine, from the composer — like the gateway's own Control UI. It also fixes shared
files that a participant could download but not open. No breaking changes; read the
deployment note at the end.

**Choose the agent's execution permissions from the composer.** A new button next to the
room control shows the conversation's mode and opens the same five choices as OpenClaw's
Control UI: Default (the agent's own configuration, named — for instance "Default (Full
access)"), Read only, Supervised (a person reviews what goes beyond the session root),
Workspace (an AI reviews it) and Full access — each with its description and a "Learn more"
link, and keys 1 to 5 while the menu is open. The same choice sits in the conversation's
Advanced settings. The permissions chip is gone from the header: the button carries it.

**Only the owner changes it; full access only for administrators.** Participants see the
mode and the reason they cannot change it. Choosing Full access explicitly is reserved to
Atrium administrators — Atrium talks to the gateway with operator rights, and an owner
must not be able to lift a restriction the operator placed on the agent. Default is always
available.

**The conversation's mode follows every agent it talks to.** In a conversation with several
agents, each new gateway session Atrium opens receives the mode before its first message,
and a turn is never sent under a mode nobody chose: if the mode cannot be applied, the
message is held back and says why. Hermes has no such modes; the button says so.

**Administrators decide, per instance, whether Atrium manages permissions.** A new instance
setting, off by default. On: Atrium is authoritative — the conversation's choice (Default
when none was made) is put back before each turn, including after a change made in the
Control UI. Off: Atrium never changes the mode on that gateway; the button shows the
session's mode, locked, as managed by the gateway operator, and a change made behind
Atrium's back still stops the next message rather than letting it run unseen.

**A participant opens the conversation's files.** Reported in production: a file shared in
a group conversation downloaded fine for a participant, but its panel failed to open. A
participant now sees the document, its newer versions and its PDF preview (converted on
the owner's behalf when they may write in the conversation), and keeps drafts of their
own, removed when they leave the conversation or their account is deleted. At most 100
drafts per conversation.

**Deployment note.** The Convex schema gains optional fields and indexes (no migration; the
indexes build on deploy): run `npx convex deploy` with the new bridge. A non-default mode is
only sent to an instance whose bridge has confirmed it supports modes, so update every
bridge; an instance still on an older bridge keeps working with Default. Then switch the
new setting on for the instances where Atrium should manage permissions.

## [0.86.0] — Conversations with several people and several agents

Feature release: a conversation can now hold people and agents together — several agents,
on different gateways, answering in turn. It also fixes a delegated reply that showed up as
a second, unattached answer. No breaking changes; read the deployment note at the end.

**Invite people into a conversation, with a role.** From the composer's room control you
add people as viewers (they read), members (they write) or managers (they invite and add
agents too). A conversation shared with you appears in its own "Shared with me" section,
with your own pin, without the owner's folders or colours; you can leave it, and you are
notified when someone adds you or mentions you. The owner's agent answers everyone, on the
owner's access. On an instance behind a trusted proxy, an administrator can have each
participant's messages reach the gateway under that person's own identity.

**Several agents in one conversation, across gateways.** Add agents from other OpenClaw
instances or from Hermes next to the conversation's primary agent, which wears a crown and
is changed only from the conversation panel. A message that names no agent goes to the
primary; `@Name` addresses an agent of the room; naming several makes them answer one after
the other, each one given the question and the replies before it. Stop ends the whole
chain, regenerating a reply runs the chain again from that agent, and an agent taken out of
the room is not asked — its turn shows why.

**Each agent knows what was said before it joined.** When the conversation moves to another
agent, the history it receives names which agent said what, is cut to fit that agent's
context instead of being dropped, and marks what was left out. A Hermes agent coming back to
the conversation is caught up on everything the others said since its last reply.

**A room control that stays out of the way.** The composer shows who is in the conversation;
the list opens on the agents and people already there, with remove and mention always
visible, and folds away the agents you could add and the people you could invite until you
ask for them or search. Hovering the faces magnifies them like a dock.

**The session's access, visible and kept.** On OpenClaw 2026.9.6 the conversation header
shows the session's permission mode and, when it is not shared, its visibility. From gateway
2026.8.2 on, a message is sent with the mode you were shown: if it was changed in the meantime
the gateway refuses it rather than running under a mode you never saw, and a session removed
on the gateway no longer leaves a stale mode behind. A participant's message refused by the
session's visibility is no longer sent again under the owner's name.

**A delegated reply stays in its bubble.** Reported in production: an agent that handed work
to a sub-agent and waited for it produced a second answer, unattached to the question, that
finished before the first. On OpenClaw 2026.9.6 that continuation now lands in the bubble of
the turn that delegated, with each sub-agent's reply at the place it belongs — including when
the agent answers through a messaging tool, when it delegates more than once, and when the
gateway retries the delivery, which no longer duplicates text or files. A delegation you
stopped does not come back.

**Hardening.** A bridge instance can write to a conversation only once a turn was actually
sent to it there — a queued or refused turn no longer grants it. The protocol monitor names
a reader that failed because the store refused its write, instead of an unknown field.

**Deployment note.** The Convex schema gains optional fields and indexes (no migration; the
indexes build on deploy): run `npx convex deploy` with the new bridge. The primary agent of
a long conversation can take a moment to change — the panel says so and asks you to try
again. A delegation already in flight during the upgrade keeps its own bubble.

## [0.85.1] — OpenClaw 2026.9.6 supported

Support and reliability release, corrective throughout. No breaking changes in Atrium —
but read the upgrade note at the end of this entry before moving a gateway: the agent
database migration is one-way. OpenClaw 2026.9.6 becomes the validated ceiling, proved on
the live bench against the patched distribution image the parc runs.

**A tool whose result is deeply nested no longer loses its card.** On 2026.9.6 the agent can
reach its tools through a code runner, and a tool search there returns a tool's full
parameter schema — nineteen levels deep. The store refuses anything nested past sixteen, so
the tool card was rejected while the turn carried on without it. Deep parts of a tool's
input or output are now kept as their text, bounded before storage: nothing is dropped and
the card shows.

**Compaction history says what the gateway can no longer give.** 2026.9.6 removed compaction
checkpoints altogether, and the call that listed them with them. Asked for the history of a
conversation on such a gateway, Atrium now answers that this gateway keeps none — rather
than an unexplained upstream error, or an empty list that would have claimed the
conversation never compacted. Older gateways answer as before.

**A message refused while its conversation was being rebuilt is sent again.** 2026.9.6 can
turn a message away for a moment while it rebuilds a conversation's transcript, and asks to
retry shortly. That refusal used to be read as a bridge failure and left alone; it now takes
the automatic retry, like the other brief refusals of the same kind — including a
conversation that is still being set up, which was not recognised either.

**A conversation paused after a provider review says so.** When the model provider flags a
reply for review, 2026.9.6 pauses the conversation as a precaution and refuses every new
message until the review is cleared. That refusal read as a malformed request. It now has
its own card, which states what happened and that no retry will be made; the same card
shows for a refusal recorded by an older bridge. Clearing the review from Atrium is not
available yet.

**Fields an older supported gateway still sends are no longer reported as unknown.** The two
compaction-checkpoint fields retired in 2026.9.6 are still sent by every supported gateway
from 2026.8.1 to 2026.9.5; the protocol monitor no longer flags them there.

**Upgrade note — one-way.** On first start, 2026.9.6 migrates each agent's database (schema
21 → 23) by itself. Going back to 2026.9.5 afterwards needs a snapshot of the gateway's state
taken before the upgrade. As with 2026.9.5, support stands on the distribution image, which
restores plugin activity on agent turns — an upstream regression still present in 2026.9.6;
a stock 2026.9.6 gateway keeps plugins mute on the agent path.

## [0.85.0] — When the agent asks, you can answer

Feature release: what an agent asks in the middle of a turn — a question, a
permission, a secret — now reaches you in the conversation, on OpenClaw and on
Hermes. Hermes 0.21.5 is supported. No breaking changes, nothing to reconfigure.

**An agent that asks you something no longer waits in silence.** Reported in
production: an agent asked a question, nothing showed it, and it waited fifteen
minutes before carrying on without the answer — once, the question step was even
shown as "never finished" while the agent was still waiting on it. Every such
request now becomes a card
under the reply, with a compact reminder above the composer, a "Requests" panel for
the conversation, a badge on the conversation in the sidebar and a notification.
Questions offer their choices (one or several), a free answer when the agent allows
it, and a way to skip. Approvals show exactly what would run — the command, the
machine or node, the plugin asking — with allow once, for the session, always, or
deny. Secrets and passwords are typed into a masked field, sent straight to the
agent and never stored or logged by Atrium; a secret the gateway keeps says under
which name and for which hosts before you hand it over.

**You approve only what you were shown.** A command too long to be shown whole can
only be denied. A password whose purpose the agent does not state cannot be given
from Atrium. And a card answers only the request it displays: if the agent has
since asked something else under the same identifier — a different question, other
choices, another destination for a secret — the answer is refused instead of being
applied to a request you never saw.

**An answer never releases an agent nobody is watching.** Both gateways accept an
answer by its identifier alone, even from a connection that reads nothing of what
follows. So an answer sent while Atrium was not following that run — right after a
bridge restart, or across instances — would let the agent carry on with its output
shown nowhere. Such an answer is now refused and the card closes as expired: a
question comes back as soon as the conversation is live again; an approval runs out
its own timeout on the gateway. When the reply to an answer was lost on the way
back, answering again reports what the agent actually received instead of calling
it expired.

**Hermes 0.21.5 is supported**, validated on the live bench alongside OpenClaw
2026.9.5. On this version each prompt is answered by its own identifier, so an
answer settles exactly the request on screen; clarifications with several questions
or several choices are supported, and a message that joins a turn already running
is recognised as such. On Hermes 0.19, where an approval is decided by queue order,
Atrium lets you answer only the one at the head of the queue. On OpenClaw, requests
are received from gateway 2026.9.5 on.

**A Hermes message sent right after a turn is no longer refused.** Hermes reuses the
same session from one turn to the next, and a finished turn held it for two more
minutes to catch late sub-agent reports — so a message sent within those two minutes
failed as "session busy". A finished turn now hands the session over at once while
still receiving the reports that belong to it.

## [0.84.21] — Why a turn ended, kept with the turn

Observability and reliability release, from the production triage of 2026-09-21
and 2026-09-22. No breaking changes, nothing to reconfigure.

**A failed turn can still be explained the next day.** Why a turn closed —
delivered, timed out, aborted, closed on a deadline — was computed on every turn
and written only to a diagnostic trace, which expires. So a red conversation from
the previous day could no longer be explained at all: the verdict had gone while
the turn it described stayed on screen. Worse, that trace was conditional, and an
ordinary successful close matched none of its conditions, so the commonest verdict
of all was recorded nowhere. It is now stored with the turn itself and readable
from the diagnostic tools. A cause this version does not recognise is recorded as
unrecognised rather than dropped, so a newer gateway can never make a turn
silently unexplainable again.

**A conversation that merged a delegated report keeps both endings.** Such a
conversation is several turns in one bubble. The reopening that lets a report land
had to clear the previous verdict — left in place it would read as the new one —
and that would have lost the first turn's ending exactly where it matters most.
Earlier verdicts are kept beside the current one, each attributed to the run that
earned it.

**A stop, and every Hermes turn, now say why they ended too.** A user's stop is
settled by Atrium itself and named nothing at all; and on the Hermes provider no
terminal carried a verdict, so those turns stayed unexplainable by construction.
Both are covered, and the distinctions that matter are kept: a stop we performed
reads differently from one the gateway confirmed, a conversation reset differently
from an abort, and a reply we could not decode differently from a failure the
provider reported — that last one could previously have been forged by the
provider itself.

**A stop can no longer be held up by an unresponsive gateway, nor leave a run
loose.** The call that kills the run had no deadline, so a gateway that accepted
the connection and never answered left the turn marked as running until the
twelve-minute watchdog, with the next message blocked behind it. It is now bounded
— above the gateway's own limit, so a kill that was merely slow still gets to
report what it found. And a kill we cannot vouch for now sets the conversation's
provider session aside: the run may still be alive and writing, and the next
message would otherwise have resumed it and inherited a reply you believed you had
cancelled. Set aside only when it is warranted — a stop the gateway confirmed, or a
reply that arrived before the stop did, keeps its session and its warm context.

**A finished checklist is no longer mistaken for a delivery.** A task list on screen
counts as something the reader can see, and it should: a list with work left in it
says truthfully that the turn is under way. But a list whose every box is ticked,
on a delivery that brought neither text nor file, says the opposite of what
happened — and it counted, so the rule that names an empty delivery never fired.
Reported in production: a bubble showing "2/2 complete", the last line reading
"check the final render and deliver the image", with no image and no error card.
Such a turn is now named, with a cause.

## [0.84.20] — A turn the gateway is still working on

Corrective release, from one production report and a long adversarial review of
the fix itself. No breaking changes, nothing to reconfigure.

**A turn that was still running no longer reads as finished.** When the gateway
says it is about to close a turn, Atrium gives it a minute to actually do so, and
closes the turn itself if nothing comes. That minute was never cancelled when the
gateway went back to work instead — and a single long command produces no traffic
while it runs, which is indistinguishable from silence. So a turn was marked
finished, successfully and with no answer, while the agent worked for another
seventeen minutes and the gateway's own console showed it plainly still going.
Any new work now ends that countdown: a tool starting, a reply being sent, a new
run beginning. A pause that cannot answer — a context compaction, a command
waiting on a human — only suspends it, and it comes back when the pause does.
And it now measures silence rather than elapsed time, so a reply still being
written one second before the deadline is no longer cut off at it.

**A reply that reached you is no longer lost on its way into the conversation.**
Some replies are delivered by the gateway itself and reach Atrium only by reading
the session back. That read takes a few seconds, and anything that ended the turn
in the meantime — the answer arriving, an acknowledgement, an error, a stop, even
a grace period elapsing — closed the conversation before the read came back, and
the message you had already been sent simply disappeared. Every one of those
endings now waits for a read still in flight, keeps its own wording and its own
diagnosis, and is bounded so nothing is ever held open waiting for an answer that
is not coming. If the agent went back to work while the read was out, what comes
back is kept beside the new answer instead of replacing it.

**Two commands awaiting authorisation are now told apart.** Approving one released
them all, so a turn could be closed as finished while a second command was still
waiting for someone to authorise it. Each request is now tracked by the identifier
the gateway itself sends.

**A tool that fails during a delegated delivery now says why.** On that path the
gateway sends one compact update per tool rather than a full result, and Atrium
kept only the name and whether it failed. The reason was in the update all along
and was discarded — so a refused step showed as a bare red line, on the one path
where nothing else could explain it. The reason is carried through now, in the
same shape an ordinary turn produces.

Validated against OpenClaw 2026.9.5 with a full live-bench run: 14 of 14 scenarios
clean, corpus re-promoted.

## [0.84.19] — What a bubble says about its own delegation

Corrective release, from one production report and the adversarial review of the
release before it. No breaking changes, nothing to reconfigure.

**A healthy delegation is no longer reported as a failed one.** 0.84.18 tightened
the rule that exempts a hand-off from the "this delivery brought nothing" verdict.
It tightened it too far: a delivery turn may legitimately delegate again and hand
off, and those turns were being marked as errors — which also blocked the merge
that was about to bring the real answer, so it landed in a second bubble under a
red card. The exemption now follows each card's own provenance, which the database
records, instead of guessing from the kind of run.

**A hand-off's private note stays private — everywhere it could be read.** The note
an agent writes to its own resumed turn is not meant for you. 0.84.18 stopped
storing it on one of the two paths that store it, which left it visible whenever a
sub-agent handed work back to its parent. Both paths are covered now, on every
gateway generation and whichever shape the note arrives in.

More importantly, the notes ALREADY recorded are no longer readable. The earlier
repair protected new turns only, so reopening an older conversation still showed
them — and they also travelled out through downloadable archives and through the
snapshot frozen into a problem report. All four of those readers redact now, so
history is covered without waiting for a migration. The stored values themselves are
still there: clearing them is a separate job, and this makes them unreachable in the
meantime.

**…without deleting text that was meant for you.** The same guard was removing an
explanation the gateway sends on purpose (why a hand-off was deferred), and blanking
any waiting reply that happened to quote the word "message". Both survive.

**A refused hand-off is no longer mistaken for a successful one.** When the gateway
refuses to hand a turn off, it answers as though the call had succeeded and puts the
refusal inside the reply. Three separate decisions read only the outer signal and
took the refusal for a hand-off: a delivery that brought nothing stayed silent
instead of being named, and a turn that delegated nothing settled with a calm "I'm
on it". All three now read what the gateway actually said.

**A delegation whose sub-agent has not been seen yet says so — for a moment, not
forever.** A turn that delegated and settled without text used to state that the
agent had returned nothing. It now reports that it is waiting, and only while that
can still be true: past a short delay, or when the hand-off itself was refused by
the gateway, the plain verdict returns. A turn that genuinely produced nothing is
named exactly as before.

**Sub-agents are recognised on current gateways again.** The chat matched a spawned
child using an array name the gateway renamed at OpenClaw 2026.6.10; only the copy
inside the bridge had been updated. The chat now reads both, so the correlation it
documents actually works.

**An archived conversation's card is clean for older turns too.** The suppression of
the gateway's raw sentence — which tells you to restore the conversation yourself,
something Atrium does for you, and spells out an internal session key — applied only
to turns recorded after 0.84.18. It is now also recognised from the sentence itself,
so conversations that failed before the upgrade read the same way.

**A delegated child is recognised on the turns that delegate the most work.** The
gateway reports a spawn twice — as a structured record and as a copy of it inside a
text blob — and Atrium read the copy, which is the one that changes shape between
versions. It reads the record now. And because an oversized result is trimmed from
the chat's own read, that record used to be trimmed away with it: on precisely the
turns carrying a long brief, the delegation became invisible and the bubble fell
back to guessing. The record now survives the trim; what you see on the card is
unchanged.

**Smaller repairs.** A refused oversized media download releases its connection
instead of parking it. A scheduled-job card no longer carries a state for a case the
gateway never produces.

Validated against OpenClaw 2026.9.5 with a full live-bench run: 14 of 14 scenarios
clean, corpus re-promoted.

## [0.84.18] — What the bubble says is what actually happened

Corrective release, entirely from an audit of the three releases before it. No
breaking changes, nothing to reconfigure — every fix below applies itself on
upgrade.

**A delegated task that brings back nothing is named again.** When an agent hands
work to a sub-agent, Atrium exempts that turn from its "this reply delivered
nothing" verdict — the hand-off is deliberate, and the child answers later in its
own right. That exemption was decided from the cards left on the bubble, and a
bubble outlives the turn that wrote them: once a sub-agent's result had been merged
into it, the old hand-off card stayed attached forever, and every later delivery
into that same bubble inherited the exemption. A child that announced and delivered
nothing therefore left a silent empty bubble — no card, no cause, nothing counted.
The exemption is now tied to the one turn that actually handed off.

**A hand-off no longer hides what happened next.** Since the previous release the
waiting sentence an agent writes when it delegates is shown to you. Because the
bubble then had text, the indicator that says *waiting on <task>* — or *<task>
failed: <reason>* — switched off. The bubble said "I'm preparing it" and said it
forever, whether the child was running, finished or dead. Both facts are shown
again, under the sentence.

**Private notes stay private.** `sessions_yield` carries two strings that are
opposites: a waiting reply meant for you, and the agent's private instructions to
its own resumed turn. Atrium stored the whole call and the chat renders it, so the
private half was on screen in the tool card. It is now removed before anything is
stored — from the call, from its result, and from the copy the gateway echoes back.
The waiting reply is untouched: showing it is what it is for.

**An archived conversation is restored without losing its history.** The repair
shipped in 0.84.17 re-read the conversation after restoring it. When that read came
back empty — an ordinary unlucky round trip — the answer was taken as fact and the
conversation looked brand new: its whole history was re-sent and re-billed, and its
stored state was cleared. An empty answer is no longer treated as evidence. The same
refusal is also recognised now when it arrives mid-turn rather than on the way out,
so it produces a real card and an automatic retry instead of an unnamed error.

**A scheduled job card states what the scheduler did, not what was asked.** Creating
a job by declaration converges: the scheduler may rewrite an existing job, or find
it already correct and change nothing. Both showed "Created". Removing a job that
was not there showed "Removed". The card now reads the scheduler's own answer, and
says *Unchanged* when nothing happened.

**An error card no longer contradicts its own headline.** The archived-conversation
card explains that Atrium handles the restore for you — and the gateway's raw
sentence underneath told you to restore it yourself, spelling out the internal
session key as it went. The headline now stands alone; the raw sentence stays in
exports and reports, where an operator wants it.

**Generated files are delivered on identity-based instances too.** The 0.84.16 fix
asks the gateway for a generated file the mounted directory cannot see. It required
a shared token — which an instance authenticating by forwarded identity does not
have, by design — so on those instances the fix silently did nothing and every
generated image went on being announced and dropped. The fix also now asks only for
a plain file sitting directly in a generation directory, never for a path nested
below one.

**Smaller repairs.** A voice call reserves its connection before any repair work
rather than after, closing the window a concurrent conversation could take it in. A
waiting reply is cleaned of server paths like any other text, and one made only of
the protocol's silence keyword stays silent instead of printing it. A gateway with
no media route no longer answers "switch to shared filesystem" to an instance that
already is one. A restore is retried only on the refusal the gateway explicitly
asks to retry. Refused media requests release their connection instead of parking
it.

Validated against OpenClaw 2026.9.5 with a full live-bench run: 14 of 14 scenarios
clean, corpus re-promoted.

## [0.84.17] — A week-old conversation answers again

Corrective release. No breaking changes, nothing to reconfigure, and no change to
how your gateway manages its own sessions.

**A conversation left idle for more than a week works again.** OpenClaw sets an
inactive conversation aside after seven days to save resources — and from then on it
refuses any new work on it until it is brought back. Atrium did not notice, so the
conversation simply stopped answering: a message went nowhere, with no error, no
reply and nothing to click. By voice it was worse, because the spoken agent answers
through the same conversation: anything needing the agent — the date, a fact, a tool
— came back as "my attempt did not succeed".

Atrium now brings the conversation back by itself, before your message is sent, and
the same applies to resetting a conversation (the very thing you reach for when one
stops answering — it hit exactly the same wall) and to starting a voice call. You
are never shown this, and never have to act on it. Your gateway's archiving policy
is untouched: a conversation you stop using is set aside again after another seven
idle days, exactly as before.

Two details worth knowing. A conversation younger than a week costs nothing extra —
the check rides a call Atrium already makes on every message. And if the repair
itself fails, the message still goes out and the failure now carries a plain
explanation and one automatic retry, instead of the silence people reported.

**A scheduled job created by name keeps its identity.** When an agent creates a
scheduled job with a declaration key — an ordinary way to write one — the gateway
answers in a different shape from a plain creation, and Atrium read only the plain
one. The job was created correctly, but its card lost the identifier the gateway had
assigned it, which is what every later action on that job uses. Both shapes are read
now.

## [0.84.16] — Generated files arrive, hand-offs speak, and a refusal says why

Corrective release. No breaking changes, nothing to reconfigure — every fix below
applies itself on upgrade.

**Generated images, videos and audio are delivered again on shared-filesystem
instances.** An instance in `shared-fs` media mode mounts one directory, the
gateway's `media/outbound`. The generation tools write to sibling directories
beside it — `tool-image-generation`, `tool-music-generation`,
`tool-video-generation` — which Atrium accepted as deliverable and then could not
open, so a generated file was announced in the reply and never attached. Every
time, by construction. Atrium now serves those siblings through the gateway's own
media route, the same one `gateway-http` mode uses and under the same
authorization, while the mount keeps serving `outbound` as a local read. Nothing
to re-mount. The diagnostic also stops lying about it: this refusal used to be
recorded as `not_found`, which reads as a vanished file — it is now
`not_in_this_mount`, because the file was on the gateway all along.

**An agent that hands off now says so.** When an agent delegates and waits, it
writes a short sentence for you in the hand-off itself ("the three proposals are
being prepared, I will deliver them here after review"). Atrium never read it, so
the reply arrived as a plan card and a sub-agent card with not one word of
explanation. That sentence is now the reply, and only when the agent wrote nothing
else — text it actually produced always wins. The hand-off's other field is
private context the agent writes to itself, and it stays invisible.

**A hand-off is no longer reported as a failed delivery.** A delegated turn that
delegates again legitimately carries no text of its own: the answer arrives in the
next run. That intermediate step was painted as a red "the delivery finished
without bringing anything" card while the real reply — with its files — landed
minutes later. An explicit hand-off is now recognised as what it is.

**An operator can tell a healthy refusal from a lost reply.** Atrium refuses frames
belonging to another run so that someone else's text can never close your turn, and
counted them as one number. That number mixes two opposite facts: an announce chain
or a heartbeat being refused is the guard working, while a frame that could not be
placed is a frame the turn lost. The trace now carries the reason for each refusal
and a separate count of only the costly ones, so "21 frames refused" on a turn that
ended empty is answerable without reading the bridge log.

## [0.84.15] — OpenClaw 2026.9.5 supported: voice survives the gateway that owns it, and nobody switches agents mid-call

Support and reliability release, corrective throughout. No breaking changes in Atrium —
but read the upgrade notes for 2026.9.5 at the end of this entry before moving a gateway,
because the agent database migration is one-way. OpenClaw 2026.9.5 becomes the validated
ceiling; voice on it works again; a voice call can no longer be cut, or quietly handed to
another agent, by a typed message; and an operator can finally read which media transport
an instance uses.

**Voice works on OpenClaw 2026.9.5.** That release changed who owns a browser voice session:
without a configured realtime model the default is now GPT Live, and a GPT Live call belongs
to the gateway — bound to the socket that created it, consulted under that socket's identity,
closed when that socket closes, with an offer path that lives on the gateway itself. Atrium
created the call on a throwaway socket it closed at once, so the call was dead before the
person could speak. The call now rides the conversation's own long-lived socket, the secret
never leaves the bridge, and the browser hands its offer through a single-use handle. The
classic `gpt-realtime` lane, where the browser talks to the provider directly, is unchanged;
each call decides its own lane.

**Switching agents during a voice call is refused, not silently ruinous.** Before, picking
another agent while speaking either ended the call outright (a gateway-owned call dies with
its socket) or, on the classic lane, let the typed conversation drift to a second agent while
the voice kept consulting the first. The chat's agent is now frozen for the length of the
call, at every door: the composer's selector greys out and says why; a typed message that
would switch is refused with a sentence, or held in the queue until the call ends when it
was already waiting; a second tab cannot start a call with someone else; a message typed
into another agent's sub-agent is refused too. The bridge itself refuses to move the socket
while a call is on it — the one place that decides with the call in hand — so the guarantee
holds even for a client that never asked. The reverse holds as well: a call cannot start
while a message is already on its way to another agent; the button simply asks to try again
in a moment.

**A call ended anywhere ends everywhere.** Hanging up from a second tab, from a recovery
control after a page reload, or by the server at the end of the call window now tears the
call down in the tab that held it, with a message saying so — on the classic lane nothing
else could reach that browser's microphone, which kept running on a call the server had
already closed. A tab that reloads mid-call finds a hang-up control where the call button
used to be, so a freeze it can see is a freeze it can clear.

**Nothing waits forever.** A message held behind a call is released when the call ends,
when its window runs out, or when a crashed browser leaves a call the janitor has to close;
a hang-up the bridge never received is retried by the server for as long as the hold it
releases can last; a sub-agent reply lost to a bridge restart no longer pins its
conversation. Every one of these is a case that used to leave a chat stuck with no way out.

**An operator can read which media transport an instance uses.** `/api/v1/compat` now
carries `configuredMediaMode` per instance — the value a dispatch actually carries — so the
question two undelivered-file reports turned on can be answered from the operator surface
instead of being guessed. Absent reads as unknown, never as a default.

**OpenClaw 2026.9.5 is supported, and is now the ceiling.** Every schema that release
publishes is vendored, every new field classified, and the full live catalogue runs clean
against it, so `2026.9.5` joins the validated versions and `maxValidated` moves up to it.

Read this before you upgrade, because two of the three points are things Atrium cannot do
for you:

- **The agent database migrates one way.** 2026.9.5 moves the agent schema from 19 to 21.
  Until the migration runs the gateway refuses every session with `UNAVAILABLE` and
  `agent-database-inspection-failed` — not a bad request, a closed door. Stop the container,
  run `openclaw doctor --fix`, restart. Going back to 2026.9.4 afterwards needs both a state
  snapshot taken before the upgrade and fresh agent databases: an older binary refuses a
  newer config and a newer schema by design.
- **A stock 2026.9.5 gateway runs your plugins mute on agent turns.** That release ties a
  plugin's runtime side effects to whether its registry is published as the process-wide
  one, and the agent runtime deliberately does not publish its registry — so on an agent
  turn `emitAgentEvent` answers "global side effects disabled", next-turn injection is
  dropped, and run context and session attachments refuse. There is no error, no diagnostic
  and no log line: the turn simply completes having done less than it said. There is also no
  configuration key and no environment variable for it anywhere in that release — the flag is
  settable only by the caller, in code. If you build your gateway image from the
  `openclaw-docker` recipe, the build restores it and nothing is owed; if you run the
  upstream image unchanged, expect plugin-driven behaviour to go quiet on agent turns until
  upstream decouples the two.
- **Voice needs this release.** See the first point above: on 2026.9.5 a browser call is
  gateway-owned, and an Atrium older than 0.84.15 cannot hold one open.

## [0.84.14] — The promised file arrives, and a dead conversation heals itself

Reliability release, corrective throughout. No breaking changes, no new feature. Four
failures that readers reported in their own words, and one credential that should never
have been displayed.

**A file an agent generates now reaches the conversation.** An image, a piece of music or a
video produced by the agent's generation tools is written to its own directory on the
gateway, not to the delivery staging one — and Atrium accepted only the staging directory,
so it dropped the artifact the gateway had just handed it. The bubble showed "voici
l'image :" with nothing under it. Five reports described exactly that ("Image non délivrée",
"manque une partie de la réponse (image)", "Pas de fichier bien que annoncé"). A delegated
agent's file was lost the same way, on a lane that has no second chance to deliver it.

**And when the gateway hands over nothing, the turn says so instead of staying silent.** A
delivery run exists only to pass on one finished artifact; finishing it with no file is a
broken promise, and it now surfaces as one rather than as a reply that reads complete.

**A conversation the gateway no longer has recovers on its own.** When a session vanished
upstream, the gateway's own sentence reached the reader verbatim — including its advice to
type `/compact` or `/new`, commands Atrium does not offer. Every retry then met the same dead
conversation, and an operator had to reset the session by hand. Atrium now drops the stored
session so the next attempt starts a fresh one, and the card explains the situation in the
reader's language without asking for anything.

**A paused credential is named, and never displayed in full.** A turn refused because the
gateway had paused an authentication profile used to produce an empty bubble with no
explanation. It now has its own card, its own anomaly class, and it is deliberately left out
of the automatic retry — the pause applies before the provider is called. The gateway's
sentence quotes the profile itself, and an operator may name a profile anything, including an
email address: that value is masked everywhere it is displayed, and a one-time migration
clears the rows already stored, including feedback, sub-agent reports and archive exports.

**An operator-chosen name can no longer decide how a failure is classified.** These gateway
sentences interpolate values someone configured — a profile id, a provider, a model, an MCP
server name. A profile called after a disk-full message was classified as a full disk, and
one named after an internal retry phrase could buy itself extra re-dispatches. No
classification reads operator-chosen text any more.

**A network cut mid-turn is recognised instead of ending unclassified.** The errno that names
it (a reset, a broken pipe, a name that does not resolve) is often buried in a wrapped cause
the classifier never read, so the turn settled with no diagnosis at all.

## [0.84.13] — The release image, rebuilt on an attested bridge

Maintenance release. No product change from 0.84.12: it carries the same code plus a
re-earned bench attestation, so the versioned image builds.

**The bench attestation matches the shipped bridge again.** 0.84.12 was tagged on a
commit whose gateway-reading sources had changed since the run that attested them, so
the guard that refuses a stale attestation failed the image build. The full live
catalogue was re-run against OpenClaw 2026.9.4 — 14 of 14 scenarios clean, including
the two added for inbound shared-filesystem attachments and for realtime voice
sessions — and the attestation now recomputes to the same digest as the sources.

## [0.84.12] — Voice reaches the right agent, and a refused file says which rule refused

Corrective release. Nothing new to configure. It fixes realtime voice on a gateway
that hosts several agents, stops a delivery that delivered nothing from looking like
an answer, and makes an attachment the bridge refuses say what to fix.

**Realtime voice works on a gateway with more than one agent.** A voice session is
opened against a gateway that derives the owning agent from the session key; without
one it falls back to a single configured agent, or refuses outright when several
exist. Atrium sent no key, so the voice button was dead on multi-agent instances and
would otherwise have answered as an arbitrary agent. Sessions are now opened on the
chat's own agent, on the conversation the thread is using — including while the chat
is switching agents, and after a switch that failed. The composer's current selection
is honoured, so picking another agent and pressing the button talks to that agent. A
call is pinned for its whole duration: a mid-call consult reaches the session you are
speaking in even if the thread moves on, and a right withdrawn during the call
(a revoked agent, talk switched off) ends it instead of answering as someone else.

**A turn that delivered nothing no longer reads as an answer.** A reply whose only
content was a file that never arrived settled as a complete, empty message. Atrium now
recognises that case, says so, and takes it back if the file lands afterwards — the
bubble becomes the real answer rather than a silent gap, and the anomaly and KPI
surfaces no longer count a repaired turn as a failure.

**An attachment Atrium's own bridge refuses is reported as such, not as a gateway
failure.** A shared-filesystem attachment that could not be staged came back as an
upstream error: the instance looked unhealthy, its connection state was overwritten,
and the real fault — a path the bridge declined to write to — was attributed to the
wrong component. Those refusals are now their own class with their own fault domain:
they are recorded against the instance without touching its connectivity, so a
configuration problem no longer erases a real outage or invents one. A file whose name
is too long for the destination gets its own code rather than the catch-all.

**A delivered file sits on its own line, tool cards use the full width, and a file
chip can show its metadata.** A document's first rendered page no longer shares a line
with the file chip; expanded tool activity is no longer squeezed to the width of its
collapsed summary; and a new action on the chip shows the stored file's name, type,
size (with the exact byte count), origin, date and SHA-256. Anyone who can read the
conversation can read its files' metadata — previously the answer depended on who
uploaded the file, so a participant saw "unavailable" while looking straight at it.

## [0.84.10] — The turn answers once, and says why when it cannot

Corrective release. Nothing new to configure: it closes several ways a turn could
answer twice, answer with words from another turn, or end with no cause at all.

**A message sent while the gateway is delivering something else is held instead of
answered twice.** On OpenClaw 2026.9.4, a send that lands while a delivery run is live
— an announce, a background task result, a voice consult — is queued by the gateway as
a follow-up: the client's run receives a bare final, and the real reply comes back under
a run id nothing on the wire ties to the send. Atrium closed that turn empty, retried
it, and the model answered the same question twice. The bridge now holds such a send
while it can see a delivery run live or still finalizing, and then until the gateway
itself reports no active run. The hold deliberately fails open — an absent field, a
failed call, or a 30-second budget lets the send through as before — so it narrows the
window rather than claiming to close it.

**A turn is no longer re-dispatched because something looked like it had been killed.**
A zero-content aborted turn used to be flagged as preempted by a concurrent announce and
automatically re-sent. On the production paths read, no such kill mechanism exists, while
deliberate zero-content aborts do: an interrupt, a rollover, a restart, a deleted session,
a timeout, or a stop from another client. Re-sending those repeated work the user had
stopped. The flag is no longer minted on any gateway version, and an older bridge's flag
is dropped at the ingest boundary during a rolling deploy.

**The gateway's own transcript entries no longer end a turn — nor finish it early.** When
a restart interrupts a running turn, the gateway relaunches it and writes its own resume
prompt into the transcript. Atrium read that as the end of the turn: the anchor matched
nothing, so an answer that was already written sat there while the turn polled out its
deadline and settled as a connection error. That prompt is now recognised and crossed,
but only once the resumed run has answered with an explicit terminal reason — a fragment
mid-run is not an answer. An inter-session entry (a sub-agent announce or settle, a media
or harness completion) ends the turn, and the recovery then returns nothing at all: what
follows such an entry belongs to whatever it started, and delivering it would put another
turn's words in this one. The cost is a delay on those turns, and it is deliberate.

**A storage failure in the gateway's database now has a name, and a full disk is no longer
retried.** When the gateway cannot write its state database, it hands over one sentence and
no code: the error frame carries no field for it. None of Atrium's patterns matched those
sentences, so the turn ended with no class at all — no retry decision, nothing for the
per-cause anomaly plane, and a card titled "Error" above raw English. Worse, a sentence
carrying both a server-error marker and the full-disk wording was read as a transient
provider blip, which IS retried — so a host out of disk space was re-dispatched into the
same wall. There are now two classes, because the answer differs: a busy or locked database
is contention the reader can resend through, while a full, read-only or failing disk needs
an operator. Neither is auto-retried, and each raises its own anomaly cause.

**A writer-claim rebound the stream proves happened before generation is retried again.**
The gateway throws the same error while preparing an attempt and when committing a
transcript after the model ran. Treating every one as mid-turn lost the user's message
behind an error card. The text cannot tell the two apart, but the stream can: a generating
run always emits its lifecycle start first. A rebound on a turn that saw no generation
frame, no known frame loss and no transcript recovery is now retried; the true class stays
on the trace channel.

**A failed attempt is never delivered as the reply.** Since 2026.9.3 the gateway persists a
failed run's partial text as a transcript entry marked as an error, and renders a writer
fence as a user-facing sentence that matched no pattern here. That sentence is now
classified like the raw error it replaces, and an entry marked failed is never read as the
turn's answer — the recovery keeps looking, and settles with its own cause if it finds
nothing.

**A plugin line printed during compaction no longer clears an "overfull" state, and a long
compaction no longer closes the turn while it runs.** OpenClaw reuses one stream for the
compaction verdict and for relaying text printed by a compaction hook; a single relayed
line was read as a verdict. Relays are now inert, and the 60-second finishing grace is
suspended while a compaction is in flight and re-armed when it settles.

**For operators.** Traces now name the 2026.9.4 stop reasons — a gateway restart, a revoked
login and a deleted session no longer look alike in the "other" bucket — and the context
gauge states what actually backs its budget status, and when that is absent. The tooling
that publishes this repository's replay corpus can no longer hand out a pseudonym equal to
another identifier in the same capture, nor let a partial run replace the corpus. Gateway
authentication posture for non-interactive provisioning is documented.

## [0.84.9] — Provisioned gateway posture reaches the bridge

Corrective release for non-interactive OpenClaw provisioning.

**The provision endpoint now persists the authentication posture it accepts.** A
control plane can promote an existing instance from token authentication to
`trusted-proxy` with its requested person-scope policy without rotating the installed
bridge secret. Replaying the same request is a true no-op, while explicitly returning to
token mode removes stale trusted-proxy scope metadata.

The HTTP boundary now validates these provider-specific fields and rejects every unknown
field instead of silently dropping it. Hermes refuses OpenClaw posture fields, and a
person-scope policy cannot be submitted without explicitly selecting trusted-proxy mode.
This closes the mismatch where OpenClaw enforced trusted-proxy correctly while Atrium's
bridge still attempted token-mode WebSocket upgrades and received HTTP 403.

## [0.84.8] — Saying "the provider is busy" instead of "finishing up"

Corrective release. One thing changes for the reader, and it is the thing a rate-limited
turn most needed to say.

**A turn waiting on a rate-limited provider now says so, with a bound.** When OpenClaw
backs off, it retries the attempt, and each attempt closes with the gateway's deferred
terminal — which Atrium read as "finishing up". So a turn that had not yet reached the
model showed a finishing label, repeatedly, while the gateway's own interface showed
"Retrying… 2/10". It now reads as a retry, and carries the count: the wait is bounded and
the reader can see it progressing rather than guessing whether anything is still alive.

The counter is carried, never re-derived. It travels with the phase from the gateway
frame through to the label, and it is written on every phase change, so a turn that
retried twice and then started producing can never still read "2/10". Visible text clears
it in the same database write that stores the text, so the clear cannot be lost on its own;
if the separate clear does fail to land, the next phase event re-sends it once.

**The label ends when the run really resumes.** A resume is what the gateway itself counts
as one — assistant output, a tool call that carries an id and a recognised phase, or a
preamble item. A bare status frame is deliberately not enough: the gateway reports its
`overloaded`, `server_error` and `timeout` back-offs the same way, so treating one as a
resume would announce the end of a wait the provider is still enforcing.

Only a counter the contract allows is shown — whole numbers, one to ten, attempt never past
the bound, and the gateway's own reason — and the check is repeated at the database boundary
rather than trusted from the bridge. A frame that claims a back-off but does not satisfy the
contract is ignored rather than read as a resume.

Nothing else changes: no other phase label, no other provider, and a gateway that never
rate-limits behaves exactly as before.

## [0.84.7] — Deployer provenance, and a corpus that cannot republish what it hides

Maintenance release. Nothing in the bridge, Convex or the web app behaves differently:
no runtime code changed. It states one requirement for anyone building a production
deployer, and it closes a confidentiality defect in the tooling that builds the replay
corpus committed to this repository.

**Building a Convex deployer now has a written provenance rule.** The tag workflow's
version commit is not signed automatically, so it must not be used as a production source
reference. Before building a deployer, verify both the commit signature and the committed
package version; if the release version commit is unsigned, merge the next reviewed change
first and pin the deployer to that verified merge commit. The provenance gate is not to be
weakened to make a build pass.

**The capture anonymiser can no longer hand back the value it is replacing.** Pseudonyms
are numbered (`id1`, `id2`, …) and the minter never compared a candidate with the token it
was standing in for, so an identifier actually named `id1` came out verbatim — and was
counted as pseudonymised, which is what kept it out of sight. The same held for a value
already shaped like the first minted UUID, and for custom tool aliases (`tool_1`). A tool
or an agent can be named that way on purpose, so this was reachable rather than
theoretical.

Minted pseudonyms now step over a collision, tool aliases are chosen disjoint from every
harvested name rather than merely from the one they replace, and promotion refuses to run
at all if it is handed an alias equal to its own tool name — a corpus that looks
anonymised and is not is worse than a refusal. Re-running the anonymiser over the attested
raw capture produces byte-identical output, so no corpus already in the repository was
affected.

The regression suite around this was rebuilt after several of its assertions were found to
pass vacuously: the sweep now covers the reader vocabulary the coverage manifest does not
name, the declared-shape list is pinned so widening it is a review event, and each guard is
proven by neutralisation rather than asserted.

## [0.84.6] — OpenClaw 2026.9.4, qualified rather than assumed

This release qualifies Atrium against the custom OpenClaw image
`openclaw-2026.9.4-r5` and replaces the shared-filesystem hand-off with a
fail-closed delivery boundary.

**OpenClaw 2026.9.4 is now an observed compatibility contract.** The upstream
gateway protocol is vendored with its provenance, declared methods and events are
diffed mechanically, and nine OpenClaw scenarios plus two Hermes scenarios were
replayed against live containers. The checked-in attestation records a GO verdict
for all eleven scenarios. Versions newer than 2026.9.4 remain outside the validated
range and are reported as such instead of being silently treated as compatible.

The update also carries the 2026.9.4 run-family vocabulary, including retry and
task events, without turning unknown frames into guessed product behaviour. Golden
captures are anonymised before they enter the repository, with regression tests
covering the newly observed shapes and preventing identifiers from leaking into the
corpus.

**Shared files now cross one explicit, atomic boundary.** Atrium stages each inbound
file under `.staging/`, validates its type and inode, then publishes it with an atomic
rename into `published/`. A gateway receives only the published directory read-only;
it never sees a partial upload or Atrium's staging area. Symlinks, devices, inode
replacement, traversal and cross-device publication are rejected. The reaper follows
the same boundary and cannot delete a newly replaced file through a stale path.

The deployment preflight enforces the directory topology, ownership and read-only
mounts before startup. Legacy two-root variables are rejected so an installation
cannot appear healthy while the bridge and gateway disagree about where a file lives.
The compose examples and operator documentation describe the same contract.

**Delivery retries remain idempotent.** A retried or resumed run reuses its recorded
delivery state and does not attach the same file twice. The release adds regression
coverage at both the bridge and Convex layers for that behaviour.

## [0.84.5] — Delivering a file that was already lost

Corrective release. 0.84.4 stopped a delegated agent's files from being dropped on
their way to the conversation. It could do nothing for the deliveries already lost,
and this is the missing half.

**An administrator can now deliver files a conversation should already have.** A file
reaches a conversation through a delivery instruction carried on a single event, and
events are not replayed: once one is lost, no later fix brings it back. A user reported
exactly that on 2026-09-09 — a document produced for a meeting the next day, verified
present on the machine that made it, and absent from the conversation that asked for it.
Until now Atrium had no answer for that conversation at all. It does now: an
administrator names the message and the files, and they are attached to the bubble that
should have carried them, exactly as a live delivery would.

The call reports each file as delivered or as not delivered, one by one, rather than
failing as a block — so a partial result is readable instead of hidden. It stops short of
claiming a file is gone: not-delivered can also mean a transfer that could not complete,
and telling someone a document has disappeared when it is sitting there would send them
to make it again. The reason is recorded per file in the platform's own media trace.

Asking twice is safe. A file already attached to that reply is never attached again, and
that check reads the reply itself rather than any process's memory, so it holds across a
restart. "Already attached" means the reader can actually open it: an attachment whose
stored bytes are gone shows nothing in the conversation, and treating it as present would
have made the one tool built to restore a missing file decline the very case it exists
for.

It reaches the bridge the conversation's own instance is served by, resolved exactly as
an ordinary turn is: on a deployment running several instances, one that has no bridge
address of its own is refused rather than sent to whichever bridge the deployment-wide
setting names — that bridge serves someone else's directory.

It does not cover every provider: a conversation served by a Hermes gateway is refused
outright, because its agents write to a different place and the repair would look in the
wrong directory and report a file that exists as undelivered. Naming the limit beats
guessing at a second layout.

It is deliberately explicit. The files are named by the person asking, never guessed:
several conversations share one directory, and inferring ownership there is how one team
ends up with another's documents. The name must be a plain filename — anything carrying
a path is refused rather than cleaned up, and the location is composed by the platform
from the directory of the instance that actually produced the reply, which is not always
the conversation's usual one — and a reply old enough that Atrium cannot say which
instance produced it is refused rather than resolved to the conversation's current one,
whose directory holds someone else's work. Only a finished reply can be repaired: never
a message someone typed, and never a reply still being written. It records who repaired which
message, and counts files without ever writing their names into an audit trail that
administrators of every conversation can read.

**It is administrator-only, and on its own permission.** The obvious choice was the
permission the existing stuck-conversation repair uses — and that would have been wrong:
service accounts hold that one, deliberately, so that an agent can apply the bounded
correction it just diagnosed. This operation adds content to a conversation from a
directory several conversations share, which is a different kind of act, so it has its
own permission that no service account is given.

**And that promise is now actually enforced.** A service account has never been
allowed the administrator role, precisely because it carries every permission. But the
check read the role's NAME: an administrator could create a custom role holding the
"everything" wildcard, assign it to a service account, and hand that key every permission
present and future — including this one. The wildcard now belongs to the built-in
administrator role alone. Custom roles must name what they grant, and a custom role that
already stored the wildcard grants nothing until its permissions are named. Self-hosters:
if a service account of yours relies on such a role, list its permissions explicitly
before upgrading.

**Granting it is a normal role edit.** The permission appears in the role editor under
Chats, so an administrator can create a role that holds it and nothing else. Self-hosters
upgrading: nobody holds it until it is granted — the built-in administrator role does,
by way of holding everything.

**A delegated agent's files now arrive on a custom media directory too.** The fix that
made a delegated answer's delivery reach the conversation recognised only the image's own
outbound directory. An installation that points its agents somewhere else — a supported
setting — still lost every such delivery, and the raw server path appeared in the reply
where the filename should have been. Both now follow the directory the agent was actually
told to write to.

**An attached SVG now reaches the agent instead of vanishing.** Atrium decided how an
attachment travels by asking whether its type began with `image/`. An SVG does — but no
model reads one: it is XML text, not a picture, and the formats a model actually decodes
are PNG, JPEG, GIF and WebP. So an SVG was sent down the path reserved for pictures the
model looks at directly, where it arrived as bytes nothing could interpret, and where it
also left no file on disk for a tool to open. It reached nobody, and nothing reported it:
the agent simply answered that the file was not accessible and asked for it again. On a
shared-directory installation these files now travel as files, which an agent can open,
convert and use. Anything else under `image/*` that a model cannot decode — TIFF, BMP,
HEIC, icons — takes the same route, for the same reason.

## [0.84.4] — What Atrium knew and did not say

Corrective release, found by reading production reports rather than tests. Each item
here is the same failure of a different kind: the platform held the information and
published something poorer, or nothing at all.

**A failure report now carries the cause, not only the headline.** When a turn never
reaches the gateway, Atrium records two different facts: the headline the reader is
shown ("the send failed") and the finer cause the diagnostic flows act on ("the gateway
timed out"). A report submitted from that turn froze only the headline. So the one
artefact whose entire purpose is to be investigated could say that something failed and
never why — and because a report deliberately outlives the message it was filed on, the
cause disappeared for good the moment that message was deleted. Reported in production
on 2026-08-27 and left unanswerable for two weeks: the report said the send failed while
the surviving row, and an alert raised eleven minutes later, both named a gateway
timeout. Reports filed from now on carry both.

**An estimated plan no longer stops one step short of the work it describes.** When a
delegated agent delivers, its plan updates reach Atrium as bare names with no content:
the platform can see that the plan moved, never what it now says. It therefore advances
the last known plan one step per update and labels the progression estimated. That
estimate could be closed out — but only on a turn whose sole activity was the plan
itself, because a delivery turn names a tool without saying whether that tool started
the next piece of work. A turn that delivered its result alongside two ordinary commands
therefore left the card reading "2/3 steps" on finished work, with nothing left that
could ever move it. A reporter said so plainly on 2026-08-23, and they were right.

The question that could not be answered at the turn's end is answered where it is
actually observable: when the conversation's last delegated task finishes and nothing is
running any more, the estimate has ended and the card completes. Two boundaries hold.
A plan the agent published itself is never rewritten — a step it left open is its own
statement about its work, not our guess — and the completed card still says the
progression was inferred, because it was.

**A turn that repeats itself can now be read as one field.** Whether an agent is
making progress or going round in circles looked identical from the outside: the
diagnostic surface listed every tool call one by one, and the shape that separates the
two — many calls over few distinct tools, the same tool back to back, the same tool
erroring again and again — had to be reconstructed by hand from the whole list. A
production turn ran sixty tool calls against an instruction capping it at twenty-five,
finished normally, and nothing reported it. Each message now carries that shape
directly, alongside the counts.

It states no threshold and no verdict. What counts as too much belongs to an agent's own
instructions, so the platform reports what happened and the caller decides. A turn that
called no tool carries no aggregate at all, which is a different fact from a turn whose
tools did nothing.

**And that surface is readable again on a long conversation.** The per-part list is what
made it unusable — one real conversation answered four hundred kilobytes across a
hundred and eighty messages, past what the tools reading it can accept — so it can now
be asked for the aggregates without the list. The default is unchanged: a diagnostic
route never quietly returns less than it did before. The assessment endpoint, which
never read that list, has stopped being sent it.

**A delegated agent's files now reach the conversation.** When one agent hands work to
another, the second one delivers what it produced on its own channel. Atrium watched that
channel but never carried anything off it, so a document produced by a delegate existed
everywhere except where it had been asked for: the gateway's console listed both files, the
conversation showed an empty answer. Those deliveries are now fetched and attached to the
bubble the reader is looking at, exactly as the current agent's own attachments are. Only
an explicit delivery counts — a file merely named in passing is not one, so an agent
reading old notes never re-attaches last week's work.

A document can now be delivered twice, by the delegate's own channel and by the reply that
follows it. It is attached once: a bubble never shows the same file twice.

**A delegated answer is no longer erased on its way to you, and it now says who wrote it.**
When an agent hands work to another agent, that agent's reply becomes the turn's answer.
If its whole reply was a file delivery — the case for anything that produces a document —
the answer arrived empty and the bubble rendered blank. The rule that removes server paths
deleted the delivery lines entirely, which is right on the main agent's own reply, where a
real downloadable attachment takes their place, and wrong for a delegated agent, whose
messages are watched but never turned into attachments. Nothing took over, so nothing was
left. Reported in production on 2026-09-09 by a user who could see both files in the
gateway's own console and none in Atrium: the delivered files are now named in the answer,
still without any server path.

The same answer is also attributed. It used to be rendered exactly like the current agent's
own words, so a reader credited it to the agent they were talking to — the one thing it is
not. A quiet line above it now names the agent that produced it. Attribution survives
whatever kind of session the gateway spawned the delegate on: a delegation running on a
face other than the ordinary one used to be credited to nobody, which is how this one
arrived.

## [0.84.3] — The OpenSSL requirement no longer breaks on good news

Corrective release. The gate 0.84.2 added to the bridge image was correct about what it
demanded and wrong about how it demanded it.

**The bridge image's OpenSSL requirement is now a minimum, not an exact version.** It
asserted the exact release it needed — 3.5.8-r0 — so the day Alpine publishes the next
OpenSSL fix, `apk upgrade` would have installed that newer build and the assertion would
have failed: no bridge image would build at all, releases included. A gate that fails
when security improves is a gate that gets removed in a hurry by whoever is holding a
release. It now requires *at least* the qualified version, which a newer patch satisfies
untouched, and it is expressed with the package manager's own version constraint so the
check and the upgrade are one step rather than two that can disagree.

Nothing about the guarantee is relaxed: an image whose OpenSSL is older than the
qualified version still cannot be built, and the container policy now also refuses a
Dockerfile that *lowers* the minimum — the case an exact-version check could not
distinguish from raising it. Anyone rebuilding the image from source is the one this
affects; the published 0.84.2 image was correctly patched.

## [0.84.2] — The bridge image now proves it is patched

Security release. No behaviour changes: both container images change content, and one
of them gains a gate it never had.

**The bridge image no longer ships a vulnerable OpenSSL.** Its Node base image carries
libcrypto3/libssl3 3.5.7-r0; the runtime stage now applies the Alpine security update
that brings both to 3.5.8-r0. It does more than apply it — it then *asserts* the
installed version, so a build that fails to pick the patch up fails loudly instead of
quietly publishing an unpatched runtime. The same requirement is enforced against the
Dockerfile itself, so the step cannot be dropped in a later edit without the container
policy check refusing it. Operators get this by pulling the new `atrium-bridge` image;
nothing to configure.

**The bridge image is now scanned before it can be published.** Only the frontend image
had a vulnerability gate; the bridge — the component that holds the gateway
credentials — was published unscanned. Its exact release candidate is now built and
scanned on every change, and a fixable critical vulnerability fails the build. Two
images, two gates.

**The frontend image gate now rejects only what can be acted on.** It used to fail on
any high or critical advisory, including advisories with no published fix — which
blocks every release on something no operator or maintainer can do anything about,
and teaches everyone to bypass the gate. It now fails on advisories that have a fix
available. This is deliberately a narrower gate than before, and the narrowing is the
point: a gate that cannot be satisfied stops being a gate.

**Two more advisories out of the frontend image.** The pinned Caddy build moves
`golang.org/x/text` to 0.41.0 and `google.golang.org/grpc` to 1.83.2 — the latter
because 1.83.1, the version the previous release had just upgraded *to*, is itself
affected. Caddy's own release is unchanged; only what it links against moves.

**The frontend image can be built for a different architecture.** Its build stages are
pinned to the machine doing the building and the Caddy binary is cross-compiled for
the requested target, so a self-hoster on ARM can build an x86 image (or the reverse)
without emulating the whole toolchain. Previously the build ran entirely under
emulation, which is slow and, on some hosts, unreliable.

## [0.84.1] — A failure with no name is a failure you cannot fix

Corrective release. One class of failure was recorded without any cause at all, so it
could never be counted, named, or acted on. Found by reading production, not by a
test.

**A turn that ends in error now always says something.** When neither the gateway nor
the failure text named a cause, Atrium stored no cause either — and every surface
that reads one showed "unknown", indistinguishable from a code it simply did not
recognize. Measured in production on 2026-09-08: a delegated report's turn failed
with no cause recorded, while ordinary turns in the same conversation, seconds apart,
carried theirs.

The consequence was quiet and expensive. Per-cause alerting keys on the stored cause,
so these failures fell into the one generic channel that announces a COUNT — "2
stream errors over 15 minutes" — which is exactly the channel the per-cause classes
were introduced to replace. An alert had been open for five days saying how many
turns failed and nothing about why.

They now carry an explicit class saying that nothing reported a cause, which is a
different statement from "the gateway reported an error" and is deliberately kept
apart from it: merging the two would hide the real gap among the walls we already
understand. A turn whose failure text IS its explanation keeps being left unclassed,
so nothing that already told you why now claims otherwise.

The class is never retried automatically: an unexplained failure proves nothing about
whether the work was done — which is also what its message now says. It used to tell
you to send the turn again; it now asks you to check whether the work already happened
first, because a resend can repeat side effects the failure said nothing about.

**A failed delegated report now says WHY it failed.** The alarm for undelivered
sub-agent reports counted them and stopped there — "3 deliveries failed over 15
minutes" — while the cause was read only for ordinary turns. It now carries its
dominant cause, in the alert's own sentence and in its evidence, the way the dispatch
alarm already did. Same alarm, same threshold, nothing new to configure.

**And that alarm now leads somewhere.** Every detector alert reached an administrator
with no way to open the failing turn: the sample it recorded never made it onto the
row the interface reads its link from. A count with no cause and no link is not an
alert, it is a rumour. The link is there now, and it points at a trace of the cause
the alert names — not simply the last failure in the window, which could be a
different one entirely.

**The trusted-proxy install example no longer says `/32` for an IPv6 address.** An
operator copying that block on an IPv6 deployment would have trusted 2^96 addresses
instead of one host — every one of them then able to assert who a request is for. The
block now shows both forms, with values that stay valid when you substitute your own.

## [0.84.0] — One person, one gateway profile

A deployment that authenticates people through its own identity provider can now
tell each gateway to know them by the same name Atrium does. Nothing changes for a
deployment that does not ask: the setting defaults to what every instance has always
sent, and the send body is byte-identical. No breaking changes.

**Choose the name a gateway learns, per instance.** Settings → Instances →
*Modifier l'instance* → **Name presented to the gateway**, shown under trusted-proxy
authentication. Left alone, the gateway knows each person by Atrium's own stable
key, exactly as before. Set to the email address, it knows them by the address the
identity provider verified.

That second choice exists because a gateway profile is keyed by the exact string it
is handed. A deployment that puts an identity proxy in front of the same gateway —
Authelia, Keycloak, Authentik — already hands it the person's address when they open
the gateway's own interface, while Atrium handed it a different string for their
conversations. Same human, two profiles, two session lists, and nothing anywhere
said so. Now they can agree.

Per instance, because deployments in one Atrium are not alike: a gateway sitting
behind nothing and a gateway behind single sign-on each state their own answer.

**Conversations do not move when you change it — and the change applies to the ones
started afterwards.** The gateway session key is built from Atrium's key whatever the
name says, so switching the setting does not orphan a single history. What it also
does not do is re-attribute conversations that already exist: a gateway records who
created a session and keeps that record for the session's life. Set the naming while
a deployment is young; the setting's screen and
[the identity guide](docs/GATEWAY_IDENTITY.md) say what it costs to set it late.

Every path that opens a person's connection — a turn, a patch, a reset, a
compaction, a message to a sub-agent — now derives the name the same way, so a
person cannot end up named one way or another depending on which action happened to
open their connection first. Two of those paths did not, until this release.

**The address is the one their provider states today.** Atrium keeps a second,
deliberately stable copy of each address for display; naming a person to a gateway
by that copy would have handed it an address they no longer have, and recreated the
duplicate profile the setting exists to prevent — for exactly the people whose
address changed, silently.

**An address the identity header cannot carry no longer silences the person who has
it.** That header takes printable ASCII; an internationalized address like
`josé@example.org` is valid everywhere else and is accepted at sign-in. Handing it
straight to the gateway failed the connection, so every turn that person sent
returned an error — caused by a setting flipped on a screen far away, and reported
nowhere near it. They are now named by their Atrium key instead, which is said in
the bridge log: they keep a separate gateway profile, and they keep working.

**A sub-agent interaction with no routing is refused instead of connecting as
nobody.** That request used to substitute empty values, which builds a gateway
session belonging to no one on a gateway that attributes by exactly that string. It
now answers 400.

**An edit that says nothing about the naming no longer undoes it.** An instance
updated by a caller that predates this setting — an older client, a provisioning
script — silently reverted to naming people by the Atrium key, handing every one of
them the second gateway profile the setting exists to merge. Saying nothing now
preserves it; asking for the key back is still an explicit choice.

**The upgrade step 0.83.0 documented can now actually be performed.** The command
that release gave for the one-time profile backfill answered `Unauthorized:
authentication required` — `npx convex run` establishes no signed-in user, while the
function required an administrator. There is now an entry point the CLI can call
(`admin:backfillProfileEmailLowerCli`), and the documentation points at it. If you
were told to run the backfill and could not, this is why; run it now.

## [0.83.1] — The upgrade step now finishes what it says it finished

Corrective release for the one-time backfill 0.83.0 asks an existing deployment to
run before it adds a second sign-in provider. Nothing else changes.

**The backfill could report itself complete while leaving people behind.** It read
the same first page on every call, so profiles beyond it were never given the
lowercased address the duplicate-account guard reads — and it answered "nothing
left" all the same. Following the documented step to the letter, an operator would
watch it finish, open the new provider, and the people it had not reached would be
neither recognized nor refused: they would silently receive a second account beside
their first, which is the single failure the release exists to prevent.

It now walks the whole table with a cursor and reports `isDone` instead of a count
taken from one page. The documented procedure changed with it: call it again with
the cursor it returns, until it says it is done. A profile with no address at all —
the development sign-in creates them — is stepped over rather than stalled on, which
is what made the old version report completion on a deployment that had them.

If you already ran the previous version, run this one: it is idempotent, and it will
finish the rows the first pass could not reach.

## [0.83.0] — Sign in with your own single sign-on

A deployment can now delegate sign-in to the identity provider it already runs, and
a bridge can sit beside an identity proxy in front of its gateway. Nothing changes
for a deployment that configures neither: providers are chosen by which credentials
are set, several can be live at once, and a deployment that sets none of the new
ones is byte-for-byte the one that shipped before. No breaking changes.

**Sign in through your own SSO.** Set an issuer, a client id and a secret, and the
sign-in screen offers it — Authelia is the case this was written for, but the shape
is the standard OIDC one, so Keycloak, Authentik and Zitadel work the same way. A
deployment can keep Google for one crowd and its own SSO for another; they are not
alternatives.

People do not lose their account across the move, and never end up with two. A
sign-in whose verified email matches an existing one is recognized as the same
person, so somebody who signed in with Google yesterday keeps their conversations
after the deployment adopts SSO. When it cannot be matched, the sign-in is REFUSED
with a message naming what to do — sign in the way you did before — rather than
quietly provisioning a second account beside the first.
Adopting SSO therefore never silently splits somebody in two, which is the failure
that would be discovered weeks later.

Both of those rest on the address, which is why the provider is strict about it: it
requires the issuer to state it as verified, refuses a username claim in its place,
and normalizes case and spacing before comparing. A directory administers an
address; an issuer with self-service profiles lets its own users type one, and this
email is the key that decides which account a sign-in reaches. A deployment that predates
this release runs one idempotent backfill before opening a new door — the release
notes for operators say when and why — after which addresses stored in any case are
recognized too.

Configuring only part of the trio disables the provider and now says which piece is
missing, instead of leaving an empty sign-in card to explain itself.

**The Microsoft button is back.** The provider could be configured and reported as
enabled while the screen rendered nothing for it, so a deployment set up for
Microsoft alone showed an empty card — no button, and not even the "no sign-in
method configured" notice, precisely because a method *was* configured. Both new
buttons carry the app's own surface in either theme.

**A bridge can run beside an identity proxy.** An instance using per-user identity
now states the scheme and host it reached its gateway on, alongside the identity it
already sent. A gateway configured for a real reverse proxy requires those headers
on its HTTP surface — measured: the WebSocket connect is admitted without them and
the media route answers 401 — so a bridge that omitted them would connect, run turns
normally, and silently lose every outbound file. Instances on a shared token send
nothing new.

## [0.82.1] — A feature that never worked, withdrawn

Corrective release. One capability is removed because a live gateway proved it can
never work from a bridge, and the defect that had been hiding that is fixed. Nothing
changes for naming somebody inside Atrium, which was never affected.

**Naming somebody no longer tries to tell the gateway.** 0.81.0 shipped a capability
that forwarded a mention to OpenClaw's own inbox on instances using per-user
identity. A live send, with a real gateway profile on both sides, answered:

> Human mentions require a signed-in Control UI chat. Remove the selected mentions
> to use this mode.

The gateway accepts human mentions only from a signed-in Control UI chat, and a
bridge is not one under any configuration or any authentication mode — upstream says
as much in its own words: *custom WebSocket clients are not Control UI sessions*.
Worse, the refusal rejects the WHOLE message, so the person's turn would simply never
have run. The forward is withdrawn rather than attempted, and the capability no longer
appears in what an instance reports it can do.

Naming somebody inside Atrium is untouched and always was: the person is notified, the
name is highlighted in the message, on both authentication modes. What is gone only
ever mattered to somebody who also works from OpenClaw's own interface.

**A request field the bridge was given is no longer dropped in silence.** The bridge
rebuilds each incoming request field by field, and mentions were not among the fields
it copied — so they were discarded before anything could act on them. That is why the
capability above appeared to work: nothing was ever forwarded, so the gateway never
got the chance to refuse. The parser now carries the field, validating each entry and
dropping only what is malformed. Fixing it alone would have turned a dormant feature
into a turn-killing one, which is why both land together.

**Three places that used to fail in silence now say what they did.** The bridge
reports when it forwards a mention and not only when it gives up; the dispatch says
when it drops one because the composed text cannot be measured. Every outcome on that
path is now named in a log, which is what made the defect above findable at all.

## [0.82.0] — What per-user identity costs, and who decides

Two things an instance running on per-user identity could not do, and the reason it
could not do them. One was a defect and is fixed; the other is a trade-off and is now
a setting. No breaking changes, and nothing changes for an instance on a shared token.

**A reply can hand back a file again under per-user identity.** An agent that answers
with a file — a report it just generated, an export, anything written on the gateway
host — delivered the text and dropped the file, with no error anywhere: not in the
conversation, not in the gateway's log. The bridge fetches such a file in two steps,
and the second one, the actual download, went out naming nobody. The ticket the first
step obtains authorizes the READ; it does not say WHO is asking, and a gateway that
resolves a profile per person refuses any request that names nobody at all. The
download now states the same identity as the probe before it, and still goes out bare
on a shared token, exactly as it always did.

**An instance chooses how much authority a conversation carries.** Settings →
Instances → *Modifier l'instance* → **Authority of a conversation**, shown only under
per-user identity. *Capped* — the default, and what every instance did before this
release — keeps a conversation's connection below the gateway's admin scope, because a
client holding it reads every session on the gateway. *Full* hands it the paired
device's whole grant.

The choice is not decoration. The gateway builds the AGENT's tool list from the scopes
of the connection that asked for the turn, so the ceiling reaches past the operator and
takes tools away from the model: managing a cron from inside a conversation stops being
possible, and the agent quietly does something else instead of saying so. Meanwhile the
ceiling only bounds anything once the gateway defines roles — without them every profile
already sees every session, so it costs those tools and protects nothing. Which side of
that is right depends on the gateway, so it is stated per instance rather than decided
here. Managing crons from Atrium's own screens is unaffected either way.

**The guide says what the mode actually costs.** `docs/GATEWAY_IDENTITY.md` claimed the
gateway's file sandbox began applying under a named identity; measured against gateway
2026.9.2, that is false — it behaves identically under both modes. It also listed
outbound media as a limitation to weigh, which it no longer is. Both are corrected, the
new setting is documented with the rule for picking a side, and the reason it is a
setting rather than something the bridge works out for itself is written down: the
gateway announces no role policy when a connection opens, and the ceiling is decided
before the connection exists.

## [0.81.1] — Long labels stay inside their box

Corrective release. One user-visible defect, fixed at the component rather than
at the screen that showed it. No breaking changes.

**A dropdown no longer spills its selected value past its own border.** Almost
every select in the app pins a width, chosen when the English label fit; the
component's own "grow to fit the content" rule loses to that pinned width, while
its "never wrap" rule still holds — so the value had no way to give way, and a
label longer than the box ran out through the border and pushed the chevron
outside it. Selected values now shorten with an ellipsis instead. The fix is in
the select itself, so it holds for all sixty-one of them and for whatever a
future translation is long enough to break: a French label is routinely half
again as long as the English one a width was sized for, and no width can be
trusted to fit in a locale nobody reviewed.

**The per-user identity guide states what the mode actually costs.** It claimed the
gateway's file sandbox began applying under a named identity; measured against
gateway 2026.9.2, that is false — the sandbox behaves identically under both modes.
What does change is outbound media: a reply pointing at a host file delivers that
file under a shared token and delivers nothing under a named identity, with no error
anywhere. Managed media, such as a generated image, is unaffected. The guidance now
says so, because it is the one behaviour worth weighing before switching an instance.

**The instance sheet's four dropdowns follow the column they sit in.** Technology,
transport, stream transport and gateway authentication were each pinned to a
width narrower than the panel; they now match the text fields above and below
them. The gateway authentication choice also drops a parenthetical that the hint
directly beneath it already said better, so the option reads in full rather than
being cut short.

## [0.81.0] — Naming somebody in a conversation

Group conversations gain mentions, and a capability can now depend on how an
instance authenticates rather than only on its gateway version. No breaking
changes.

**You can name somebody in a group conversation.** The composer offers the people
in the room; picking one inserts their name, and that person is notified in
Atrium with a link straight to the conversation. The name is marked in the
message, more strongly when it is you. A message stores its mentions as SPANS of
the text rather than as a name to be searched for again later, so a rename, two
people sharing a display name, or one name contained inside another cannot change
what a past message meant. The affordance is absent from a solo conversation —
there is nobody to name — and a mention never grants access: it names someone who
is already in the room.

**A capability can now depend on how an instance authenticates, not just on the
gateway's version.** Mentions are the first. Naming somebody means naming a
gateway user profile, and a shared-token gateway has exactly one profile for
everybody, so the newest gateway in the world still cannot carry a mention there.
An instance in per-user identity mode forwards mentions to the gateway's own
inbox, so they also reach somebody working from OpenClaw's interface; a
shared-token instance keeps the Atrium-side notification, sends nothing, and says
so in the composer rather than offering something that could only be refused. The
per-instance capability report carries the authentication mode, so a client works
out what it may offer without knowing how the instance is configured. The same
mechanism is available to any future capability that needs more than a version
number.

**Agent discovery repairs itself instead of waiting for a click.** A bridge that
restarts can come back without an instance's credentials resolved; it then serves
nothing under that name, and every poll fails identically. The two-minute cron
kept replaying the same call, so an instance stayed in error until somebody
pressed *Sync now* — which differs in one respect: it asks the bridge to
re-resolve its credentials first. The cron now does the same, but only on the
poll that follows a failure, so a healthy deployment makes no extra request.
Observed in production: thirty-eight minutes and roughly nineteen identical
retries across two instances, then one manual sync fixed both instantly.

**The gateway identity guide states which capabilities the mode turns on.**
`docs/GATEWAY_IDENTITY.md` now carries that table alongside the two gateway
behaviours that change with the mode, so the decision to switch an instance is
made from one page.

## [0.80.1] — You can see which identity a turn ran under

Observability and documentation release for the two capabilities 0.80.0 added.
No breaking changes.

**A turn now says who the gateway thought sent it.** Per-user identity made a new
question possible — *this session is attributed to the bridge rather than to a
person, why?* — and answering it meant correlating by hand. Every dispatch trace
now carries the instance's authentication mode, the gateway identity the turn ran
under, how many people share the conversation, and whether the turn came from
someone who does not own it. The chat assessment reports the mode and the
participant count beside its verdict, so the diagnosis starts there rather than
in a trace search. All of it is counts, flags and a stable key: no message text,
no names, no addresses.

**A bench attestation names the authentication mode it covers.** The bridge takes
genuinely different paths per mode — identity headers on the connection, a
separate administrative connection for the calls that need it — so a run that
passed said nothing about which of the two it exercised. It does now, reported by
the bridge itself rather than read from the bench's own configuration, and a
guard refuses an attestation that stays silent about it.

**A participant can take a group conversation out of their own sidebar.** Hiding
a chat was a property of the chat, so one person tidying up would have cleared it
from everybody's sidebar. Each person's choice is now their own, and the owner's
is still theirs.

**Switching an instance to per-user identity has a written procedure.**
[docs/GATEWAY_IDENTITY.md](docs/GATEWAY_IDENTITY.md) states what the gateway must
be configured with, the two gateway behaviours that change with the mode — its
Control UI loses the token it used to open with, and its file sandbox starts
applying to agents that write outside their workspace — and how session isolation
and sub-agents interact today. Read it before switching; both consequences are
easier to check beforehand than to diagnose after.

## [0.80.0] — Conversations with more than one person in them

Feature release. No breaking changes, and both new capabilities stay off until
you turn them on.

**A conversation can now have other people in it.** Open any chat and its header
says who is in the room; the owner adds a colleague from there and the
conversation appears in their sidebar. They read it, watch it stream as it
arrives, and write in it — and each turn keeps its author's name above it, so a
thread with three people in it still reads as a conversation rather than a
transcript with no speakers. The owner keeps the conversation: renaming it,
moving it, changing its agent, resetting it, exporting it and managing the roster
are theirs alone. A participant converses, and can leave.

**Being invited into a conversation is not a grant.** A participant who is not
entitled to the conversation's agent can read it but not write in it, and the
composer says why instead of failing on send. The reverse holds too and matters
more: if the OWNER loses that entitlement, the conversation is read-only for
everyone in it, so adding someone can never route around an administrator's
revocation. The agent, for its part, still sees a single conversation with a
single person — its gateway has no notion of several humans in one session — so
the shared thread is Atrium's, and nothing about it is delegated upstream.

**A gateway can now see one profile per Atrium user instead of one shared
operator.** Set per instance, in the instance's own settings: *Gateway
authentication* stays on **shared token** — what every deployment has today,
unchanged — or moves to **trusted proxy**, where the bridge names the person
behind each connection. The gateway then keeps a durable profile per person, the
sessions it records carry whoever actually had the conversation, and its own user
list names them. With gateway roles configured on top, a person stops seeing
another person's sessions from the gateway's own surfaces — the Control UI, the
CLI, any other client — which Atrium could not enforce before, because every
connection looked like the same operator. Atrium's own isolation between users is
unchanged and was never based on this.

**Two things change on the gateway when you switch an instance to per-user
identity, and both are worth checking first.** A gateway in that mode holds no
shared token at all — the two are mutually exclusive upstream — so anything that
used one to get in, its Control UI in particular, needs another way. And its file
sandbox starts applying: with a shared token the connection *is* the gateway
owner and bypasses `tools.fs.workspaceOnly`, while a named identity does not, so
an agent that writes outside its workspace — into a shared media directory, for
instance — stops being able to. Look at the instance's `tools.fs` before the
switch, not after.

**Sub-agents and full session isolation do not yet coexist.** Measured on the
live bench: with gateway roles set to hide other people's sessions, a sub-agent's
session is created by the agent rather than by the person who asked for it, so
the parent no longer receives its events and delegated work stops appearing in
the conversation. Per-user identity on its own is unaffected — the whole
catalogue passes with it, sub-agents included. Until upstream changes, an
instance chooses: identity without the role boundary, where everything works and
Atrium keeps isolating conversations itself, or the role boundary together with a
required sandbox, which restores the link at the cost of forcing sandbox
isolation on every new session.

## [0.79.0] — OpenClaw 2026.9.2 is supported

Compatibility release. No breaking changes.

**Gateways up to OpenClaw 2026.9.2 are supported.** The validated ceiling was
2026.9.1; an instance on 2026.9.2 ran with its version reported as beyond
support. It is now inside the range, on the same rule as every version before
it: declared supported only after a full live bench run exercised it end to end,
with the record of that run naming the exact bridge code it covered. The
contract of the new version is vendored and every new schema, field and event
family it introduces is classified — including the multi-user surface it adds
(mentions, session participants, per-person model accounts), which is recorded
as not yet adopted rather than silently unread.

**A message the gateway refuses because its identifier was already used for
different content gets its own explanation.** Since 2026.9.2 a gateway binds
each send to the content it was first sent with, and refuses the same
identifier with other content while the first turn keeps running. Atrium used
to show that refusal as a malformed request and offered nothing to do. It is
now named for what it is, is never retried automatically — a retry would start
a second turn beside the first — and tells you to check the conversation before
sending the new content as a new message. In practice this is rare: it needs a
send whose acknowledgement was lost and whose retry composed a different text.

**The web application's image no longer ships a known high-severity
vulnerability.** The static server it embeds pinned a gRPC library that
the current vulnerability database rates high; the pin is raised to the fixed
release, and the tracing library beside it is raised to its fixed release at the
same time, so the next database update does not send you back here. The image
build verifies the versions it embeds.

## [0.78.1] — A model you add to the gateway shows up on its own

Reliability release for the model picker. No breaking changes. Shipped as
0.78.1: the 0.78.0 tag published the web application but not the bridge image,
so this is the first version where the whole set is available.

**A model added to the gateway's configuration now appears without a restart.**
Atrium asked the gateway for its model catalogue once, when a conversation opened
its connection, and kept that answer for the life of the connection — which
outlives the conversation by fifteen minutes and, on a busy instance, means until
the bridge was restarted. A model added to the configuration afterwards was simply
not there to choose. Atrium now follows the gateway's own notice that its
configuration changed, and the picker of every open conversation catches up within
a second or two, with nothing sent and nothing restarted. A notice the gateway had
to drop because the connection was slow is caught as well, on the next thing that
conversation does.

**A momentary failure no longer empties the model list.** When the catalogue could
not be read — the gateway reloading right after a configuration change is the
ordinary case — the picker went blank, said nothing, and stayed that way until the
bridge restarted. The last list that worked is now kept and offered while the
request is retried. An answer that offers no model at all is treated the same way,
because that is what a provider still warming up looks like: a list from a minute
ago that you can still choose from beats an empty one.

**A conversation routed to another agent no longer shows the previous agent's
models.** Each agent's catalogue is now recorded with the agent it belongs to, so
a conversation that moves starts from the new agent's list — and shows no list at
all, rather than a misleading one, if that agent's catalogue cannot be read yet.
An answer that arrives late, after the conversation has moved on, is ignored
instead of overwriting what is on screen.

**The model picker keeps one shape.** It was a row of buttons up to four models and
a drop-down beyond, so adding a fifth model changed the control under your hand. It
is a list now, at every size. The reasoning and speed controls stay button rows,
and fall back to a list if a gateway ever offers more levels than a row can hold.

**Gateway messages Atrium has never seen are now named.** The gateway sends a
second family of messages that it never declares when a client connects — the
configuration notice above is one of them. Atrium now vendors that second list for
every supported gateway version, records what it does with each family, and reports
by name anything arriving that neither list covers. An operator reading the
compatibility panel sees a gateway that has outgrown this build, instead of silence.

## [0.77.0] — Newer gateways, and a file delivery that no longer breaks the chat

Atrium now runs against OpenClaw gateways up to 2026.9.1. Most of this release is
what that upgrade path turned up on the way.

**Gateways from 2026.8.1 to 2026.9.1 are supported.** The validated ceiling was
2026.7.1, so anything newer ran with version-gated features switched off and its
capabilities reported as unknown. Those instances now get the full set. A version
is only declared supported once a live bench run has exercised it end to end, and
the record of that run names the exact bridge code it covered — so raising the
ceiling can no longer rest on a run of something else.

**On 2026.8.1 and 2026.8.2, Atrium stops asking the agent to deliver files.** On
those two gateway versions a delivered file is written into the conversation in a
form the gateway itself cannot read back: every later turn in that session fails,
permanently, and only a new chat recovers it. Atrium was the one asking for the
delivery, so it no longer does — the turn still runs and still answers, it simply
does not carry the instruction that breaks the session. An instance whose image
carries the upstream fix can be attested by its operator, which restores delivery
for that instance alone. The admin panel marks such a gateway with a **defective
version** badge instead of showing it as supported.

**A scheduled job the gateway switched off now says so.** Gateways from 2026.8.1
can auto-disable a job after repeated failures while it still reads as enabled.
The list showed it as active and the calendar kept drawing future occurrences for
a job that would never run again. It now has its own **auto-disabled** state, and
the calendar stops promising runs that are not coming.

**A turn whose ending the gateway lost is explained, not silently retried.** When
another write takes the session mid-answer, the gateway cannot record the end of
the turn. Atrium used to treat that like a conflict from before the work started
and replay it — repeating whatever the turn had already done. It now says what
happened and leaves the decision to you, because the turn had already begun
acting.

**A background task no longer keeps the chat busy after it has finished.** The
gateway's own word for a completed task was not recognised, so a finished task
went on looking active: the indicator stayed up and later messages queued behind
it until a deadline expired. A task that ended is settled — unless its report is
still on its way, in which case the chat rightly keeps waiting.

**Handing work to a sub-agent no longer costs a minute and a half.** When the
gateway declared a hand-off and said nothing more, Atrium waited out the delay it
keeps for an answer that never came, then treated the turn as empty and retried
it — repeating the sub-agent's work. The hand-off is now recognised for what it
is, and the turn ends when it ends.

**The checklist on screen is the current one.** Plan updates carry the moment the
gateway produced them, so a write that had to be retried can no longer bury a
newer checklist under an older one.

For operators: a new `OPENCLAW_ATTACHMENT_FIX_ATTESTED` setting (Compose and Helm)
declares which instances run a patched 2026.8.x image, and the same attestation
exists per instance in the admin panel — both are needed to restore file delivery
there. Nothing else in this release requires action.

## [0.76.0] — Reply to several passages, and choose what the sidebar carries

Two things the interface would not let you do, both of them small refusals you
had to work around.

**A reply can now quote more than one passage.** Picking a second passage used to
replace the first, so a message could only ever point at one thing — the answer
came back about a passage you had abandoned. Each passage now waits in the
composer as its own chip, in the order you picked them, and each is removed on
its own. The agent is told it is answering several passages rather than one, with
the excerpts kept apart so two of them are never read as a single quoted
paragraph. A message quoting one passage is composed exactly as before, down to
the byte.

**A passage that vanished no longer costs you the rest.** If one of the answers
you quoted was deleted or regenerated while you were writing, the message is
refused — sending fewer passages than you chose would answer a question you did
not ask — but only that chip is dropped, the others come back, and the composer
says which went and why. Every stale passage is named at once, so the selection
clears in one attempt rather than one per passage.

**The composer refuses a quote it knows the send will reject.** The limits on how
many passages a message may carry, and how much text they may total, are now the
same on both sides. Before, the composer accepted a selection the server would
turn away — and the turn failed with the whole selection lost.

**Root folders can be taken out of the left sidebar.** Conversations already had
this; folders at the root did not, so every one of them was permanently in the
bar. A folder removed from it is not removed from anything else: it keeps its
conversations, opens by its own page, and is still somewhere you can move things
to. Only root folders can be, deliberately — a folder inside another already
disappears when its parent is collapsed.

**There is always a way back, without a trick.** Remove every root folder and the
bar still lists them, ready to be put back. The folder's own page says it is out
of the bar and offers the same, so arriving there from a link or a breadcrumb is
enough. Neither route depends on the other, and neither depends on creating a
new folder to reach the settings.

Two notes for operators. Archives now declare **format version 3**: an older
Atrium refuses one at the manifest instead of failing partway through an import,
and this version still reads archives from versions 1 and 2. And an instance
that customized the *quote reply* prompt keeps its own wording at any number of
passages — the settings page now says so, because the wording it replaces exists
in two forms.

## [0.75.3] — The send button also survives the voice controls

0.75.2 kept the send button inside the composer, but only counted the controls
that are always there. The dictation button, the talk pill and the held-input
chip sit in the same row and appear as they are used, and with them mounted the
right-hand side could still grow past the frame and push send out — the very
defect, in the state where it is hardest to notice.

The rule no longer lists what to hide. Everything on that side may compress to
nothing, and only what must survive refuses to: the send button, and the
microphone while it is recording. A control added there later is covered without
anyone having to remember this.

One ordering detail turned out to matter. Once the right side was allowed to
give way at all, the layout reduced both sides in proportion — so the left still
held its labels while the right was squeezed past its own controls. The order is
now explicit: the left gives up everything it has before the right gives up
anything.

Nothing on that side compresses any more. A control is shown whole or stepped
out — squeezing produced two quieter problems at once: a control reduced to a
sliver stayed reachable by keyboard while being impossible to see or hit, and a
shrunken container clipped its own right edge, which on the talk control is the
hang-up button. The voice controls step out together, and a running call keeps
its indicator and its buttons while only the wording goes.

Measured with the voice controls in place, the send button stays inside the
frame down to widths no real window produces.

## [0.75.2] — Keeping the send button inside the composer

Widening the side panel pushed the composer's send button out of its own frame:
the control that sends the message ended up drawn on, and past, the border. The
labelled controls on the left — the tools toggle, the agent name — refused to
give up any width, so everything to their right was shoved out of the box.

Two rules now hold, and they are deliberately independent. The left side always
yields; the send side never does. Losing that button is not a cramped layout, it
is a composer that cannot send, so it is the one thing that never moves.

What gives way does so in order, and only as far as needed: first the word
"Tools", then the agent's name beside its avatar, and — only on a composer
narrower than a phone — the auxiliary icons. Each control keeps its position,
its tooltip and its accessible name; only the visible text steps aside, so a
screen-reader user loses nothing at all. The microphone is excluded from that
last step while it is recording: it is the only built-in way to stop a dictation,
and a live microphone with no visible control would be worse than any layout
defect.

The collapse is decided by the composer's own width, not the window's. The same
window holds a wide composer or a narrow one depending on what the side panel
takes, so a window-based rule could not tell the difference — which is precisely
how the defect was reached.

## [0.75.1] — Exporting a conversation that has actually been used

Exporting failed on any conversation carrying more than two hundred tool calls,
reasoning blocks or attachments on a single message — which is most of them once
an agent has done any real work. The archive introduced in 0.75.0 therefore only
succeeded on conversations that were nearly empty.

The cause was a limit the platform enforces and the test harness does not: a
single function may run only one paginated read. Walking a conversation's
messages and then each message's own rows is two, so every export of a real
conversation threw — while the tests stayed green. Both walks now advance
without pagination at all, so the limit cannot be reached rather than merely
being avoided.

Nothing was lost quietly in the process: a conversation of two hundred and fifty
parts exports as two pages of two hundred and fifty-four rows between them, the
boundary falling inside a single message and resuming exactly where it stopped.
Had the fix traded the error for a silent truncation, the export would have
succeeded while dropping the overflow — the worse of the two failures.

A check now refuses any paginated read placed inside a loop, since that is the
one shape the platform cannot accept and the harness cannot see. It found two
older places doing the same thing — the anomaly heartbeat's tally and the
feedback report listing — which are recorded rather than fixed here; each will
fail the same way once one page stops being enough, and each needs its own
change.

## [0.75.0] — Taking a conversation with you

A conversation, or a whole folder of them, can now be exported as a single file
and read back into another Atrium — or into the same one, as a copy. The file
carries the exchanges, the attachments, the delegations and the documents, and
opens in any unzip program.

**What the file does not contain is deliberate, and it says so.** A manifest
inside every archive lists what was left behind and why, because an export
silent about its omissions reads as complete: months later, nothing would
distinguish a conversation that carried no attachments from one whose
attachments were dropped. It also lists what an import rewrites — a turn that
was still live becomes finished, display order is re-based, attachments are
re-uploaded — so a reader is never left believing they are looking at an
untouched original.

**Provider sessions stay behind.** A conversation's live link to the gateway
that served it is not part of its history, and replaying one elsewhere would
present a key that gateway never issued — on an instance that merely shares a
name, which is the common case rather than the exotic one.

**An import trusts nothing in the file.** Everything belongs to whoever performs
the import, never to whoever the archive names. Attachments are stored afresh
from bytes that import uploaded itself. And an import that fails partway undoes
itself, including the attachments it had already sent, rather than leaving a
folder of conversations nobody can name.

**Agents are reattached only where that means something.** An archive from this
same deployment can restore which agent answered — if that agent still exists
and the person importing may use it. From anywhere else it cannot, so the
conversation arrives unattached and each reply keeps the NAME of the agent that
wrote it. Without that name a reply would silently read as coming from whichever
agent the conversation is later bound to.

**Where it appears.** Export sits in the menu a conversation or a folder already
has. An archive dropped on the sidebar lands at the root; chosen from a folder's
own menu, it lands inside it. A transfer says what it is doing and counts the
attachments as they move, because a folder of them takes long enough that a bare
spinner reads as stuck.

Two limits worth knowing. An archive is assembled in the browser, so a very
large one is refused rather than allowed to exhaust the tab. And on a
conversation of more than two hundred messages, a follow-up that was queued
mid-turn can keep its old place relative to the reply it came after; the
manifest says so, and settling it needs a change of its own.

## [0.74.4] — Refusing to say a rotation is safe unless it is

Before an operator rotates the shared credential a gateway was enrolled with, a
bridge can now be asked whether it has genuinely stopped using it. The question
is answered over an internal, authenticated endpoint; nothing in the interface
calls it yet, so what ships here is the proof, not an operator workflow.

What it takes to answer yes is deliberately narrow. The gateway must have issued
a per-device token; that token's value must differ from the enrollment
credential; and it must authenticate against the gateway on a connection of its
own. A gateway that hands the enrollment secret straight back — which it is
allowed to do, and which still legitimately marks that value as this device's
token — is refused, because the shared secret is plainly still in use. So is a
credential that has come back round to the enrollment value after moving away
from it: the check compares against that value rather than remembering having
once left it, precisely so a re-issued older token cannot pass. And so is an
unknown gateway, a Hermes one, a failed connection, or a gateway registered while
already paired — the enrollment value is then not knowable to the bridge at all.
Every refusal names its own cause.

The connection has to end holding the credential it started with. A gateway may
hand back a second token part-way through and keep the connection it already
has, which would leave the stored credential one no connection ever
authenticated with; a conversation or an agent listing running at the same
moment can move it too. So the proof reconnects with the new value until it
stops moving, and refuses — rather than chasing — a credential another writer
keeps replacing.

And it answers from what the platform has stored, not from one process's memory
alone. What a restart reads is the stored credential, so a proof that consulted
only local memory could report ready on a value the platform never recorded. A
bridge that cannot read the stored credential says so instead of attesting, and
so does one whose platform still files that credential as an enrollment
credential — believing locally that it is a device token is not what governs a
rotation.

What it does NOT establish, and should not be read as establishing: that every
bridge process serving this gateway has stopped using the enrollment credential.
The answer covers the process that gave it. A deployment running more than one
bridge for the same gateway can have a second process still holding the old value
in memory, and rotating would stop that one from reconnecting. Proving it for all
of them needs a durable acknowledgement from each, which this release does not
add — so treat the answer as covering one bridge, and rotate a multi-process
deployment on the strength of a restart rather than of this endpoint.

Two consequences worth knowing. A bridge restarted since its credential was
issued cannot tell a genuine device token from an echoed one — only the platform
holds both values — so it refuses rather than guesses. And a proof already
running for a gateway is not started again in parallel, because answering the
question opens connections and can itself replace a credential.

Separately, a credential provenance this bridge cannot read no longer takes the
gateway out of service. Provenance is metadata: the token, the identity and the
address are untouched by it, so the gateway keeps serving conversations and only
the rotation proof refuses. Previously, a value added on the platform side — a
rolling upgrade was enough — would have stopped that gateway entirely.

## [0.74.3] — Attachments you can actually see

Images attached to a message were laid out one per row, at a size too small to
recognise, with their two controls crowded onto the same edge. Ten images filled
the composer from top to bottom and pushed the writing area off screen.

Thumbnails now sit side by side and wrap onto as many rows as they need, up to
three — past that the row scrolls rather than taking the composer over. Each
preview is large enough to tell one screenshot from another, and its two
controls sit in opposite corners, appearing when the pointer is over the
thumbnail so the picture is unobstructed the rest of the time.

On a touch screen the controls stay visible, there being nothing to hover with.
That case is now decided on whether a touch pointer exists at all rather than on
which one the device calls primary: a tablet with a mouse attached reports that
it can hover, and would otherwise have kept the remove control invisible while
still delivering it every tap — discarding an attachment through a button nobody
could see.

## [0.74.2] — Completing automatic OpenClaw pairing

A newly registered OpenClaw bridge now retries its first discovery connection in
the background until the lifecycle agent has approved its device identity. The
retry is serialized, bounded by the configured interval, does not block bridge
startup, stops after the first successful connection, and is cancelled during a
graceful shutdown.

This closes the final race in unattended gateway installation: a bridge that
correctly created its pairing request no longer remains unauthorized in memory
after the request is approved, and no manual bridge restart is required.

## [0.74.0] — Authorising an automation without a human in the loop

Adding or removing a gateway could already be scripted, but the access to do it
still had to be created by an administrator, by hand, before anything could run.
That is fine once; it is impossible for a platform that provisions servers on
demand.

A deployment can now be told, in its configuration, which hosts are allowed to
add and remove gateways — one entry per server. Atrium neither creates nor hands
back any credential: whoever installs the platform generates the secret, keeps
it, and simply declares it. Only a fingerprint is ever stored.

Editing that configuration is the whole lifecycle. Adding an entry authorises a
server; replacing its secret rotates it, and the previous one stops working
immediately; removing the entry withdraws the access while keeping the record of
what it did. A configuration that has not changed changes nothing.

A server provisioned seconds ago works on its very first call, without waiting
for anything to catch up. And an entry that cannot be read is ignored rather than
guessed at — including one naming the same server twice, where letting the order
of the list decide would be worse than refusing both.

The access this grants remains exactly what it was: registering, checking and
removing gateways. Nothing else — no conversations, no measurements, no
diagnostics.

**Two details an administrator will notice.** A server authorised this way is
managed by the configuration, not from the interface: its entry in Service
Accounts no longer offers Edit, Delete, Revoke or Mint, and the server refuses
them if asked another way. Those buttons would have walked an operator through a
confirmation for something that cannot happen — worst of all for Revoke, where
they would have believed a compromised key was gone. Withdrawing the entry is
what revokes it.

**Two details whoever installs will notice.** Leaving the setting out entirely
means "this deployment does not manage the list here", and nothing is touched.
Writing it empty means "withdraw every server". They are opposite instructions,
so they are now told apart rather than both read as blank. And a secret that is
already in use somewhere else is refused rather than accepted — the key it
clashes with is retired at the same time, so a mistake in the list cannot quietly
hand a server permissions it was never meant to have.

### Also in these notes: signed operator announcements

This shipped in 0.73.0 but its notes were left unpublished, so it appears here
rather than nowhere. The release it belongs to is 0.73.0.

Atrium can now poll an optional, configurable server for signed operator
announcements. The integration is inactive when its complete environment
configuration is absent and performs no outbound request in that state.

Every delivery must match the pinned Ed25519 key, signed domain, recipient,
expiry and one of four configured message keys. The remote service selects a
closed local template and supplies only bounded parameters; it cannot send text,
links, paths or executable fields for the notification bell to render.

Delivery is at least once without becoming duplicate display: Atrium persists a
receipt and deduplicates it before acknowledging the delivery on a later poll.
The notification itself is translated when each reader opens the bell.

## [0.73.0] — Automating gateway credentials and clean removal

The provisioner can now enroll the exact OpenClaw or Hermes credential bundle
before a bridge starts. Provider plaintext is encrypted inside the action
runtime, bound to the instance and field with AES-256-GCM, and never returned or
traced. OpenClaw device identities are generated inside Atrium: the private key
never crosses the API boundary, while the public identity is returned for local
gateway pairing. Identical replays preserve ciphertext and device identity and
write nothing; partial bundles, ambiguous rows, kind drift, corrupted identities,
and concurrent updates fail closed.

An external control plane can now remove a gateway through the same narrowly
scoped provisioner access used to register it. Removal is deliberately the last
step: the caller must first stop the gateway and bridge services, then Atrium
revokes the bridge credential and deletes the instance-bound secrets, discovery,
usage, agents, and grants.

The operation is safe to replay. A second request reports that the instance is
already absent and writes nothing. Legacy duplicate names fail closed with a
conflict instead of choosing one row. The authenticated administrator interface
and the provisioner endpoint now share the same deletion cascade, so neither path
can drift into leaving credentials or grants behind.

Removing a large gateway now works. The cleanup used to run entirely inside the
request that deleted it — every assistant, every access right, and a further
lookup per affected person — which fits comfortably for a small gateway and
exceeds what one database transaction may do for a big one. Removal failed, and
kept failing, for exactly the gateways most worth removing.

What must not wait no longer does: the gateway's stored credentials, and the
connector credential that identifies it, are erased in the same instant as the
gateway itself. A gateway reported as removed can no longer be reached, full
stop. The rest — the assistants, the access rights, the cached discovery — is
cleared progressively in the background, and the work is recorded so that an
interruption resumes instead of leaving people with access to something that no
longer exists. Nobody is left without a default assistant on the way through.

Two habits were made structural while this shipped. A gateway connection is never
given up because a *different* system was briefly unreachable: once the handshake
has succeeded the connection is kept, and the credential it could not save is
saved on the next attempt. And a credential whose origin is unknown — written
before Atrium began recording it — is refused rather than replaced, because it
may already be the one a paired gateway is using.

Outbound files also stop depending on a credential captured at startup: the
token is now read at the moment it is used, so a gateway that hands out a new one
mid-run no longer leaves attachments failing against a connection that works.

## [0.72.1] — Checking your own work should not need a bigger key

Corrective. The scripted gateway registration shipped in 0.72.0 came with an
access made deliberately narrow: it can declare a gateway and nothing else — no
conversations, no measurements, no diagnostics.

It was too narrow by one step. The check that confirms the connection actually
works — the same "Synchroniser" an administrator runs from the interface — was
not included. So an installation script could register a gateway but not verify
it, and proving the connection meant handing the installer a **second** access,
one that also allows querying gateways, reading activity records and writing
where a user sees a notification. Far more than poking a connector it had just
created itself, on a machine that only installs servers.

The check now accepts the registration access as well. Nothing widens: that
access could already declare and modify any gateway and issue its connector
credential, so running a check on one reaches strictly less than it already
commands. An installer needs one credential from beginning to end.

## [0.72.0] — Adding a gateway without anyone at a keyboard

A new gateway can now be registered by a script. Until now, every one had to be
added by hand, by an administrator, in the browser — which is fine for a handful
and impossible for a service that lets a customer order one on demand.

An external control plane can now do it directly: it declares the gateway, and
Atrium hands back the one credential the installer must place on the new machine.
The gateway then configures itself. Both technologies are covered.

**It grants nothing, deliberately.** A gateway added this way arrives exactly as
a hand-added one does: its assistants are found but stay switched off, and nobody
can see them until an administrator turns them on. That is the whole point when
the reason for a separate gateway is that a department's data must not be shared —
the automated part stops at the door, and the decision about who may enter stays a
human one.

One thing to know before turning them on, and it is not new to this release:
**switching an assistant on is what makes it visible.** Anyone who has never been
given access to anything in particular currently sees everything that is switched
on. So when a gateway exists precisely to keep a department's data separate,
decide who gets access **before** switching its assistants on, not after.

**It can be run twice without consequence.** The caller here is a machine that
retries when the network hiccups, so a second run has to be harmless. Two ways it
would not have been were found and closed:

- **A retried registration used to be able to create a second entry** under the
  same name — and that name is what everything else uses to find the gateway.
  Registration now recognises the gateway it already knows and updates it.
- **A retried registration would have issued a new credential**, silently
  invalidating the one the installer had already put in place and cutting off a
  gateway that was working. A credential is now issued only when there is none.
  Replacing one is possible, but only when asked for explicitly — because doing
  it disconnects the gateway until the new one is deployed.

A partial declaration no longer overwrites what an administrator has set: a
setting the script does not mention is left untouched, and clearing one has to be
said out loud. A value that does not apply to the technology in use is refused
rather than quietly ignored — a setting believed to be active while nothing reads
it is worse than an error message.

The credential is bound to whoever requested it, so an issued one always has an
owner. And the access needed to do all this is a role of its own, which can do
nothing else — it cannot read conversations, measurements or diagnostics.

Stated plainly: this covers registering the gateway, not installing it. The
machine, the gateway software and the connector are still put in place by your
own installation scripts; what changes is that binding them to Atrium no longer
requires a human step in between.

## [0.71.7] — Two safeguards that could never do their job

Corrective, and both halves have the same shape: a figure the platform was
already receiving, thrown away — and a limit measured against a clock that could
be pushed back forever.

### A conversation was told it had room, and then failed for lack of it

The gateway can tell us how full the prompt it is about to send really is. That
figure is the only one that counts what a token counter cannot see: the tools'
own definitions, and the context injected into the prompt. But no version of our
agreement with the gateway ever described where that figure sits — so the
platform ended up guessing, twice, in two places, and the two guesses disagree.
The on-screen meter looks in one place; the safeguard looked in the other, and
found nothing there. Not once, in two hundred consecutive checks over five days.

Which is how, on 5 August, a conversation was told its context was **51 % full**
and then failed for lack of context. The safeguard fell back, silently, to
counting tokens against the raw window — and that count is blind to precisely
what fills a window.

- **The safeguard now looks in both places, and believes the worse one.** Nothing
  is invented: two places to look can only ever find more than one. And when they
  disagree, the more alarming reading wins, in every case — a safeguard must never
  end up more optimistic than a figure it was handed. Which place the gateway
  actually uses is still an open question, and it is now written down as one
  instead of assumed.
- **All three consumers of that reply now share one reading.** The safeguard, the
  diagnostic record and the on-screen meter each used to interpret it separately.
  That is how the meter could show a comfortable figure at the very moment the
  safeguard was holding a message back.
- **A reading travels with the figure that produced it.** One measurement, taken
  once, recorded with its origin. It used to be derived three separate times —
  safeguard, diagnostic record, on-screen meter, each on its own — and they
  agreed only by coincidence. That is why "51 %" could not be traced back to what
  produced it.
- **"I cannot tell" is now an answer, not a blank.** When the send path looks and
  cannot conclude, that is what gets recorded. A second, blinder calculation used
  to fill the gap with a number the first had declined to give. A measurement and
  its origin are also kept or dropped together, never half-stored.
- **The on-screen meter reads from one place internally too.** Its percentage and
  the origin shown on hover came from two separate walks of the same ladder; they
  can no longer name different sources for the same figure.
- **A dependency on the gateway can no longer be invisible.** This entire class of
  defect existed because the platform leaned on a part of the gateway's reply that
  our agreement never described. Such a dependency must now be declared in
  writing, along with what happens in its absence. A new one appearing fails the
  build.

Not fixed here, and stated plainly: **we still do not know where the gateway puts
that figure** — answering it needs one observed reply from the pinned gateway on a
local bench — nor when it declines to produce one at all — its own notes say it
stays silent when another component owns compaction, and after a compaction or a
model change. When it is silent the safeguard still falls back to the blind count.
It is better than before only in that it now says so. Settling this is the next
step, and it is a question to answer rather than a patch to write.

### A finished answer looked like it was still being written

From a production report: a reply that had been complete for two days still showed
a spinner and a clock reading **47 h 08 min**.

Nothing was stuck. The answer had been delivered; what was still running was a
**background task** launched during that turn — an image generation — and the
clock was counting that task's age, under a message the reader had long since
finished. The task's own call had announced how long it should take: **five
minutes.**

- **A task cannot outlive the deadline it announced.** We were already receiving
  that figure and discarding it. The only limit was a 24-hour safety net measured
  from the last sign of life — and since the platform checks every 30 seconds
  whether the task is still alive, that net could be pushed back indefinitely by
  the very thing it was meant to bound. A deadline a task sets for itself is now
  honoured, counted from its start, which nothing can reset. It only ever
  tightens the existing limit, never loosens it, and the result is still given
  time to travel back before the task is given up on.
- **A task with no announced deadline keeps the generous net — now counted from
  when it started.** A long generation remains legitimate, and a day is a wide
  horizon. But the old net measured from the last sign of life, so it could never
  fire on a task the platform kept checking; measuring from the start makes the
  same generous limit something that actually applies, including to tasks already
  running before this release, which no update could otherwise have reached.
- **A detached task no longer borrows your turn's clock.** When the reply is
  settled and a task outlives it, the platform still says work is happening —
  that is true and worth knowing — but it stops offering a duration, because that
  duration is the task's age and not the time your answer took. A turn still
  being written keeps its clock, as before.
- **An abandoned task is now reported as a loss.** Blowing an announced deadline
  means a result you asked for will never arrive; it now has its own signal,
  separate from a failed reply and from a lost sub-agent report, and a single
  occurrence is enough to raise it. Like every class that costs someone work, it
  waits for a human rather than closing itself once the wave has passed.

- **A context figure now says which model it belongs to.** Three models with three
  different capacities run side by side — a main one, its fallback, and a smaller
  one for delegated work. A recorded capacity without the model it applies to
  cannot be interpreted at all: the same conversation appeared to report two
  different limits, which looked like a contradiction until the model explained
  it. This does not prevent anything; it makes the next occurrence readable.

Deploy: `npx convex deploy` first (two new indexes and two new fields), then the
bridge image, then the frontend image — this release touches all three.

## [0.71.6] — A failed sub-agent report stops raising the wrong alarm

Corrective. When several sub-agents report back at once and their deliveries
fail, the platform said the wrong thing twice: it raised the alarm meaning
"users are not getting their replies" — while the replies had arrived perfectly
— and it declared the conversation broken. The real problem, reports the user
asked for and will never see, had no alarm of its own to appear in.

Seen in production on 2026-08-04: five sub-agent reports failed in 54 seconds on
a chat whose own turn had answered fine.

- **Failed report deliveries have their own alarm.** Separate from the one about
  replies, with its own threshold — these deliveries arrive in bursts by nature,
  so a pair is not yet a signal, while a burst is. It names what happened rather
  than pointing at a reply that was never in trouble.
- **A conversation is no longer declared broken by a failed report.** The health
  assessment looks at the last actual TURN. A reply that arrived plus a report
  that did not is a healthy conversation with a lost report — which is exactly
  what it is, and what it now says.
- **A report merged into a reply no longer hides that reply.** When a report
  lands inside the answer it belongs to, that answer takes on the report's
  identity — so the health assessment stopped seeing the user's own turn there
  and returned "nothing can be concluded" on conversations that were fine. It
  now recognises a reply that absorbed a report, and, when such a delivery
  fails, still reads the answer the user already has as intact.
- **Lost reports have their own line on the dashboard.** Previously folded into
  stream errors, they now have a card of their own — and the dashboard sizes its
  window from what the backend actually publishes instead of from what it
  happens to display, which had been quietly shortening the visible history.
- **A report you STOP is not a lost report.** Stopping a delivery is a choice,
  not a failure; it no longer counts against the lost-report figure.
- **A wave of lost deliveries is louder than a handful.** The new alarm escalates
  to critical at the same magnitude the reply alarm does, so a systemic outage
  reads as one instead of being capped at a warning forever.
- **A lost delivery is never silence.** A result that failed to land now says so
  even when nothing else recorded it — previously, a conversation whose reply had
  arrived and whose report had not read simply as healthy. And the alarm it
  raises now offers the one thing it exists for: a way through to the failing
  run, where the cause column used to show a dash.
- **Background tasks count as deliveries too.** Image and video generation, and
  any durable work that returns after the turn, come back the same way a
  sub-agent report does. They were being read as the conversation's own reply,
  so a failed generation condemned an otherwise healthy chat — and raised the
  alarm about users not getting answers. Both delivery families are now
  recognised by one shared rule instead of two divergent ones.
- **All these distinctions fail closed.** Anything that cannot be read as a
  report counts as a user turn, so nothing is ever quietly dropped out of the
  alarm that matters most.

Not fixed here, deliberately:

- **The race that makes those simultaneous reports fail.** Its diagnosis needs
  the bridge's own detail, and guessing at a concurrency fix would cost more
  than the defect. What this release changes is that the next burst raises a
  signal that names it — which is what was missing to investigate the last one.
- **History is left as charted, beyond the rolling window.** The dashboard
  recomputes the last three hours on every pass, so those buckets — and only
  those — take the new split as soon as the release lands. Everything older
  keeps its original attribution, as do alarms already open: re-deriving old
  evidence is the one thing an incident record must not have done under it.
- **A stopped TURN still counts as a stream error.** That metric has folded
  errors and stops together since it existed; re-cutting it would change the
  meaning of every past bucket. Only the report side distinguishes them.

Deploy: `npx convex deploy`, then the frontend image — the dashboard card and
the window sizing are frontend. No bridge change.

## [0.71.5] — A message the gateway asked us to resend is no longer lost

Corrective, from a production report: a send vanished on a conversation carrying
a 66-page report, and the user was told the chat service was unavailable. The
gateway had in fact answered — `Session "…" changed while starting work. Retry.`
— a transient conflict it explicitly asks us to retry. We classified it as a
malformed request, which is a dead end, and the message was gone.

- **A transient session conflict is recognised and retried.** The automatic
  retry already existed; it never fired here because the classifier knew only
  two phrasings of this conflict and production produced a third. The message
  now goes out on its own, bounded to two attempts, ending on an honest error
  card if the conflict persists.
- **A send carrying a file is no longer blamed on the file.** The same conflict
  on a message with an attachment was reported as a rejected attachment —
  terminal, and pointing at a document that had nothing to do with it. Explicit
  attachment failures still take precedence: retrying one would loop on a
  payload that can never be staged.
- **Retrying a failed dispatch is bounded like any other.** The retry engine was
  wired only to turns that had already started streaming; a send refused before
  that never reached it.

The same report exposed why it took a log file to find the cause, so this
release also repairs the diagnostic path itself:

- **A rare event type is findable again.** Filtering traces by kind scanned
  recent rows and dropped the rest, so an uncommon type read as *empty* once
  busier ones filled the window — indistinguishable from "it never happened".
  It is now asked of an index.
- **And it is selectable.** The filter offered only the types seen in the
  current window — precisely what a rare type has fallen out of. It now accepts
  a name typed from a log line or an anomaly, keeping the observed types as
  suggestions.
- **Opening an anomaly's traces reaches its chain.** The drill-down passed the
  correlation as free text, post-filtered over the same bounded window: on a
  busy day — the only day it is used — it opened an empty list for a chain that
  exists. It now queries the correlation index directly.

Deploy: `npx convex deploy` **first** (new `by_kind_at` index and the retry
wiring are backend), then the frontend image **and the bridge**, which carries
the classifier.

## [0.71.4] — Stop stops everything, at once

Corrective, and the one `0.71.3` listed as still open. The Stop button vanished
the moment a delegating turn settled — the parent had written its sentence and
finished — while the sub-agents it launched carried on, sometimes for hours.
Whoever pressed Stop to SAVE TIME had nothing left to press.

- **Stop is offered while anything in the conversation is running**, the turn
  itself or a sub-agent. It is the same condition that parks a follow-up: if the
  chat is busy enough to queue, it is busy enough to stop.
- **One press stops all of it, immediately.** Every running sub-agent is killed
  along with the turn, each through its own session and its own instance.
- **"Immediately" means the app stops claiming the work is alive.** The rows go
  terminal in the same write that orders the kills, so the elapsed clock and the
  "a sub-agent is working" line go out at once, instead of insisting for as long
  as the gateway takes to answer.
- **Nothing the user refused comes back.** Pressing Stop records an EPOCH on the
  conversation, and every post-turn delivery is measured against it at the one
  door they all walk through: work that started before the stop does not get to
  deliver afterwards — no bubble, no reopen, no report. It holds whatever the
  shape of the delivery: the parent still streaming when Stop landed, a child
  that was never anchored to a block, a result that had already merged once. A
  late terminal frame may still record what the child did (it is worth having),
  but its TEXT stays out of the panel.
- **Work started AFTER the stop is untouched.** Stopping this turn never mutes
  the next one.
- **The block says so.** The interrupted result carries "Interrompu". Its text
  and its status are never rewritten: what the agent did say stands.
- **A follow-up parked behind the stopped work is released.**
- **A child nobody could reach is not shown as stopped**, for the undeliverable
  cases we can detect — the row is handed back to running rather than hiding
  live work behind a terminal state.

That epoch replaces what three review passes had shown to be the wrong shape:
"stopped" was carried as a STATUS on rows, and a status is overwritten by
whatever the gateway says next. Every delivery path had to remember the user's
intention independently, and each pass found another that forgot. Recording the
intention once, and asking it at the single gate, is what closes them together
rather than one at a time.

Known, and deliberately honest rather than convenient:

- **One narrow window escapes the epoch.** It is measured against the moment a
  sub-agent was first RECORDED, not the moment it was launched upstream — those
  are usually milliseconds apart, but a Stop landing exactly between them leaves
  that child unstopped and its result free to arrive. Closing it needs the launch
  generation carried down from the spawn itself, which is an upstream change.
  Everything else — the child already recorded, the parent still streaming, the
  unanchored child, the late terminal frame — is covered.
- **A gateway BACKGROUND TASK is not stopped, and is no longer claimed to be.**
  `chat.abort` names provider sessions; a task row's key is a registry
  correlator, so there is nothing to name. It keeps showing as running until
  cancelling one has a real upstream primitive — telling you it stopped while it
  went on spending would be worse than admitting it did not. Its delivery is
  still refused by the epoch, so it cannot land a result you stopped.

Deploy: `npx convex deploy` **first** (the epoch, the `interruptedAt` marker and
the abort logic are backend), then the frontend image — **and the bridge**, whose
turn-sink now drops a run Convex refused instead of feeding a message that does
not exist.

## [0.71.3] — Two panels that lied about their own state

Corrective. Two things on screen were saying something other than what was
happening: the block that reports an agent's delegated work contradicted itself
while the work ran, and the right-hand panel rebuilt what you were reading the
moment you pinned it — then closed it when you unpinned.

### The side panel: pinning moves nothing, unpinning does not close it

The panel had a home in the conversation and another in the persistent chrome,
and pinning handed the reading from one to the other. A handover between two
components is an unmount, so both reported defects were the same consequence:
pinning a PDF open at page 15 brought it back at page 1, and unpinning made the
panel disappear, because the conversation's column had already let go of it.

- **Every panel opens in the one column that survives navigation**, pinned or
  not. There is nothing left to hand over.
- **Pinning is a flag on the reading already on screen.** The page you are on,
  your scroll, your search box, a parsed PDF: none of it is rebuilt, because
  nothing is remounted.
- **Unpinning in the conversation the reading came from keeps it open.** You
  asked for it beside that thread before you ever pinned it, and it stays there.
- **Unpinning from anywhere else closes it** — another conversation, Settings,
  no conversation at all. That is what unpinning there means: you have decided to
  carry on where you are.
- **Leaving a conversation still closes a panel you had merely opened.** Only a
  pinned one follows you.
- **"Use in prompt" reaches the composer again.** The document viewer now renders
  in the persistent column, which is the conversation's sibling rather than its
  child, so the contract it read through a context stopped at the provider's
  edge. The composer publishes into a shared ref both subtrees reach.

One behaviour is deliberately dropped: a reading pinned in one conversation and a
second one opened in another can no longer sit side by side as two columns.
Opening replaces — one column, one reading — which is the rule the code already
stated and could not honour while two surfaces existed. The width negotiation
that kept the pair from crushing the thread goes with it.

### The working block: one voice, and no silent gaps

While an agent's delegated work ran, the elapsed time vanished from the top of
the block as soon as the agent had written a sentence, a second duration appeared
underneath it, and for a stretch nothing on screen said anything was happening at
all — the work carried on regardless.

- **The elapsed time stays at the top of the block for the whole treatment.** It
  no longer stops when the agent writes text, nor when a sub-agent finishes and
  its reply is being composed. It is the time the block has taken, from its start
  until it truly settles.
- **One clock, not two.** The duration under the "a sub-agent is working" line is
  gone when the line sits on the block that owns the work: that block already
  carries the clock, and the two counted different things — the whole turn above,
  the sub-task below.
- **The clock and the "still working" line can no longer disagree.** They read a
  single verdict instead of each deciding for itself when a turn is still being
  treated. The disagreements were exactly the gap between the two windows they
  each knew about.
- **And that verdict no longer blinks off at the handover.** The moment a
  sub-agent finished and its reply started being composed, every indicator left
  the screen for a measured 66 ms before coming back. The window is now opened as
  the block is drawn rather than a frame after it.
- **A stream that has ended no longer silences the whole block.** Whether a
  message is streaming is read from the message, not from the presence of a
  live-text row: such a row can outlive its message, and while one did, the block
  reported nothing at all — for as long as fifteen minutes — with the work still
  running.
- **Opening a conversation while a reply is being composed now shows it.** The
  server reports how much of that window is left, so the first thing a freshly
  opened page sees is enough to answer "is this live?". The client had no way to
  tell a live delivery from an old timestamp and chose to trust neither, which
  meant reopening a conversation mid-delivery showed nothing at all. The choice is
  gone rather than made differently, and the client-side 45-second cap it needed
  goes with it.
- **"Generating…" says what is being generated.** It now reads "Writing the
  reply…", like every neighbouring label, which names what the agent is doing.

### Known, and not addressed here

- The **Stop button** still disappears once the parent turn settles, while a
  sub-agent it launched keeps running.
- When two sub-agents run at once and one delivers, the signal **moves** from one
  block to the other, and a ~57 ms gap remains at that handover. The cause is the
  anchor changing block, not the delivery window this release closed.
- The **running** signal keeps the one-frame gap this release removed from the
  delivering one: after a sub-agent has been silent long enough to be written off
  (twenty minutes), a new one starting blanks the block for a frame. It needs a
  notion of "this observation is fresher" that the running signal does not
  publish today, and it only bites in an already-degraded state.
- Leaving a conversation before its delivery window elapses and returning after
  can briefly show "finalising" again, for as long as the cached value takes to
  refresh. The fix would restore the persistent client-side state this release
  removed, so it waits for a better key than a timestamp.
- Carried unchanged from `0.71.2`, and verified against it rather than assumed:
  in a window too narrow for a column, a PINNED reading is kept mounted but
  hidden and the narrow presentation skips it, so it is not merely invisible but
  unreachable — its close and unpin controls go with it. And "use in prompt"
  writes to the conversation's composer, not to a DETACHED one.

Deploy: `npx convex deploy` **first**, then the frontend image — and in that
order. The remaining delivery time is a new backend field, and the frontend has
no fallback for its absence on purpose: a fallback would be the very guesswork
this release removes. Convex first is what makes the order safe — the new backend
serves the old frontend unchanged, since it simply ignores the extra field, so
there is no moment at which the two disagree. The reverse order would ship a
frontend reading a field nobody sends, and would show no delivery indicator at
all until the functions catch up.

## [0.71.2] — A pinned reading is no longer rebuilt on every conversation change

Corrective release. A pinned panel was being handed between two different
components — the conversation's own column at home, the persistent one
elsewhere — and a handover between two components is an unmount. Everything the
panel held died with it on each conversation change: a 69-page PDF closed at page
46 reopened at page 1, having fetched and parsed the whole file again.

- **One surface draws a pinned reading, and it never changes.** The persistent
  column now keeps it everywhere, including in the conversation it came from. The
  panel is mounted once, when you pin it, and stays mounted until you unpin it —
  so a page, a scroll position, a search box, a zoom survive as many conversation
  changes as you like. A reading that reloads whenever you move is not a reading
  that survived navigation.
- **Pinning is what moves it, once.** Pinning takes the reading out of the
  conversation's column and into the persistent one, which does reload it that
  once. Everything after that is stable — and the conversation lets go of it at
  that moment, so it cannot reappear beside the pinned one later.
  *(Superseded: that one reload was itself the defect. See the entry above —
  pinning now moves nothing at all.)*
- **Narrowing the window no longer costs you the reading either.** Where there is
  no room for a column — a phone, a window too narrow for a readable thread
  beside one — the panel is hidden rather than taken down. Widen the window again
  and it is exactly where you left it, on the same page, at the same scroll.
- **And a right-hand column no longer disappears on a wide screen.** The
  available-room measurement could keep watching a workspace element the app had
  since replaced, reporting no room at all on a screen that had plenty.

This also removes machinery that only existed to arbitrate between two surfaces:
the acknowledged handover, the published-column mirror, and the restore on coming
home are gone, along with their tests. Nothing they guaranteed is lost — the
guarantees were about two surfaces agreeing, and there is now one.

Deploy: frontend image only.

## [0.71.1] — The pinned panel stays in place

Corrective release. The pin shipped in `0.71.0` detached the right-hand panel into
a floating window; what it should do — and now does — is leave the panel exactly
where it is.

- **A pinned panel is the same column, in the same place, at the same width.** It
  no longer lifts out into a window you drag around and position. It stays on the
  right, keeps the width you had given it, keeps what it was showing, and the
  conversation beside it simply gets narrower — while you move to another
  conversation, into Settings, anywhere. It also stays resizable where it is, from
  the same handle, and reads the very same remembered width as the panel inside a
  conversation, so pinning changes nothing about how the reading looks.
- **On a phone, the reading follows the presentation that fits.** The panels are
  full-screen sheets there, and the previous floating window covered the thread it
  was supposed to sit beside. A pinned reading now waits in its conversation and
  is there when you come back to it. The same answer covers a desktop window too
  narrow for two columns: opening a panel gives you a sheet rather than a column
  that squeezes the conversation to a sliver.
- **The conversation always keeps room to be read.** Two right-hand columns can be
  on screen at once — a reading pinned in one conversation while you open another
  here — and they now share one budget instead of each assuming the other's width
  was free. Below the point where a column and a readable thread both fit, the
  thread wins and the panel takes the sheet presentation.
- **A width you set is a width you keep.** Resizing a column was writing back
  whatever the current window allowed: a wide document panel remembered at 1200px
  came back as 720px on a small screen and stayed there. The remembered width is
  now yours alone — the window and the room decide only what is drawn — and a
  gesture that changes nothing visible (a click on the separator, a drag against a
  limit, a drag brought back to where it started) no longer overwrites it.
- **And the separator behaves under real hands.** One pointer owns a resize, so a
  stray second finger cannot corrupt it; the gesture ends on a cancelled or lost
  pointer, on a release outside the window, and on leaving the page — none of
  which used to end it, leaving the cursor frozen and, latterly, later resizes
  refused.

Nothing else changes: what a pin means, what it remembers, and the guarantees
around it are the ones described in `0.71.0`.

Deploy: frontend image only.

## [0.71.0] — Keep what you are reading, and go wherever you need

A single feature, requested by a customer, plus the invariants it turned out to
need. Front end only: no schema change, no bridge change, nothing to migrate.

- **The right-hand panel can be pinned, and then it stays.** Sources, a
  sub-agent's detail, a scheduled task, an open document — whichever of the four
  the panel is showing, a pin keeps it readable while you go to another
  conversation, into Settings, anywhere. Before, that panel was mounted inside the
  conversation, so leaving took the reading with it and you came back and clicked
  again to find your place.
- **A pinned panel says where it came from, and takes you back.** It carries the
  title of the conversation it was opened from and a control to return there. That
  is not decoration: read from somewhere else, a sub-agent's transcript or a list
  of sources gives no clue whose it is, and the panel's own contents cannot say.
- **One reading, one panel — never two, never none.** Back in its own
  conversation the in-chat column takes the panel over, because it is wider and
  sits beside the thread it belongs to, and the floating one steps aside; the
  handover waits until the column actually has it, so nothing blinks out in
  between. Open something else in that conversation and the floating panel keeps
  your pinned reading rather than hiding behind a column showing something
  different. On a narrow screen, where there is no column at all, the floating
  panel simply keeps it.
- **Move it where you want it, once.** Drag it by its header; it stays where you
  left it, including the next time you pin something, and it re-clamps itself into
  view if the window shrinks under it.
- **A panel that fails no longer takes the page with it.** The four panel contents
  read data that can go stale — a deleted conversation, a document whose file is
  gone, a sub-agent that no longer exists. Such a failure used to reach the route
  and blank the whole page, sidebar included; a pinned one would have done it on
  every page you visited. It is now confined to the panel's own body, which offers
  a way out instead of sitting there unclosable.
- **A pin belongs to the person who made it.** It is dropped when the identity
  changes, and it is never drawn for anyone else — not its contents, and not the
  conversation title it carries.
- **Two readings that look alike are no longer confused for one.** Pinning one
  message's sources and opening another's, or one card of a scheduled job and
  another card of the same job, used to make the second claim to be the pinned one
  — and closing it released a pin nobody asked to close. The same holds for a
  document: two files sharing one uploaded blob under different names are two
  readings, and a copy of a document in a forked conversation is not the original.
  Moving a pinned document to a newer version carries the pin along; merely
  previewing another file does not.

Deploy: frontend image only.

## [0.70.0] — An alarm that names what actually broke, and an inventory that cannot lie

Two themes, no breaking changes and nothing to migrate. The first is an alarm that
stopped conflating two different failures; the second makes the protocol inventory
this project publishes about itself provably true rather than merely well-formed.

- **A failure of Atrium's own background work no longer reads as a user left
  without a reply — and is no longer silent either.** Investigating a production
  alarm showed a send that timed out on a hidden conversation Atrium creates for
  itself to write a summary. Nobody was waiting, yet the alert was worded, and
  stayed open, exactly as if a person had lost a turn. It now has its own class,
  which names the job that failed — summary, document fetch, curation, conversion —
  with the cause and a sample to jump to in Traces. Both halves matter: a summary
  that can never be built is a real malfunction *precisely* because no user ever
  sees it fail. The user-facing alarm keeps its threshold of one and never
  auto-resolves (a lost turn stays lost); the internal one clears by itself and
  needs three occurrences in the window, so an isolated blip does not flicker.
- **Every dispatch now records which kind of conversation it belonged to.** That is
  what made the above diagnosable in one lookup instead of two, and the same will
  hold for the next investigation. A short label, never content.
- **The protocol coverage screen tells the truth about the code.** Settings ▸ Bridge
  now reports 166 fields consumed / 413 deliberately ignored / 17 declared gaps.
  Eight of those declarations had quietly gone false: a task's progress line was
  still listed as unread months after it started driving the activity indicator,
  and seven scheduled-task delivery fields were still listed as ignored after the
  `0.69.3` work began consuming every one of them. An inventory that is false is
  worse than none.
- **And it can no longer drift.** The build now checks that each of those
  declarations matches the code — a field claimed as consumed must point at the
  line that consumes it, and a field claimed unused must not be consumed anywhere,
  in the bridge, the backend, or the front end. Code that merely *touches* a field
  without the data ever flowing must say so explicitly, which is the honest
  description of several session-event fields today: the reader is written, nothing
  feeds it.

Also in this release, for contributors: the discovery procedure for a protocol
frame and the gated process for contributing upstream now live in the repository
as versioned skills, with a ledger of the issues and pull requests Atrium opens
against its providers and their state. The contract of OpenClaw `2026.7.2-beta.5`
is vendored and classified in preparation for that release — 476 newly declared
gaps to work through. Support is unchanged: a version is still only claimed once
it has earned a full-catalogue bench run.

Deploy: `npx convex deploy` (the detector and the trace enrichment are backend
changes) plus the frontend and bridge images — the corrected coverage counts are
published by the bridge.

## [0.69.3] — A way out of a stuck conversation, and an end to silent failures

Corrective release. No breaking changes, nothing to migrate.

`0.69.2` was tagged and never published: its build failed on a type error in a test,
so the release stopped at its gate. The tag is left where it is rather than moved
under anyone who already fetched it, and everything described under `0.69.2` below
ships here, plus:

- **A conversation opened on an agent whose gateway is down is no longer a dead
  end.** Reported from production: a chat was created from the agent picker without
  knowing that agent was unreachable, and the whole composer greyed out — including
  the control for choosing a different agent. Deleting the conversation was the only
  way out. The agent selector now stays available in exactly the situations it
  exists to resolve, and on a conversation that has not spoken yet it *moves* the
  chat to the agent you pick, rather than offering a choice the first message would
  have ignored. It also stays available when your access has been narrowed to a
  single agent, which is precisely when being stuck costs the most. The banner no
  longer advises waiting when switching is possible, and no longer suggests
  switching when the control is closed.
- **A menu opened from the full-page composer is no longer painted underneath it.**
  Clicking the agent selector in focus mode appeared to do nothing; the list was in
  fact open and hidden behind the panel. Every shared menu, dropdown, dialog and
  tooltip was affected the same way wherever it was opened from a floating panel,
  including the realtime-voice controls. The whole stacking order is now written
  down in one place instead of each panel picking a number larger than the last.
- **The "Tools" toggle no longer appears in the full-page composer.** It switches
  the *conversation* between the clean and analysis views, and the conversation is
  what the panel covers — so it worked, changed nothing you could see, and read as
  broken.
- **A long-running task now says what it is doing, not just that it is doing
  something.** When an agent reports progress on a multi-step job, that line
  replaces the generic "working…" label. If a check-in carries no update, the last
  one stays put rather than blinking back to nothing.
- **A scheduled task whose report was delivered nowhere no longer shows as
  successful.** Reported from production: a weekly cycle was launched, the user was
  told he could close his laptop, and then nothing came — he asked three times where
  it was. The cycle had in fact stopped on its own after about eighty seconds for a
  reason it recorded, and its failure report was routed to a channel with no
  recipient, so it reached no one. Every screen still showed the run as fine, which
  is why nothing warned anybody while he waited. The gateway had computed all of
  this; Atrium was discarding it, along with the conversation the task belonged to.
  Both are kept now, and a run that delivered nothing is no longer presented as a
  success. A task deliberately configured to deliver nowhere is untouched — that is
  a choice, not a failure.
- **Scheduled tasks say so on every screen, not just one.** The list in Settings,
  the task panel in a conversation and both run histories now show when a report
  reached nobody, with the channel it was resolved to and the gateway's own reason.
  A task also carries the verdict of its last run, so noticing a lost report no
  longer means opening histories one by one. Nothing is flagged when the gateway
  says nothing about delivery, or when a task is configured to deliver nowhere on
  purpose.
- **A test type error that had turned the build red is fixed.**

Still to come, and promised to the reporter: an undelivered report should land by
itself in the conversation that created it. Today it becomes visible instead of
silent, which is what made the rest possible.

Deploy: `npx convex deploy` plus the frontend image, **and the bridge** — the
scheduled-task screens above read facts only the new bridge sends, so on an older
one they simply stay as they were.

## [0.69.2] — Sign-in stops being on a timer, and a chat opens where you left it

> Tagged but never published — its build failed at the test gate; see `0.69.3`.

Two corrections, one of which is a latent outage rather than an annoyance.

- **A session's refresh-token chain no longer grows until nobody can sign in.**
  `@convex-dev/auth` mints a refresh token on every session refresh and chains
  them, and deleting a session's tokens reads the whole chain at once. Nothing
  pruned it, so the count only ever went up — and past roughly four thousand the
  read hit Convex's per-function limit. Because that read runs *inside* sign-in,
  everyone on that session was locked out, with an error naming a library
  internal rather than the cause. Found on a real backend, on one session holding
  about five thousand tokens. An hourly job now trims each chain to the newest
  few, with bounded batches so the cleanup can never hit the limit it exists to
  prevent. Nothing to do on upgrade: the first run clears the backlog.
- **Opening a conversation no longer scrolls through its whole history.** The
  thread used to animate from the first message down to the last one on every
  open. It now takes its position instantly and invisibly, then fades in — and it
  lands on your most recent bookmark when the conversation has one, at the last
  message otherwise. A `?m=` link still wins: it already says where to go.

Deploy: `npx convex deploy` — the cron is a backend change — plus the bridge and
frontend images.

## [0.69.1] — The 0.69 release, actually released

`0.69.0` was tagged and never published: the i18n literal ratchet failed, so the
release workflow stopped at its test gate and `publish-npm` never ran. npm went
straight from `0.68.12` to this version, and the tag `v0.69.0` is left pointing
where it pointed rather than being moved under anyone who had already fetched it.

Everything described under `0.69.0` below ships here, plus the fix that unblocked
it:

- **The context-divergence line is translated.** The Hermes gap shown under the
  context meter was assembled in French in the source, so an English session read
  a French sentence and the string could not be translated at all. It is now a
  keyed message with `{gateway}` and `{delta}` parameters, and the English wording
  says what the gap is measured against.

Deploy: unchanged from `0.69.0` — `npx convex deploy` is REQUIRED (schema change),
plus the bridge and frontend images.

## [0.69.0] — Hermes turns end honestly, and the gateway's own catalogue is read

> Tagged but never published — see `0.69.1`.

The bulk of the 1.0.0 stabilization work on the Hermes provider, plus the protocol
observability that stops unhandled gateway vocabulary from being discovered by a
user. Every defect below was established against the restored upstream sources at
the supported gateway versions, given a test proven failing before its fix, and
verified on a live local gateway (bench GO 11/11 on both providers).

**Deploy: `npx convex deploy` is REQUIRED** — this release adds a schema change
(a recovery handle on chats, and the durable protocol-shape ledger) — plus the
bridge and frontend images.

- **A Stop the gateway did not honour no longer leaves the turn in limbo.** The
  REST transport mints run ids the gateway's stop endpoint does not know, so the
  call answers a structural 404: Atrium reported the turn as stopped while the
  run, its tools and its transcript writing carried on. The interrupt now returns
  a verdict — interrupted, ineffective, or unknown — and a session whose run was
  never actually stopped is dropped instead of resumed on the next turn.
- **A reply the gateway finished is no longer lost with the connection.** When a
  turn's transport dropped, Atrium settled the bubble in error and purged the
  session; the gateway had often completed the answer and kept it. The next send
  reads it back and writes it to the message it belongs to, once, guarded by the
  gateway's own liveness signals so a turn still in production is never taken for
  a finished one.
- **No more eternal spinner on the REST transport.** A turn whose stream went
  silent had no deadline at all and could sit in "Thinking…" indefinitely.
- **A delegated child that was STOPPED is no longer reported as broken**, and the
  gateway's risk verdict on a tool is shown on the tool it judges rather than
  discarded.
- **Files the gateway delivered stop disappearing** into a fallback path that
  could not have worked, and a session the gateway says it did not save now
  repairs its continuity instead of silently starting over.
- **The default Hermes transport learns its gateway version** from the session it
  opens, and that version decides which capabilities are offered — a gateway
  reporting a version Atrium has not validated no longer inherits the previous
  one's permissions. Hermes 0.19.0 is validated and claimed; the claim is earned
  against a recorded bench attestation, not asserted.
- **Agent files against a gateway without its dashboard now say so.** `hermes
  serve` alone does not deploy the file surface, so every file operation answered
  a generic error that invited infinite retries; the cause is named instead.
- **Sign-in accepts the claim shapes Entra actually sends** (#4).

For operators, two additions that change how the next defect is found rather than
fixing one:

- **Protocol drift is durable and triable.** What the bridge observes on the wire
  used to live in memory and die with the process; it is now a ledger with a
  triage state, and it reports what it could NOT name rather than presenting an
  incomplete list as a clean one.
- **The catalogue each gateway publishes about itself is read.** Both gateways
  announce what they offer, and Atrium ignored it — so an unhandled event family
  was always discovered by whoever hit it first. Every announced family and
  capability is now classified in-repo, a CI gate keeps that inventory exhaustive
  as versions move, and a live gateway announcing something the vendored contract
  never anticipated is recorded under its own name. The inventory is honest about
  what it does NOT cover: 21 gaps, each with the cost of leaving it open.

## [0.68.12] — Tool cards stop lying, and a failed compaction says so

First lot of the 1.0.0 stabilization work: the gateway's own frame vocabulary,
read correctly. Both defects below were established against the upstream sources
at the supported gateway version and reproduced by execution, then verified on a
live local gateway. `npx convex deploy` plus the bridge and frontend images; no
schema change, no breaking change.

- **A tool card no longer reports "done" while the tool is still running.** Any
  frame that was not a `start` was treated as the tool's completion — so a
  mid-execution progress frame closed the card *and* consumed the arguments
  captured at start, leaving the real completion with nothing to show. The
  gateway emits exactly four phases on its tool stream (start, result, update
  and — never handled until now — chunk), and the completion also travels on a
  separate stream that Atrium already consumes. Progress frames now keep the
  card live, keep the arguments, and refresh the turn's activity; only a real
  completion closes it. An unrecognized phase carrying a result still closes the
  card, so no card can hang. Side effect repaired: the turn's tool count and the
  delegation gates that depend on it are no longer inflated by progress frames.
- **A compaction the gateway could not finish is now named as such.** The
  gateway reports whether its summarization actually produced a result; that
  verdict was ignored, so a failed compaction was indistinguishable from a
  successful one — the note under the reply claimed the conversation had been
  optimized when it had not, and the next turn hit the context limit with no
  prior signal. The failure now replaces that announcement in place (one marker
  per turn, never two contradictory ones) with an honest explanation: the
  conversation stays at full size, nothing was lost or altered. A failure never
  overwrites the note of a compaction that *did* complete earlier in the same
  turn — that one records a real reduction, and erasing it would be just as
  wrong in the other direction.

## [0.68.11] — A clean frontend image again (Caddy dependencies patched)

Supply-chain corrective release. No application change: the frontend image is
rebuilt with two patched Go modules, so the published artifact carries no
high-severity finding. Deploy the frontend image; Convex and the bridge are
untouched.

- **The frontend image no longer ships two high-severity vulnerabilities.**
  Caddy's own latest release (v2.11.4 — there is no newer tag) pins two
  *indirect* modules that now carry advisories: `golang.org/x/text` v0.37.0
  (fixed in 0.39.0) and `google.golang.org/grpc` v1.81.0 (fixed in 1.82.1).
  Since `go install pkg@version` cannot override a dependency, the image now
  builds the same pinned Caddy release from a throwaway module where both are
  force-upgraded, and the build itself prints the resolved versions as proof.
  Caddy's own code is unchanged (both bumps are semver-compatible), and the
  image scan gate goes from rejecting the build to clean.
- **The container policy now tests the intent instead of one spelling.** It
  required the literal `go install …@v` line, which would have rejected any
  build form able to patch a transitive dependency. It now requires an
  explicitly pinned Caddy version (a floating `@latest` is still rejected) and
  additionally forbids inheriting a prebuilt `caddy:` image — the point of
  building it ourselves. Three new negative/positive cases cover it.

## [0.68.10] — The elapsed clock runs on delegated work

Corrective release, closing a 2026-07-23 report — the timing companion to
0.68.9's sidebar fix (the same blind spot, seen from inside the chat). No
breaking changes, no schema change; `npx convex deploy` plus the frontend
image — the bridge is untouched.

- **The "working…" line under a reply now carries the elapsed time.** When a
  turn had already streamed its text and handed off to a sub-agent, the
  activity line showed no timer (the clock only covered streaming turns and
  delegated turns whose bubble settled empty — a gap opened by 0.68.0's
  interleaved turns, where the parent settles earlier). The indicator now
  shows the elapsed time of the whole delegated treatment — from the
  sub-agent's start through the delivery of its result, one continuous
  timer, with the same clock-skew-safe local anchoring as the existing
  per-message clock. Screen readers are spared the ticking: the live status
  region announces only state changes, never the seconds.

## [0.68.9] — The chat list shows delegated work in progress

Corrective release, closing a 2026-07-22 production report. No breaking
changes; schema additions are additive (two new indexes are built during
`npx convex deploy`), then deploy the bridge image.

- **The chat list's "working" pulse now covers everything the chat page
  shows as activity.** It previously lit only while a reply was streaming —
  a chat whose turn had handed off to a sub-agent (or a background task, or
  a send still in flight/queued) showed activity on its own page but nothing
  in the sidebar. The busy signal now unions all of it: streaming replies,
  running sub-agents and background tasks, and dispatched/queued sends, so
  the list and the page always agree. Implemented as per-user indexed reads
  (bounded, a handful of rows per refresh — never a probe per chat), with
  older delegation rows joining the signal automatically on their next
  heartbeat, no migration. Caps are sized so one busy chat with many
  parallel tasks or queued sends can never crowd other busy chats out of
  the pulse.
- **The Settings protocol badge no longer flags `agent.endedAt`.** 2026.7.x
  gateways stamp the run's closing timestamp onto agent events; it is benign
  run metadata (the same family as the fields integrated in 0.68.0) and is
  now part of the vendored contract, locked by the drift test. The
  "1 unknown field(s)" badge turns off.

## [0.68.7] — Deploy-aware activity view, compaction on the gateway's own signals

Operability and reliability release. No breaking changes; schema untouched.
Deploy `npx convex deploy` plus the bridge image, then reconnect the
observability MCP servers to pick up the new tool.

- **Operators can check platform activity before deploying.** A new
  `GET /api/v1/activity` (key-authed, `traces.read`) — with MCP tool
  `get_activity` and CLI command `activity` — answers "can I deploy right
  now?" in one call: active reply streams (with the oldest's age), running
  sub-agents/background tasks, queued and pending sends, and distinct active
  users over 5/15/60-minute windows (opaque identifiers only — no content,
  no emails, no chat ids), plus a derived `deployReadiness: idle | active`
  verdict that names each blocking signal. Every read is bounded with a
  `capped` flag — a saturated read reports "active", never a false "idle".
- **Compaction handling now follows the gateway's own explicit signals.**
  2026.7.x gateways announce mid-turn compaction as first-class events
  (`{stream:"compaction"}` start/end); the bridge now consumes them as the
  primary signal: the turn shows an accurate "compacting" state, the widened
  silence budget applies exactly while the gateway summarizes, and the
  streamed text is preserved (the run pauses and resumes on the same run —
  nothing is replayed). A user Stop during an explicit compaction now
  terminates the turn honestly instead of freezing it until the 15-minute
  backstop. The previous heuristic (deriving compaction from abandoned-run
  liveness) remains solely as the fallback for older gateways and Hermes,
  and stands down whenever explicit signals are present.
- **The 0.68.5 recovery chain is now validated against the upstream
  source.** A systematic comparison of the official Control UI and gateway
  source at the supported version (documented in
  `docs/UPSTREAM_INTERPRETATION.md`) confirmed the
  send-idempotency handling (the re-dispatch's fresh key is provably
  *necessary*: an aborted run poisons the original key for ~an hour
  gateway-side), re-grounded the "complete reply after a session-lock
  conflict" rule on its content gate, and corrected the attribution of
  announce×send kills (an emergent, timing-dependent session takeover — not
  a gateway policy — so the recovery covers both directions). Real upstream
  protocol fixtures are now vendored and replayed in the bridge test suite,
  pinning these behaviors against future gateway versions.

## [0.68.6] — Harden the bridge runtime supply chain

- Remove the unused npm CLI and its dependency tree from the final bridge image,
  eliminating build tooling from the production attack surface.
- Pin the Dockerfile frontend and both Node base stages by immutable digest.
- Add a release-blocking container policy test so npm cannot be reintroduced into
  the bridge runtime unnoticed.

All notable, user-facing changes are recorded here. The format loosely follows
[Keep a Changelog](https://keepachangelog.com); versions follow the lockstep repo
version shared by the frontend and bridge images.

> **Release-only.** This file is updated when cutting a release, not on every PR.
> Per-change detail belongs in the PR description / commit messages; a release
> aggregates them here.

## [0.68.5] — Queued messages survive being preempted by a delivery

Corrective release, closing the 2026-07-21 production report: when a queued
follow-up dispatched right as a sub-agent's delivery claimed the same session,
the gateway killed the follow-up (silently consuming the user's message) and
the delivery's complete reply then wore an error badge. Queueing a message
mid-turn is a supported feature — the system now owns the whole recovery.
`npx convex deploy` first, then the bridge image (each side degrades
gracefully next to the other's previous version); schema changes are additive
only, no breaking changes.

- **A complete reply no longer wears an error badge after a session-lock
  conflict.** The gateway's embedded prompt-lock error ("session file changed
  while embedded prompt lock was released") is thrown when persisting an
  already-finished run — by its own wording the reply had fully streamed. With
  real content the turn now closes *complete*; the failure class survives on
  the diagnostics trace. Restricted to that exact flavor: the init-time
  conflict keeps its honest error card and bounded auto-retry, and a turn with
  no content is untouched.
- **A message the gateway killed to run a delivery now re-sends itself.** The
  bridge flags the exact kill signature (gateway abort, zero content, no user
  Stop), and Convex — only when a child of the chat had *provably* just
  finished (its queued delivery is what claimed the session) — drops the empty
  "Interrupted" card and re-parks the original send behind the incoming
  delivery, re-dispatching it through the normal queue once the delivery
  settles. Bounded to one automatic attempt; ordering is preserved (window
  sends park behind the held turn); a fresh gateway idempotency key is minted
  so the re-send is never deduplicated into the killed run, while the
  browser's own retry key stays intact; straggler acks/failures from the
  killed dispatch are generation-bound and can no longer cancel the recovery.
  An operator-side stop (same wire shape, no delivery to blame) keeps its
  honest aborted card — a deliberately stopped turn is never replayed. The
  whole chain is traced (`chat.preempt_redispatch`).
- **Resetting the session while a reply is running is now impossible, at
  three levels.** The panel greys the action out during a live stream (with
  an explanation), the server refuses when the chat is busy in ways the
  stream query cannot see (pending dispatch, live sub-agent — the refusal is
  shown, never a dead click), and the bridge itself — the only place that
  knows atomically — rejects a panel reset (409) when a turn is active *or a
  dispatch is in its pre-ack window*, across OpenClaw and both Hermes
  transports. Regenerate-driven resets are exempt by design (their turn is
  already terminal). Rationale: an action that is unsafe at a given moment
  must be impossible at that moment, not advised against.

## [0.68.4] — Watcher agents can heal the context engine, within strict bounds

Corrective release, closing the production incident behind 0.68.3: the
lossless-claw context engine's fragmented internal state was silently
defeating compaction, and only a human could run the repair. Bridge image +
`npx convex deploy`; no schema change, no breaking changes. Operators using
the observability MCP must reconnect it to pick up the new tool.

- **Watcher agents can heal the lossless-claw context engine, within strict
  bounds.** A new key-authed `POST /api/v1/lossless` (and MCP tool
  `lossless_doctor`, permission `selfheal`) dispatches ONE of exactly three
  allowlisted maintenance commands to an instance's gateway — plugin status,
  read-only diagnosis, or the SAFE rollover-split repair (the plugin's own
  doctor takes an automatic backup and never touches needs-review lanes;
  those are escalated to a human as anomalies). Arbitrary command dispatch
  is impossible by construction: the allowlist is enforced server-side at
  both the API and the bridge, down to prototype-inherited property names.
- **The repair channel is metadata-only.** The plugin's raw report can quote
  conversation-derived lane excerpts, and an agent key holds `selfheal`
  without any chat-content read permission — so the raw text never leaves
  the bridge. Callers get a structured summary (lane counts, needs-review /
  repaired flags, integrity verdict, affirmative-only backup evidence);
  the full report stays a human affair via `/lossless` in the gateway
  console. Malformed requests on the new route are audited like every
  other rejection.

## [0.68.3] — Visible resilience: transient provider failures retry themselves

Corrective release. Frontend + bridge + Convex (additive schema, zero
migration); no breaking changes. Self-hosters: BOTH image updates and
`npx convex deploy` (new auto-retry field on messages, new API route).

- **A turn killed by a transient provider failure now retries itself,
  visibly.** When the model provider fails before any content exists — an
  internal error or overload (the production incident: OpenAI 5xx killing
  zero-content turns), or a dropped connection such as a VPN flip severing
  the gateway's upstream — the turn is re-dispatched automatically instead
  of dying as an error card: bounded (2 attempts, 5 s / 15 s backoff), and
  the card shows a live "Retrying automatically (1/2) in 4 s…" countdown
  while it waits, Claude-Code-style. Classification is strict and
  marker-based against the gateway's own error surface, with never-transient
  exclusions (auth, quota, invalid request, rate-limit never retry) — and
  only provably zero-content turns qualify, so a partial answer or billed
  work (a generated file, a real tool run, productive sub-agents) is never
  silently re-run. Both providers are covered, including failure prose the
  Hermes runtime streams as reply text (now honestly shown as the error
  instead).
- **The whole retry chain is traceable.** Every decision lands in the
  observability traces (`chat.auto_retry`): the failure's nature
  (errorKind), each scheduled and fired attempt, stand-down reasons when the
  world moved on, and the honest "exhausted" terminal — so an operator can
  read end-to-end whether the retry resolved an incident.
- **Anomaly attachments are readable through the observability API.** Watcher
  agents ship full proposal documents with their anomalies; the anomalies
  list only carried their name and size. A key-authed
  `GET /api/v1/anomaly-attachments` (and the matching MCP tool
  `get_anomaly_attachments`) now serves the content, so an operator's tooling
  can read a proposal without UI access.

## [0.68.2] — The elapsed clock stays on delegated turns

Corrective release, frontend-only. Self-hosters: updating the FRONTEND image
is the whole upgrade — no `npx convex deploy` (no backend function changed)
and no bridge change.

- **"Working for…" no longer vanishes while a delegated turn is still being
  treated.** The elapsed clock used to show only on a streaming message; a
  turn that delegated to a sub-agent settles its own message while the work
  continues (the waiting/"writing up the reply…" pill), so the clock
  disappeared from a block the user rightly reads as in progress. It now
  stays through the WHOLE treatment — streaming, sub-agent wait, reply
  composition — and disappears exactly when the merged reply lands. Same
  clock, same anchor (no jump across the transitions), and the probe reuses
  the sub-agent subscription already open for the pill (no added network
  cost).

## [0.68.1] — Maintenance re-cut: green CI end to end

Corrective release. No functional changes — the shipped images are
byte-equivalent in behavior to 0.68.0.

- **Re-cut on a fully green commit.** The 0.68.0 tag pointed at a commit whose
  main-branch CI failed on a type error in a bridge test file (test-only code,
  excluded from the images). The fix landed right after the tag; this release
  re-cuts from that commit so the published tag, the CI, and the images all
  agree. Self-hosters coming from 0.67.x: apply the 0.68.0 deployment note
  (image update AND `npx convex deploy`); coming from 0.68.0, updating the
  image tag is enough.

## [0.68.0] — Send while it works: queued prompts, live turn activity, calm delegated turns

Feature and reliability release. Frontend + bridge + Convex (additive schema,
zero migration); no breaking changes. Self-hosters: this release needs BOTH
the image update and `npx convex deploy` (new tool-anchor fields on message
parts and a new streaming-text index).

- **Messages sent mid-turn are visible, editable cards.** A message sent
  while the assistant is still working now stacks as a translucent card just
  above the composer (with follow-ups nesting under it) instead of vanishing
  into a silent queue: each card can be deleted, or edited — its text returns
  to the composer, sending again re-queues it — until the agent picks it up.
  Queued turns dispatch strictly one at a time, in order; the end of the
  in-flight reply stays visible above the stack, and the jump-to-latest pill
  floats above the cards.
- **The in-flight reply shows the work as it happens.** The streaming bubble
  carries an elapsed-time clock ("Working for 1 min 12 s"), a shimmering
  label naming the active tool or phase, and collapsed activity summaries
  ("Read a file, ran 2 commands and searched…") interleaved at their true
  position inside the narrative — expandable to the full tool cards, on both
  providers. Historical messages render exactly as before, and the plan
  block now follows the Tools toggle, so the clean view stays message-only.
- **Parallel prompts no longer corrupt the running turn.** The queue drain
  now waits for the gateway to release its session lock, re-checks the chat
  right before dispatch (a sub-agent report arriving mid-drain re-parks the
  message instead of killing the delivery run), and a preempted delivery is
  closed cleanly with its partial text. This fixes the bubble frozen on
  "Generating…" until the 12-minute watchdog, the follow-up stuck behind it,
  and the finished reply that re-typed itself token by token after a reload.
- **Delegated turns read calmly.** While a sub-agent works the bubble keeps a
  designed waiting pill (animated dashed ring, orbiting accent); when the
  sub-agent finishes, "the agent is writing up the reply…" holds until the
  merged answer arrives, and the final report then appears in ONE step — the
  raw draft no longer streams in and rewrites itself mid-read. If the merged
  reply never comes, the sub-agent's own result still surfaces after a grace
  window, and a failed delegation shows immediately.
- **Bridge restarts clean up after themselves.** On boot each bridge sweeps
  its own orphaned streams — turns cut by the restart finalize with their
  partial text preserved instead of spinning forever — releases the job
  locks of service chats (document fetch / summarize / curate / convert),
  and drains any queue held behind them. Bounded work per boot, with the
  12-minute watchdog unchanged as the safety net.
- **A silently empty reply now retries itself.** When the gateway closes a
  run cleanly with no content and no activity at all (seen in production:
  three long reasoning runs of one agent all settling to blank bubbles), the
  turn no longer renders an empty "complete" bubble indistinguishable from
  "nothing to say": it is classified as an actionable error and automatically
  re-dispatched — bounded, zero-content turns only, same mechanism as the
  session-conflict retry. The reply usually lands on the retry; when it
  cannot, a clear error card explains instead of silence.
- **Crash fix, present since 0.65.** Draining a queued message could crash
  the whole thread view (seen as "the page reloads" with bubbles gone)
  through the bookmark gutter; the gutter is now isolated so the thread
  never remounts.
- **The subscription gauge reads one way.** The gauge now fills with the
  REMAINING quota and says so ("57% left") — previously the bar showed usage
  while the label showed the remainder, inviting the exact opposite reading.
- **Smoother thread motion.** Auto-follow scrolling and the queued-card
  stack ease into place instead of snapping on every event (and both respect
  reduced-motion).
- **Protocol drift is now diagnosable from the observability API.** The
  compat payload (and the MCP `get_compat` tool) carries the bridge's
  protocol-contract block: vendored contract version, coverage counts, and
  the live drift — the unknown payload field names behind the Settings
  "N unknown field(s)" badge (names only, never values). The three fields a
  2026.7.1 gateway flattens onto agent events (`spawnedCwd`, `label`,
  `displayName`) are now part of the known surface, so a current install
  reports zero drift again.

## [0.67.0] — Per-bridge ingest isolation is now the only mode

Security release (phase 2 of 2 — the narrow step). Cross-gateway write
isolation is no longer configurable: it is simply how Atrium works.
**Breaking for self-hosters still on the shared ingest secret** — see the
deployment note below before updating.

- **Per-bridge authentication only.** The ingest endpoint (bridge → Convex
  writes) now accepts exclusively a per-bridge secret, resolved to exactly one
  proven instance. The legacy shared `BRIDGE_INGEST_SECRET` path and the
  `BRIDGE_INGEST_REQUIRE_PER_BRIDGE` flag are gone from the backend, the
  bridge (which no longer falls back to the shared secret on 401), Helm and
  the compose scripts — an unknown or shared secret is a permanent 401.
- **Write authorization is enforced atomically, over the whole streaming
  surface.** Every message carries a durable ownership stamp (set when its
  stream starts, surviving finalization) checked inside each mutation — not
  just at the HTTP boundary — so a concurrent rebind can never let a stale
  frame from one gateway land in another gateway's chat. This closes the
  remaining races: late finalize/append/run-id writes, and a forged sub-agent
  anchor + announce can no longer seize a message another instance produced.
- **Turn routing is validated at the source.** A turn's routed agent is
  checked against the sender's effective grants (and the agent's
  dispatchability) before it is persisted, so a forged route never becomes
  ingest authorization; historical routes are re-validated against the
  owner's CURRENT grants on every write — revoking access (directly, via
  group scope, or by disabling an instance's agents) revokes the bridge's
  write access with it, via bounded indexed reads that stay cheap on large
  agent catalogues.
- **Legacy chats self-heal.** A chat created before instance binding is
  writable only by the instance dispatch would resolve it to; the first write
  from that instance stamps the binding and drops the pre-binding provider
  session (exactly what a rebind does), so the next turn never resumes
  another agent's thread. The `stampNullInstanceChats` migration now drops
  that stale session too.

**Deployment note (self-hosters):** deploy 0.67.0 ONLY after 0.66.0 is
confirmed live — the `migrations:stampNullInstanceChats` backfill has run
(`migrations:countNullInstanceChats` reports zero derivable chats left) AND
every bridge presents a per-bridge secret. After this update a bridge still on
the shared secret gets hard 401s: there is no fallback and no flag.

## [0.66.0] — Per-bridge ingest isolation: one gateway can never write another's data

Security release (phase 1 of 2 — the widen step: fully backward-compatible,
no behavior change for existing deployments). Convex + bridge; additive
schema, zero data migration required. Self-hosters: update BOTH the bridge
image and `npx convex deploy`, in either order (the bridge self-heals across
the version skew).

- **Every bridge now proves WHICH gateway it writes for.** The ingest endpoint
  (bridge → Convex writes: streaming text, parts, sub-agent rows, session
  meta) accepts the per-bridge secret that already authenticates the
  credentials endpoint — resolving it to exactly one instance — and
  authorizes EVERY write against that instance: a chat, message or sub-agent
  row belonging to another gateway is refused (403), in both directions,
  including per-turn multi-agent routing (an instance a turn was routed to
  may keep writing even after a later turn routes elsewhere) and sub-agent
  rows resolved by global keys (checked atomically inside the mutation). The
  legacy shared `BRIDGE_INGEST_SECRET` is still accepted during the
  transition, so existing bridges keep working unchanged.
- **Deploy-order resilience.** A new bridge presenting its per-bridge secret
  to a not-yet-updated backend retries once with the shared secret — ingest
  keeps flowing whichever of the image or `npx convex deploy` ships first.
- **Opt-in hardened mode, for phase 2.** `BRIDGE_INGEST_REQUIRE_PER_BRIDGE`
  (Convex env; exposed as `bridge.ingestRequirePerBridge` in Helm and in the
  compose env scripts, default false and explicitly reconciled so a rollback
  actually disables it) retires the shared secret entirely: per-bridge only,
  and a chat with no instance binding is no longer writable by anyone. Leave
  it OFF until every bridge presents a per-bridge secret and the migration
  below reports zero unbound chats.
- **One-time migration for legacy chats.** `npx convex run
  migrations:stampNullInstanceChats` stamps chats created before instance
  binding with exactly the instance dispatch would rebind them to
  (behavior-preserving; unresolvable chats are left untouched — they cannot
  be dispatched, so nothing writes to them), and `npx convex run
  migrations:countNullInstanceChats` verifies the result. Run both before
  ever enabling the hardened mode.

## [0.65.1] — Support tooling: resolve anomalies, read feedback threads

Operability release for the observability MCP and its API — follow-up to a
production triage session. No frontend changes; no breaking changes.
Self-hosters: `npx convex deploy` activates the feedback-thread field; the
updated MCP package ships the new tool.

- **Anomalies can be resolved over MCP.** The observability MCP server gains a
  `resolve_anomaly` tool (close or acknowledge, matching the existing
  `POST /api/v1/anomalies/resolve` route) — a support agent can now clear an
  anomaly it has handled instead of leaving it open forever.
- **Feedback reports expose their reply thread.** `GET /api/v1/feedback-report`
  now includes the report's conversation thread (author role/label, text,
  time), so a support agent reads what was already answered before replying —
  previously the thread length was visible but its content was unreachable
  over the API.

## [0.65.0] — Reply to a block: "here is what I am responding to"

Feature release. Frontend + Convex (additive schema, zero migration); no
breaking changes. Self-hosters: this release needs BOTH the image update and
`npx convex deploy` (new quote fields on messages and outbox).

- **Reply to a specific block of an answer.** Hovering a paragraph of an
  assistant answer offers "Reply to this block" beside the bookmark toggle
  (both on the hovered block's own line), and a header button next to the
  agent's name replies to the whole message — the same two levels as
  bookmarks. The chosen excerpt lands in the composer as a cancellable chip,
  and the sent message shows a collapsed quote header above its bubble;
  clicking either one scrolls back to (and flashes) the quoted block, with an
  honest notice when that message is no longer loaded. The agent receives the
  excerpt framed by a preamble so it treats the instruction as targeting that
  exact passage — on both providers. The preamble is a new entry in Settings ›
  Prompt injections ("Reply to a block"): editable per instance, and disabling
  it keeps just the bare markdown quote (never a silent drop). Your stored
  message stays clean — the framing only exists on the wire. The pinned
  (detached) composer carries the staged quote too: visible, cancellable, and
  sent with the deferred send.
- **The quote follows the conversation everywhere.** Regenerated and
  auto-retried turns re-send it; forking a conversation keeps the quote
  headers anchored to the copied messages; the rebuilt history after a session
  restart and the long-history summaries re-carry the same framing (so "fix
  this" keeps its target even months later); and the Markdown/JSON downloads
  plus cross-conversation reference exports print an "In reply to" line above
  each quoted turn.

## [0.64.0] — Scheduled calendar: your crons on a month or year grid

Feature release for the Scheduled tab and user preferences, plus fixes for
the 0.62.2 regressions that shipped through 0.63.0. Frontend + Convex
(additive schema and mutations, zero migration); no breaking changes.
Self-hosters: this release needs BOTH the image update and `npx convex
deploy` (new `profiles.timezone` field and text-size values).

- **Scheduled jobs get a calendar view (month + year).** Settings › Scheduled
  gains a list/calendar toggle (persisted): the month grid shows each cron's
  occurrences at their time, the year view shows 12 mini-months with per-day
  density dots (click one to open the month), and clicking an occurrence opens
  the same edit dialog as the list. Honest by design: recurring occurrences
  are ESTIMATED from each job's schedule (cron expressions — including
  tz-suffixed ones —, "every" cadences anchored on the gateway's next run,
  one-shots); the gateway-reported next run renders as a filled dot and is
  exact, and a footnote spells the difference out. Paused jobs are never
  extrapolated. The active filters apply to the calendar too. Built as a
  source-agnostic surface: future event sources (the user's own calendar,
  Twenty CRM) can join the crons without reworking the view.
- **Preferences: your time zone and two larger text sizes.** Settings ›
  Preferences gains a default time-zone choice (searchable IANA picker, same
  component as the cron editor; "browser time zone" stays the default) — it
  prefills schedule editing today and will drive calendar displays later. The
  text-size control gains two larger steps ("Huge" 137.5%, "Giant" 150%),
  applied to the whole interface and synced across devices like the existing
  sizes.
- **Fixes (Scheduled tab, regressions since 0.62.2).** Landing directly on
  Settings › Scheduled loaded the tab WITHOUT its stylesheet (lazy-loaded tabs
  each own their CSS; this one missed the import): the time-zone picker
  rendered as a raw unbounded list with no search box, its trigger lost its
  field styling, and the action buttons had no hover treatment. All fixed —
  the time-zone popover now sizes itself to the available space (pinned
  search box on top, scrolling list below) and its list actually scrolls
  inside the edit dialog (the dialog's scroll lock was swallowing wheel
  events on the portaled popover — same fix applied to the date picker).

## [0.63.0] — Folder hierarchy: organize conversations like files, keep a clean working set

Feature release: conversations get a real folder hierarchy with a Finder-like
browsing surface, while the left sidebar becomes a curated working set instead
of a mirror of the tree. Frontend + Convex only (no gateway involvement);
additive schema, zero migration — existing folders become roots and every
existing chat stays visible.

- **Folders now nest — to any depth.** A folder can hold sub-folders and
  conversations; the only structural rule is that a folder can never be moved
  into its own subtree (refused with a message). Deleting a folder removes its
  WHOLE subtree after a typed confirmation that spells out the recursive
  folder and conversation counts.
- **Every folder has a page, with three views.** Clicking a folder in the
  sidebar opens its page: a breadcrumb, "new conversation here" (the chat is
  born filed), "new sub-folder", and a persisted view toggle — **columns**
  (Finder-style, the default: one column per level from the root, auto-scrolled
  to the current level, always-visible scrollbar + edge shadows so horizontal
  overflow is obvious), **cards** (sub-folder tiles with recursive counts and
  last activity), and **list** (an indented, collapsible tree of the whole
  subtree). Folders and conversations carry context menus in all three views
  (open, rename, new sub-folder, move, color, delete / rename, pin, move,
  sidebar toggle, delete).
- **Full drag & drop, Finder conventions.** Drop a conversation or folder
  ONTO a folder (center band) to nest it; drop BETWEEN two items to choose its
  position (neighbours part to preview the slot); drop onto a breadcrumb
  segment to move it up a level; both at once — dragging into another
  container at a precise position re-parents and places it there.
- **The sidebar is a working set, not the tree.** A root folder's section
  lists the conversations of its whole subtree, each deep row naming its
  sub-folder (the "domain") in a small tinted label. Every conversation can be
  removed from / returned to the sidebar (it stays filed and searchable;
  pinned chats always show) — the toggle is always visible on the folder
  page's rows, so a ten-conversation folder is scannable at a glance.
- **Find and situate conversations anywhere.** Global search (⌘K) shows each
  result's folder path ("Client ACME › Devis"); a folder page's search box
  filters titles instantly AND deep-searches message bodies across the whole
  subtree (results land on the exact message); the chat header gains a
  clickable breadcrumb; and a filed conversation's sidebar menu gets "Open in
  folder view", which opens its folder with the row highlighted — the fast
  answer to "where does this conversation live?".

## [0.62.2] — Scheduled tab, refined: filters, clearer status, themed pickers

Corrective release for the Scheduled (crons) tab. Pure frontend; no breaking
changes.

- **Status and result are no longer conflated.** The jobs table now has two
  separate columns: "Status" carries only the job's state (Active / Paused) and
  a new "Last result" column carries the last run's outcome — OK, Failed,
  Running, an unknown gateway status shown as-is, or "—" for a job that has
  never run. The same result badge is reused in the run-history dialog, so the
  two never disagree.
- **Filter the list, then reset it — like the other tabs.** A filter bar over
  the jobs: search by name or agent, filter by state (active / paused) and by
  last result, with a Reset button that clears everything. Filtering is
  in-memory (the jobs are already loaded) and a group that is entirely filtered
  out says so instead of showing an empty table.
- **The edit dialog now follows the graphic charter.** Its fields, selects and
  message box take the chart's borders and focus ring. The time-zone field
  became a searchable list of IANA zones (type "toronto", "paris"…) instead of
  free text, and the one-shot date/time field is now a themed calendar +
  time picker (shadcn-based) replacing the OS-rendered native control — same
  saved value, so nothing changes on the gateway side. Weekday initials in the
  calendar follow the interface language.
- **Action buttons animate on hover.** The run / pause / edit / history / delete
  icons now have a charter-tinted hover (destructive tint on delete), honoring
  reduced-motion preferences.

## [0.62.1] — Talk, tuned: per-gateway activation, voice picker, mic sensitivity

Corrective release for the realtime voice lot. Additive; one operational
change (see the migration note).

- **Activation is now per gateway instance.** Realtime voice is enabled per
  instance (Settings › Platform › Voice › Talk — one switch per instance,
  like every other voice feature), replacing 0.62.0's deployment-wide toggle.
  Hermes instances state plainly that no talk surface exists. The conversation
  control now only renders on chats whose instance is enabled — and
  appears/disappears live when the switch flips (0.62.0 showed it wherever
  the gateway version allowed, and only failed on click). **Migration:** if
  you enabled talk on 0.62.0, re-enable it per instance.
- **Pick your voice and your mic sensitivity.** The talk control is now a
  compact pill styled like the agent selector: its body starts the
  conversation, its chevron opens per-user settings — the gateway's ten
  realtime voices (marin and cedar are the recommended picks) and a
  microphone-sensitivity preset (low / medium / high, for noisy or quiet
  rooms). Choices persist per browser and ride each session; the gateway
  validates everything and keeps owning the configuration (provider, model,
  default voice, realtime API key).
- **Fixes.** Enabling the instance switch no longer fails with "Invalid
  instance config"; the composer bar stays icon-only, immune to
  locale-dependent label widths.

## [0.62.0] — Talk to your agent: realtime voice conversations

Feature release: live two-way voice conversations with an agent, straight from
the composer — and voice-triggered agent tasks that land in the conversation
like any typed turn. Additive across frontend, Convex and bridge; no breaking
changes.

- **Realtime voice conversation in the composer.** Chats whose gateway
  supports realtime voice (OpenClaw 2026.7.1+) show a conversation button:
  one click opens a live WebRTC session with the agent's voice — speak,
  interrupt it mid-sentence (native barge-in), mute, hang up. The session
  token is an ephemeral secret minted by the gateway, which holds the
  realtime provider key; this deployment never sees or stores it. The mode is
  an explicit administrator opt-in (Settings › Platform › Voice › Talk tab,
  default off) and the button only renders on gateways that advertise the
  capability — a Hermes chat simply never shows it.
- **The voice can run real agent tasks.** Ask for something that needs tools
  ("what's the weather tomorrow?") and the voice model delegates to the
  chat's agent: a real agent run starts on the conversation's session, the
  voice acknowledges ("let me check"), then speaks the actual result. Long
  tasks keep going — the voice tells you the work continues and the thread
  keeps streaming.
- **Voice-triggered turns land in the thread — identically to typed turns.**
  The turn appears the moment the task starts (in-progress indicator),
  streams live, and renders through the exact same pipeline as a typed
  prompt: tool cards with inputs/outputs, generated files, error states. One
  implementation — future improvements to turn rendering apply to voice
  turns automatically.

## [0.61.0] — A composer built for dictation

Feature release: the composer becomes a first-class dictation surface. Pure
frontend; one additive chart token (`voice`); no breaking changes.

- **The composer morphs while you dictate.** Activating the mic transforms the
  composer in place: a voice-accent ring (chart-bound `voice` token), a live
  transcript ghost showing what the engine is hearing BEFORE it commits, and a
  growth cap that expands so long dictated prompts stay fully visible — while
  the conversation above remains readable and scrollable. The caret is
  auto-followed; a long spoken pause opens a new paragraph, so dictated
  prompts arrive structured.
- **Full-page focus mode, on demand.** A composer toggle opens the same
  composer — text, attachments, dictation, everything intact — across the
  whole page for heads-down dictation of long prompts; Escape (or the toggle)
  returns to the compact form.
- **Detach the composer and keep moving.** Pin the composer — whether you're
  dictating or typing — and it lifts out into a floating panel you can drag,
  resize, edit, and dictate into. Every conversation then shows a small note in
  place of its inline composer, so it's always clear which draft is in flight
  and where it belongs. Send from the panel and you land back in the target
  conversation; "dock it back" and the draft returns inline with nothing lost.
  The draft (and any live dictation) survives navigation, stays bound to its
  origin conversation, and is stopped and purged on any identity change.
  Attachments keep the draft inline (the panel carries text only). Works out of
  the box as a large, reliable typing target for external local dictation tools
  (e.g. OpenWhispr running local Whisper).

## [0.60.3] — A turn only attaches the files it actually produced

Corrective release — cross-conversation containment of the outbound file
scan (production reports). Bridge-only; no schema changes; no breaking
changes.

- **A concurrent conversation can no longer capture another mission's
  deliverables.** The end-of-turn file scan (the safety net that attaches a
  file the agent produced but forgot to announce) matched on freshness alone
  — in the shared per-instance outbound directory, a turn running in ANOTHER
  conversation at the wrong moment attached deliverables it had nothing to do
  with, and the owning conversation looked like it never received them
  (production reports, 2026-07-14/15). The scan now requires the turn to have
  actually NAMED the file — in its tool calls, their outputs, or its reply —
  which is precisely the footprint of the legitimate rescue case. Files left
  alone are counted in the bridge log for diagnosis.

## [0.60.2] — Plan progress survives back-to-back deliveries

Corrective release for 0.60.1. One guard relaxation; no schema changes; no
breaking changes.

- **A plan advance no longer gets lost between two deliveries.** When two
  sub-agent deliveries land back to back, the second can reopen the pipeline
  bubble before the first turn's estimated plan advance is recorded — the
  write-ownership guard then dropped that advance, and the plan card fell one
  step behind for the rest of the pipeline. An advance coming from a delivery
  already merged into the very same bubble is now accepted (a replayed
  delivery after a bridge restart stays deduplicated).

## [0.60.1] — Parallel delegations stay in one bubble; the spinner tells the truth

Corrective release for 0.60.0, from field retest of a real delegated
pipeline. No schema changes; no breaking changes.

- **Parallel delegations keep the pipeline in one bubble too.** A turn that
  fans out SEVERAL sub-agents at once (parallel review gates) used to orphan
  all of them — 0.60.0's chain anchoring only held for one spawn per turn,
  and the deliveries fragmented the thread again. The chain correlation now
  survives parallel spawns (the carrier turn stays certain even when which
  child is which is not), and deliveries landing back-to-back no longer race
  each other into fresh bubbles. With the pipeline back in one bubble, the
  work plan advances all the way to done again.
- **The activity spinner tells the truth.** A sub-agent killed by the gateway
  without a terminal signal used to keep the "working" spinner and the stop
  affordance armed indefinitely — leaving no way to tell whether anything was
  still running. Its delivery now settles the child on arrival (even a silent
  one), a child silent beyond the staleness TTL stops holding the spinner
  (long-running background tasks keep theirs), and a delivered child can no
  longer be repainted as "timed out" by a late watchdog.

## [0.60.0] — Delegated pipelines: one bubble, visible work, a moving plan

Reliability and visibility release for delegated (sub-agent) work, plus a
context-gauge correctness fix. Additive schema fields only; no breaking
changes.

- **Delegated pipelines land in ONE bubble.** When an agent chains sub-agents
  (audit, then rebuild, then review…), each intermediate delivery used to open
  its own assistant bubble — one prompt could fragment into seven blocks, out
  of any functional order. Children spawned inside a delivery turn now inherit
  the original turn's anchor, so every announce of the chain merges back into
  the bubble that answered you — with full replay dedup across bridge
  restarts.
- **Continuation turns show their work.** Delivery turns (sub-agent announces,
  background-task completions) carry no regular tool frames on the wire; their
  tool calls now surface as activity cards (name + outcome) derived from the
  gateway's item stream — including the `sessions_spawn` that keeps a chain
  going. A continuation that only ran tools is no longer silently discarded
  (its plan/spawn activity used to vanish entirely), and its text-less close
  no longer paints the merged reply as "interrupted" — while a real user Stop
  or a regeneration keeps its interrupted status.
- **The work plan keeps moving during delegated work.** The full plan content
  never reaches the wire on delivery turns, so the plan card used to freeze at
  its first state ("0/4 steps" through an entire pipeline). Each plan update
  observed on a delivery turn now advances the last known plan one step — and
  settles it when the pipeline finishes cleanly — clearly labeled as estimated
  progress in the card.
- **The context gauge shows the real window fill.** On long sessions managed
  by a context engine (LCM), the gateway's session counter is cumulative —
  the gauge could read absurd values ("859% - 3194.3k/372.0k", production
  report). The bridge now stamps the actual window usage of the last turn,
  and the gauge refuses to present a cumulative counter as a fill percentage.

## [0.59.0] — Collaborative documents: edit a delivered file, hand it back

Feature release. One additive table (`documentDrafts`); no breaking changes.

- **Edit delivered text documents in place.** The right-panel viewer gains an
  "Edit" mode for text documents (markdown, txt, csv, json, logs): change the
  content directly, auto-saved as YOUR draft — the delivered file itself stays
  untouched, so the conversation history remains exact. The rendered preview
  shows your draft (clearly badged), and the original is one "discard" away.
- **Hand the edited version back to the agent.** "Use in prompt" adds your
  edited document to the composer: as a file attachment on instances that
  support them, or as a safely fenced inline block on instances that do not
  (Hermes) — the loop works on EVERY gateway, no configuration required.
- **The panel follows the document, not a frozen file.** When the agent
  delivers a new version of the same document, the open viewer offers to
  switch to it in place — edit, send back, review, repeat: the canvas-style
  collaboration loop, Atrium-shaped.

## [0.58.0] — OpenClaw 2026.7.1 (release) validated

Compatibility release. No breaking changes; no schema changes.

- **OpenClaw 2026.7.1 (release) validated.** The shipped release passed the
  full live validation suite (9/9 scenarios: streaming contracts, tools,
  plan updates, media delivery, sub-agent announce merge, async tasks, cron,
  Hermes co-run) with zero contract drift from the previously validated
  release candidate. Gateways upgrading to 2026.7.1 are fully within the
  bridge's directly validated support range.

## [0.57.0] — Cross-conversation references

Feature release. No breaking changes; no schema changes.

- **Reference a conversation inside another one.** Every chat's ⋯ menu in the
  sidebar gains "Copy conversation reference" — an env-labeled identifier
  (`dev-…`) you can paste into ANY chat's composer. The paste is recognized
  automatically and attaches the referenced conversation as a markdown export
  (title, agent, chronological transcript), so the receiving agent can read
  the full verbatim — including conversations held with an agent on another
  gateway. Resolution is owner-scoped and silent: an unknown or foreign
  reference simply pastes as plain text. Long conversations export the newest
  window and say so in the file header.

## [0.56.0] — Conversation bookmarks; deliveries return to their turn

Feature + ordering release. No breaking changes; one additive table
(`chatBookmarks`) and one additive field (`chatReads.activeBookmarkId`).

- **Conversation bookmarks (IntelliJ-style).** Hover any block of a reply and
  click the gutter flag to place a bookmark — on a whole message (user turns,
  the reply's ⋯ menu) or on ONE paragraph/section inside a long delivered
  answer. Placed bookmarks show as amber markers (rename/delete via their
  popover), a floating x/y rail + mod+shift+↑/↓ navigate the ring, and
  reopening a chat lands directly on the bookmark you last worked at (deep
  links via `?m=` keep priority). A quiet flag in the sidebar shows which
  chats hold bookmarks. Bookmarks are per-user and never leave the account.
- **Background-task deliveries merge back into THEIR turn.** When a follow-up
  (and its reply) interleaved before a background task finished, the delivery
  used to open a fresh bubble at the bottom — reading as an out-of-order
  answer. An anchored delivery now reopens its own bubble even after the
  conversation moved on; only unanchored (inferred-chain) deliveries keep the
  conservative bottom fallback.
- **The "sub-agent is working" indicator sits under its turn.** It used to
  float at the bottom of the thread, where a queued follow-up made it read as
  belonging to the waiting message; it now anchors under the bubble that owns
  the running work (bottom fallback only when the anchor is unknown).

## [0.55.4] — The activity indicator survives between chain links

Feature/bug-fix release (Convex + bridge + frontend). No breaking changes.

- **The thread's activity indicator now stays alive across a sequential
  background chain** (e.g. slide-by-slide generation). Between two links the
  next task was invisible (the gateway emits no tool frames on delivery
  runs), so the spinner died until the next delivery. The task probe now
  also DISCOVERS the chat's live registry tasks (server-side session filter
  on `tasks.list`) and adopts them as anchored engagements before their
  delivery — the indicator runs continuously and the delivery merges through
  a proper anchor instead of the read-side chain fallback. The thread's
  reconcile poll gains a grace window (4 min after the last task activity)
  so it can see the next link even while nothing is locally running.
- **Fixed: the task reconcile never ran on multi-agent per-turn chats.** The
  probe read the chat-level instance name, which a routed chat doesn't have
  — it now falls back to the newest routed message's instance.
- **Fixed: a merged chain bubble visibly blanked and re-typed its whole
  content on every link.** Each delivery merge re-streams the accumulated
  text and the markdown typewriter reveal replayed it from scratch (reported
  live: ~10 rapid flashes at the end of a 67-slide chain). Merged bubbles now
  render instantly — the smoothing stays on for ordinary streaming.

## [0.55.3] — Support access self-heals; report references visible to admins

Bug-fix release (Convex + frontend). No breaking changes.

- **Fixed: built-in API-key roles went stale until an admin happened to visit
  the Roles tab.** A permission added to a built-in role definition (e.g.
  `feedback.respond` on the `agent` role) only reached existing deployments
  when the lazy role-seed ran — until then every key minted with that role
  got 403s on the new surface. Built-in roles now self-heal at auth time
  (the checked permission set is the union of the stored row and the code
  definition — built-ins are not admin-editable by design, the seed already
  overwrites any drift).
- **Built-in roles are now explicitly read-only** (server-enforced). Editing
  one appeared to work but was silently undone by the role seed — an
  ineffective revocation. The Roles matrix now explains this and points to
  custom roles for tailored permission sets.
- **Settings ▸ Observability ▸ Feedbacks now shows each report's shareable
  reference** (the `env-id` the reporter saw at submit time, and the id the
  key-authed support API takes). Without it, an admin had no way to hand a
  report to the support agent — the reporter's submit dialog was the only
  place the reference ever appeared.

## [0.55.2] — Sequential task chains keep one bubble

Bug-fix release (Convex only). No breaking changes.

- **Fixed: sequential background-task chains (e.g. slide-by-slide image
  generation) split into one bubble per delivery.** Measured live on OpenClaw
  2026.7.1: the gateway emits NO tool frames on delivery runs, so a task
  started inside one (deliver item N, start N+1 in that same run) is invisible
  to the bridge — no engagement is ever acked for it, and every subsequent
  delivery opened a fresh bubble with no anchor (reported on dev during a
  67-slide regeneration). Delivery runs without an engagement row now resolve
  their anchor through the CHAIN itself: the newest anchored same-tool
  engagement of the chat — or the last bubble already carrying that tool's
  delivery family — receives the next link, provided that anchor is still the
  conversation's last message (everything else keeps failing closed to a
  separate bubble). The merged link's row is anchored at merge time, and rows
  born inside a delivery/announce run denormalize their inherited anchor at
  creation, so chains stay resolvable in one hop.

## [0.55.1] — Background work you can trust: async tools tracked, merged and verified

Bug-fix release (Convex + bridge + frontend). No breaking changes; the schema
changes are additive.

- **Fixed: async tools (image/video generation…) broke the one-bubble
  contract.** A turn that started a gateway background task used to end with
  a false "empty response" error, show NO indicator while the task worked,
  and deliver the result as a separate bubble — with the sub-agents spawned
  during that delivery losing their metadata anchor (reported live on dev,
  root-caused from gateway logs + frame captures). Now: the async tool's
  structured ack ({async:true, taskId}) records an ENGAGEMENT anchored to the
  requesting turn; the thread indicator runs through the whole background
  window; the delivery run (`<tool>:<taskId>:ok`) merges into the requesting
  turn's bubble exactly like sub-agent announces (same fail-closed rules,
  same replay dedup); and a sub-agent spawned inside a silent delivery run
  inherits the engagement's anchor, so ITS result merges into the right
  bubble too.
- **The gateway's task registry is now the source of truth.** While an
  engagement spins, Atrium verifies it against the gateway (`tasks.get`
  through the bridge) instead of guessing: a task whose delivery frame was
  missed (bridge restart, dropped wake) settles from the registry's verdict;
  a registry-unknown OLD task is honestly marked lost; transient probe
  failures never touch local state; and an unverifiable task expires via a
  24h safety net instead of spinning forever. Background tasks show in the
  sub-agent monitor as informational "Background task" rows — and they never
  block sending new messages (only real sub-agent sessions hold the
  composer).
- **Fixed: pausing a Hermes cron made it disappear for good.** Hermes'
  `cron.manage` list API cannot show disabled jobs, so a cron paused from the
  Scheduled tab vanished from the table with no way to re-enable it from
  Atrium (validated live against the 0.18.2 bench: the pause itself works —
  the job just becomes invisible). The pause/resume toggle is therefore no
  longer offered on Hermes jobs (delete remains); the server refuses the
  underlying update fail-closed. Ask the agent in chat to pause/resume a
  Hermes cron; OpenClaw jobs keep the full toggle.

## [0.55.0] — Scheduled jobs managed end-to-end, and the agent's work plan live in the reply

Feature release (Convex + bridge + frontend). No breaking changes; the schema
changes are additive.

- **Watch the agent's plan unfold, live.** When a model maintains a work plan
  (the `update_plan` tool of GPT-5-family runs), the reply shows a "Plan —
  x/y steps" card with a progress bar: steps flip from pending to in-progress
  to completed in real time while the turn streams, each update's short
  "what changed" note included. Always visible (even with Tools off), the
  card folds to its one-line summary once every step is done — so the user
  can judge the planned vs delivered work at a glance.

- **When the agent creates or changes a cron, the reply shows it.** A turn
  that created, updated or removed scheduled jobs now carries a dedicated
  "Scheduled jobs" section in the reply — always visible, even with Tools
  off — listing each job with its operation (Created/Updated/Removed), name
  and schedule. Clicking one opens its LIVE detail in the right panel:
  status, human-readable schedule, next run, agent, delivery mode and the
  job's prompt, plus its recent run history.
- **Act on a cron right from the chat.** The detail panel offers Run now,
  Enable/Disable, Delete (with confirmation) and a jump to Settings >
  Scheduled — so a mis-scheduled job can be fixed the second the user
  notices it. A job deleted since the message still shows its message-time
  snapshot with an honest notice.
- **Settings > Scheduled graduates from read-only to full management.** Per
  job: run now, pause/resume, delete, and an editor for the name, the
  frequency (cron expression + timezone, "every N minutes/hours/days", or a
  one-shot date) and the job's message. A per-job History dialog shows the
  latest runs with their status, result summary, duration and errors.
  Untouched fields are never resent (no silent truncation of long prompts or
  sub-minute cadences); emptied required fields are refused loudly.
- **Cron syntax, translated for humans.** Wherever a schedule shows its cron
  expression (the detail panel, the Scheduled table), a plain-language line
  now sits under it — "30 9 * * 3" also reads "every Wednesday at 09:30", in
  the user's language with locale-correct day/month names and time format.
  The raw syntax always stays; expressions beyond the common shapes simply
  show no translation rather than a wrong one.
- **Scheduled jobs one click away.** The sidebar gains a "Scheduled" shortcut
  right above Library and Settings, landing on Settings > Scheduled.
- **Honest per-provider surface, version-gated.** OpenClaw gateways get the
  full management set (verified live against 2026.7.1); Hermes offers
  pause/resume and delete (its real `cron.manage` surface). Older gateways
  that can only LIST keep the read-only tab — actions never appear where the
  gateway can't honor them. Every mutation is ownership-checked server-side
  (the job's agent must be one of the caller's entitled agents, fail-closed)
  and audited. Long prompts and names are never silently truncated by an
  edit: oversized values are refused, and a prompt beyond the editor's
  round-trip limit keeps its message editing in chat only.

## [0.54.2] — You can see the background work, and set your own text size

Bug-fix and comfort release (Convex + bridge + frontend). No breaking changes;
the schema change is additive.

- **You can now SEE that background work is happening — even with Tools off.**
  While a delegated sub-agent is still working after the reply settled, and
  again while the gateway composes each result delivery, the thread shows a
  discreet animated indicator ("A sub-agent is working in the background…" /
  "The agent is finalizing its reply…"). It is independent of the Tools
  toggle, disappears the moment real streaming starts, never lingers on a
  reopened chat, and is robust to clock skew between browser and server.
- **Sub-agents spawned during a result delivery keep their metadata.** A
  follow-up sub-agent launched while the gateway was delivering a previous
  result used to appear with almost no details; it now carries its task,
  model/provider, cleanup mode and agent id, and stays attached to the message
  that spawned it — so multi-wave deliveries (result, then a relaunched
  sub-agent, then its result) all merge into the same bubble with full
  attribution in the sub-agent monitor.
- **Pick your text size.** Preferences now offers Small / Normal / Large /
  Extra-large text. The choice scales the entire interface proportionally,
  applies instantly, follows you across devices (stored with your profile),
  and is restored before first paint — no size jump on load, including on the
  sign-in screen.

## [0.54.1] — One question, one answer: sub-agent results land in the same bubble

Bug-fix and reliability release (Convex + bridge). No breaking changes; the
schema changes are additive.

- **Fixed: a delegated task no longer produces two replies.** When an agent
  handed work to a sub-agent and finished its own turn before the sub-agent
  was done, the sub-agent's result used to arrive as a SECOND assistant
  message minutes later. The result announcement now REOPENS the original
  reply and streams into it: one bubble carries the agent's acknowledgement,
  then the real result (text and generated files), with the unread dot /
  reply sound firing when the result actually lands. Falls back to the old
  separate-bubble behaviour whenever merging would be wrong (the conversation
  moved on, the original reply failed or was stopped, or another sub-agent
  result is still streaming in).
- **Interrupted deliveries recover.** If the bridge dies mid-result, the
  gateway's redelivery resumes into the same bubble without duplicating text
  or files; a redelivery of an already-delivered result is recognized and
  ignored (no duplicate messages, parts, or storage blobs). Stopping the
  delivery with the Stop button is final — a later redelivery won't reopen it.
- **Stream writes are generation-checked.** Every bridge write (text deltas,
  snapshots, tool/media parts, phase updates, finalize) now carries the run it
  belongs to, so a late or retried write from a previous turn can never
  corrupt a reply that was since reopened for a sub-agent result — including
  the user's Stop, which only ever settles the turn it targeted.

## [0.54.0] — Folders that talk back, and your agents' schedules in one place

Feature release (Convex + bridge + frontend). No breaking changes; the schema
changes are additive.

- **Project folders got a real context menu.** The ⋯ menu on a sidebar folder
  now offers Rename (dialog), a color swatch grid, and Delete (with the
  existing chat-count confirmation) — no more dead-end folders you can't
  rename.
- **Each folder carries a subtle color of its own.** Every project gets a
  stable auto-assigned tint (overridable from the menu, 8 presets); the folder
  shows a small swatch, and when open, its conversations are tied together by
  a thin tinted rail. Deliberately low-key: it separates folders at a glance
  without pulling the eye. All hues are theme-pack variables (`--oc-accent-*`)
  and tuned for both light and dark modes.
- **A folded folder now tells you what's happening inside.** A breathing pulse
  on the folder header means a conversation inside is generating right now; a
  dot means a reply landed that you haven't read. Both aggregate the folder's
  conversations and disappear when you open it (the rows then carry their own
  signals). Individual chat rows show the same in-flight pulse.
- **Replies no longer pop folders open.** An arrival in a conversation you
  filed away leaves the folder folded (the aggregate dot/pulse carries the
  signal); only "locate me" flashes — a branch you just created — may unfold
  the section. Stale flashes now self-expire instead of firing minutes later.
- **The whole sidebar row is clickable.** Opening a conversation no longer
  requires hitting the title: the provider badge, the age label and the empty
  space all navigate too (the drag handle and the ⋯ menu stay exempt), which
  makes narrow sidebars much more forgiving.
- **New "Library" shortcut in the sidebar** — jumps straight to Settings ▸
  Personal ▸ Files.
- **New Settings ▸ Personal ▸ Scheduled tab.** A read-only listing of the
  scheduled jobs (crons) your agents run on their gateways — name, agent,
  schedule, next run and paused/active state, grouped per gateway, on both
  OpenClaw and Hermes. You only see the jobs of agents you are entitled to;
  a job with no explicit agent resolves to the gateway's own default agent
  (fail-closed when unknown). Creating or changing a job stays a chat gesture —
  the agent's cron tool call is visible right in its reply — and the tab is
  capability-gated, so gateways that can't list jobs say so honestly instead
  of erroring.
- **Sidebar busy signal is cheap by construction.** The "generating right now"
  indicator reads one per-user index range — another user's streaming tokens
  never cost your sidebar anything.
- **Folders can be reordered by drag & drop — grab them anywhere.** No grip
  needed: pick up a conversation or a folder from any point of its row (4px of
  mouse travel starts the drag, so a plain click still opens/toggles; on touch
  a long-press picks up, so swipes keep scrolling). While dragging, the other
  folders slide apart to preview the drop slot and the order persists on
  release. Dropping a chat onto a folder header files it there too; keyboard
  reordering stays available through hidden focusable handles.
- **Folder headers read left-to-right again.** The folder's color now lives in
  its chevron (one glyph instead of chevron + swatch), the name starts right
  after it with the full row width (ellipsized when long), and the reorder
  actions menu stays on the right, hover-only. Chat rows follow the same
  convention and read title-first from the left edge.
- **Sidebar resizing is smooth now.** Dragging the sidebar (or the right
  panel) edge paints the width directly per animation frame instead of
  re-rendering the whole app per pixel — the stutter is gone; the width is
  saved once on release.
- **Clearer in-flight and unread language on the rows.** A conversation being
  generated shows a thin animated bar hugging the row's right edge ("this chat
  is moving"); an unseen reply shows a softly pinging dot in the same spot.
  Both take the folder's tint (or the theme's primary), fade out on hover, and
  respect reduced-motion. The new-conversation flash now derives its color
  from the active theme/folder as well.
- **Hover and active rows are readable on every theme.** Hovering or selecting
  a conversation now switches its text to the theme's paired accent foreground
  (no more white-on-white on themes with dark accents), hover reads lighter
  than the selected row, and the default Atrium theme's row contrast was
  raised so both states are actually visible.
- **The per-row gateway badge is gone.** With per-turn agent routing a single
  conversation can span gateways, so a chat-level OpenClaw/Hermes pill no
  longer means anything — the rows (and the matching preference) were
  simplified away.
- **The Settings link got its icon** (matching the Library shortcut above it).

## [0.53.0] — Agents you can understand at a glance

Feature release (Convex + frontend). No breaking changes; the schema change is
additive.

- **Agents get an understandable directory.** Admins can now write a one-or-
  two-sentence specialty blurb per agent (Settings ▸ Instances ▸ Manage
  agents); it shows as a subtitle under the agent in both pickers (new chat +
  per-turn selector), and the picker search matches it — typing a need
  ("pptx", "convert") finds the right specialist even when its name doesn't
  contain the term.
- **Fixed: designating the document-converter agent failed with "save
  failed".** The instance-config parser was missing `converterAgentId` from
  its allowlist, so the Chat-defaults ▸ Document converter select could never
  save (a 0.45 bug). The designation now round-trips — and it stays an
  Atrium-side setting (never dispatched to the bridge).
- **A reply's contextual menu now shows how long it took.** Under the
  timestamp, settled assistant replies show "Generated in 42 s" (timer icon;
  minutes/hours formatted human-readably). Streaming turns and branch copies
  show nothing — the duration is only shown when it is real.

## [0.52.0] — Ready for OpenClaw 2026.7.1 and Hermes 0.18.2 (gpt-5.6 era)

Compatibility release (bridge + Convex). No breaking changes.

- **OpenClaw 2026.7.1 is validated ahead of its release.** The full live bench
  suite ran against the published `2026.7.1-beta.2` image — chat round-trips,
  streaming, tool turns, sub-agents, inbound vision, outbound file delivery,
  explicit compaction (with the checkpoint surfacing in the compaction-history
  API) and post-compaction continuity. The bridge compat manifest now declares
  the `2026.5.19 → 2026.7.1` supported range, so instances upgrading to the
  2026.7.1 release stay fully within validated support the day it ships.
- **The gpt-5.6 model family works end to end.** Conversations, tool turns,
  sub-agent delegation and compaction were validated on `gpt-5.6-sol`; the
  chat's Advanced panel lists the 5.6 models from live discovery and the
  per-chat model knob switches to them; the context gauge follows the larger
  5.6 window (372k). A model your subscription does not serve yet surfaces a
  clean, actionable error — never a stuck turn.
- **Version strings with a pre-release tag are now understood.** A gateway
  announcing `2026.7.1-beta.2` used to be treated as an unknown version and
  dropped to the conservative capability floor (knobs, agent files and
  session compaction switched off). Pre-release versions now order
  semver-style — below their release, above everything older — on both the
  bridge and the Convex mirror, so betas resolve their real capabilities.
- **Hermes 0.18.2 is validated.** Send/streaming, session continuity, tool
  turns, `delegate_task` delegation, file delivery and composer uploads
  (file.attach) all re-validated live on the upgraded gateway; the manifest
  now declares `0.18.0 → 0.18.2`.
- **The vendored OpenClaw protocol contract moves to 2026.7.1.** The drift
  watch found exactly one new protocol field in the beta
  (`agent.effectiveResponseUsage`, session-config metadata) — it is now part
  of the known surface, so a 2026.7.1 install reports zero drift.

## [0.51.0] — CSV, log and JSON files get real renders in the document viewer

Feature release (frontend only). No breaking changes.

- **A CSV file opens as a real table.** In the document viewer, `.csv`/`.tsv`
  files render as a table with a sticky header and click-to-sort columns
  (numeric columns sort numerically; a third click restores file order).
  Parsing is RFC 4180-aware — quoted fields containing delimiters, doubled
  quotes and even newlines stay in one cell — and the delimiter is
  auto-detected (comma, semicolon or tab, so French-style `;` CSVs just work;
  a `.tsv` always splits on tabs). Very large files show the first 1 000 rows
  and 100 columns with honest "N of M" banners instead of freezing the panel.
- **A log file opens colorized.** `.log` files tint each line by severity —
  errors red, warnings amber, debug/trace dimmed — so scanning a long log for
  the failure takes a glance, not a search. Lines without a level marker stay
  neutral (`errors_total=0` is not an error).
- **A JSON file opens as a collapsible tree.** Keys bold, values colored by
  type, small nodes pre-expanded and deeper/large nodes loading lazily on
  expand (with a hard per-node cap and an explicit "+N more" line) — a large
  payload can't freeze the panel. 64-bit integer ids are displayed losslessly
  instead of silently rounded. Invalid (or preview-truncated) JSON falls back
  to the raw text with an explicit note.
- **Every rich render keeps a Raw toggle, and your choice is remembered per
  type.** The viewer's mode bar (Table/Colorized/Tree/Rendered vs Raw) now
  stores your last choice per file type on this browser: if you always want
  CSVs raw, they open raw — without affecting how markdown or JSON open.
- **The document panel can now open much wider.** Its maximum width follows
  your window (up to ~72% of it) instead of a fixed 900 px cap, so on a large
  screen you can pull the panel across most of the window to read a document
  comfortably — collapse the sidebar for even more room. The remembered width
  still re-fits automatically when the window shrinks.
- **Fixed: rows no longer peek above the pinned CSV header while scrolling** (a
  Chrome sticky-positioning quirk with collapsed table borders and padded
  scroll areas).

## [0.50.0] — The bridge status tells the whole truth

Feature release (frontend + Convex). No breaking changes.

- **The Bridge panel no longer says "operational" while your gateways are
  down.** During a gateway backup or maintenance, the bridge process is fine
  but its gateways stop answering — chats correctly showed the
  gateway-unreachable banner, yet Settings → Bridge kept a green "Bridge
  operational" header. The header (and the tab's status dot) now have a third,
  amber state: "Bridge reachable · N instance(s) unreachable", naming the
  affected instances and explaining that their conversations pause and resume
  automatically once the gateway (or that instance's dedicated bridge) is
  back. Red still means the bridge itself is down or erroring. The amber state
  reads the same per-instance signal that pauses the affected composers, only
  counts instances the discovery poll actually targets, and tolerates
  duplicate instance rows.

## [0.49.0] — Agent proposals land in Atrium; the app learns to tap you on the shoulder

Feature release (Convex + frontend + MCP). No breaking changes; the schema is
additive and the new MCP parameter is optional.

- **An agent's improvement proposal is now readable in Atrium — no more SSH to
  the gateway host.** `report_anomaly` (API + MCP) accepts optional
  `attachments` (up to 4 documents, 48k chars each — out-of-bounds is an
  explicit 400, never a silent truncation). The Anomalies tab shows a "Read
  the proposal" button that opens the full text in a dialog. The content is
  stored in its own child table and fetched on demand, so anomaly lists and
  scans stay light no matter how many proposals accumulate; the anomaly row
  itself carries only name + size.
- **Admins are notified the moment a user files a report.** A submitted
  feedback report now fans out a bell notification (with badge) to every
  admin, deep-linking to the Feedbacks tab — reference and category only,
  never the user's free-text comment.
- **Notification sounds and system notifications, per user (new "Notifications"
  preference group, all opt-in).** A synthesized Atrium sound signature plays
  on a new bell notification; a browser system notification can fire when the
  tab is in the background (enabling it triggers the browser permission
  prompt); and a discreet blip can mark a reply finishing in one of your
  conversations. Arrival detection is identity-based and baselined, so a page
  reload or an impersonation switch never replays old notifications.
- **Run several conversations at once.** When a reply finishes in a chat you
  are not looking at, its sidebar row flashes briefly and keeps a subtle dot
  until you open it; switching to the chat (or returning to the tab) clears
  it. A reply landing in a hidden tab keeps its unread state until you
  actually come back. Per-user read-state lives in its own table and query, so
  the hot chat-list query gains no extra reads; unread dots appear quietly as
  chats are visited (no wall of stale dots on upgrade).
- **Pick your text size.** Settings → Preferences gains a "Text size" control
  (Small / Normal / Large / Extra large) that scales the whole interface for
  reading comfort. The choice applies instantly, follows you across devices
  (stored on your profile, like the theme), and is cached locally so pages —
  including the sign-in screen — render at your size from the first paint.

## [0.48.0] — Files you can actually grab, markdown you can actually read

Feature + fix release (frontend + Convex + deploy docs). No breaking changes;
additive only.

- **Fixed: "show raw source" no longer reads "(no text)" on delegated
  replies.** When an agent delegates and the visible answer is the
  sub-agent's result, the raw-source view now shows that exact text (labeled
  as the sub-agent's raw result) instead of claiming the message is empty.
- **Fixed: the reply's ⋯ menu stays open on earlier messages.** On any message
  except the last one, opening the new contextual menu closed it again
  instantly (the hover-revealed action bar unmounted underneath it). The menu
  now holds the action bar visible while open.
- **File chips download again — with an explicit preview arrow.** Clicking a
  delivered file (its name or the new download icon) downloads it for real —
  including cross-origin storage files that used to just open in a tab — while
  modified clicks (Ctrl/Cmd/middle) keep their native link behavior. Files the
  right panel can display get an extra arrow at the far right that opens the
  preview. Routing every viewable file into the viewer had made the file
  itself hard to reach (live report: a delivered 22MB PPTX the user could not
  save).
- **Markdown files preview fully rendered.** Opening a `.md` file in the right
  panel now shows the interpreted document (the same rendering as chat
  replies), even when it was delivered with a generic text mime; a
  Rendered/Raw toggle at the top switches to the exact source.
- **API keys and feedback references now name their environment.** A minted
  observability key reads `oc_<env>_…` (e.g. `oc_prod_…`) and a feedback
  reference reads `<env>-<id>`, both from the deployment's `ATRIUM_ENV_LABEL`
  — the same unambiguous construction as a Convex deploy key, so a pasted
  identifier always tells you which environment it belongs to. Operators: set
  `ATRIUM_ENV_LABEL` (e.g. `dev` / `prod`) on each Convex deployment (the
  compose/Helm bootstrap scripts push it from your `.env`/values; blank leaves
  a previously set label unchanged — remove with
  `npx convex env remove ATRIUM_ENV_LABEL`). Unlabeled deployments keep the
  legacy shapes.

## [0.47.0] — Branching flows like ChatGPT

Feature release (frontend + Convex). No breaking changes.

- **Branching now lives in the reply's ⋯ menu, asks for a name, and keeps you
  where you are.** The branch action moved from a standalone icon into a new
  "More actions" contextual menu on each assistant reply. Picking it opens a
  small dialog asking for the new conversation's name (blank keeps the current
  title); on confirm the branch is created WITHOUT leaving the current chat —
  the new row pulses briefly at the top of the left panel so your eye catches
  exactly where it landed (its section auto-expands if folded), and a toast
  confirms it (useful when the sidebar is collapsed). Click the row whenever
  you want to continue the tangent; reduced-motion setups get a static
  highlight instead of the pulse.
- **The ⋯ menu sits at the end of the action row and carries more context.**
  Like ChatGPT: the menu opens with the message's date and time as a quiet
  header, and the "show raw source" toggle moved off the action bar into the
  menu. On a branched conversation, copied messages show their ORIGINAL time,
  not the copy time.

## [0.46.0] — Branch a conversation into a new chat

Feature release (frontend + Convex + bridge). No breaking changes; additive
schema only.

- **Branch from any reply into a new chat.** A new action on every assistant
  message forks the conversation: the new chat opens instantly with the same
  history up to that point (messages and their file attachments — no duplicated
  storage), so you can dig into a tangent while the original conversation
  continues untouched. The branched chat keeps the same agent, title and
  project; on your first message there, the agent is re-grounded with the
  carried history through the existing rehydration engine (rolling summary
  included when applicable) — on OpenClaw and Hermes alike. History carried is
  bounded to the visible window (the newest 200 messages before the branch
  point); a branch never includes anything said after it.
- **A branch is a full continuation, not a bare transcript copy.** The fork
  also carries your per-chat model/reasoning settings, the per-message agent
  attribution and last-used agent of a multi-agent conversation, delegated
  sub-agent result cards (display-only in the branch), and pasted-file
  visibility — and it lands at the top of the chat list like any new chat.
  Branching is refused on a reply still being written; operator rehydration
  kill-switches keep working (a branch never overrides them).
- **Hermes agents now recover their conversation on a fresh session.** When a
  Hermes chat opens a brand-new server session — a branched chat's first
  message, or an auto-recovery after the stored session vanished — the prompt
  now carries the conversation history (both transports), so the agent
  continues instead of starting cold. Session ids are persisted only once the
  gateway actually accepted the prompt, so a failed first send retries cleanly.

## [0.45.1] — Delegating turns no longer look like failures

Corrective release. Bridge only; no breaking changes.

- **A turn that hands off to a sub-agent is no longer shown as an error.** When
  an agent does its work and then calls `sessions_yield` to let a sub-agent
  finish and answer (the real reply then arrives as a separate follow-up
  message), the handing-off turn produces no text of its own — and was being
  flagged as an "empty response" error card, even though the conversation
  succeeded. An explicit yield is now recognized as a deliberate hand-off, so
  that turn finalizes cleanly. This also stops such turns from inflating the
  failure count in the Bridge connections stats (live prod, 2026-07-10).

- **The Bridge tab no longer flags a false "unknown protocol fields" warning.**
  The OpenClaw 2026.6.11 gateway stamps five sub-agent metadata fields onto its
  agent events (a child's role and control scope, its parent session key, its
  runtime, and the parent's child-session list). These are benign, additive
  fields the bridge already passed through untouched, but the protocol-drift
  detector had not yet learned them — so Settings ▸ Platform showed a red
  "5 unknown fields" badge. They are now part of the recognized 2026.6.11
  protocol surface, so a validated install reports zero drift again. Metadata
  field names only — no conversation content is ever inspected.

## [0.45.0] — Read documents in a side panel, without leaving the conversation

Feature release (frontend + Convex). No breaking changes; additive schema only.

- **A document viewer in the right panel.** Click a file in a conversation and it
  opens in a resizable side panel — the conversation stays live on the left, so
  you can read a report and keep chatting. PDFs render page-by-page with a
  thumbnail rail, pager and zoom (via an in-browser PDF engine, loaded on demand
  so it never slows startup); images, audio, video and text/code files render in
  place too. Works for files you send AND files an agent produces, on both
  OpenClaw and Hermes.

- **Office files (PowerPoint, Word, Excel) render as PDF — through your own
  agent.** When you open a .pptx/.docx/.xlsx, Atrium asks the instance's
  designated converter agent to turn it into a faithful PDF (using that agent's
  own skills — Atrium embeds no conversion software), then shows it in the same
  viewer. The result is cached, so it converts once and opens instantly after.
  Conversion is opt-in per instance: an admin designates the converter agent in
  Settings ▸ Platform (none = Office files stay download-only). If a conversion
  can't be produced, the panel falls back to a download link — never a dead
  spinner (a timeout and a per-user queue keep it honest even when several files
  are opened at once).

## [0.44.2] — Turns that heal themselves, alerts that catch real incidents

Stabilization release for the newly opened platform (frontend + Convex +
bridge). One additive schema field; no breaking changes.

- **A transient gateway session conflict no longer kills the turn.** An OpenClaw
  gateway can reject a message with "reply session initialization conflicted" —
  a short-lived internal race (e.g. while it flushes the previous turn's memory)
  that the gateway's own channels simply retry. Atrium now does the same: when a
  turn fails this way *before producing anything*, it is retried automatically
  (up to twice, ~5s then ~15s — the same delete-and-regenerate a user would do by
  hand, so the gateway session is cleanly reset first). The retry stands down the
  moment you move on (a new message, a delete, a manual regenerate) and never
  runs for the internal utility chats. If the conflict persists, the error card
  stays — now with a clear explanation and a "resend your message" hint instead
  of a raw gateway error (live incident, 2026-07-09).

- **Failed turns now count as failures in the Bridge connections stats.** The
  Settings ▸ Bridge connections table counted only transport-level send
  failures, so a user with two errored turns still read "0 échec(s)". Turn-level
  failures (a run that errors after its send was accepted) are now recorded
  against their connection — without affecting availability or the anti-deadlock
  health semantics — and the "échec(s)" figure includes every failure class.

- **The stream-errors detector now catches what real users actually hit.** A
  real user's two consecutive errored turns sat exactly under the old alert
  threshold of 3, so the admin was never notified of the platform's first real
  incident. Real errors now alert from 2; user Stops (aborted turns) no longer
  count toward the alert at all — pressing Stop is a choice, not a failure —
  though a mass-interrupt burst still raises a critical. The anomaly also now
  carries a sample correlation id, so the admin can jump straight from the
  notification to the failing turn in Traces.

- **Old trace windows are no longer silently empty.** Querying Traces (UI or
  API) with a from/to window only searched the newest ~500 events of the whole
  table, so investigating an incident more than a few hours old returned
  nothing — misleadingly. Windowed queries now range the time index directly:
  any window in the 14-day retention is addressable.

- **File readers now see every file of their agents — MEMORY.md and USER.md
  included.** A user granted the agent-files permission previously saw only the
  four rules files (AGENTS/SOUL/IDENTITY/TOOLS.md); memory-class files were
  hidden even in read, which blocked the legitimate "did my agent actually
  memorize my instructions?" check on a personal agent. The visibility model is
  now grant-aligned: a non-admin reads **all** files, but **only** for agents
  they already have chat access to — someone who can talk to an agent can ask it
  to print any of its files anyway, so the old depth filter protected nothing,
  while reading files of agents you *cannot* talk to stays forbidden. Writes are
  unchanged (admin-only, audited).

## [0.44.1] — No more heartbeat jitter on Safari and iOS

Corrective release. Frontend only; no breaking changes.

- **The whole page no longer trembles on Safari and iOS.** With the ambient
  effects on (the default), the brand "heartbeat" pulse drove a page-wide rhythm
  that WebKit — macOS Safari and *every* iOS browser (Chrome, Firefox and Edge on
  iOS are all WebKit) — mis-handled: it re-laid-out the whole document on each
  beat, so the left sidebar, the top bar and nearly everything jittered by a few
  pixels in time with the pulse. On those browsers the ambient beat is now frozen
  — the same fallback already used for the "reduce motion" accessibility setting —
  so the glows stay, just static, and the layout is rock-steady. Other browsers
  are unaffected and keep the animated ambience. (If you ever want the ambience
  off entirely, `localStorage.setItem("oc.ambiance","off")` then reload.)

## [0.44.0] — Disabled agents stay disabled, and a down instance says so

Reliability and access-control release. A one-time, self-healing data backfill
runs on first deploy (see below); no breaking changes.

- **A disabled agent is now unusable everywhere.** Disabling an agent for an
  instance (Platform ▸ Agents) previously only hid it from the picker — it could
  still be added to a group or granted to a user, and a group that carried it
  kept routing to it. A disabled agent is now blocked across the whole app: it
  can't be routed to, can't be added to a group, can't be granted to a user, and
  is shown greyed (not selectable) in the group and per-user access editors. An
  agent that was already the group/user default and then gets disabled stops
  being offered as a target. Enforcement is opt-in strict: an agent counts as
  usable only once explicitly enabled, so a newly discovered agent arrives
  disabled and an admin turns it on (Platform ▸ Agents) before anyone can use it.

- **Safe rollout for existing installs.** So the new rule never hides agents that
  predate it, a one-time background backfill stamps every already-discovered
  agent as enabled on first deploy; strict enforcement switches on only once that
  backfill has completed. The rollout is windowless and self-healing — agents
  stay visible throughout — and agents discovered during the rollout are handled
  correctly. Nothing for an operator to run.

- **A chat tells you when its instance is unreachable.** When one instance's
  gateway goes down — a backup, a restart, a network cut — chats on that instance
  now show an "instance unreachable" banner and disable the composer, instead of
  silently accepting a message that can't be delivered. This is scoped per
  instance and per provider: some OpenClaw or Hermes instances can be down while
  others stay fully usable, and a healthy instance is never affected by a down
  one. The signal is self-healing: it clears on its own within roughly two
  minutes of the gateway coming back (the activity-independent discovery poll),
  with no user send required. A total bridge outage still blocks globally as
  before.

## [0.43.2] — Read-aloud speed, language, and the voice test

Corrective release on the voice features. Frontend + one new Convex action;
no breaking changes.

- **Reading speed now applies to the gateway voice.** The per-instance speaking
  rate was only affecting the browser voices; it now also controls playback of
  gateway-synthesized audio.

- **"Test the voice" previews what you configured.** On a gateway-engine
  instance the test button now synthesizes the sample through that instance's
  own gateway voice (at the chosen speed) instead of always using a browser
  voice — so the preview matches what listeners will hear.

- **No more dead controls on the gateway engine.** A gateway instance
  synthesizes with its own gateway-side voice, which Atrium cannot override per
  request, so the language and auto-read controls (both browser-only) are now
  hidden on a gateway-engine instance instead of shown as settings that do
  nothing. To change a gateway voice or language, configure it on the gateway.

## [0.43.0] — Toggle dictation from the keyboard

Feature release. No breaking changes.

- **A user-definable dictation shortcut.** Each user can record a keyboard
  shortcut (Settings ▸ Personal ▸ Preferences, under the voice-input toggle)
  that starts and stops composer dictation — press it while typing, dictate,
  press again. Recording is capture-based (press the combination, Escape
  cancels): it requires a real modifier (⌘/Ctrl or ⌥/Alt) so a bare letter can
  never fire mid-typing, rejects the app's built-in shortcuts (search, new
  chat), and handles macOS composed keys (⌥D, ⇧5) correctly. The shortcut is
  stored on the user's profile, follows them across devices, and shows in the
  mic button's tooltip.

- **Documentation refresh: Hermes is a supported provider.** The README,
  architecture, bridge-protocol, and configuration docs now describe the
  two-provider, capability-driven model — what each provider (and each Hermes
  transport) supports, how the UI adapts, the per-instance credential model
  (encrypted at rest, attached via per-bridge secrets), and the voice and
  sub-agent monitoring features.

## [0.42.1] — Read-aloud you can see and stop

Corrective release on 0.42.0's voice features. Frontend only; no breaking
changes.

- **You always see which message is being read.** Reading is now a chat-wide
  state: the active message's speaker button pulses and its action row stays
  visible (it no longer hides when the pointer leaves), and a floating pill
  above the composer names the state — "Synthesizing voice…" during the
  gateway round-trip, then "Now reading".

- **Stopping is always one click away.** The pill carries an ever-present Stop
  button — no more hunting for a hover-hidden action row to silence an older
  message.

- **One reading at a time, reliably.** Starting a reading on another message
  stops the current one everywhere (sound and button state); a stopped or
  superseded gateway synthesis that resolves late can no longer start playing
  on its own, and the end of an old clip can no longer erase the indicator of
  the reading you just started. Auto-read reports through the same state.

## [0.42.0] — The gateway's own voice, per instance

Feature release. No breaking changes.

- **Read-aloud can now use the GATEWAY's voice.** Each instance picks its
  read-aloud engine in Settings ▸ Platform ▸ Voice: the browser's system
  voices (default) or the gateway's own TTS (OpenClaw `tts.convert` — Edge
  free-tier, OpenAI, ElevenLabs… whatever the gateway configures). The same
  "Read aloud" button drives both: with the gateway engine, Atrium synthesizes
  on demand through the bridge (a spinner shows the round-trip) and plays the
  real provider voice. Long replies read their opening (~2,500 chars). Hermes
  instances keep the browser engine (no synthesize-and-return RPC there yet).

## [0.41.1] — Settings ergonomics: navigable sub-tabs, a clearer Preferences screen

Corrective/UX release on 0.41.0. No breaking changes, no schema change.

- **The Voice tab is organised in sub-tabs — and they are URLs.** Read-aloud,
  dictation and realtime-talk are now three segmented sub-tabs (instead of
  stacked cards), each a navigable, shareable address; the Traces sub-tools
  (latency monitoring / activity traces) became navigable URLs the same way.

- **The mic's system switch is where you look for it.** Enabling the dictation
  pipeline (the system gate that kept "Saisie vocale" greyed in Preferences)
  now sits directly in the Voice ▸ Dictation sub-tab, with the gate state shown
  as a badge — no more hunting through the Preferences admin mode.

- **Quieter saves.** Saving a voice config no longer prints a confirmation
  line: the Save button greying back out is the feedback.

- **Preferences, restructured.** One card per category, real on/off switches,
  and a badge only on the exceptions (a customised row shows "Personnalisé" +
  reset, a constrained row shows its lock) — the "default" label no longer
  repeats on every line.

- **Settings opens on your own space.** Coming from a chat, Settings now lands
  on Personal ▸ Files instead of the first tab in order.

- **Tool spinners can no longer spin forever.** A tool whose completion event
  was lost (or an intermediate phase) used to keep its loading animation hours
  after the reply landed. Three-level fix: a settled turn renders every one of
  its tools as settled, a settled sub-agent card stops animating its tool list,
  and the Hermes bridge now flushes still-open tools to "completed" on every
  turn ending (success, error, stop). The fix also covers existing history.

- **The Bridge tab splits providers into navigable sub-tabs.** OpenClaw and
  Hermes each get their own sub-tab (a shareable URL, like the Voice and Traces
  sub-tabs); the bridge status banner and the usage table stay shared above.

- **The "Agents" settings group is now "Platform".** The group holds instances,
  bridge, agent files, chat defaults, voice and prompt injections — the new
  name says what it is.

## [0.41.0] — Voice in the browser: read replies aloud, dictate your messages

Feature release. No breaking changes.

- **Voice, per instance — read-aloud and dictation.** A new Settings ▸ Agents ▸
  Voice tab configures browser text-to-speech per instance (OpenClaw and Hermes
  alike): offer read-aloud, pick the voice language and speaking rate, and
  optionally auto-read completed replies — each user keeps a personal opt-out
  preference. Every assistant reply gains a "Read aloud" button, and the
  composer's mic is now real dictation (browser speech recognition — final
  transcripts land in the composer, a pulsing icon shows the hot mic). No API
  key and no gateway dependency: the engines run in the user's browser. The
  never-wired TTS/Talk placeholders left the Integrations tab, which is
  observability-only again; realtime two-way Talk is labelled "coming".

- **Chat defaults are now read-only.** The tab displays the gateway's session
  defaults but no longer writes the gateway's global config (that write
  contradicted Atrium's observe-don't-own stance and failed on some gateways).
  The Atrium-side settings on that page (summary threshold, curation) stay
  editable.

- **A leaner chat toolbar.** The subscription-quota gauge moved into the
  Advanced popover (with a transient inline fallback on a brand-new chat), and
  Settings ▸ Bridge now presents per-instance usage as a proper table
  (instance / provider / window / remaining / reset).

- **MoA cards read as a hierarchy.** The aggregator leads, its references nest
  beneath it in order, and each card is labelled by its role (MoA aggregator /
  MoA reference) instead of "Sous-agent".

- **The Bridge tab names each provider's support line.** The Hermes card now
  reads "Hermes supporté" instead of borrowing the OpenClaw label.

## [0.40.0] — Watch Hermes delegations and Mixture-of-Agents runs, structured

Feature release. No breaking changes.

- **Hermes delegations now light up the sub-agent monitor.** When a Hermes agent
  delegates work, the same "N sous-agents" panel used for OpenClaw shows a card
  per child — its goal, model, live tool activity, then its result (or the
  failure reason) — anchored to the delegating message.

- **Mixture-of-Agents runs are visible, structured.** On a Hermes MoA turn the
  panel shows one card per reference model ("MoA 1/2 — provider:model", with
  the answer each reference proposed) plus an aggregation card that closes when
  the final reply lands — on every outcome, including errors and stops. A
  `mixture_of_agents` marker also appears in the tools list. This surfaces a
  Hermes capability OpenClaw does not have.

- **Late-finishing children are never lost.** A child that completes after its
  parent turn already answered still lands its terminal in the monitor (the
  event lane stays open a couple of minutes), so cards no longer stay "running"
  and block the next send.

- **Agent files work on Hermes.** The Agent-files tab (Settings) now lists,
  reads and edits the identity files at the Hermes agent's home (SOUL.md,
  AGENTS.md, …) through the gateway's managed-files API, with the same
  concurrent-edit protection as OpenClaw (a stale editor gets a conflict, never
  a silent overwrite) and the same budget gauge.

- **Honest wording when a feature is provider-limited.** The Chat-defaults tab
  on a Hermes instance now says the provider does not offer the feature,
  instead of blaming an "unknown gateway version".

## [0.39.1] — Long Hermes reasoning turns no longer time out

Reliability fix. No breaking changes.

- **A Hermes turn that thinks for a long time before replying is kept alive.**
  When a Hermes agent streams only its reasoning for several minutes (no reply
  text or tool calls yet), the turn now sends a watchdog heartbeat driven by
  those real gateway frames, so the stuck-stream watchdog no longer wrongly
  marks a genuinely active turn as orphaned after 12 minutes. The heartbeat
  only fires on real gateway activity, so a dead bridge is still caught as
  intended.

## [0.39.0] — Hermes turns get tools, sub-agents, compaction, attachments, and file delivery

Feature release completing the Hermes WebSocket transport. Bridge-only — no
Convex or frontend changes to deploy. No breaking changes.

- **Tool activity is now visible on Hermes turns.** The agent's tool calls
  (terminal, file writes, delegations…) surface as the same expandable
  tool-activity cards OpenClaw turns show — name and status only; arguments and
  outputs stay on the gateway.

- **Sub-agent delegations show their lifecycle.** While a Hermes agent delegates
  work, the turn shows the same "awaiting sub-agents" indicator used for
  OpenClaw, the delegation itself appears as a tool call, and the status returns
  to normal generation when the child completes.

- **Mid-turn compactions are surfaced honestly.** When the gateway summarizes
  older context during a turn, the chat shows Atrium's standard "context was
  optimized" marker and phase pill instead of an unexplained pause.

- **Attachments work on Hermes (WebSocket transport).** Files and images
  attached in the composer are staged into the agent's session workspace before
  the prompt (images as vision input), so the agent can actually read what you
  sent. The attach button appears only where uploads truly work — it stays
  hidden on the REST transport, which has no upload channel.

- **Agents can deliver generated files back to you.** A delivery instruction
  tells the agent where to write files for the user; after the turn the bridge
  picks them up through the gateway's files API (streamed, size-capped even for
  chunked downloads, honoring the admin's outbound-media setting) and attaches
  them to the reply as downloadable chips — validated live with small files, a
  5 MB binary, and a generated PNG.

- **A tool-approval prompt no longer hangs the turn.** When the gateway holds a
  command for human approval, the turn now fails immediately with a clear,
  actionable message (configure `approvals.mode: off` on the gateway, or approve
  from the Hermes dashboard) instead of streaming forever. Operator note: run
  `hermes serve` from a writable working directory (e.g. the data volume), or
  attachment staging fails with a permission error.

## [0.38.0] — Hermes Agent support: a second provider, almost entirely in the bridge

Feature release. No breaking changes; OpenClaw instances are untouched.

- **New: Atrium can serve Hermes Agent instances alongside OpenClaw.** A Hermes
  instance (Nous Research's self-hosted agent) is registered like any instance —
  provider `hermes`, its gateway URL, and its credential — and its agent appears
  through the same discovery, chat, streaming, stop, and reset paths. Hermes
  authenticates by SUBSCRIPTION (device token), like OpenClaw, not a metered
  API key.

- **Two Hermes transports, selectable per instance — WebSocket by default.**
  The recommended WebSocket transport (Hermes's JSON-RPC gateway) brings richer
  streaming (a separate reasoning stream that never pollutes the reply),
  per-turn usage and context pressure feeding Atrium's gauge natively, clean
  server-side interrupts, and resumable sessions; its headless auth flow
  (password login → single-use ticket per connection) works against a hardened
  public bind. The REST transport (OpenAI-compatible API server) remains
  available as an option.

- **The UI adapts to Hermes automatically, with no per-provider code.** Because
  Hermes advertises only the capabilities it truly has (a real Stop, agent
  discovery), every OpenClaw-specific control gates itself OFF on a Hermes chat:
  the reasoning/model knobs, the chat-defaults admin tab, sub-agent monitoring,
  and the attachment button all disappear — driven entirely by the capability
  manifest the multi-provider design already had.

- **Robust turn lifecycle for Hermes's per-turn streaming transport.** Unlike
  OpenClaw's persistent socket, each Hermes turn is one streaming HTTP request.
  The bridge handles it end to end: reply-on-acceptance (so a queued follow-up
  waits), lazy session creation reused for continuity, a real server-side Stop,
  reset/regenerate that starts a fresh session, auto-recovery when a stored
  session has vanished, and actionable errors (auth, unreachable, no-response)
  instead of silent failures.

- **Almost everything lives in the bridge.** The only changes outside it are a
  few small hooks a provider genuinely needs from the backend (persisting the
  Hermes-minted session/run ids for continuity, reset, and stop targeting) and
  the attachment-button capability gate — proof the multi-provider foundation
  laid earlier held. A NAS install + OpenClaw-config-migration guide ships in the
  operator docs.

## [0.37.1] — Corrective: brand-colored paste shimmer, attachment preview, and a conversation loading skeleton

Corrective follow-up to 0.37.0's paste flow. No breaking changes.

- **The paste-confirmation shimmer now uses the active brand theme's color.** 0.37.0
  shipped it with a hardcoded accent that ignored the deployment's charte graphique; the
  flash now derives from the theme's primary token, so it matches every brand.

- **Verify an attachment before sending it.** Every pending text or image attachment chip
  gains an eye button opening the content full-size in a dialog — scrollable text
  (bounded for very large files, with an explicit "preview truncated" note), full image
  view. Completes the silent-paste flow: paste, see the chip flash, check its content,
  send. The preview guards against chip-reuse races (multi-attachment edits never show
  another file's content) and stays reachable on image thumbnails.

- **Opening a content-heavy conversation shows a loading skeleton.** A chat with a large
  history takes a few seconds to arrive in the browser and used to render as an EMPTY
  thread meanwhile ("is anything happening?"). Ghost message bubbles now shimmer in the
  brand color until the conversation lands (static under reduced-motion; announced to
  screen readers).

## [0.37.0] — Search lands on the exact message, quieter paste, resettable chat defaults

UX and operability release. No breaking changes.

- **Global search now lands on the exact matched message.** Selecting a message hit
  opens the conversation scrolled to that message with a highlight flash, and the exact
  searched words are marked inside it (CSS Custom Highlight API — degrades gracefully on
  older browsers). Search terms never enter the URL (they can be sensitive): they ride an
  ephemeral in-memory hand-off, so history and copied links stay clean.

- **Pasting a large text is confirmed by the attachment itself.** The "converted to
  attachment" toast is gone: the new chip shimmers briefly when it appears — you SEE the
  paste become the file. Screen-reader users keep a spoken confirmation (invisible live
  region), and a genuine attach failure still shows an error.

- **Chat defaults can be reset, and failures explain themselves.** Settings › Chat
  defaults gains a "Reset" button that removes the reasoning/speed defaults from the
  gateway config (its original behavior applies again). When a save fails, the error now
  carries the bridge's actual failure code (e.g. gateway disconnected/timeout) instead of
  a bare "Server Error" — this also improves every other admin error toast.

- **The protocol panel no longer flags config-dependent fields.** Two same-version
  gateways could show different "unknown field" counts: a gateway with chat defaults set
  stamps `thinkingLevel`/`fastMode` onto its frames (and spawn parameters appear on
  sub-agent frames). These are now recognized as documented wire metadata — the drift
  detector stays reserved for REAL protocol changes.

## [0.36.0] — Subscription quota, visible: a usage gauge in the chat and per-instance windows for admins

Transparency release. No breaking changes.

- **New: users can see the provider plan's remaining quota.** The chat header shows a
  compact gauge with the most constrained rate window of the instance the NEXT message
  will use (multi-agent chats follow the composer's selected agent, with per-option
  authorization), colored like the context meter and detailed per window on hover.
  The data is the gateway's own usage snapshot (the same numbers as its Control UI),
  captured content-free by the bridge during the existing discovery poll — no extra
  connections. A user preference ("Subscription usage gauge", ON by default,
  admin-overridable) controls it; admins additionally get every instance's quota
  windows in Settings › Bridge. This is what turns a raw "API rate limit reached"
  failure into something a user can anticipate.

- **The context-optimization marker explains itself instantly.** Its explanation used
  the browser's native tooltip, whose OS-imposed delay made it look absent; it now
  opens in ~150 ms like the other status tooltips.

## [0.35.0] — Delegation-aware turns: no false errors on sub-agent work, live phase detail, self-describing report references

Follow-up to 0.34.0's reliability work, driven by live stress-testing on two
environments. One corrective, two features; no breaking changes.

- **A turn that delegates to sub-agents is no longer painted as an error.** 0.34.0's
  empty-response guard misfired on the "announce" pattern — a parent agent that spawns
  sub-agents, ends its own turn silently, and replies later in a spontaneous turn (seen
  live on both test environments within hours). The guard now recognizes a parent whose
  own spawned children were observed working (correlated by exact child session key, with
  a tolerant fallback for gateways that omit it) and keeps the calm explanatory row
  instead of a red error card. The real reply still lands as its own turn.

- **New: the "processing" placeholder tells you what the agent is actually doing.** With
  the Tools view enabled, a silent in-flight turn now shows its live phase — catching up
  on conversation history, optimizing the context (compaction), waiting on delegated
  sub-agents, or the bridge actively checking a silent agent's status — instead of a
  generic "thinking". Phases that prove real agent activity also refresh the stuck-stream
  watchdog, so a legitimately long-working agent isn't reaped mid-task.

- **New: feedback references identify their deployment.** The reference a reporter
  copies now encodes the environment (e.g. `dev-…`, `prod-…`, via the ATRIUM_ENV_LABEL
  deployment variable) — support no longer guesses which deployment a report came from.
  Reports also carry the instance and agent that produced the reported turn, frozen at
  submit time so rerouting or deleting the chat never falsifies the evidence. All report
  APIs accept both the tagged and the bare form.

## [0.34.0] — A silent agent no longer loses its answer: turns self-heal by asking the gateway

Reliability release, closing the launch-blocking "blank bubble" class observed while
stress-testing: an agent that reasons silently for minutes had its turn closed empty,
and the real answer — still being produced gateway-side — was discarded. No breaking
changes.

- **Long-thinking turns now survive and deliver.** When an agent goes silent past the
  in-turn budget (raised 180 s → 240 s), Atrium no longer force-closes the turn: it keeps
  it open and actively queries the gateway for the run's real status, so the answer lands
  whenever it completes — whether it arrives over the live stream or has to be recovered
  from the gateway's transcript (e.g. after a connection blip that swallowed the final).
  Live-validated: a 7-minute mostly-silent turn now delivers its full 45k-character
  answer where it previously produced an empty bubble.

- **The recovery can never corrupt a conversation.** The status query is bound to its
  exact turn (a stale poll self-cancels when a new turn starts), cancels itself the
  moment the live stream resumes, only accepts a recovered answer once it is proven
  complete (stable across two consecutive polls), never substitutes a previous turn's
  reply for an unanchored one, and a real connection loss supersedes it with the
  dedicated socket-drop recovery. Its budget stays under the stuck-stream watchdog, so
  the two safety nets can no longer race each other.

- **No more silent blank bubbles, ever.** If a turn genuinely ends with nothing usable —
  no text, no delivered file — while the agent did work (tool calls, an attempted or
  failed file delivery, an undelivered generated image), it now shows an actionable
  error instead of an empty "completed" message, with guidance to retry, rephrase, or
  curate an over-eager agent's files. If the gateway never answers within the recovery
  window, the turn settles as a distinct, explained "response timeout" instead of a
  generic failure.

- **Operators can now see exactly why any turn ended.** Every turn's closing cause
  (real gateway terminal, silence, compaction timeout, abort, upstream error…) is
  recorded in the content-free pressure trace, turning "why is this bubble empty?"
  from guesswork into a one-lookup diagnosis.

## [0.33.0] — Atrium goes fully multi-language: user-language UI everywhere, per-instance content language

Internationalization release, preparing the arrival of many more languages. No breaking
changes: schema changes are additive, and existing notifications/error rows render as before.

- **Every piece of UI text now follows the user's language.** The last ~30 hardcoded
  strings were migrated to the translation system (time-range picker, confirmation
  dialogs, toasts, admin filter/field labels, settings tab names…), and all dates and
  numbers now format in the user's locale through one shared formatter — previously 23
  spots were pinned to French formatting regardless of the chosen language. A stricter
  per-file CI gate now enforces **zero** hardcoded literals (down from a tolerated 36).

- **New: a content language per instance.** The instructions Atrium generates *for
  agents* — the default prompt injections (including the file-curation brief), the
  conversation-history rehydration framing, and sub-agent digest labels — now follow a
  configurable content language: per-instance override (Settings › Prompt injections ›
  "Language of generated texts") → the app's default language → French. Built-in French
  **and English** templates ship for all five injections, the injections editor previews
  and resets in the effective language, and a per-turn routed chat follows the *routed*
  instance's language so a whole turn stays in one language.

- **Notifications are localized when read, not when written.** The bell renders each
  notification from a stable key + parameters in the *reader's current* language:
  switching languages re-translates past notifications, and every admin in a fan-out
  reads in their own language. (Also fixes a bell crash that a file-curation
  notification could trigger.)

- **Send failures show localized, actionable messages.** Dispatch errors (no agent
  assigned, service unavailable, attachment too large or rejected…) are now stored as
  stable codes and translated in the UI — they were previously frozen French sentences.
  The finer diagnostic codes are preserved for the observability API.

- **Adding a language is now a two-step, CI-guarded change.** One locale module drives
  the account/profile validation, both language pickers (labeled by each language's own
  name), the translation-parity gate (now derived from the Paraglide config, refusing
  orphan catalogs), and the first-paint `<html lang>` seed. A synchronization test turns
  every formerly-silent omission — the old process had five — into a CI failure.

## [0.32.0] — Agent-file curation, sturdier context-overflow handling, and text-first media

Feature + reliability release. Adds opt-in auto-management of over-budget agent files, hardens
how context overflows are classified and surfaced, and makes a reply's text appear before a large
attachment finishes uploading. No breaking changes; Convex changes are additive.

- **Agent files can be rationalized instead of silently truncated (opt-in, propose-and-approve).**
  When an agent file (MEMORY.md, AGENTS/SOUL/IDENTITY/TOOLS/USER) exceeds its budget, OpenClaw
  truncates it at injection and the tail is lost. A new **File curator** specialist agent type can
  now rewrite the file smaller while preserving the relevant content. The result is a **proposed**
  revision an admin reviews (full before/after + the removed-lines sample) and approves — the file
  is **never rewritten automatically**. Approving records a revertible revision; a concurrent edit
  is caught by compare-and-set. **Off by default**, enabled per instance in Settings › Chat
  defaults with a per-file budget; the "Rationalize" trigger + review live in Settings › Agent
  files. Copies of file content are purged from the job once it resolves (PII hygiene). Works over
  the provider-neutral file surface, so it is Hermes-ready.

- **Context overflows are classified and surfaced more reliably.** The overflow detector now
  recognizes every provider phrasing OpenClaw documents (previously it caught only two), so a hard
  overflow always shows the actionable "delegate to sub-agents / compact / new chat" card instead
  of a generic error. A **stuck compaction** (the gateway starts optimizing a large session then
  goes silent) now ends with a clear, actionable message rather than ~15 minutes of "thinking"
  followed by a blank reply. A lifecycle error that carries only a structured overflow code (no
  matching text) is now classified too, and the UI keeps a client-side fallback so a novel phrasing
  still gets the card.

- **A reply's text no longer waits behind a large media upload.** When an agent delivers a big
  file, the reply text now appears immediately and the attachment arrives once its upload finishes,
  instead of the text being held until the (potentially slow) upload completed. Media delivery is
  never dropped, part order is preserved, and a failed delivery is rescued by the deterministic
  outbound scan. Media traces now carry the fetch + upload durations (and the chat id) so a
  "the text lagged behind the video" report is diagnosable from the traces.

## [0.31.0] — User reports get a support loop: an agent can read, answer, and resolve them

Observability + support release. A key-authed service account (the gateway's meta/critic agent,
or any role holding the new support permission) can now work through the user-report inbox end
to end. No breaking changes; Convex changes are additive.

- **User reports can be listed, answered, and resolved by a support agent.** The support loop is
  now API-complete: a key-authed service account holding the new `feedback.respond` permission
  (granted to the built-in `agent` role, and grantable to custom roles in Settings › Roles) can
  list the open reports, read one by its reference, reply into its thread — the report owner is
  notified in Atrium, the reply attributed to a support agent — and mark it resolved. Resolution
  is idempotent and keeps the report and its thread visible to the owner (a "resolved" state in
  their notification bell and in the admin table), with an optional closing note that explains
  why. Three matching observability-MCP tools (`list_feedback_reports`, `reply_feedback_report`,
  `close_feedback_report`) make this the meta/critic gateway agent's inbox: check reports, fix or
  explain, answer, close. Every call is audit-logged (reference and lengths only, never content),
  a report the user withdrew refuses further replies, and reading the inbox requires the support
  permission (a report's free-text comment is user content, not metadata). Note for existing
  deployments: an already-seeded `agent` role picks up the new permission the next time an admin
  opens Settings › Access or mints a key.

## [0.30.1] — Corrective: a release re-run can no longer be blocked by npm's write-once wall

Corrective patch, release pipeline only — no runtime artifact changes. Lived on 0.30.0: the
MCP package's Trusted Publisher was misconfigured on the first pass, and the subsequent
"Re-run all jobs" re-ran the root npm publish too, which died on npm's write-once registry
("You cannot publish over the previously published versions") — leaving the GitHub Release
step permanently skipped for that tag. Both npm publish jobs now carry an idempotence guard:
if the tag's version is already on the registry, the job succeeds as a no-op instead of
failing, so any re-run converges to a green pipeline and the GitHub Release is always
created. The 0.30.0 release notes remain in the section below; that tag has no GitHub
Release page.

## [0.30.0] — The protocol matrix closes its last gaps; the observability MCP goes to npm

Observability release. The bridge's protocol contract now covers its whole vendored surface,
per-turn diagnostics get real usage numbers, and the observability MCP server becomes an
installable npm package. No breaking changes; Convex changes are additive.

- **The protocol matrix reads 0 gaps, and the "unknown fields" alarm is silenced for good
  reason.** The 22 unknown fields the drift detector flagged on live deployments are the
  gateway's session/run metadata flattened onto agent events (model, tokens, cost, status…) —
  now part of the documented wire envelope, so the detector stays armed for genuinely new
  fields only. The six declared gaps are closed: the terminal `stopReason` is recorded into the
  per-turn diagnostic trace (allowlisted values only — never a raw network string; diagnosis,
  never classification), and real post-turn usage (input/output/total tokens, cost) is consumed
  from the agent-event metadata when the gateway stamps it — per-turn cost read directly
  instead of by delta between turns. Settings › Bridge now shows
  41 handled · 50 deliberately ignored · 0 gaps.
- **The observability MCP server is published to npm as `@lacneu/atrium-mcp`.** Same
  tag-driven, lockstep release as the app images (npm Trusted Publishing / OIDC), so
  `npx @lacneu/atrium-mcp@<version>` always matches the deployed `/api/v1` surface — the
  building block for wiring the observability tools into an agent (the meta/critic agent
  pattern) without cloning the repo.

## [0.29.0] — A report's reference becomes actionable for support

Small observability release. The reference shown after submitting a report can now be used to
fetch the report itself: a key-authed diagnostic endpoint (`GET /api/v1/feedback-report`) and a
matching observability-MCP tool (`get_feedback_report`) return the frozen forensic snapshot by
reference — including after the reported message or its whole conversation has been deleted
(the report survives deletion, now pinned by a test). Requires `traces.read`; every read is
audit-logged with the reference only, never content.

## [0.28.2] — Corrective: message actions stay available while a reply is running

Corrective patch, frontend only. The per-message actions (copy, source view, report, delete)
used to disappear entirely while a reply was streaming — you could not copy an earlier answer
until the current turn finished. The action bars now stay available during a running turn; only
Delete is held while a reply streams (with an explanatory tooltip), since truncating and
regenerating mid-stream would race the running turn. Verified live: copying an earlier message
works while a reply streams, and the delete button re-enables the moment the turn settles.

## [0.28.1] — Corrective: a delivered answer is never repainted as a failed turn

Corrective patch, bridge only. When the gateway finished streaming a full reply and THEN failed
after it (observed live: the post-turn compaction timed out and emitted a context-overflow
error on the same run), Atrium showed the complete answer buried under an error card — while
the gateway's own Control UI showed the answer with a separate warning. A gateway error
arriving after real streamed content AND after the run's own end-of-generation signal now
finalizes the turn as complete: the answer stands, and the per-turn diagnostic trace keeps the
error class through a trace-only channel (never the message's error code, which would paint an
error card on a successful reply). A failure during generation or tool work, or before any
content, keeps its honest error card — a truncated reply is never silently marked complete.

## [0.28.0] — Large pastes become attachments: the context stays light

Robustness release focused on one high-impact behavior: what happens when a user pastes a huge
text into the composer. No breaking changes.

- **A huge pasted text no longer blows the agent's context.** Pasting a big log or document
  into the composer used to inline it into the prompt — a single paste could overflow the
  agent's context window before compaction had any chance to run (observed live on a pasted
  config log). A paste above ~8,000 characters (or 150 lines) is now automatically converted
  into a text attachment: the composer shows the file chip, a toast explains the conversion,
  and the agent receives the full content by reference through the existing attachment pipeline
  (with its gateway-derived size caps). Ordinary snippets keep pasting inline with zero
  friction — the same pattern Claude Code and VS Code use for large pastes. Verified live
  end-to-end: a 300-line pasted log became `texte-colle-1.txt`, and the agent opened and
  answered from the file while the prompt stayed light.
- **Auto-generated paste files are kept out of your file listing.** Files created by the
  paste-as-file conversion are stamped as auto-generated end-to-end and hidden by default in
  Settings › Files — the listing shows your real files. A toggle ("Show auto-generated files")
  reveals them, each tagged with an "Auto-generated" badge. Files from before this release are
  unmarked and keep appearing as regular files.
- **The conversion is careful about every edge.** Sending is held (Enter and the send button)
  until the pasted attachment has actually landed, including when several pastes overlap; while
  a reply is already running, a large paste is refused with a clear message (queued follow-ups
  are text-only) and the clipboard keeps the content; a paste that exceeds even the attachment
  cap fails loudly WITHOUT falling back to inlining; and a clipboard carrying files (an image
  copied from an office document) keeps the native file handling — nothing is silently dropped.

## [0.27.0] — A killed gateway no longer swallows the answer; images get a real viewer

Robustness + UX release. The headline fix closes a real observed gap: the gateway restarting
mid-reply used to silently swallow the finished answer; Atrium now recovers it. Plus an image
viewing overhaul and small fixes around error turns. No breaking changes.

- **A gateway restart mid-reply no longer swallows the answer.** When the gateway is restarted
  while a reply streams (a config change, an upgrade, a crash), it resumes the interrupted run
  after boot and finishes the answer — but that answer only landed in the gateway's own
  transcript, never in Atrium (observed live: 7 minutes of work invisible, while the gateway's
  own Control UI showed it). Atrium now detects the dropped connection, polls the session
  transcript over a fresh connection, and delivers the resumed run's real answer into the chat
  — verified live end-to-end (gateway killed mid-stream; the full reply appeared ~1 minute
  later). When the run could not be resumed, the turn settles honestly as "connection lost —
  retry" after a bounded wait instead of hanging.
- **Images show as thumbnails with a click-to-zoom viewer.** An image in a message (a user
  attachment or one generated by an agent) used to render full-width — thirty pasted images
  made a conversation unusable. Images now render as bounded thumbnails; clicking one opens a
  lightbox with fit/actual-size zoom, a fullscreen toggle, open-in-tab, and Escape/backdrop
  close. A pasted image in the composer shows a thumbnail preview instead of a generic file
  chip.
- **The copy button works on error turns.** On a turn that failed with no text, the copy action
  was silently disabled and read as a dead button; it now copies the displayed error message,
  and a genuinely empty action is visibly greyed rather than looking broken.
- **A report's reference is shown and copyable after submitting.** The feedback dialog now
  displays the submitted report's reference with a copy button, so a user can hand it to
  support (or paste it in any channel) instead of describing the report by memory.
- **Clearer wording on a dropped-connection turn.** The message no longer implies the reply
  will resume on its own — it tells you to send again or delete the turn to regenerate.

## [0.26.1] — Corrective: accents render correctly in generated text files

Corrective patch. A text file produced by an agent (or uploaded by a user) and opened in a
browser tab displayed mangled characters on every accent ("lâ€™historique" instead of
"l'historique"): the stored blob was UTF-8 but served without a charset, so browsers fell back
to Latin-1. Text-like uploads (markdown, plain text, CSV, JSON, XML, SVG) now carry an explicit
`charset=utf-8`, on both upload paths (agent-generated files through the bridge, user
attachments through the composer). Verified live end-to-end: an agent-generated French file now
serves as `text/markdown; charset=utf-8` and renders every accent correctly. Files stored
before this release keep their old header — re-generate them to fix their display. No other
changes.

## [0.26.0] — Launch hardening: dropped connections read honestly, richer diagnostics

Reliability pass ahead of opening Atrium to users, grounded in live testing on the dev
deployment. The common conversation path was hammered clean, a real dropped-connection failure
mode was fixed, and the operator diagnostics learned the new failure classes. No breaking
changes; Convex changes are additive.

- **A dropped gateway connection now reads as "connection lost — retry", not a user
  "Interrupted".** On the dev deployment a turn that ended because the gateway dropped its
  socket mid-reply (a large-session compaction that recreates the session, a restart, a network
  blip) was frozen as if the user had pressed Stop — misleading, since the user did nothing. A
  mid-turn connection drop now settles as a clear, localized "the connection dropped, this is
  not a stop on your side, retry" error. A user Stop is never mistaken for it (Stop keeps the
  socket open), and the close path is now logged so any unclear terminal is diagnosable on its
  next occurrence.
- **Streamed replies survive mid-stream refreshes without locking up.** A replacement delta (a
  full-content refresh the protocol allows) now replaces the accumulated text AND lets the
  stream continue — an earlier form could freeze a reply mid-way. Verified across a batch of
  normal turns (short, long, multi-tool, markdown-heavy) that all rendered flawlessly.
- **Hard context overflows are explained, and the trace tells the story.** The overflow error
  (which real gateways report as plain text with no machine class) is recognized and shown with
  an actionable headline that names the real cause — the context meter reflects the state
  *before* the turn, while the overflow happens mid-turn as tool results pile up — and the
  per-turn diagnostic trace now records how many tool calls the turn ran, so a hard overflow at
  a low pre-turn fill is explained at a glance instead of by hand.
- **The operator diagnostics name the new failure classes instead of "unknown".** The shared,
  PHI-safe error allowlist behind `/api/v1/chat-state` and the observability MCP now includes
  `connection_lost` and the gateway's hard classes (`context_length`, `rate_limit`, `timeout`,
  `refusal`), so a support diagnosis reads the real class instead of collapsing to "unknown".
- **Broader test coverage on the recent work.** Added unit coverage for the Stop route's error
  paths, the coalesced tool-call counting and per-turn cost in the pressure trace, the
  connection-lost close path, the overflow fallback classification, and the diagnostic
  allowlist.

## [0.25.0] — Compaction is not an interruption: honest turn survival and causal overflow reading

A reliability release grounded in live testing: a gateway that pauses a turn to compact its
context no longer reads as a user interruption, hard overflows are classified even on gateways
that never send an error taxonomy, and the observability trace now tells the overflow story
causally. No breaking changes; Convex changes are additive.

- **A turn that pauses for context compaction no longer settles as "Interrupted".** When an
  agent (or the gateway itself) compacts a session mid-turn, the gateway abandons the run and
  resumes it after the replay — an intermediate state Atrium previously froze as an
  interruption (observed live: the reply never arrived even though the agent kept working).
  Both trigger paths are now guarded: an abort signal arriving while a compaction is pending
  keeps the turn open (the resumed run finishes in the same message), and a connection drop in
  that window defers instead of aborting, settling honestly after a bounded grace only if the
  resume never lands. A user stop keeps interrupting immediately.
- **Hard context overflows are classified even without a gateway error taxonomy.** Live
  captures showed real gateways report an overflow as bare text with no machine-readable kind;
  the known phrasings are now recognized so the actionable headline and the observability
  marker fire anyway. The headline also explains the confusing part: the context meter shows
  the pre-turn state, while the overflow happens mid-turn as tool results accumulate — with
  the advice that matters (delegate to sub-agents, compact, or start fresh).
- **The per-turn pressure trace now reads causally.** It carries the number of tool calls the
  turn executed, so a hard overflow at a low pre-turn fill is immediately explained
  ("40% before the turn + 66 tool calls → overflowed mid-turn") instead of requiring a manual
  reconstruction. Tool counting matches the coalesced delivery of real tools.
- **Streamed text survives mid-stream refreshes.** A replacement delta (a full-content refresh
  the protocol allows) now replaces the accumulated text and lets the stream continue —
  previously it either corrupted the reply (appended) or silently dropped everything after the
  refresh. The protocol coverage matrix moves to 38 handled / 47 ignored / 6 gaps.
- **The bridge status card says "Bridge contract" instead of "Protocol".** The version shown
  there is the bridge↔Atrium exchange contract, not the gateway protocol of the provider
  section below — the two no longer share a name.

## [0.24.0] — The protocol contract on screen: coverage matrix, drift, and per-turn cost

Completes the protocol-contract initiative started in 0.22.0/0.23.0 and closes the last
observability gap on turn economics. No breaking changes; Convex changes are additive.

- **Settings ▸ Bridge now shows exactly what the bridge supports of the gateway protocol.**
  The provider card gains a "Protocol" section: the vendored contract version the bridge was
  built against, the coverage counts (fields handled / deliberately ignored / declared gaps —
  each gap listed behind a collapsible toggle with its reason recorded in the repo), and an
  "aligned" badge that flips to a red "N unknown field(s)" warning the day a connected gateway
  starts emitting protocol this bridge build does not understand. In multi-bridge deployments
  the drift of ALL bridges is merged (never first-bridge-wins), so a single drifting instance
  cannot hide behind an aligned one.
- **Each turn's cost is now visible to observability.** The per-turn context-pressure trace
  (`chat.gateway_pressure`) carries the session's cumulative cost before the turn, sourced from
  the session snapshot the bridge already fetches (zero extra gateway calls) — the difference
  between two consecutive turns' traces is the cost of the turn. Chosen over the protocol's
  `usage` field after live captures showed real gateways never populate it (the coverage
  manifest documents that finding); the session panel keeps showing the cumulative cost.

## [0.23.0] — A Stop button that really stops, and protocol drift you can see

Two follow-ups to 0.22.0's reliability push. The Stop control ends the run at the gateway
itself (not just on screen), and operators get a live early-warning when a gateway starts
speaking newer protocol than the bridge understands. No breaking changes; Convex changes are
additive.

- **The Stop button now really stops the agent.** A stop control appears in the composer while
  a reply streams. Clicking it keeps the text received so far (the reply settles as
  "Interrupted"), releases the conversation for the next message, and — new — actually cancels
  the run at the gateway, targeting the exact run of that turn: the agent stops burning tokens
  on an answer that is no longer wanted, and a follow-up already queued cannot collide with a
  zombie run. Races are settled honestly in both directions: a reply that completed right
  before the stop stays complete; a stopped reply is never overwritten by a late completion.
- **Operators can see when a gateway speaks newer protocol than the bridge understands.** The
  bridge now classifies every incoming gateway event against the vendored protocol schema and
  reports unknown fields (names only, never content) on its `/capabilities` endpoint — the
  early warning for "the gateway was upgraded before the bridge image", which previously
  surfaced as unexplained UI weirdness. Frames are never rejected: detection is observe-only.

## [0.22.0] — No answer left behind: late sub-agent reports, classified failures

A reliability release closing the last ways a gateway's work could silently never reach the
user: reports produced after a turn ended now arrive as messages, hard failures are classified
and explained, and the bridge's protocol support is now machine-checked against the exact
gateway version it validates. No breaking changes; all Convex changes are additive.

- **Reports finished after the turn now arrive in the conversation.** When a sub-agent outlives
  its parent turn (delegation queue, `sessions_yield`), the gateway delivers the consolidated
  report — text and generated files — in a follow-up run AFTER the reply ended. Atrium previously
  dropped that delivery entirely: the user saw an empty reply, the file never appeared, and the
  late sub-agent sat "running" until it was mislabeled timed-out (observed live with a 24 KB
  analysis report that never displayed). These announce runs now open a spontaneous assistant
  message that streams like any turn — with one refinement: the message is only created once the
  report shows real content, so a gateway "nothing to say" sentinel produces no empty bubble at
  all. Duplicate retransmissions, overlaps with an in-flight user send, and preemption races are
  all handled (pinned on live-captured frames).
- **A sub-agent that recovers from a context overflow is no longer frozen as "failed".** When a
  gateway hits its context limit mid-run, it can abandon the attempt with an error, condense the
  oversized tool results and resume the same run to a clean finish (observed live: error at t+0,
  recovery, success 43 s later). Atrium previously locked the sub-agent card on that intermediate
  error forever — even though the child actually succeeded and delivered its result. The monitor
  now keeps observing after an error: the real success overwrites the provisional failure (result,
  final runtime/tokens/cost, error banner cleared) and feeds the recovered result into conversation
  summarization; a child that truly died keeps its original error, shown immediately.
- **Failed turns are classified and explained, not just red.** The gateway's error taxonomy
  (context overflow, provider rate limit, timeout, model refusal) now reaches the error card as an
  actionable, localized headline — e.g. a hard context overflow reads "the conversation is too
  large for this turn: retry, trim the request, or start a new chat" — with the raw technical
  message demoted to a detail line. Turns that failed or were aborted at the gateway also finalize
  immediately instead of hanging up to 3 minutes on a receive timeout. Observability
  distinguishes a hard, un-recovered overflow from the silently-handled compaction of 0.21.0 in
  the per-turn context-pressure trace.
- **The bridge's protocol support is now a checked contract, not tribal knowledge.** The exact
  gateway protocol schema of the validated OpenClaw version is vendored into the repo with a
  field-by-field coverage manifest (supported / deliberately ignored / known gap — each with its
  reason), enforced by a CI test: bumping the validated gateway version enumerates every new
  protocol field and fails until each one is triaged. Operators get a factual, always-current
  answer to "what does this bridge support against which gateway version".

## [0.21.0] — See what the gateway is doing: compaction visibility, clearer sub-agent status

A feature release focused on transparency: when the gateway works hard (summarizing a long
conversation's context, running several sub-agents), the user now SEES it instead of wondering
whether the agent will ever answer. No breaking changes; all Convex changes are additive.

- **The conversation shows when the gateway compacted its context.** When a session approaches the
  model's limit, gateways (OpenClaw today, Hermes tomorrow) summarize the older exchanges before or
  even during a reply — an invisible step that could take ~10 seconds and quietly shorten the
  agent's memory of old messages. Atrium now detects it (from data it already receives — zero extra
  gateway calls, zero hot-path cost) and renders a subtle "Context optimized by the gateway" divider
  on the affected reply. It appears live WHILE the gateway compacts (explaining the wait) and stays
  in the thread as an honest marker; its tooltip explains what was condensed and that recent
  exchanges are kept verbatim. Detection is content-free by construction and pinned on live
  captures, covering both pre-reply and mid-reply compactions.
- **Sub-agent statuses are unambiguous at a glance.** The multi-sub-agent summary now renders one
  colored pill per status — green "done" count, accent "running" count (with the spinner), red
  "failed" count — instead of unlabeled icon+number pairs; hover and screen readers announce
  "3 done / 1 failed". Completed sub-agents read as success (green), no longer as greyed-out. The
  sub-agent list now starts collapsed behind that summary, matching the tools and Sources
  accordions; expand it for the per-child detail.
- **No more misleading "0.00 $" on failed sub-agents.** Gateways compute a sub-agent's cost only at
  settle, so a child that crashed (e.g. context overflow) reports tokens but never its cost. The
  detail panel now says the cost was "not reported" instead of showing a false zero; a genuinely
  idle child still shows 0.00 $ and successful children keep their real cost.
- **Operators can debug context pressure remotely.** Each turn ships a content-free
  `chat.gateway_pressure` trace (session fill counters + fill percentage + whether the gateway
  compacted — written after the reply completes, never delaying it), and a new
  `get_compaction_history` MCP tool / `GET /api/v1/compaction-history` endpoint (traces.read)
  returns the gateway's compaction checkpoints for a chat on demand — when, why, and how many
  tokens each compaction condensed (e.g. "auto-threshold, 19,698 → 1,050"), never the summary text.
  The read is strictly non-intrusive: it never touches live chat sessions, and a gateway outage is
  reported as such (never disguised as "chat not found").

Deploy note: `npx convex deploy` (additive schema + new API route) + frontend image + bridge image
REQUIRED (compaction detection lives in the bridge) + MCP image for the new tool.

## [0.20.0] — Hybrid rehydration: long conversations without the token bill

A feature release. When a gateway session resets (daily/idle resets, agent switches), Atrium
re-grounds the agent by re-injecting the conversation. Until now that block was purely verbatim:
its cost grew with the model's context window (up to hundreds of kilocharacters re-sent on EVERY
cold start), and everything beyond the budget was silently dropped — long conversations lost their
beginning entirely. No breaking changes; all Convex changes are additive.

- **Session resumes now inject a rolling summary + the recent messages verbatim.** Atrium
  maintains, per conversation, a cumulative summary of the older exchanges and injects it alongside
  the verbatim recent tail — the agent keeps BOTH the long-term thread (decisions, facts, open
  questions from weeks ago) and full-fidelity recent context, within a hard cap (~60k characters)
  whatever the model's window size. Everything the block omits is explicitly marked; the agent is
  never silently misled about its context.
- **The summary is maintained by an agent you choose, off the hot path.** After a turn completes,
  when enough new content accumulated, Atrium dispatches a summarization turn in a dedicated hidden
  session. The admin can mark an agent as the instance's "Conversation summary" specialist (a new
  agent type, like the documentary type) — it then owns these jobs; otherwise each chat's own agent
  summarizes itself, so conversation content never crosses an agent boundary it hasn't already
  crossed (the dedicated agent must live on the same gateway). Resuming a session stays instant —
  it never waits for summarization; with no summary yet, rehydration falls back to the capped
  verbatim behavior. Works on every supported OpenClaw version: no gateway plugin, no GPU, no new
  credentials.
- **Admins control the summarization brief and the trigger volume.** A new `history_summary` entry
  in Settings ▸ Agents ▸ Prompt injections: customize Atrium's framing per instance, or disable it
  to send only the bare material (existing summary + new messages) to an agent whose own briefing
  already carries the instructions. The framing toggle never turns the feature off — that is the
  instance's rehydration switch (Bridge settings). Settings ▸ Agents ▸ Chat defaults adds a
  per-instance **summary threshold** (how much unsummarized conversation accumulates before a
  summary is generated automatically).
- **See, generate, and edit the summary from Session settings.** Each conversation's Session
  settings panel gains a "History summary" section: the current summary text (with who generated
  it and when), a **"Next summary" gauge** showing how close the conversation is to the automatic
  trigger, live processing indicators while a summary is being written, and a **"Generate summary"**
  action to trigger one on demand. The summary can be copied, opened in a full reading dialog, and
  **edited** — an edited summary is used as the basis for the next automatic pass.
- **Sub-agent results count as conversation content.** For conversations driven by sub-agents (where
  the visible answer is the sub-agent's result and the parent turn carries no text), the summary and
  the rehydration block now include those results — so resetting such a session no longer loses the
  work the sub-agents produced.
- **Clearer agent details.** The Session settings AGENT section now names the agent and its gateway
  instance for every user (not only multi-agent users), and the sub-agent panel shows the gateway
  instance the sub-agent ran on.
- **Deletion-aware.** Deleting a message that the summary covers resets the summary (it is rebuilt
  from scratch); an in-flight summarization job covering deleted content is cancelled and its
  copies purged. The hidden session retains no conversation copies beyond the job in progress.
- **Content-free observability, anomaly-wired.** New `chat.summary` trace events (dispatch/
  correlate/fail with reason codes, counts only) and the `openclaw.rehydrate` trace now records
  whether a summary rode along and its size. Three consecutive summarization failures for a chat
  raise a `chat.summary_failing` anomaly — visible in Settings ▸ Observabilité, queryable via the
  MCP tools, and pushed to every admin's notification bell; rehydration meanwhile falls back to
  the verbatim behavior, so users never feel the failure.

Deploy note: `npx convex deploy` (new table + additive fields) + frontend image (Settings UI) +
bridge image REQUIRED for the summarize engine (it echoes the turn identity the correlation relies
on and advertises the capability — against an older bridge the engine refuses to dispatch and the
panel says the bridge must be updated; rehydration itself keeps working).

## [0.19.3] — Deploy-verification built in: two version truths per image

A small operability release. No breaking changes; Convex changes are additive.

- **Every image now carries a second, independent version truth — and the UI flags a divergence.**
  Diagnosing "am I really running the build I think?" required shell access and guesswork. CI now
  freezes the stamped version AND the exact git commit into each image's environment; the bridge
  reports them on `/health` and `/capabilities`, and the Bridge status banner shows the version with
  the short commit — e.g. `0.19.3 (483fdb1)`. If the image's build version disagrees with what the
  running code reports (a stale pull, a cached container), the banner shows an explicit amber
  warning instead of letting the mismatch hide. The frontend's `/version.json` also gains the
  `revision` field, and branch-built bridge images no longer mislabel their env version as "main".
- **The composer placeholder follows the agent you select.** Switching the composer's agent chip now
  updates the placeholder instantly ("Message Pissey…"); it previously kept naming the chat's last
  responding agent.

Deploy note: Convex functions (additive fields), then the frontend and bridge images. The build/
runtime version comparison becomes active on images built AFTER this release.

## [0.19.2] — Truthful image versions and a provider-neutral composer

A small corrective release before the next feature cycle.

- **`:latest` images now self-report their real version.** An image pulled via `:latest` right after
  a release reported the PREVIOUS version number while actually containing the new code (the
  "banner says 0.19.0 but the fix is in" confusion): `:latest` is built from `main`, where the
  committed version lags one release behind. Branch builds are now stamped with an honest
  pre-release version derived from the nearest tag (e.g. `0.19.1-dev.1.g0663349`), and the frontend's
  `/version.json` follows the same truthful number. A release-tagged image still reports the exact
  release version.
- **The composer no longer names the gateway provider.** The input placeholder said "Message
  OpenClaw…" — but OpenClaw is one gateway among others (a Hermes adapter is planned), not the
  product you write to. The placeholder now uses the resolved assistant identity: the agent's name
  for multi-agent users ("Message Olivier…"), or the active chart's brand ("Message Atrium…").

Deploy note: frontend image only for the placeholder; the CI change takes effect on the next builds
(no deployment action).

## [0.19.1] — Close the stale-file gap on gateway-http deployments

A corrective release, bridge-only. Completes 0.19.0's "old files no longer re-attach themselves"
fix on gateway-http deployments.

- **Unverifiable file mentions are no longer delivered.** 0.19.0 gated mentioned-only files on their
  modification date — but on gateway-http deployments (the default) the gateway reports NO file
  dates at all (verified live: neither a modification time in the media probe nor a Last-Modified
  header), so the guard silently let everything through and old files from other conversations kept
  re-attaching. A path that is merely mentioned in tool output is now delivered only when the file
  can actually be verified as fresh; with no verifiable signal it is refused, with a distinct
  diagnostic code (`unverifiable_mention` in the `openclaw.media` trace) so the decision is
  auditable. Explicit `MEDIA:` deliveries and structured tool outputs are unaffected — including
  deliberately re-sending an old file.

Deploy note: bridge image only (no Convex, no frontend). After deploying, the previous repro shows
`dropped reason=unverifiable_mention` in the `openclaw.media` traces instead of `stored`.

## [0.19.0] — Honest gateway-outage handling, no more stale file re-delivery

A robustness and honesty release: the interface now tells the truth when a gateway goes down, old
files can no longer re-attach themselves to new turns, and the app self-heals after a deploy. No
breaking changes; Convex changes are additive. Deploy: Convex + frontend + bridge.

- **When an agent's gateway goes down, the chat says so.** Previously a dead gateway showed NOTHING:
  the in-flight spinner kept claiming "Atrium traite votre message…" until a long timeout. Now the
  chat shows a non-blocking warning banner ("la passerelle ne répond plus — un envoi échouera
  probablement") and the in-flight indicator switches to an honest "the gateway is not responding —
  this turn may time out". The signal is precisely scoped — to that chat's instance, agent, your own
  identity, and the turn actually in flight — so another agent's (or another user's) problem never
  shows you a false outage, and switching agents mid-outage updates the guidance. The composer stays
  usable (one dead gateway must never lock everyone out); attachment size limits now also follow the
  agent currently selected in the composer.
- **Old files no longer re-attach themselves to new conversations.** When the agent read or edited
  notes that merely MENTIONED previously delivered files (its memory citing OTHER conversations'
  deliveries), the bridge re-attached those old files to the current reply (the "bilan-news + IFOA
  out of nowhere" bug). A path that is only mentioned in tool output is now delivered ONLY if the
  file can be verified as produced during the current turn — and when the gateway provides no way to
  verify it (the gateway-http mode reports no file dates), the mention is NOT delivered at all. An
  explicit `MEDIA:` delivery (the documented convention, injected into every turn) always works —
  including deliberately re-sending an old file, even when the same path was mentioned earlier in
  the turn.
- **The app self-heals after a deploy.** Navigating to a lazily-loaded page right after a new release
  could show "Une erreur est survenue" (the page's chunk files had been replaced). The app now detects
  that case and reloads itself once automatically; the retry button performs a full reload too.
- **Sub-agent export offers the same formats as the conversation export.** The panel's export button
  is now a Markdown / JSON menu; the JSON includes the task, status, full configuration, telemetry,
  every tool call with input/output, and the result.
- **Session settings now detail the agent's configuration.** The AGENT section of "Réglages de
  session" shows the same configuration table as a sub-agent's advanced view: agent, instance, model,
  provider, gateway runtime, and reasoning (current + default).

Deploy note: Convex functions (`npx convex deploy`), then the frontend and bridge images. Convex
changes are additive (an optional query argument; no schema migration).

## [0.18.1] — Sub-agent tools on Codex-harness gateways

A small corrective release, bridge-only. No breaking changes; nothing to deploy besides the bridge
image.

- **Sub-agent tool calls now appear on gateways running the Codex harness runtime.** On a gateway
  whose models run through the Codex app-server (`agentRuntime: "codex"`), a sub-agent's tool calls
  are emitted in a different frame shape than the native OpenClaw runtime — so the panel showed a
  working sub-agent with no tools at all. The bridge now recognizes that shape too: the tool list,
  its running/done progress, a failed call's error state, and the call's description all show up —
  on both runtimes. (On the harness runtime the gateway does not expose the child's session
  config/telemetry, so those panel fields stay absent there; the model/provider still display, seeded
  from the spawn response.) Verified live against both runtimes, with the recognition driven by real
  captured gateway frames.

## [0.18.0] — Complete sub-agent parameters and run telemetry

A focused follow-up to 0.17.0: the sub-agent panel now reflects every spawn parameter the OpenClaw
gateway exposes (embedded/API runtime), plus the run's telemetry. No breaking changes; Convex changes
are additive (new optional fields on the sub-agent record). Deploy: Convex + frontend + bridge.

- **The sub-agent panel now shows every spawn parameter.** The "Avancé" detail gained the missing
  gateway parameters: the spawn label, the agent the child actually runs as (visible when a spawn
  delegates to another agent), the light-context flag, the child's workspace (shown as the workspace
  name only — the server's filesystem layout is never exposed), and the gateway session id (the join
  key for the gateway's own `/subagents log` inspection). The detail toggle now opens whenever ANY
  field was captured, so a newly-added parameter can never be silently unreachable.
- **Run telemetry: duration, tokens, and estimated cost.** A sub-agent's runtime, total token usage,
  and estimated cost now appear in its panel — refreshed at a bounded cadence while it works and
  final once it settles. Telemetry is captured without adding any database write traffic (it rides
  on writes that already happen).
- **The model appears as soon as the sub-agent is created.** The spawn's resolved model/provider now
  seed the panel immediately, instead of waiting for the child's first frame.
- **Interacting with an auto-archived sub-agent is now clearly unavailable.** A spawn with
  `cleanup: "delete"` is archived by the gateway right after it reports — sending it a follow-up
  could only fail. The panel's composer now disables with an explicit reason, and the server refuses
  such sends outright (covering every path, including Enter and direct API calls). The guard holds
  even for a child that finishes faster than its spawn record arrives.
- **Sub-agent capture hardening.** The session id is also read from gateway frame shapes that carry
  it top-level; a straggler spawn record arriving after a fast child finished can no longer create a
  phantom "running" entry or flip a failed child's status; and an unchanged workspace path no longer
  re-writes the record on every frame.

Deploy note: additive Convex fields on the sub-agent record (extended session config + telemetry).
Deploy the Convex functions (`npx convex deploy`), then the frontend and bridge images.

## [0.17.0] — Sub-agent panel, live interaction, and OpenClaw 2026.6.11

A sub-agent-focused release: a dedicated panel to watch — and talk to — the sub-agents an agent
spawns, plus broader gateway support and queue/UI polish. No breaking changes. Convex changes are
additive (sub-agent tables and a per-message dispatch-status projection). Deploy: Convex + frontend +
bridge.

- **Watch a sub-agent's full run in a dedicated side panel.** Opening a sub-agent's in-thread card now
  slides out a resizable right-column panel showing everything about that sub-agent's run: its live
  status, its static configuration (model, provider, reasoning, runtime, mode, sandbox, role, depth,
  gateway), every tool it calls with a running/done count, and its final result rendered as markdown —
  the same fidelity as a main-agent turn. The conversation auto-scrolls to keep the exchange in view.
- **Interact with a running sub-agent.** From the panel you can send a follow-up to a sub-agent while
  it works — including file attachments — using the same composer ergonomics as the main chat (drop
  files, toggle the tool detail).
- **Export a sub-agent's session.** A one-click download produces a self-contained Markdown of the
  sub-agent's task, configuration, each tool call (input and output), and its result — your own data,
  ready to share or archive.
- **A successful sub-agent spawn no longer reads "error".** OpenClaw flags a *successful*
  `sessions_spawn` result as an error even though the child was created; the tool card now recognizes
  the created child and reads "completed", so a working delegation is no longer shown as a failure.
- **A message you send while the agent is busy is clearly marked "waiting".** Queuing a follow-up
  mid-turn now shows an "En attente" badge on that message instead of a misleading "processing…"
  placeholder, so it is obvious the message is parked behind the running turn (and dispatches
  automatically when that turn ends).
- **OpenClaw 2026.6.11 is validated and supported.** The compatibility manifest recognizes 2026.6.11
  as a validated gateway version. Note for self-hosters: 2026.6.11 drops the bundled `searxng`
  web-search provider, so a gateway configured for it must install/enable an alternative provider or
  disable web search, otherwise the gateway refuses to start.
- **Returning to the app reopens your last conversation.** Exiting Settings, following the home link,
  or reloading "/" now reopens the chat you were last in (validated against your chat list) instead of
  the empty "select a conversation" pane.
- **The chat list shows placeholder rows while it loads** instead of flashing an empty sidebar, so the
  workspace takes shape immediately on boot.

Deploy note: This release touches Convex (new `subAgents` and `subAgentInteractions` tables plus a
per-message dispatch-status projection — additive), the frontend image, and the bridge image. Deploy
the Convex functions (`npx convex deploy`), then the frontend and bridge images.

## [0.16.0] — Sub-agent reliability, OTLP trace export, and chart authoring

A large release: multi-agent reliability, a new traces exporter, broader gateway support, and chart
authoring. No breaking changes for end users — but ONE coordinated cross-repo change (the gateway
channel rename) with a required deploy ORDER (see the deploy note). Convex changes are additive only
(a table + indexes, a content-free routing trace, a `"user"` anomaly source, a chart `bpm` field).

- **Switching agents mid-conversation now keeps the full context.** When you route a turn to a
  different agent — and especially when you switch back to one, or pick an agent for the first time in
  a chat — that agent could answer as if it had never seen the conversation ("I don't have the context
  of this 'yes' — tell me what you'd like me to do"). The bridge was misreading a freshly-routed agent's
  session as already warm and skipping the history replay. The newly-selected agent now receives the
  full prior conversation every time, including the tricky cases: switching back to a previously-used
  agent, a chat with no default agent, and after a first send that failed or a bridge restart. A
  consecutive turn to the *same* agent still reuses its warm session (no redundant replay).
- **The sub-agent monitor now sits with the message that spawned it.** Instead of one ever-growing pile
  of cards pinned above the prompt — which became unusable in a long conversation — each sub-agent's
  card now appears in context, under the message that launched it. A failed sub-agent is never lost: a
  compact "N en échec" indicator near the composer jumps you straight to it (and shows it even when its
  message has scrolled far out of view).
- **You can report a sub-agent that failed — or finished with a wrong result.** A flag on a finished or
  failed sub-agent files a report that captures that sub-agent's execution details for an administrator
  to analyze, surfaced in a new admin "Sub-agent reports" view with an audited read of the captured
  snapshot and a reply thread back to you. Re-reporting the same sub-agent is a no-op, and the captured
  text is bounded so a verbose failure can always be filed.
- **Routing and sub-agent problems are now diagnosable from the observability tools.** The chat-state
  and diagnose tools expose (content-free) the per-turn routing, the bridge's rehydration decision, the
  sub-agents a turn spawned and their statuses, and a join key that stitches a turn's send / dispatch /
  rehydrate events together — so a multi-agent routing or stuck/failed sub-agent issue can be
  reconstructed from the tools alone, without a live reproduction. A reported sub-agent failure also
  appears (content-free) in the anomalies stream.
- **Tracing endpoints reject embedded credentials.** An OTLP, Langfuse, or Opik endpoint URL that
  carries `user:pass@host` userinfo is now rejected when saved (put auth in the encrypted headers
  instead) — these endpoints are shown in the non-secret integrations status, so a credential pasted
  into the URL would have been stored in clear and exposed. Also fixed an OTLP exporter bug where a
  differently-cased operator `content-type` header could corrupt the JSON payload sent to the collector.
- **Export your traces to any OpenTelemetry backend.** Alongside Langfuse and Opik, Atrium can now ship
  its (redacted, metadata-only) traces to any OTLP/HTTP endpoint — Grafana Tempo, Jaeger, Datadog, or a
  collector — configured from the Integrations settings: an endpoint URL plus auth headers that are
  encrypted at rest. The spans carry neutral, vendor-agnostic attributes, so nothing Langfuse-specific
  leaks into a generic backend.
- **OpenClaw 2026.6.10 is a validated gateway version.** The bridge recognizes and is
  compatibility-tested against 2026.6.10 (including its new scoped device-pairing flow); previously
  validated versions keep working.
- **Atrium conversations use their own `atrium` gateway channel.** The session-key channel segment moved
  from `webchat` to `atrium`, so Atrium no longer shares a gateway memory namespace with other webchat
  clients. This is a coordinated change across the bridge, Convex, and the Hindsight plugin (see the
  deploy order below); re-keying resets each agent's codex thread once, while Convex + Hindsight memory
  are preserved.
- **Export any chart as a file.** Every chart in the Theme settings now has an export button that
  downloads it as `<name>.chart.json` — the exact shape the importer accepts — so a designer can export a
  chart (built-in or custom), edit it, and re-import it. The round-trip is guaranteed for every built-in.
- **Charts can carry a heartbeat.** A new `bpm` chart token — set with a "cardiac gauge" slider in the
  chart editor, or directly in the JSON — drives the ambient pulse (0 = static). It travels with
  export/import like any other token.
- **A living, brand-tinted ambiance, driven by a heartbeat.** With ambient effects on (the default), the
  app gently breathes on a shared cardiac rhythm: soft background glows and primary-button blooms pulse
  in time, and the sign-in card and the chat composer each sit in front of a luminous glow that slowly
  drifts behind them and pulses too. Everything is tinted by the active chart's color and paced by its
  `bpm` token — subtle in light,
  emissive in dark, and fully disabled under `prefers-reduced-motion`.
- **Returning to the chat reopens your last conversation.** Leaving Settings (or any return to the chat
  root -- the brand/home link, a reload to "/") now reopens the conversation you were on instead of the
  empty "select a conversation" pane. The last open chat is remembered per browser and restored only when
  it still exists for you (a deleted or another identity's chat is ignored).
- **The app loads progressively.** Instead of a blank loading bar, the interface takes shape at once --
  the top bar, sidebar, and main area render immediately while the profile loads, and the chat list shows
  a shimmer placeholder that fills in as it arrives (the persisted sidebar width / theme are reused, so
  nothing jumps when the data lands). The page feels instant even when data is slower.
- **The error screen fills the page.** When a page fails and the friendly "Une erreur est survenue" /
  "Page introuvable" fallback is shown full-page (caught above the app chrome), it now covers the whole
  viewport instead of leaving a blank white band below it.
- *Deploy — ORDER MATTERS (the channel rename is cross-repo): **(1)** deploy the Hindsight plugin first
  (it accepts both `atrium` and `webchat`); **(2)** `npx convex deploy` (additive only: a table +
  indexes, the content-free routing trace, the chart `bpm` field) and rebuild the frontend, bridge, AND
  MCP images; **(3)** add the `atrium:` entries to each gateway instance's `identityLinks`. The OTLP
  exporter's encrypted headers need `ATRIUM_SECRET_KEY` set on Convex (already required for encrypted
  gateway credentials).*

## [0.15.0] — Failed sub-agents no longer leave you stuck

Reliability and ergonomics release for the sub-agent experience (builds on 0.14.0's monitor). No
breaking changes; additive indexes + a maintenance cron.

- **No more blank replies when an agent delegates.** When an agent hands a turn to a sub-agent and
  has nothing to say yet, its reply used to render as an empty bubble — you couldn't tell whether it
  was thinking, waiting, or broken. Now that turn shows a clear state where the answer would be:
  "delegated to a sub-agent — waiting…", or, if the sub-agent failed, the short failure reason with
  an invitation to send a new message — never a blank bubble.
- **Failure reasons are readable, never raw.** A sub-agent's tool error can arrive as a multi-kilobyte
  security-notice blob; both the failed reply and the monitor card now show a short, clean reason
  (e.g. "web_fetch (401)") and never dump the raw wrapper text into the conversation.
- **You can keep talking to your main agent while a sub-agent works.** Previously a follow-up you
  sent while a sub-agent was still running could be mis-delivered into that sub-agent. Now such a
  message is held — and the composer tells you so ("En attente du sous-agent…", with your message
  parked visibly in the thread) instead of looking like nothing happened — then dispatched to your
  main agent as soon as the sub-agent finishes (or fails, or times out), in order. If a sub-agent's
  observer is ever lost, the hold self-heals within ~25 minutes and the stale sub-agent is shown as
  failed. *Deploy: `npx convex deploy` (two additive indexes + a maintenance cron) + rebuild the
  frontend AND bridge images.*

## [0.14.0] — See and monitor the sub-agents your agents spawn

Feature release. No breaking changes; an additive table and a new gateway capability.

- **You can now SEE the sub-agents a main agent spawns — and how they're doing.** When an agent
  delegates work to a sub-agent (OpenClaw's `sessions_spawn`), a live "Sous-agents" panel in the
  conversation shows one card per sub-agent: its task, its status (running / done), and its result.
  Previously a sub-agent ran invisibly — you only saw the spawn tool call, never the work itself.
- **A failed or stuck sub-agent is now impossible to miss.** If a sub-agent errors out or stops
  responding — leaving the main agent waiting — its failure surfaces with the error reason shown
  inline, EVEN in the clean content view, so you see the problem and can unblock the conversation
  without digging through tool details. The monitor never relies on the gateway re-announcing the
  result; it watches the sub-agent itself and flags a silent timeout on its own.
- **Sub-agent observation is read-only, isolated, and self-cleaning.** Atrium only observes a
  sub-agent's activity for the chat that actually spawned it (never another chat's), strips server
  paths from what it shows, bounds memory, and purges a chat's sub-agent data when the chat is
  deleted. It needs a gateway that supports sub-agents (OpenClaw ≥ 2026.5.19). *Deploy: `npx convex
  deploy` + rebuild the frontend AND bridge images.*

## [0.13.1] — Multi-agent chats stay usable when the original agent is revoked

Corrective release. No breaking changes.

- **A multi-agent conversation is no longer wrongly locked when its original agent is taken
  away.** If an admin revokes your access to the agent a multi-agent chat was first created
  with, the conversation now stays usable — you keep routing each turn to your other available
  agents (the lock only applies to a single-agent chat, or when you have no usable agent left
  at all). Previously such a chat was incorrectly shown read-only even though sending would
  have worked.

## [0.13.0] — Route one conversation to multiple specialized agents, turn by turn

Feature release. No breaking changes; a few optional schema fields are added and the
single-agent experience is unchanged.

- **A single conversation can now address different specialized agents, turn by turn.** A new
  agent selector in the composer lets you send each message to the agent best suited for it —
  switch to a specialist, get its answer, come back to your generalist — all in one thread,
  with the shared context carried across. Each assistant reply is labelled with the agent that
  produced it. The selector also shows the instance name when you have agents on more than one
  gateway, and the now-redundant agent chip was removed from the chat header (the selector
  carries that information).
- **The called agent always sees the full conversation.** Switching agents re-grounds the
  newly-addressed agent with the whole thread so it has the context — but only on a switch,
  not on every message, so a long multi-agent conversation never re-sends its entire history
  each turn (which would bloat the model's context).
- **Single-agent chats are untouched.** A chat that only ever uses one agent behaves exactly
  as before — no selector, no per-message label, no routing change — and a user with a single
  agent never sees the selector. Routing to an agent you are not entitled to is refused at the
  server trust boundary (the turn fails rather than silently switching). *Deploy: `npx convex
  deploy` + rebuild the frontend image.*

## [0.12.0] — Delivery recordings: first-class list + evolution KPI

The delivery-latency recorder's session list (Réglages ▸ Observabilité ▸ Traces ▸ Latence de
livraison ▸ Afficher les enregistrements) becomes a first-class, sortable/filterable table,
with a trend KPI across recordings. No change to what is recorded (content-free timestamps).

- **Sortable, filterable recordings table.** The bespoke list is now a real table with columns
  Début / Fin / Échantillons / Démarré par / Statut, all sortable. Above it: a status filter
  (tous / actif / terminé), a "démarré par" search, and a date-range filter that defaults to
  "All time" (so opening it never hides older recordings) with a reset.
- **Inline detail toggle + delete.** A leading eye column toggles each row's skew-corrected
  per-segment report (bridge / A / C) inline. A per-row menu deletes a recording (admins), and
  multiple recordings can be selected and deleted together — a bulk delete only ever removes
  rows still visible under the current filters.
- **Per-recording sample count + segment-p50 rollup.** Each recording now carries its total
  delta count (the "Échantillons" column) and a segment-p50 summary, computed once shortly
  after it stops (and refreshed as late frontend samples land), so the list + KPI read it
  cheaply without rescanning timings on every load.
- **Evolution KPI.** A compact trend of segment C and A p50 across the recent recordings,
  read from the per-recording rollup — to see how delivery latency evolves over time.
- *Deploy: `npx convex deploy` (schema `deliverySessions.count` / `.rollup` + functions) and
  REBUILD the frontend image. The bridge and MCP have NO code change — rebuild them only for
  lockstep `/api/v1/version` consistency (0.12.0).*

## [0.11.1] — Delivery recorder: segment C follows the displayed transport

A diagnostic refinement of the delivery-latency recorder for the SSE transport added in 0.11.0.
No user-facing behavior change (the recorder is opt-in, off by default).

- **Segment C measures the path the user saw first.** It now closes at `min(reactive receipt,
  SSE receipt)` per delta — the first appearance across the two coexisting legs: the reactive leg
  on short streams, the SSE leg on long ones (where the reactive full-text re-push lags and SSE
  wins the display). It never loses a sample if a leg replays/fails, and a reload's SSE replay
  (chunks below the displayed frontier) is excluded so it can't overwrite earlier measurements.
  The recorder correlator rides the SSE chunk ONLY during an active recording (zero cost
  otherwise). Segment C remains a skew-corrected APPROXIMATION — the SSE leg's t4 is stamped at
  parse, so under main-thread load it can read up to one render cycle early; within the
  recorder's existing noise floor, not a precise paint timestamp.
- *Deploy: `npx convex deploy` (schema `streamChunks.recTimingId` + functions) and REBUILD the
  frontend image. The bridge and MCP have NO code change — rebuild only for lockstep
  `/api/v1/version` consistency (0.11.1).*

## [0.11.0] — Live-stream transport: opt-in SSE / streamable-HTTP per gateway-instance

A second live-stream transport for assistant replies, selectable per gateway-instance. The
default is UNCHANGED (Convex's native reactive push), so existing chats behave exactly as
before — the new transport is opt-in.

- **SSE / streamable-HTTP transport (Plan B).** A standard Server-Sent-Events endpoint
  (`GET /api/v1/message-stream`) streams a reply incrementally over the wire, so non-Convex
  consumers (mobile, third-party) can read the live stream with standard tooling. Convex stays
  the entry point and durable store; the stream replays from a resumable cursor (`Last-Event-ID`)
  and an authoritative `final` event closes it. Backed by an append-only `streamChunks` log,
  garbage-collected on finalize and on message/chat deletion.
- **Per-instance transport choice.** Each gateway instance carries a `streamTransport`
  (`reactive` | `sse`, default `reactive`), edited in **Réglages ▸ Agents ▸ Instances ▸ ⋮ ▸
  Modifier l'instance**. A chat uses the transport of the instance it is ROUTED to (resolved the
  same way dispatch routes, so a legacy/unbound chat follows its effective instance). This is a
  frontend↔Convex display choice and is deliberately NOT part of the bridge config blob.
- **Seamless coexistence.** With SSE active, the reactive path stays the fallback: the display
  never regresses during a mid-stream reload (the SSE replay is gated by chunk sequence, not
  length) and never flashes another conversation's text on a chat/transport switch (the live
  state is keyed by message id). A failed SSE fetch silently falls back to reactive — no blank
  messages.
- *Managed Convex Cloud note: an SSE stream is a long-running action, so the number of CONCURRENT
  SSE streams is bounded by the plan's concurrent-actions limit (64 Free/Starter, 512 Pro);
  self-hosted has no such cap. That is why SSE is opt-in and reactive stays the default.*
- *Deploy: `npx convex deploy` (schema + functions) and REBUILD the frontend image. The bridge
  and MCP have NO code change this release — rebuild them only for lockstep `/api/v1/version`
  consistency (0.11.0).*

## [0.10.18] — Delivery recorder: bridge-internal segment now collects for snapshot streams

Corrective for 0.10.17 — a live run showed the new bridge-internal segment staying empty.

- **`setSnapshot` now carries t0.** 0.10.17 added the bridge-internal segment (frame receipt →
  send) but only on the delta path (`appendDelta`/flush). Gateways that stream by re-sending the
  whole text each frame — the common OpenClaw mode — go through `setSnapshot`, which had no t0, so
  the segment was empty for them. `setSnapshot` now stamps t0 at frame receipt, so bridge-internal
  collects regardless of streaming mode (delta or snapshot). Scope: t0 is the bridge write-side
  receipt — accurate in steady state; under sustained backpressure it under-reports the
  gateway-read backlog (already visible via the per-flush `waitedMs`/`postMs` logs).
- *Deploy: `npx convex deploy` + REBUILD the bridge, frontend and MCP images (lockstep 0.10.18).
  The **bridge image MUST be rebuilt** — a bridge predating the t0 work (e.g. a stale 0.10.16/0.10.17
  image) reports no bridge-internal data at all, which is what left the segment empty.*

## [0.10.17] — Delivery recorder: honest segments (no fake Convex-exec, + bridge-internal)

Follow-up to 0.10.16 after a live run exposed a misleading "B: 0 ms".

- **Removed the fake "Convex exec (B) = 0 ms".** It was a measurement artifact, not a real
  zero: Convex freezes `Date.now()` within a mutation (determinism), so the two stamps the
  recorder compared (`t2`, `t3`) were identical by construction → B was always 0. Real Convex
  execution time (≈17 ms p50 in practice) comes from Convex's own telemetry (insights / log
  streaming); the report now says so instead of showing a fabricated zero.
- **New "bridge internal" segment.** The recorder previously started the clock at the bridge's
  SEND moment; the time from when the bridge received a delta to when it forwarded it was
  invisible. That hop is single-clock (no skew) and is now measured and reported.
- The report's segments are now **bridge-internal → A (bridge→Convex) → C (Convex→frontend)**,
  each shown only when it can be computed; B is annotated as externally sourced.
- *Deploy: `npx convex deploy` + rebuild the bridge, frontend and MCP images (lockstep 0.10.17).*

## [0.10.16] — Delivery recorder: accurate bridge→Convex timing + hardening

Corrective + hardening follow-up to the delivery-latency recorder (0.10.14 / 0.10.15).

- **Segment A (bridge → Convex) is now accurate.** The bridge derived its clock skew by
  piggybacking the startAssistant round-trip, whose heavy server work biased the estimate
  and made A read negative. The bridge now calibrates via a dedicated lightweight
  `calibrate` op (no server writes), takes several samples and keeps the least-queued one,
  and re-calibrates periodically so a long-running bridge can't drift. The report also
  excludes any delta recorded before calibration completed rather than show an uncorrected A.
- **Hardening (from a multi-reviewer audit).** The report card formats dates in the browser
  locale; the report flags when its window is truncated; the frontend timing batch is
  server-capped; an auto-stopped session shows its effective stop time; the clipboard copy
  can't throw; the in-band dedup set is bounded across sessions; minor a11y on the session
  list. Scale tests added (linear recording, delete-at-scale).
- *Deploy: `npx convex deploy` + rebuild the bridge, frontend and MCP images (lockstep 0.10.16).*

## [0.10.15] — Delivery recorder: browse & delete sessions, copy a report, full MCP control

Follow-up to 0.10.14's delivery-latency recorder.

- **Browse recorded sessions.** Settings▸Traces now lists past recording sessions; pick
  one to view its report, and copy a report to the clipboard for sharing.
- **Delete sessions.** Admins can select one or several recorded sessions and delete them
  along with their timing rows; deleting the active session also stops recording.
- **Complete MCP control.** The MCP tool surface now covers the whole lifecycle —
  `start_delivery_record`, `stop_delivery_record`, `list_delivery_sessions`,
  `get_delivery_report`, `delete_delivery_sessions` (list/report require `traces.read`;
  start/stop/delete require `selfheal`).
- *Deploy: `npx convex deploy` + rebuild the frontend, MCP **and bridge** images. The
  bridge's code is unchanged here, but its version bumped to 0.10.15 in lockstep, so its
  image must be rebuilt for its /health & /capabilities to report the release version.*

## [0.10.14] — Measure streaming delivery latency end-to-end (bridge → Convex → frontend)

A controllable, content-free recorder that times the streaming pipeline per delta, so
"where does the time go in a slow reply?" has a measured answer instead of a guess. OFF
by default, with no cost on the streaming hot path until a session is running.

- **Record a session, read a report.** From Settings▸Traces an admin starts a recording;
  while it is active each streamed delta is timed across three segments — A (bridge →
  Convex), B (Convex execution), C (Convex → frontend) — correlated end to end and
  corrected for the three machines' clock offsets. The report shows p50 / p95 / max per
  segment, so a long reply can be attributed to the model/gateway versus Atrium's own
  delivery. The same controls are available over the MCP tools (`start_delivery_record`,
  `stop_delivery_record`, `get_delivery_report`) for diagnosing from outside the browser.
- **Content-free and safe by default.** Only timestamps and sizes are recorded — never
  message content. Nothing is recorded unless a session is active, and a session
  auto-stops after about ten minutes. Starting or stopping a recording is admin-only (or
  a service account holding `selfheal`); reading a report needs `traces.read`.
- *Deploy: `npx convex deploy` + rebuild the frontend, bridge and MCP images.*

## [0.10.13] — Tool-heavy chats stop lagging on the wire (the window no longer ships full tool outputs)

Corrective performance fix. No schema migration.

- **The chat window read no longer re-ships large tool outputs (and reasoning) over the
  network.** `listByChat`/`loadChatView` returns the whole recent message window and
  re-runs on any message change (e.g. each turn's finalize). It was including the FULL
  raw tool `output` for every message — one `web_search` turn alone carried ~89 KB of raw
  results, and the window re-pushed ~104 KB in full over the WebSocket on every change.
  Over a WAN this made the streamed reply visibly trail the gateway by several seconds —
  Atrium had received the text but was still "writing" while those big frames cleared.
  Now any tool `input`/`output` or `reasoning` text over 8 KB is **elided from the window
  read** (the full value stays in the database); the message shows a "(N KB — not shown
  here)" note in its place. The window stays small no matter how tool-heavy the history
  gets — measured: that 104 KB window drops to ~15 KB. Diagnosis was wire-level (a HAR
  capture of the Convex sync socket); smooth-reveal and delta cadence were ruled out by
  measurement first.
- *Deploy: `npx convex deploy` (the window read changed) + rebuild the frontend image (the
  card shows the size note).*

## [0.10.12] — Configure (or remove) the instructions Atrium injects into each turn

Feature release. No breaking changes; the stored config gains one optional field.

- **A new Settings ▸ Agents ▸ Injections tab lets admins adjust or disable the standing
  instructions Atrium splices into every gateway turn — per instance.** To make features
  work out of the box, Atrium prepends/appends a few instructions to the message the gateway
  sees: how to make a generated file downloadable (`MEDIA:` delivery), the "Attach source
  documents" fetch brief, and the received-files preamble. But if your gateway has ALREADY
  taught its agents these conventions, re-injecting them only bloats the turn's context for
  nothing (an extreme case overflowed a documentary fetch to ~260k tokens). The dedicated,
  full-width tab — roomy enough to manage the long instruction texts — lists instances from
  their records (NOT live bridge health), so you can configure an instance **before it is
  connected / made available to users**. Per injection you can:
  - **disable** it — turn it off when the gateway already instructs the agents. Disabling the
    documentary-fetch brief sends only the bare reference list (no framing), never an empty
    turn;
  - **customize** its text — e.g. tailor the documentary-fetch brief to how documents are
    reachable in your environment.
  Each injection carries a **help tooltip explaining its purpose and what breaks if you
  disable it**; each available **`{variable}` is a chip with its own help bubble** describing
  what it injects; a **Preview** shows the final text with the variables filled with example
  values (what the agent receives); a customized entry is flagged with a one-click reset. The
  list is registry-driven, so future injection points appear automatically. A bare Save never
  freezes the defaults as overrides (only your explicit changes persist), and a disabled or
  malformed entry safely falls back to the built-in default rather than silently dropping the
  instruction. *Deploy: `npx convex deploy` + rebuild the bridge AND frontend images.*

## [0.10.11] — Faster first load: admin/settings code is lazy-loaded (~25% smaller initial bundle)

Frontend optimization. No schema migration.

- **The admin/settings tab code no longer ships in the initial chat bundle.** All the
  Settings tabs (Users, Instances, Bridge, Roles, Groups, Traces, KPI, Anomalies, Audit,
  Feedbacks, Files, …) and their heavy deps (data tables, filters, instance/gateway config
  dialogs) are now lazy-loaded on demand — a chat user who never opens Settings never
  downloads them. The initial JS dropped **~531 → ~399 KB gzip (−25%)**, so first paint /
  time-to-interactive is faster for everyone. Each tab loads its own small chunk the first
  time it is opened (route-level via the router, paramless tabs under a Suspense boundary).
  Internally this split the 1.8k-line `AdminSettings` barrel into a light metadata module
  plus one file per tab. No behavior change — every tab renders and works exactly as before
  (verified by type-check, the full test suite, and manual exercise of the instance/config
  flows).
- Agent-image attachments now decode off the main thread (`decoding="async"`), a small
  smoothness win when an image lands mid-stream (on top of the existing `loading="lazy"`).
- *Deploy: rebuild the frontend image; run `npx convex deploy` for the lockstep version
  (the only Convex change since 0.10.10 is a dev-gated load-test seeder, inert in prod).*

## [0.10.10] — Streaming re-pushes ~3× less redundant data (coarser delta coalescing)

Network optimization. Bridge-only; no schema migration.

- **The bridge coalesces streamed text deltas over a wider window, cutting redundant
  live-text re-push.** Convex re-pushes the FULL live text on every streamed flush, so
  the cumulative bytes a client receives grow O(n²) with reply length (a ~1.8 KB reply
  pushed ~75× its own size). Widening the bridge's coalesce window from 50 ms to 150 ms
  posts ⅓ as many flushes → Convex re-pushes ⅓ as often → measured **~3× less** redundant
  bandwidth (push amplification 75→25 on that reply). The window is tunable via
  `OPENCLAW_DELTA_FLUSH_MS` (default 150); Streamdown's smooth reveal keeps the rendered
  text continuous between the coarser flushes, and the heartbeat stays far under the
  stuck-stream watchdog. This is the low-risk first step; a fundamental incremental-delivery
  rework (stop re-pushing the full text at all) is held pending whether long replies still
  lag over the WAN now that 0.10.9 removed the client-side parse cost. *Deploy: rebuild the
  bridge image (set `OPENCLAW_DELTA_FLUSH_MS` to tune); `npx convex deploy` for the lockstep
  version (no Convex code changed).*

## [0.10.9] — Streamed replies render in O(n) at any length, smooth restored

Corrective release. The fundamental fix for the streaming jank the 0.10.8 palliative
only softened. Frontend-only; no schema migration.

- **The assistant markdown renderer now parses incrementally, per block.** The reply
  was re-parsed as a whole markdown document on every streamed token — O(n²) that
  janked long replies (the 0.10.8 palliative cut it by turning the animation off and
  memoizing reconcile, but the re-parse itself remained). The renderer moves from
  `@assistant-ui/react-markdown` to `@assistant-ui/react-streamdown` (Streamdown),
  which splits the text into independent memoized blocks so only the LAST (growing)
  block re-parses per token → O(n). Measured (per-frame gap / dropped frames across one
  long streamed reply): **76% dropped → 6%** at ~4k chars, and a 500-block reply that
  was catastrophic under the palliative (~88 ms/frame, ~all frames dropped) now holds
  ~flat (~18 ms, ≤7%). **The smooth typewriter animation is restored** (the 0.10.8
  palliative had disabled it) — now cheap because the parse is O(n).
- **Untrusted-link handling is preserved**: agent links still open in a new tab with
  `rel="noopener noreferrer"`, and non-navigable file paths still render as plain text.
  HTML in agent output is sanitized by Streamdown's default chain (script tags, inline
  event handlers, `javascript:`/`data:` URIs, `<iframe>`/`<form>` are neutralized — pinned
  by a new test). NOTE: unlike the previous renderer (which escaped raw HTML to literal
  text), Streamdown now PARSES and renders agent HTML *sanitized* — a deliberate,
  threat-model-reviewed broadening.
- Code blocks gain a copy/download header (Streamdown's controls). Bundle grows ~108 KB
  gzip (Streamdown + its sanitizer); it sits on the critical render path, so it is not
  lazy-loaded. *Deploy: rebuild the frontend image; run `npx convex deploy` so the
  lockstep version stays honest (no Convex code changed).*

## [0.10.8] — Streaming replies stop slowing down as they grow (palliative)

Corrective release. Fixes the streaming reply that lagged more and more as it got
longer — visibly janky on long answers, while the OpenClaw Control UI stayed smooth.
Frontend-only; no schema migration.

- **The streamed markdown is no longer re-parsed from scratch on every token.** The
  assistant message re-rendered the WHOLE growing reply as markdown on each streamed
  token — an O(n²) cost that is invisible on short answers and increasingly janks long
  ones (measured: inter-frame gap 12 ms → 41 ms and dropped frames 2% → 76% across one
  long reply; plain text of the same length stayed flat, isolating the markdown re-parse
  as the cause — not the network, the backend, or the model). Two changes cut it:
  - **the smooth typewriter reveal is turned off** — it re-parsed the full text on every
    animation frame, multiplying the cost above the token rate. Text now appears
    chunk-as-it-arrives, closer to the Control UI. *Behaviour change: the gradual
    letter-by-letter animation is gone.*
  - **completed markdown blocks are memoized** (per block, keyed by parsed node), so
    finished paragraphs / lists / code blocks skip re-rendering on later tokens.

  Result on a medium reply: dropped frames **76% → 26%**. This is a **PALLIATIVE** —
  very long replies still degrade, and the redundant full-text re-push over the socket
  is untouched; a fundamental incremental-render + incremental-delivery rework follows in
  the next release. *Deploy: rebuild the frontend image; run `npx convex deploy` so the
  lockstep version stays honest (no Convex code changed).*

## [0.10.7] — "Joindre les documents" delivers files again (a clean session per fetch)

Corrective release. Fixes the documentary "attach source documents" action, which had
started returning only "Source introuvable". No schema migration.

- **Each documentary fetch now runs in a CLEAN session, so the agent reliably delivers
  the files.** "Joindre les documents" dispatches a fetch turn to a hidden, reused
  documentary chat. That single gateway session accumulated every prior fetch's
  references, files and tool runs; live data showed the agent delivering on a clean
  first turn, then returning ZERO files once the session was polluted (every reference →
  "Source introuvable"). Two changes give each fetch a fresh slate:
  - the gateway **session is rotated per fetch** (a fetch-specific routing id), so the
    agent never inherits a previous fetch's context;
  - **rehydration is disabled for documentary chats** — the bridge no longer re-prepends
    the hidden chat's prior turns (which would have re-polluted the rotated session).
  One hidden chat row is still reused (no chat churn); only the agent's working context
  resets. *Deploy: `npx convex deploy` — the fix is Convex-only; image rebuilds on the
  tag only re-stamp the version for lockstep.*

## [0.10.6] — The deployed-Convex version is honest from a plain `npx convex deploy`

Corrective release. Fixes the version diagnostic shipped in 0.10.5. No schema migration.

- **`/api/v1/version` now reports the real deployed version without any extra step.** In
  0.10.5 the Convex version constant lagged the release (it was meant to be stamped at
  deploy), so a normal `npx convex deploy` from the release tree served the *previous*
  version — a false mismatch with the 0.10.6 images, the exact thing the endpoint is
  meant to catch. The Convex functions are pushed manually from the COMMITTED tree (not a
  CI-built image), so the version is now committed in lockstep AT the release version:
  `scripts/set-version.mjs` bumps every artifact together (root, bridge, mcp, and the
  Convex `DEPLOYED_VERSION`) during release prep. A plain `npx convex deploy` from the
  release tree now serves the correct version, and a forgotten deploy still stands out as
  a mismatch with the image versions.

*Deploy: `npx convex deploy` (from the repo root) + rebuild the frontend AND bridge
images. No separate version-stamp step — the committed tree already carries 0.10.6.*

## [0.10.5] — See what is actually deployed, and which provenance fields reached Convex

Operability release. No breaking changes, no schema migration.

- **Every layer now self-reports its version — including the Convex functions.** The
  bridge and frontend ship their version baked into a Docker image, but the Convex
  functions are pushed by a SEPARATE step (`npx convex deploy`) that rebuilding images
  and restarting containers does NOT perform — so a forgotten function deploy was
  invisible until a feature silently failed. Now:
  - **`GET /api/v1/version`** (public, no auth, no PHI) returns the deployed Convex
    functions' version — `curl <convex-site>/api/v1/version`.
  - The **frontend image** serves **`/version.json`** (`curl <frontend-host>/version.json`)
    and carries **`ATRIUM_VERSION`** in its env (`docker exec <c> env | grep ATRIUM_VERSION`);
    it previously surfaced no version anywhere.
  - The **bridge image** carries **`ATRIUM_VERSION`** in its env too (it already
    self-reported via `/compat`).
  - `scripts/set-version.mjs` stamps the Convex version constant in lockstep with the
    image versions, so a mismatch between layers makes a missed deploy obvious at a glance.
- **The Sources diagnostic now shows exactly which provenance fields reached Convex.**
  The `get_chat_state` structure gains an additive, content-free **`present`** list per
  item — the KNOWN field NAMES that are set (e.g. `["file_name","title","text"]`), never
  any value. One observability call now reveals whether a document carried its `title`,
  `score`, or excerpt through the pipeline, instead of having to infer it. The existing
  `hasFileName` / `hasScore` booleans are unchanged (kept for the published contract).

*Deploy: from the repo root, `node scripts/set-version.mjs <version> && npx convex deploy`
(stamp THEN deploy, so the served version matches the code — the step image rebuilds
skip) + rebuild the frontend AND bridge images.*

## [0.10.4] — A LightRAG source document shows its readable name, not an opaque id

Feature release. No breaking changes, no schema migration (the stored provenance item
gains one optional field).

- **A source document now shows its readable name as the title, while keeping its id.**
  A LightRAG document used to appear titled by its opaque retrieval key (e.g.
  `gdrive/<hash>`). When the item now carries a human `title` (provenance/v1, additive —
  the openclaw-knowledge plugin parses it from the document's `File Name:` metadata
  header), the Sources panel shows that **name** as the heading and keeps the underlying
  reference as a muted **sub-line** beneath it. The id stays **searchable** (the search
  box still matches it) and stays the **stable key** the documentary-attach action and
  the "Source d'origine" fetch use — so titling a document never breaks selecting or
  fetching it. A context excerpt (not a findable document) shows no such sub-line. Pairs
  with **openclaw-knowledge 3.2.13**, which emits the title; documents without a title
  are unchanged. *Deploy: `npx convex deploy` + rebuild the frontend AND bridge images.*

## [0.10.3] — Backend-latency probe for traffic-independent perf trends

Observability release. No breaking changes, no schema migration, no UI change.

- **A synthetic backend-latency probe now tracks server-side execution latency,
  independent of traffic.** A fixed-cadence cron (every 5 min) times a representative,
  identity-free, content-free read (a bounded `messages` window) and records its
  server-side execution latency, rolled up into a new `convex.probe.latency.avg_ms` KPI.
  Because the cadence is fixed rather than driven by organic chat traffic (which is far
  too sparse to form a trend), a change in the trend is attributable to the **backend
  itself** — giving a clean apples-to-apples before/after for a NAS↔Convex-Cloud
  migration. Honestly scoped: this is server-side query *execution* latency (a
  backend-load proxy), NOT full client-perceived latency (network + render are excluded).
  A failed probe records a high sentinel so the average visibly spikes rather than
  silently dropping the sample. *Deploy: `npx convex deploy` registers the cron + KPI.*

## [0.10.2] — Each LightRAG source document shows the content it contributed

Contract clarification. No breaking changes, no schema migration, no UI change.

- **The Sources panel now shows the retrieved content (and score) of each source
  document a synthesizing retriever returned — not just an opaque id.** The provenance
  contract now specifies that, for a synthesizing retriever (LightRAG), a `documents`
  item's `text` carries the **per-document retrieved source content** (and a `score`
  when the retriever provides one), so a user sees the material the RAG actually pulled
  for each source — exactly what was missing when a document appeared as only a
  `gdrive/<id>`. This pairs with **openclaw-knowledge 3.2.11**, which emits it; Atrium's
  Sources card already rendered an item's excerpt + relevance bar, so this is a contract
  + published-schema (`GET /api/v1/schemas/provenance.v1`) clarification, not a UI
  change. The verbatim, truncated injected context stays a separate **Context** item —
  the two are complementary, and because the per-document content is a distinct field it
  is not subject to the context-blob truncation. *Deploy: `npx convex deploy` (refreshes
  the served schema); no frontend or bridge change.*

## [0.10.1] — Diagnose a Sources panel from the observability API

Maintenance release — observability only. No breaking changes, no schema migration, no
user-facing UI change.

- **The diagnostic chat-state API now explains a Sources panel without exposing its
  content.** Each provenance part in `GET /api/v1/chat-state` (and the `get_chat_state`
  MCP tool) now carries a SOC2-safe `structure`: per-item kind (document/context/memory)
  + `hasFileName`/`hasScore` booleans, item counts, and an allowlisted source/route —
  never a file name, excerpt, or score value. An operator can now diagnose, for example,
  "this reply's documents carry no relevance score" (a bare LightRAG-attribution turn —
  expected, since LightRAG attributes source files without a per-reference score) straight
  from the observability surface, instead of from a screenshot. *Deploy: `npx convex
  deploy` + republish the MCP package.*

## [0.10.0] — A published provenance contract, and correct Sources for synthesized context

Feature + corrective release. No breaking changes, no schema migration (the stored
provenance part gains one optional field).

- **The chat Sources panel now separates real source documents from synthesized
  context.** A LightRAG reply's knowledge-graph context was surfaced as a findable
  "document" named `lightrag-context` — counted as a document, and offering a
  "Source d'origine" fetch that could never resolve (it is not a real file). A
  synthesized context excerpt is now shown under its own **Context** section: labeled
  clearly, never attachable, and not counted as a document; real source documents stay
  findable + attachable. The reply whose only provenance is context still shows the
  Sources chip. The companion fix that makes the *real* LightRAG source documents
  reappear (instead of only the opaque blob) ships in the openclaw-knowledge plugin
  3.2.10+. *Deploy: `npx convex deploy` + rebuild the frontend AND bridge images.*
- **A published, versioned provenance contract — any plugin can surface its sources in
  Atrium.** What a context-injecting OpenClaw plugin emits (provenance/v1) is now an
  explicit JSON Schema with one shared classification rule, so a third-party plugin
  author can conform to it and it can no longer silently drift from what the UI and the
  server accept. A new endpoint serves the registered schemas — `GET /api/v1/schemas`
  (list) and `GET /api/v1/schemas/<id>` (one) — **public and cacheable**, like public
  API docs; the same is surfaced by the MCP tools `list_schemas` / `get_schema` and the
  CLI `atrium schemas` / `atrium schema --id provenance.v1`. The registry is extensible:
  publishing a future contract schema is one entry. *Deploy: `npx convex deploy` +
  republish the MCP package.*
- **An uploaded charte logo is auto-trimmed and split into light/dark variants.** Logo
  processing now trims surrounding transparency and derives the light- vs dark-mode
  variant from the image itself, so a custom chart's brand logo renders correctly on its
  avatar tile in both page modes. *Frontend-only.*
- **Notifications show when each was submitted.** The notification bell now displays the
  submission timestamp. *Frontend-only.*

## [0.9.1] — Correct avatar logo for dark-primary charts; lighter agent resolution at scale

Corrective release. No breaking changes, no schema migration.

- **The chat avatar now shows the right logo variant for a custom charte's colors.**
  The avatar tile paints the brand logo on the chart's *primary* color — not the page
  background — so a charte whose primary is dark (e.g. a terracotta brand) shown while
  the app is in light mode displayed the light-background logo on a dark tile (and the
  reverse in dark mode). The logo variant now follows the primary color's own polarity
  (read from the chart's primary / primary-foreground tokens), so it always matches the
  tile, in every page mode. Only affects custom charts with an uploaded logo — the
  default Atrium mark is unchanged. Frontend-only: rebuild the frontend image.
- **Resolving a groupless user's agents stays within the backend's limits on a large
  catalogue.** For a user in no group with no per-user selection, the effective set is
  "every discovered agent", and that pool was read from the database *twice* per
  resolution — once to list the agents, once to load their display details — on the chat
  list, the header chip, and the agent picker. On a deployment with a very large agent
  catalogue (thousands of agents) that double read could exceed Convex's per-query
  document limit and fail those views; it also doubled the read cost at every size. The
  pool is now read once and reused (and a redundant default-election scan was removed),
  which roughly doubles the headroom before the limit and halves the read work per
  resolution. Convex-only: `npx convex deploy` applies it without rebuilding any image.
  (Most deployments are nowhere near this size — discovered agents are few — but the fix
  is cheap and removes the cliff.)

## [0.9.0] — Streaming a reply no longer re-renders the whole conversation per token

Performance release. No breaking change. Adds a `streamingText` table — a plain
`npx convex deploy` applies it; there is no manual migration, and replies already
streaming across the deploy are handled gracefully (their text is preserved).

- **The live, token-by-token text of a reply now lives in its own table instead of on
  the message.** Previously every streamed token rewrote the assistant message, and the
  one heavy query that renders the open conversation (the most-recent-messages window)
  re-ran on each token — re-reading the whole window AND re-resolving a fresh signed
  download URL for every attachment in it, on every token. On a busy reply with files in
  view that was dozens to hundreds of full re-renders per turn. Now the streaming text is
  written to a dedicated row that the heavy query does not read, so it re-runs only when
  the message set actually changes (turn start and turn end); a tiny companion query
  carries just the live text and is the only thing that updates per token. The text you
  see is byte-identical and arrives just as live — the backend simply does far less work
  per token, which is most noticeable as smoother streaming and lower load on a
  resource-constrained self-hosted backend. This completes the streaming-load work begun
  in 0.8.1/0.8.2 (which cut what was *written* per frame); 0.9.0 cuts what was *re-read
  and re-rendered* per frame.
  - *Scope:* this targets latency *while a reply streams* in an open chat. It does not
    change the chat-list/sidebar query, so it is not a fix for sidebar load time.
  - *Deploy:* `npx convex deploy` + rebuild the frontend image. The bridge is unchanged.
    Let any in-flight replies finish before upgrading: a reply interrupted at the exact
    moment of the upgrade has no live-text row for the watchdog to find, so it may stay
    "thinking" and need a manual delete (any chat the per-chat reconcile is run on still
    recovers normally). New replies after the upgrade are unaffected.
  - The stuck-stream watchdog continues to recover an abandoned reply (its "still alive"
    heartbeat now follows the live-text row), so a dropped stream still self-heals.

## [0.8.2] — Lighter observability writes under load

Corrective release. No breaking changes, no schema migration.

- **No more one-trace-row-per-streaming-delta.** Each streaming frame
  (appendDelta/setSnapshot) used to write a `traceEvents` row on the ingest path —
  dozens per reply — which bloated the trace table, contended (write-conflicts) with
  the anomaly/KPI scans of that same table, and added a synchronous write to every
  frame's acknowledgment. Per-delta progress is no longer traced; the turn lifecycle
  stays observable via the start + finalize traces (status + final text length) and
  the dispatch / error / media traces. This lowers backend write pressure during a
  reply — most noticeable on a resource-constrained self-hosted backend sharing a box
  with other load. Convex-only: `npx convex deploy` applies it without rebuilding any
  image. (Diagnosed from prod telemetry: the underlying slowness was the self-hosted
  Convex backend hitting the NAS's physical limits while the box was also busy; this
  change reduces Atrium's own footprint, it does not add capacity.)
  - *Operator note:* the `openclaw.ingest` observability metric/trace volume drops
    ~10× per reply (it was dominated by per-delta rows). This is a metric-semantics
    change, not a real traffic decrease — don't read the step-down as a regression.

## [0.8.1] — Fix a "too many system operations" error; lighter streaming writes

Corrective release. No breaking changes, no schema migration.

- **Fixes a "too many system operations" error on chat pages.** Resolving a user's
  agents (the header chip, the sidebar lock state, and the new-chat picker all share
  one enrichment path) read every agent with a separate indexed query; on a deployment
  with many discovered agents that could exceed the backend's per-query budget and
  surface as "Une erreur est survenue" on a chat URL. The groupless "all agents" set —
  the one that grows with the catalogue — is now resolved in a single batched read,
  while restricted/group users keep their already-small per-grant reads. Convex-only:
  a `npx convex deploy` applies it without rebuilding any image.
- **Streaming writes less to the backend.** While a reply streams, the bridge now sends
  only the NEW text when a frame extends the previous one, instead of re-writing the
  whole message on every frame — cutting per-turn write load on the Convex backend
  (markedly lighter for agents that stream by re-sending full snapshots each frame). The
  streamed text is byte-identical and the "still alive" heartbeat is preserved; this only
  changes how the text reaches the backend, easing pressure on resource-constrained
  self-hosted deployments.

## [0.8.0] — Users list shows each member's agents at a glance

Polish release. No breaking changes, no schema migration.

- **Settings → Users now shows each member's available agents in the list.** The new
  Agents column displays the agents a user can actually reach — their cascade-resolved
  set (their groups' agents, the whole pool when they belong to no group, or their
  per-user selection) — as a compact, sortable set of chips. You can audit who can use
  what at a glance without opening each user, and it mirrors the Groups list's agents
  column so the two admin lists read the same way.
- **Per-user agent management moved into the row's actions menu.** "Manage agents" is
  now the first entry of each user's "…" menu (alongside Rename / View as / Delete),
  instead of a separate button in the row — the same pattern the Groups list already
  uses, so managing a user and managing a group now behave identically.

## [0.7.0] — Agent access by group, read-only chats, clearer tool output

Feature release. **One behavior change to know before you deploy:** how a user's
available agents are decided moved from additive to a *cascade* (below) — a user who
already had per-user agent grants may see their list narrow, and a chat bound to an
agent that is no longer theirs becomes read-only. Ships a Convex schema migration
(a new index, applied by `npx convex deploy`).

- **Agent visibility is now a cascade, scoped by group.** A user who belongs to one
  or more groups sees exactly their groups' shared agents; a user in no group sees
  every discovered agent; and a per-user selection in Settings → Users *restricts*
  within that set (select none = the whole pool, select some = exactly those).
  Previously a user's agents were the *union* of their direct grants and their
  groups'. Groups are now the way to scope which agents a member can use — e.g. per
  tenant; a member left in no group sees everything.
- **A chat bound to an agent you can no longer use is now READ-ONLY, not silently
  re-routed.** When an admin narrows your agents, a conversation pinned to a
  now-unavailable (but still-present) agent locks its composer and tells you why, and
  the sidebar marks it with a lock — instead of quietly answering from a *different*
  agent mid-conversation. A genuinely removed/deleted agent still falls back to your
  default as before. Enforced server-side on send and on regenerate.
- **Tool cards show a clear outcome instead of misleading raw JSON.** A bash/exec
  tool now renders "Done · exit 0 · 15 ms" (or a failure) plus a note that the
  gateway does not transmit the command's stdout to the chat — rather than dumping
  the `{status, exitCode, durationMs}` envelope as if it were the whole output.
  (Verified against OpenClaw 2026.6.5 and 2026.6.8 from captured frames, with a
  versioned contract test that flags a future version which DOES send the output.)
- **The per-user Access editor offers the right agents.** It now lists the user's
  pool (their groups' agents, or all agents when they have no group) to select
  within, and still surfaces any out-of-group direct grant (badged) so an admin can
  manage it.
- **"Bridge URL" is no longer mislabeled "optional".** The field routes an instance
  and falls back to the deployment `BRIDGE_URL` only for the sole / served instance;
  the label and hint now say so.
- **Agent enable/type toggles apply instantly.** Settings → Agents checkboxes use an
  optimistic update, so they no longer lag a round-trip before reflecting the change.

## [0.6.4] — MCP/CLI: per-instance health view + force-sync (admin + agent)

Convenience release. No breaking changes — additive.

- **A clear per-instance bridge/gateway health view, over the API/MCP/CLI.** New key-authed
  `bridge_status` (GET `/api/v1/bridge-status`, requires `bridge.read`; `atrium
  bridge-status` on the CLI) shows, per instance: whether a Bridge URL is configured, a
  per-instance health verdict (`ok` / `error` / `stale` / `unknown` / `no_bridge_url`,
  derived from THIS instance's own signals — never the global bridge state) plus a
  `degraded` flag, gateway version + last error, agent count + discovery freshness — the
  fast "what's wrong with my instances" check (e.g. `bridgeUrlConfigured: false` is exactly
  why a sync returns `no_bridge_url`).
- **Force a sync from the API/MCP/CLI — admin + agent only.** New `sync_instance` (POST
  `/api/v1/instances/sync`, requires `selfheal`; `atrium sync --instance NAME`) is the
  twin of the UI "Synchroniser" button: it pokes the bridge and pulls the instance's
  agents now, returning the exact outcome plus a plain-English `detail`. Gated by
  `selfheal`, which only the **admin** and **agent** service-account roles carry (never the
  read-only observer).

## [0.6.3] — "Synchroniser" tells you WHY it failed

Convenience release. No breaking changes — additive.

- **Actionable sync errors.** "Synchroniser maintenant" no longer shows a bare "Sync
  failed" you can't act on. It now names the exact cause and the fix: **no Bridge URL set
  for the instance**, **bridge unreachable**, **auth mismatch** (`BRIDGE_SHARED_SECRET` out
  of sync), **instance not served** by the bridge (its secret missing from
  `BRIDGE_INSTANCE_SECRETS`, or invalid credentials), or **`BRIDGE_SHARED_SECRET` missing
  on the Convex deployment**. The most common first-time miss — an instance with no Bridge
  URL — now says exactly that instead of a generic failure.

## [0.6.2] — Faster device onboarding: instant pairing + a "Synchroniser" button

Convenience release. No breaking changes — additive.

- **Faster pairing + a "Synchroniser maintenant" button — no waiting for the cron.**
  Setting or generating a credential now nudges the bridge to take it into account
  immediately (it resolves the instance and connects to the gateway), so the operator
  **pairing request appears within seconds** instead of on the next self-heal poll. After
  approving the pairing on the gateway, click **Synchroniser maintenant** in the
  Credentials dialog to pull the discovered agents into Atrium at once (otherwise the
  discovery cron does it within ~2 min) — finishing the instance setup without the wait.

## [0.6.1] — Generate a device identity from the UI

Convenience release. No breaking changes — additive.

- **"Generate" button for the gateway device identity.** The Credentials dialog
  (Settings → Agents → Instances) now mints the Ed25519 operator device for you: click
  **Generate** beside the device-identity field and Atrium creates the key server-side,
  stores it encrypted, and shows the `openclaw devices approve <id>` command to pair it on
  the gateway — no more running the `generate-device-identity.mjs` CLI. The private key is
  generated and kept server-side and never reaches the browser. The credential rows also
  lay out cleanly on small/mobile screens — the action buttons stay together instead of one
  wrapping onto its own line.

## [0.6.0] — One bridge, many gateways: gateway config moves to Convex

Breaking release. The bridge no longer reads its gateway URL or credentials from the
environment — they come from Convex, per a per-bridge secret. In exchange, a single
bridge can now serve several gateways/instances at once, and one gateway being down no
longer affects the others. Existing env-only deployments must migrate (steps below).

- **One bridge can serve multiple gateways.** A bridge is no longer pinned to a single
  gateway (the old "one bridge per gateway" model). List several per-bridge secrets and it
  serves several Convex instances at once — fetching each one's gateway URL, version, HTTP
  override and decrypted credentials from Convex. Running one bridge per gateway is still
  supported; it is just no longer required.
- **BREAKING: the bridge no longer reads gateway env.** `OPENCLAW_GATEWAY_URL`,
  `OPENCLAW_GATEWAY_VERSION`, `OPENCLAW_GATEWAY_HTTP_URL`, `OPENCLAW_TOKEN`,
  `OPENCLAW_DEVICE_IDENTITY` and `OPENCLAW_INSTANCE_NAME` are gone from the bridge
  environment. Each instance's gateway URL + version + HTTP override, and its operator
  token + Ed25519 device identity, are configured in Convex (Settings → Agents →
  Instances, with credentials stored AES-256-GCM-encrypted) and fetched at boot. This
  needs `ATRIUM_SECRET_KEY` on the Convex deployment to decrypt them.
- **`BRIDGE_INSTANCE_SECRETS` (per-bridge secrets list).** The bridge env takes a
  comma-separated list of per-bridge secrets, one per served instance; each is minted in
  the instance's Credentials dialog and unlocks only that instance's encrypted credentials
  (isolation preserved per secret).
- **Per-instance availability.** Each served gateway connects independently — one gateway
  being unreachable degrades only its own instance instead of the whole bridge.
- **The bridge always boots, even with an unconfigured or misconfigured instance.** A
  per-bridge secret that does not yet resolve (the instance is missing its gateway URL,
  operator token or device identity in Convex, or Convex is briefly unreachable at startup)
  no longer crash-loops the bridge. It starts anyway, serves whatever is valid, and RETRIES
  the rest — so once you finish configuring an instance in Convex it begins serving WITHOUT
  recreating the bridge. `GET /health` now lists each not-yet-served instance with the
  reason (e.g. a missing device identity), so you can see what is left to configure without
  reading container logs.
- **Breaking — env-only bridges no longer connect.** Configure each gateway in Convex:
  in Settings → Agents → Instances set its gateway URL + Bridge URL, enter the operator
  token + device identity under Credentials, and mint a per-bridge secret; set
  `ATRIUM_SECRET_KEY` on the Convex deployment; set `BRIDGE_INSTANCE_SECRETS` (the minted
  secret, or a comma-separated list for several instances) on the bridge — it reads NO
  gateway env. See `deploy/README.md`.

## [0.5.0] — UI-managed gateway credentials, mid-turn queue, document attachments & delegated groups

Feature release. No breaking changes — everything is additive and existing env-based
deployments keep working untouched. The headline: gateway credentials can now be
managed from the web UI. Alongside it, several conversation and admin features plus a
round of reliability hardening.

- **Gateway credentials from the UI (optional).** Per instance, Settings → Agents →
  Instances → Credentials now stores the operator token + Ed25519 device identity (a
  Hermes API key where applicable), **encrypted at rest** and never shown again. Mint a
  per-bridge secret there, set it as `BRIDGE_INSTANCE_SECRET` in the bridge env, blank
  out `OPENCLAW_TOKEN`/`OPENCLAW_DEVICE_IDENTITY`, and the bridge fetches its decrypted
  credentials at boot — each bridge reads only its OWN gateway's secrets, and rotating a
  stored credential takes effect on the next bridge restart. Requires `ATRIUM_SECRET_KEY`
  on the Convex deployment; leave it blank to keep the env-based flow unchanged. New
  "Gateway credentials: env vs UI-managed" guide in `deploy/README.md`, with
  `BRIDGE_INSTANCE_SECRET` wired through `.env.example`, Docker Compose and the Helm chart.
- **Send a follow-up while the assistant is still replying.** Mid-turn messages are
  queued and dispatched automatically, in order, as soon as the current turn ends — no
  waiting, and nothing you typed is lost.
- **Download the source files behind a reply.** From the Sources panel, "Joindre les
  documents" fetches the real documents a reply's sources point to and offers them as
  per-card downloads (via a documentary agent you're entitled to).
- **Cleaner default thread view.** The conversation defaults to a content-focused view;
  toggle **Outils** to reveal tool activity and the Sources panel.
- **Per-instance agent curation.** Admins enable/disable each discovered agent for an
  instance, choose the instance default, and tag agents with types (Conversational /
  Source documentaire); gateway-removed agents are marked and removable.
- **Delegated group management.** A non-admin granted `groups.manage` and set as a
  group's manager can manage that group's members, shared agents and charts; creating,
  renaming and deleting groups, and promoting managers, remain admin-only.
- **Charts by group and by domain.** Admins offer a pool of charts to a group; its
  manager selects a subset and a default; users pick from what their groups offer. A
  chart can also be the default for a host/domain, including the pre-auth login screen.
- **Reliable mid-turn ordering & cleanup.** A follow-up queued while a reply is still
  arriving now always renders — and rehydrates into the model — after that reply, never
  before it. Deleting or truncating a turn cleans up in logical order and releases any
  in-flight document fetch, so no orphaned, undispatchable messages or stuck "fetch in
  progress" locks remain.
- **Safer attachments & hidden helper chats.** An attachment too big for the gateway is
  rejected with a clear message (derived from the gateway's frame limit) instead of being
  silently dropped, and the internal document-fetch helper chat is excluded from both the
  sidebar and global search.
- **Per-instance credential isolation.** A bridge configured with the wrong instance's
  per-bridge secret refuses those credentials rather than connecting its gateway with
  another instance's token.

## [0.4.2] — Keyboard shortcuts & responsive sidebar, multi-gateway shared-fs media, and an at-rest secret cipher

Feature + operability release. No breaking changes; everything additive. Day-to-day
UI niceties (shortcuts, a sidebar that adapts to phones), shared-fs media that works
cleanly across multiple gateways with an unambiguous setup guide, and the encryption
groundwork for UI-configured gateway credentials.

- **Keyboard shortcuts, platform-aware.** Open the conversation search palette with
  **⌘K** (**Ctrl+K** on Windows/Linux) and start a new chat with **⌘⇧O**
  (**Ctrl+Shift+O**). The shortcut badge shown in the UI matches your OS automatically
  (⌘ symbols on macOS, `Ctrl+…` words elsewhere), and the new-chat shortcut works
  globally — including from Settings or with the sidebar collapsed.
- **Responsive sidebar with a mobile drawer.** The new-chat toolbar adapts to the
  available width — it shows the shortcut badge when there's room and degrades to a
  compact icon when space is tight, so it never overflows in any language. On phones
  (≤767px) the sidebar becomes an off-canvas drawer with a backdrop that closes when you
  pick a conversation, instead of squeezing the chat column.
- **The bridge's shared-fs media dirs are now keyed by instance.** A bridge serving
  instance `<I>` reads/writes `/home/node/.openclaw/media/<I>/{outbound,inbound}`,
  derived automatically from `OPENCLAW_INSTANCE_NAME`. With several gateways (one
  bridge per gateway), each bridge's mount is now distinct and self-documenting
  instead of every bridge pointing at the same flat path. The **agent-visible** path
  stays flat (`/home/node/.openclaw/media/{outbound,inbound}`) on purpose — that is
  what each gateway exposes and what its `openclaw.json` `file-transfer.allowReadPaths`
  whitelists. Existing setups are unaffected: an explicit `OPENCLAW_MEDIA_OUTBOUND_DIR`
  / `OPENCLAW_INBOUND_DIR` still wins, and with no instance name the dirs fall back to
  the flat path (the co-located dev case).
- **New setup guide: `deploy/SHARED_FS_MEDIA.md`.** A from-scratch, example-rich page:
  when to use shared-fs vs gateway-http, the four-path model (and *why* the agent path
  must stay flat), the per-instance mount convention, a worked **two-gateway** example
  with literal paths + compose, a deterministic step-by-step procedure (followable by a
  person or an AI installer), how to verify, and the gotchas (uid match, create the host
  dirs first, the agent's write-location convention).
- **Compose template + `.env.example` updated to match.** The bridge mounts are now
  instance-keyed, an inbound host-dir variable was added, and the comments spell out the
  bridge-vs-agent path split. The stale “single-gateway” note in `deploy/README.md` is
  corrected — multiple gateways are supported via a per-instance Bridge URL.
- **At-rest secret encryption (foundation, inert in this release).** Adds an AES-256-GCM
  secret cipher (Web Crypto) with a self-describing, crypto-agile envelope (so an
  external KMS — AWS KMS / Vault — can slot in later without a schema change) and optional
  context-binding. This is the groundwork for configuring gateway credentials from the
  Settings UI (encrypted in Convex) instead of bridge env vars. It is **not wired to
  anything yet** and requires **no new production config** — it ships as a tested building
  block, changing no current behavior.

## [0.4.1] — Upload progress and clean oversized-file rejection

Fix release. No breaking changes.

- **File uploads show progress and fail loudly when too large.** Attaching a file now
  displays an upload progress indicator, and a file that exceeds the gateway's inbound
  limit is rejected up front with a clear message instead of failing silently.

## [0.4.0] — Sortable & filterable admin tables, a real Connexions table, and withdrawable feedback

Feature release. No breaking changes; no data migration. Everything here is additive
and builds on 0.3.x's multi-instance / shared-fs foundation — mostly workflow and
readability improvements across Settings, plus a user-facing feedback control.

- **Sort any admin table by its columns.** The shared admin tables (Users, Instances,
  Traces, Anomalies, Integrations, Service accounts, Groups, Feedbacks…) now have
  click-to-sort headers: click to sort ascending, again for descending, a third time to
  clear. Sorting is type-aware — numbers compare numerically, versions compare as
  versions (so `2026.6.10` sorts after `2026.6.5`, not before), and empty values always
  fall to the bottom in both directions.
- **The bridge "Connexions" list is now a real table you can sort and filter.** Each
  connection is a row with sortable columns (target, state, instance, gateway host,
  gateway version, stats, last OK), a free-text filter over target/host, quick filters by
  state / instance / gateway version, and a one-click reset. The error detail of a failing
  connection is preserved as a sub-row, and each connection now shows **its own gateway
  version** (the bridge reports it per instance). The section is collapsed by default.
- **Reach a bridge instance's configuration from where you manage it.** In **Settings ›
  Agents › Bridge** the compatibility list shows one row per instance with a `⋮` menu that
  opens that instance's non-secret config in a modal; the **Settings › Agents › Instances**
  tab gained a matching "Configure bridge" row action that opens the same modal — so you
  configure an instance's media modes, caps and rehydration from either place. (Bridge
  secrets remain environment-only, never editable in the UI.)
- **Withdraw a feedback report you filed.** From the notification bell you can now close
  one of your own reports, with an optional reason — it disappears from your "My reports"
  list and stops badging the bell, and a later admin reply won't bring it back. The report
  is kept for the admin, who sees it tagged "Closed by user" with your reason. The bell now
  also shows the reported message and can jump straight to it in the conversation.
- **Deployment.** Changes the frontend (all of the above) and the Convex backend (the new
  feedback fields + the "close my report" mutation, and the per-instance gateway version on
  bridge health) — redeploy the frontend and run `npx convex deploy`. The bridge image is
  functionally unchanged; only its `.env.example` and the Compose/Helm docs were tidied —
  the per-instance media knobs introduced in 0.3.0 now live solely in Settings, so they
  were dropped from the example bridge environment (an env value still works as a fallback).

## [0.3.1] — Safer shared-fs setup: verify before save, clearer media mounts

Fix and operability release. No breaking changes; no data migration. Follows up on
0.3.0's shared-fs media with a safer Bridge config flow and much clearer deployment
docs (a single mount misconfiguration was easy to hit).

- **Verify shared-fs paths BEFORE saving.** The Bridge config editor's "verify paths"
  button now checks the media modes you've selected **in the form** — not the
  last-saved config — so you confirm the bridge can actually reach its shared
  directories before committing the change. Previously the check only ran against the
  saved config, so you had to save first and could persist a non-functional setup.
- **Clearer shared-fs media deployment (the most common misconfig).** A bridge's
  `OPENCLAW_MEDIA_OUTBOUND_DIR` is the **bridge's OWN** mount of the shared volume, not
  the gateway container's path — the two run in separate containers. Pointing it at the
  gateway path makes the bridge report `ENOENT` and silently drop every generated file.
  The `.env.example`, Compose, and Helm now spell this out, add
  `OPENCLAW_MEDIA_OUTBOUND_AGENT_MOUNT` (the agent's *write* view of the same volume)
  and the inbound shared-fs mount, and a new troubleshooting section walks through the
  `ENOENT` fix and the "not applicable (not shared-fs)" result.
- **Deployment.** Changes the Convex backend and the frontend (the verify-paths fix) —
  redeploy both and run `npx convex deploy`; the bridge image is functionally unchanged.
  Shared-fs media gains an optional `OPENCLAW_MEDIA_OUTBOUND_AGENT_MOUNT` (defaults to
  the gateway path); see the updated `deploy/` docs for the inbound/outbound mounts.

## [0.3.0] — Multi-instance gateways, large media over a shared filesystem, and reliable file delivery

Feature release. No breaking changes; no data migration. The single-gateway setup
keeps working unchanged — multi-instance, shared-fs media, and the new bridge
environment are all additive and opt-in (see Deployment).

- **Run several gateways, each on its own bridge.** Atrium can now route each chat to
  its instance's own bridge endpoint (Model M: one bridge per gateway), so adding a
  second OpenClaw — or an OpenClaw and a Hermes — no longer means one shared bridge.
  Each instance carries its own non-secret configuration (media mode, size caps,
  history rehydration, shared-fs paths) editable from **Settings › Agents › Bridge**
  and applied on the next turn **without restarting the bridge**. Bridge health is now
  reported per instance — one gateway being down no longer hides the others — and the
  Bridge tab is organized by provider. (A bridge's secrets — tokens, device identity,
  shared secrets — remain environment-only and are never editable in the UI.)
- **Send and receive large media (video, audio, big documents) over a shared
  filesystem.** In `shared-fs` mode the bridge streams a file by *reference* instead of
  inlining it, so attachments are no longer bounded by the ~25–32 MiB websocket/body
  limits: an inbound file is streamed to a mounted directory and its path is handed to
  the agent to read, and a file the agent produces is streamed back to storage. Vision
  images still ride inline (model-native). The default transport is unchanged.
- **Generated files reliably become a download.** When an agent produces a file, in
  `shared-fs` mode the bridge hosts it at the end of the turn from the shared outbound
  directory **whether or not the model emitted a `MEDIA:` line** — removing the most
  common reason a deliverable failed to appear. In `gateway-http` mode the `MEDIA:`
  directive now handles filenames **with spaces**, and an agent that writes a Markdown
  link to a local path no longer renders a link that opens the app home — non-URL
  references render as plain text. A misconfigured outbound directory now surfaces a
  warning instead of silently dropping every file.
- **Attachment size limits are enforced honestly.** The inbound attachment cap is
  derived from the gateway's actual frame limit and enforced consistently at the
  composer, in Convex, and at the bridge: a too-large file gets a clear "too large"
  message instead of being silently dropped or killing the gateway connection.
- **Per-chart brand logo.** The active chart now drives the top-bar logo and label, so
  a custom chart can show its own mark instead of the bundled Atrium one (uploaded
  logos are served as images only — no path or markup is exposed).
- **Path checks and field help for shared-fs.** The Bridge config editor gained a
  "verify paths" action that round-trips the bridge's own read/write access to the
  shared directories, plus a help tooltip on every field.
- **Multi-instance correctness hardening (review pass).** A per-instance config with
  unset fields no longer overrides a bridge's own environment defaults on every send;
  the env `BRIDGE_URL` fallback is scoped so a chat is never posted to a different
  instance's gateway; and a per-chat policy lookup is owner-scoped (no cross-user
  information).
- **Deployment.** Changes the Convex backend, the frontend, and the bridge image —
  redeploy all three together and run `npx convex deploy`. A new admin-only permission
  `bridge.config.write` gates the per-instance config editor. Multi-instance routing is
  opt-in: set `bridgeUrl` per instance (otherwise the single `BRIDGE_URL` env is used as
  before). Shared-fs media is opt-in: mount a shared directory into both the bridge and
  the gateway and set the bridge's inbound/outbound directory + agent-mount environment
  (`OPENCLAW_INBOUND_DIR`, `OPENCLAW_INBOUND_AGENT_MOUNT`,
  `OPENCLAW_MEDIA_OUTBOUND_AGENT_MOUNT`, `OPENCLAW_INBOUND_TTL_MS`) — point
  `OPENCLAW_MEDIA_OUTBOUND_DIR` at the bridge's OWN mount of the shared volume, not the
  gateway's container path. No data migration.

## [0.2.0] — Trace enrichment, a self-correction loop, and group management

Feature + reliability release. No breaking changes; no data migration. Trace
enrichment adds optional environment for the Opik/Langfuse integrations (see
Deployment).

- **See what an agent actually did — trace enrichment from Opik & Langfuse.** Atrium
  can now pull the *structure* of a turn's trace (span names, types, lifecycle,
  timing, the parent tree) back from a configured Opik or Langfuse and show it
  alongside its own traces — so an operator, or an agent debugging a report, sees the
  real message structure behind an anomaly. It is SOC2-safe by construction: it
  requests structure-only field groups and projects to an explicit allowlist, so no
  message text, input/output, or metadata is ever fetched. The new `get_integrations`
  reports which vendors are configured (never the keys), and `get_trace_enrichment`
  returns the structure for a turn.
- **A self-correction loop for stuck conversations.** A new `diagnose_chat` classifies
  a chat (healthy / stuck stream / dispatch error / attachment problem / bridge
  unavailable) with a suggested action, and `reconcile_chat` is the bounded
  corrective: it flips a hung "streaming" message to an error while preserving its
  text, releasing a UI that was stuck "thinking". Reconcile is gated behind a new,
  service-account-only `selfheal` permission (grantable in Settings › Roles) and is
  audited.
- **Generated-but-undelivered media is now visible.** When an agent generates an image
  natively but doesn't deliver it (no `MEDIA:`/`mediaUrls` directive), the turn used
  to finish with the image silently missing. Atrium now records a content-free
  diagnostic so the gap — the agent's missing delivery directive — is detectable
  instead of invisible. Delivering a file the documented way (write to the outbound
  dir, emit `MEDIA:`) is unchanged and works.
- **Clearer attachment and dispatch errors.** A failed send now carries a stable error
  code, and an attachment the gateway refuses for size or content shows a specific
  "file too large" / "attachment rejected" message with a hint, instead of a generic
  "an error occurred".
- **Group management — assign members and agents in bulk.** The Groups admin gained a
  Manage dialog to add or remove members and agents in bulk, with search, pagination,
  and select-all.
- **Bridge reliability hardening.** Building on 0.1.6's self-heal: one agent's error no
  longer makes *every* chat read-only (availability degrades rather than blocks, and
  recovers on its own); idle gateway sockets are reaped so a long-lived bridge can't
  exhaust file descriptors; each message's writes are isolated so one slow write can't
  wedge the others; every Convex write is bounded by a timeout; and streaming buffers
  are capped so a backpressured turn can't run the bridge out of memory.
- **Perceived performance.** The composer shows an immediate "sending…" state and a
  "this is taking longer than usual" hint on a slow turn.
- **Deployment.** Changes the Convex backend, the frontend, and the bridge image —
  redeploy all three together and run `npx convex deploy`. Trace enrichment is opt-in:
  set the vendor keys in the Convex environment (`LANGFUSE_PUBLIC_KEY` /
  `LANGFUSE_SECRET_KEY`, `OPIK_API_KEY` / `OPIK_WORKSPACE`) and, to read OpenClaw's own
  traces, `OPIK_OPENCLAW_PROJECT`; the compose env-push script now carries them. No
  data migration.

## [0.1.6] — Per-domain branding and a self-healing bridge

Feature + reliability release. No breaking changes; no data migration.

- **Brand each hostname with its own chart — sign-in screen included.** An admin can
  now map a domain (an exact `chat.acme.com` or a wildcard `*.acme.com`) to any public
  chart from Settings › Appearance. Atrium then applies that chart as the default on
  that host *before* sign-in, so a multi-domain self-host shows the right palette and
  logo on the login screen, not just after authentication. A signed-in user's own
  chart — and any chart shared through their groups — still takes precedence over the
  domain default.
- **Per-chart logo and name in the top bar.** The active chart now drives the top-bar
  brand: the bundled Atrium mark by default, or a custom name and uploaded logo
  (separate light/dark variants) for a custom chart. Logos are uploaded from
  Settings › Appearance › My charts; the server validates the image and stores it
  itself (PNG or WebP), then serves it as a plain image URL — the browser never hands
  the server a storage handle to delete.
- **The bridge survives a single error — no restart needed.** A process-level safety
  net stops one unhandled error from taking the whole bridge down, and the streaming
  loop now self-heals: if its connection machinery throws, the bridge closes and
  reconnects on the next message and finalizes any in-flight turn as aborted, instead
  of leaving that message stuck "thinking" forever. It also fails fast on boot if it
  cannot bind its port, rather than coming up half-started.
- **Deployment.** This release changes the Convex backend, the frontend, and the
  bridge image; redeploy all three together — the per-domain default couples the
  Convex backend and the frontend. No new environment variables and no data
  migration: domain mappings simply start empty.

## [0.1.5] — Sending a file no longer fails after a session roll

Corrective release (hotfix). No breaking changes; no migration.

- **Attaching a file no longer breaks the chat after a gateway/session roll.** When
  the OpenClaw session was fresh — e.g. right after a bridge restart or redeploy —
  the bridge re-sent the conversation's prior turns for context; on a turn that ALSO
  carried an attachment, that combination crashed the gateway and surfaced as "the
  chat service is momentarily unavailable (ref. bridge)". The bridge now skips that
  re-hydration on attachment turns, so file conversions and uploads go through.
  Text-only turns are unchanged and still receive the prior context.
- **New `OPENCLAW_REHYDRATION` operator kill-switch.** Set it to `off` (Compose
  `.env` or the Helm chart values) to disable session re-hydration entirely; the
  default keeps it on. Only the bridge image changes in this release — no Convex or
  frontend redeploy needed.

## [0.1.4] — File management and a refreshed sign-in

UX release. No breaking changes; no migration.

- **Outbound file links now open correctly.** A file produced by the agent opens in
  a NEW browser tab and is served with its real content type (PDFs and images render
  inline) instead of replacing the current page — a cross-origin quirk previously
  navigated the whole conversation away to the file.
- **Manage your files from Settings › Files.** Each file row now has an actions menu
  (⋮) to **download** it or **remove** it from your list — a soft delete that leaves
  the conversation where the file was exchanged untouched. A **Reset** button (top
  right of the filters) clears the active filters when any is set.
- **Refreshed sign-in screen.** A branded sign-in card with the Atrium logo and
  clearer Google / Microsoft sign-in buttons.

## [0.1.3] — Outbound files reach the chat without a shared filesystem

Corrective + capability release. Fixes agent-generated files not appearing in the
web chat. No breaking changes for new deployments; co-located shared-filesystem
setups need a one-line opt-in (below).

- **Agent-generated files now reach the chat by default — no shared filesystem.**
  The bridge fetches outbound attachments (PDFs, exports, generated documents) over
  HTTP from the gateway's `assistant-media` endpoint, so Atrium and your OpenClaw
  gateway can run on different hosts. Previously the only path was a read-only mount
  of the gateway's media directory, which silently dropped files whenever the two
  were not co-located — the production symptom this release fixes.
- **Configurable outbound-media transport (`OPENCLAW_MEDIA_MODE`).** Choose
  `gateway-http` (default, no shared disk), `shared-fs` (opt-in mount, for a
  co-located gateway), or `off`. New `OPENCLAW_GATEWAY_HTTP_URL` override (when the
  gateway's HTTP endpoint is on a different host/port) and an
  `OPENCLAW_MEDIA_FETCH_TIMEOUT_MS` connection timeout so an unresponsive gateway can
  never stall a turn. Against a gateway with no media route (pre-6.x), the bridge now
  logs a clear "switch to `shared-fs`" hint instead of failing silently.
- **Outbound-media diagnostics.** A new `openclaw.media` observability trace records
  each attachment's lifecycle — received / stored / dropped, with a structural reason
  — using codes and size buckets only, never a filename, path, or file content, so
  operators can tell *why* a file did not attach without exposing data.
- **Ambient visual effects (prototype, on by default).** Subtle, theme-tinted glows
  behind the conversation, on primary buttons, and on the sign-in screen, recolored
  from the active graphic chart. Turn them off with
  `localStorage.setItem("oc.ambiance", "off")` + reload; a proper per-user toggle
  lands once the look is finalized.
- **Self-hoster migration.** If your gateway shares a filesystem with Atrium and you
  relied on the media mount, set `OPENCLAW_MEDIA_MODE=shared-fs` (Helm:
  `bridge.media.enabled=true` sets it for you) and keep the read-only mount; the
  Compose mount is now opt-in. Everyone else needs no action — `gateway-http` is the
  default. Release notes are now curated from this changelog (see `RELEASE.md`).

## [0.1.2] — Sidebar bound, deployment hardening, automated releases

Reliability and operability release. No breaking changes; no API changes.

- **Sidebar loads reliably on large accounts.** The chat list now reads a bounded
  most-recent window (plus all pinned chats, any age) instead of every chat — fixing
  the "too many system operations" failure observed in production on heavy accounts.
  Archived chats can no longer crowd active chats out of the window.
- **Deployment hardening.** New `deploy/TROUBLESHOOTING.md` (the real first-bring-up
  footguns), a `convex-env-push.sh` helper that pushes the Convex *deployment* env,
  an auth-key generation utility (`generate-auth-keys.mjs`), and a clearer Compose
  `.env.example` / bootstrap.
- **Automated, tag-driven releases.** Pushing a `vX.Y.Z` tag now publishes
  `@lacneu/atrium` to npm (with provenance) + both Docker images, stamps the lockstep
  version across all artifacts, and creates the GitHub Release from this file — see
  `RELEASE.md`. GitHub Actions bumped off the deprecated Node 20 runtime.

## [0.1.1] — npm packaging fix

The `0.1.0` npm publish (a manual bootstrap of a brand-new scope) shipped without
the built `dist/` bundle. This release publishes `@lacneu/atrium` correctly — the
static `dist/` is included — via the automated, OIDC-based pipeline. No
application or Docker image changes: the `ghcr.io/lacneu/atrium` and
`atrium-bridge` images were already correct in `0.1.0`.

## [0.1.0] — Initial public release

First public, self-hostable release of Atrium: a multi-user web chat UI for AI
agent gateways. OpenClaw is the first supported provider (Hermes is next).

- React + Vite frontend (assistant-ui) backed by a self-hosted Convex deployment.
- Node/TypeScript bridge: operator WebSocket to an OpenClaw gateway, version-aware
  frame normalization into a stable streaming contract, validated against OpenClaw
  2026.5.19 / 2026.6.1 / 2026.6.5.
- Google / Microsoft Entra sign-in (`@convex-dev/auth`), email-domain gated;
  first sign-in from an allowed domain becomes admin.
- Multi-user / multi-agent / multi-instance routing.
- Bidirectional file exchange (inbound attachments, outbound generated media via
  Convex storage — no server paths exposed).
- Metadata-only observability: key-authed `/api/v1` + an MCP server (traces, KPIs,
  anomalies, diagnostics), never chat content.
- Full internationalization (French default, English) via Paraglide JS.
- Deployment: Docker Compose and Helm, fully environment-driven (`deploy/`).
