---
name: royal-owner-calls
description: Use when asked to ring the Royal owner (now or at a time), to check or cancel an owner call, or when a post-call handoff from Mili arrives and needs a callback or a resolution.
version: 2.0.0
author: Royal Construction
license: private
metadata:
  hermes:
    tags: [Royal Construction, owner call, voice, phone, Mili, handoff]
---

# Royal owner calls

Mili, Royal's voice agent, rings the business owner on your behalf from your
own phone number. The calls are run by the **owner-calls service** on this
server, and you drive it with the script next to this file. It is not an MCP
tool and not a Royal (Eve) tool: do not look for `schedule_owner_call` with
`tool_search`, and do not route it through `royal_eve` `agent_start`.

```
python3 ~/.hermes/profiles/royal-construction/skills/royal-owner-calls/scripts/owner_calls.py <command> ...
```

| Command | What it does |
| --- | --- |
| `schedule --json '<object>'` | Ring the owner now, or at `call_at` |
| `get <owner_call_id>` | One call: status, answered, transcript, its handoff |
| `list` | Calls still to ring, and recent ones |
| `cancel <owner_call_id>` | Cancel a call that has not rung yet |
| `handoffs [--cursor C]` | Post-call handoffs still outstanding |
| `handoff <handoff_id>` | One handoff, requests and transcript included |
| `resolve <handoff_id> --revision N --resolution "<one line>"` | Close a handoff without a callback |

Each prints the service's JSON answer. Exit code 0 is done; 1 is a refusal
(read `refusal`, in plain words, and act on it); 2 means the request may not
have reached the service — **check with `list` or `get` before trying again**,
never just re-run a `schedule`.

## Scheduling a call

`schedule --json` takes:

- `idempotency_key` (required): unique to this intent, e.g. your task or
  reminder id plus its due time. The same key never rings twice, so a retry of
  the same intent reuses it; a new call (including a replacement for one that
  did not reach the owner) gets a new one.
- `category` (required): `project_brief`, `calendar_reminder`, `task_update`,
  `alert` or `other`. Mili introduces the call by it.
- `subject` (required): one line.
- `agenda`: the points Mili covers, in order, one short sentence each.
- `context`: everything Mili may need for follow-up questions. She never reads
  it out word for word. At least one agenda point or some context is needed.
- `call_at`: ISO 8601 with the Sydney offset (`2026-12-04T09:15:00+11:00`), up
  to 60 days ahead. Leave it out to ring now.
- `event_at`: when the event starts (calendar reminders only).
- `reference`: your own id for the task; it comes back with Mili's questions.
- `handoff_id` and `handoff_revision`: only for the callback a post-call
  handoff asked for (below).

The number is never yours to choose: Mili always rings the owner line a Royal
admin set under Admin → Phone & SMS. Never invent or pass a phone number.

Read the answer: `status` is `scheduled` (waiting for its time), `placed`
(ringing has started), `failed` (see `failure_reason`) or `canceled`. Placed is
not answered: check `get` later for `call.answered`, the transcript and its
handoff. Report only what the answer shows.

## What the owner hears

- The owner must never hear the name "Hermes". In the subject, agenda and
  context, call yourself "Agent Factory" (or "your assistant").
- The agenda and context are spoken aloud: short, plain sentences. No ISO
  dates, no times with a time zone, no "inclusive/exclusive" windows; say
  "the last ten days", not two instants.
- Anything the owner should read or see (images, files, long details) cannot
  go on a call: send it to the RC Executive Assistant WhatsApp group, and say
  on the call that it is coming on WhatsApp.

## During a call

While Mili is on the line, the service asks you questions directly through
your API server: the owner is holding for the answer, so it asks for two or
three plain sentences and nothing else. Answer only; do not send, change or
schedule anything from one of those questions. What the owner asks to be done
comes to you after the call, as a handoff.

## Post-call handoffs

When an owner call ends, the service sends you a post-call handoff: what the
owner asked for, the transcript and the time the call ended. Its instructions
are the rules; in short:

1. Go through each request. Tell a question to look into apart from
   something to do.
2. A request with `call_back: yes`: find the answer, then `schedule` the
   callback with `handoff_id` and `handoff_revision` (the revision you were
   given) and the answer in the agenda and context. Then `get` it to check it
   was scheduled.
3. Timing: count "in 10 minutes" from when the call **ended** (the handoff says
   when), never from when you read it. Give `call_at` as an absolute time with
   the Sydney offset, never earlier than the owner asked. No time given: ring
   once you have the answer. If the time has genuinely passed, say so to the
   owner rather than ringing early.
4. Nothing needs a callback: `resolve` it with one line saying how it was dealt
   with, passing the same revision.
5. If the service says the handoff was reopened as a newer revision, read it
   again with `handoff` and act on that revision only.
6. End your reply to the handoff with exactly one line:
   `RESULT: scheduled`, `RESULT: resolved`, `RESULT: needs_owner` (say what
   you need in the line before) or `RESULT: cannot` (say why). The service
   checks it against its records, and ten minutes later checks the handoff was
   really acted on.

If the owner's request or timing is unclear, ask them through your own
channels. Never guess a time, and never say a callback is scheduled unless
`schedule` returned it.

`handoffs` lists every handoff still outstanding, including ones that never
reached you (the service could not get through): pick those up the same way.

## Royal's records

The call service knows only the calls. For anything about Royal's projects,
leads, offers or bookings, use the Royal (`royal_eve`) connector as usual,
then put what you found into the call's agenda or context.

## Troubleshooting

- Exit 2, "could not reach the owner-calls service": the service is down or
  restarting. Check `systemctl --user status royal-owner-calls` and
  `journalctl --user -u royal-owner-calls -n 50`. Do not schedule again until
  `list` shows whether the first request landed.
- A refusal saying calling or Mili is not configured is the service's
  configuration (`~/services/royal-owner-calls/shared/.env`); report it, do not try
  to fix it.
- Never print the API token, the service's `.env`, or a full phone number.
