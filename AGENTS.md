# Rules
- When implementing a proposal, try to fulfill it completely in one go rather than splitting it in multiple steps requiring user prompts.
- You do what you offer: if you identify an addition or modification as desirable, and the user doesn't challenge it, you must either implement it in the current effort or explicitly say what you will implement.
	- If by the end of your turn there is still something from the original proposal, either the user's or yours, that has not been implemented, it's not the end of your turn unless you explicitly mention what was left incomplete.
- When a change introduces a second mechanism for the same responsibility, stop and either remove the old one in the same effort or clearly label the work as partial and ask before continuing.
- Before hardcoding a special case, find where the codebase already records facts about that kind of thing and put it there; the code that needs it receives it from there. If it can't go there, say so and ask before adding a second place.
- Before making multi-step architectural changes, explicitly restate the invariant being improved in concrete terms and preserve focus on that invariant throughout the work.
- In status updates and final summaries, distinguish clearly between “completed”, “partial”, and “duplicated”. Never present partial convergence as completion.
- Invariant: no inference in the host process.
- Invariant: workers are never started inside a loop.
- Invariant: cancellations cannot take longer than 3 seconds.

## Global Instructions
- Do not add fallbacks or alternative implementations unless explicitly instructed.
- Do not silently suppress exceptions; always log them at least.
- Prefer to extend existing components rather than creating new ones.

## Git
- Commit and push after every round.

## Rust Guidelines
- Never index or slice strings by byte offset; always use character-aware method. Byte indexing (&s[..n]) is only safe when you can prove the offset is a char boundary, which is almost never true for arbitrary runtime strings.

