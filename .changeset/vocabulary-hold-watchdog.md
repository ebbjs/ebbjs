---
"@ebbjs/client": minor
---

Component residency is a **hold**, so its watchdog options say so.

`HoldWatchdogOptions` replaces `LeaseWatchdogOptions` for the `watchdog` option
on `createSubscriptionRegistry`. Behaviour is unchanged: the dev-only check
reports subscriptions that never release the holds their reads took.
