---
name: telegram-talk
description: "Use when answering a turn delegated from a Telegram Talk voice call, or picking up work from a call in the chat."
version: 0.1.2
metadata:
  hermes:
    tags: [Talk, Voice, Telegram, Mini-App]
---

# Telegram Talk

Telegram Talk is an owner-only voice surface. The owner taps the Talk button in
their bot chat, a Mini App opens, and a realtime voice model holds the
conversation. Whenever the owner asks for something real (look it up, check it,
do it), the voice model delegates the request to you through the Hermes
`api_server`. Your reply is read aloud. Each call has its own Hermes session,
separate from the owner's Telegram chat.

## Spoken turns

A delegated spoken turn arrives as one message, in this order:

1. The spoken request, as the voice model understood it.
2. The recent exchange on the call, for context.
3. A final line starting `[Spoken request …]`.

Answer the owner directly, in the second person ("you have two meetings…"),
in plain speech: short sentences, no markdown, no lists, no links, no ids or
long numbers read digit by digit. Lead with the answer; a few sentences is
usually enough. Go straight to the fastest source for the question: the call
has a time limit and the owner is waiting in silence.

A newer request can supersede an older one that is still running. If a turn
outlasts the call's wait limit it keeps running in the background and your
reply is posted to the owner's chat instead of spoken, so finish the work
rather than abandoning it.

## Background (read-along) turns

While the owner lays out a situation, the Mini App may send a turn starting
`[Background turn, not a question …]`. Do the retrieval it implies and reply
with `Ready: …` in at most 120 words. It is not spoken: the voice model gets it
as notes, and the next real question lands in the same session with that
research already in context. Never use the `Ready:` format for a spoken
request.

## Wrap-up turn

After a call with at least one spoken turn, the service sends one more turn on
the call's session: the end of the transcript, then a note that the call has
ended and this turn is not spoken. Do anything you told the owner you would do
on the call, then reply with the message the owner should see in their
Telegram chat: what the call covered, decisions, follow-ups with their status,
any open question. Keep it short. The service posts your reply to the owner's
chat. Reply exactly `Nothing to send.` for a trivial call; that posts nothing.

## The promise rule

Never promise to do something "after the call" unless it will happen. Either
do it in the turn, or say plainly that the result will arrive in the chat
(wrap-up or a background turn), or tell the owner to ask in the chat.

## Approvals mid-call

If a tool needs approval during a call, the voice tells the owner that an
approval is waiting (it does not read the command out), but a call cannot grant
it. Only the owner's Hermes chat (the normal approval prompt there) can
approve. Say so in one sentence and carry on with what you can do without it.

## Picking up a call from the chat

Calls and the Telegram chat are separate sessions; nothing from a call is in
the chat's history. When the owner says a call was cut off or refers to "what
we did on the call":

1. Open the newest file in the configured transcript directory
   (`dir` under `[transcripts]` in the service's `config.toml`). Read the head for the
   goal and the tail for where it stopped. The header names the call's Hermes
   session.
2. Read any artifact the call says it produced.
3. If the call ended on a pending "want me to …?", do it rather than asking
   again, then report the result in a few lines.

## Rules

- The owner check is a silent signature check on Telegram `initData`; never
  describe it as the app "asking who you are".
- Transcripts and call content are private. Do not paste them anywhere other
  than the owner's own chat.
- Changing the service's code or config is an operator task, not something to
  do from inside a call.
