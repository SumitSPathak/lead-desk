# Lead Desk incident report

Run `npm test` on Node 22.13+ after `npm install`. On Node 24 the original
test command treated the directory as a module. Commit 607a1f4 selects the
test files explicitly. At 591c08f the four original tests passed and all six
regressions failed. The final suite also checks migration of duplicate keys.

## 1. Yesterday's summary

I put leads immediately before and at both IST midnights around December 23.
On a UTC host the old query returned only the last eligible lead. The start
timestamp had no offset, so JavaScript interpreted it in the host timezone.
The end explicitly used IST. In UTC this dropped 00:00 through 05:29 IST.
I could reproduce missing leads, but the 23:59:59.999 IST record was included
even before the fix. On an IST host the original boundaries agreed. For a
remaining late-night report I would check a missing lead's stored timestamp
against the scheduler's actual run time.

Both bounds now use India time. December 23 runs from December 22 at 18:30 UTC
inclusive to December 23 at 18:30 UTC exclusive. The digest test checks the
exact IDs and the dashboard response.

## 2. Today's counter

A row already in SQLite was invisible to a freshly started API. Each Lambda
instance kept its own variable and only checked for rollover on writes.
Stats now count persisted rows in the indexed IST day range on every read.
Inserts use the same clock. The test advances to midnight without a new
submission and checks that yesterday's rows disappear.

## 3. Slow lead list

Counting statement executions for 400 leads with 200 owners gave 602 queries.
Authentication and the list accounted for two. Each lead added a note count
and each assigned lead added an owner lookup. At 10 ms per round trip that
would spend about six seconds on network waits alone.

The list now joins owners and notes and groups by lead ID. Left joins retain
unassigned leads and COUNT(notes.id) yields zero for a missing note.
Migration 005 indexes the note lookup. The same test now records two queries
including authentication and checks returned names and counts.

## 4. Team visibility

A sales manager received an Accounts row because managers shared the admin
branch. Detail reads and note writes bypassed the list policy entirely.
All three operations now use leadScope. Out-of-scope IDs return 404. The
test exercises admins, managers and members against four ownership cases.

The dashboard also received individual leads in the digest response. It now
gets only date and count. The summary email still receives the complete list.
The demo user selector and scheduler endpoint remain unauthenticated as in
the starter. A deployed service needs trusted identity and scheduler controls.

## 5. Missing notes

I applied 001 and 002, inserted notes, then applied 003. Its UPDATE selected
non-null content immediately after adding a nullable column, skipping every
legacy row. Editing 003 would have no effect on deployed databases.
Migration 006 copies body only into null content. The upgrade test preserves
a newer edit and runs migrations again. The seed script also needed to write
both fields because it runs after migrations. All 399 seeded notes had content.

## 6. Duplicate enquiries and receipts

Two overlapping requests and a later retry reused the form's submission ID.
The API awaited email before inserting, and nothing enforced uniqueness.
Migration 007 keeps the earliest ID for each key and clears the key on later
historical copies, preserving leads and linked notes for manual review.

The insert now claims a unique key before sending. A conflict returns the
original lead ID without another send. The form disables Send while waiting.
Tests cover overlapping requests, sequential retries, distinct keys, missing
keys and an upgrade containing duplicates. Keyless submissions remain separate.

This prevents duplicate sends for a key. A crash or provider failure after
the insert can still leave a saved lead without a receipt. Reliable recovery
would need a durable delivery queue and provider-side idempotency.
