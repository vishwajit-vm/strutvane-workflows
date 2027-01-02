---
"@strutvane/workflows": patch
---

The catalogue fields in package.json `strutvane` follow the hub catalogue's manifest rules. `description` is now "State machines with history, durable workflows and approvals" (60 characters; it was 61, over the one-line limit), and the tag "state machines" is now `state-machines` (tags are lower-case words joined by dashes). The hub catalogue build fails closed on both, so releases 0.1.0 to 0.1.3 kept the installer's catalogue from being rebuilt. A new test checks these fields before a release.
