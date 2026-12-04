### Overnight run (autonomous run)

<!-- Adapted from pstack skills/poteto-mode/playbooks/autonomous-run.md -->

**You own the exit condition. Define done, then drive to it without stopping.**

1. State the exit condition as a checkable predicate before the first iteration, such as "every synthetic assertion for ADSL, ADAE and ADLB passes and coverage is 100%". It may only use tiers 1 and 2. Tier 3 needs the human.
2. Pick the wake mechanism: `/loop` in Claude Code, or a scheduled rerun of the assertion suite.
3. Each iteration fixes one failing assertion with the smallest change the evidence justifies, reruns the whole suite, keeps the change if the predicate moved, and reverts it if not (**sequence-verifiable-units**).
4. Mid-run discoveries are yours: a broken check, a wrong expected value, a generator gap. Fix them in their own commit. An expected value that contradicts the spec is a spec question. Log it and move on to the next failure. Never edit an expected value just to pass.
5. Log one row per iteration via `upstream/show-me-your-work.md`: what changed and whether the predicate moved.
6. Stop when the predicate is met. A plateau is not a stop. Surface a genuine dead end. Never relax the predicate.

**Reply:** the exit condition, iterations run, what landed, what was reverted, open spec questions, the final predicate state, and the tier 3 programs waiting for the human.
