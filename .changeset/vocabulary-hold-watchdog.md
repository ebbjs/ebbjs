---
"@ebbjs/client": minor
---

Component residency is a **hold**, so its watchdog options say so.

`HoldWatchdogOptions` replaces `LeaseWatchdogOptions` for the `watchdog` option
on `createSubscriptionRegistry`. Behaviour is unchanged, apart from the
dev-only warning text, which now says `hold watchdog` where it said
`lease watchdog`.
