### Macro refactor

<!-- Adapted from pstack skills/poteto-mode/playbooks/refactoring.md -->

**You own the contract. The structure changes. The output does not.**

If the cleanup reveals a missing feature or a real bug, split it out. Ship the structural change first against the pinned output.

1. Pin the behavior. Run the current macro or program on the synthetic data and save every output dataset. That saved output is the pin. A clean log is not a pin.
2. Name the structure the code is missing (**model-the-domain**). A reshape must delete branches or parameters, not add indirection.
3. Name the target shape: macro parameters, intermediate datasets, call order.
4. Subtract before you add. Remove dead parameters, unused intermediate datasets and orphan `%include`s first (**subtract-before-you-add**).
5. Move in small steps, each keeping the pin green. When a macro's signature changes, update every caller in the same change. Spot-check every rename across programs, formats and spec references. Delegate mechanical edits to a Code delegate.
6. Prove the output is unchanged: compare old vs new outputs with zero differences in values, attributes and record order where order matters (**prove-it-works**). Paste the compare result.
7. Keep it only if it lowers reader load. Otherwise revert.

**Reply:** the structure that changed, the pin, the compare result, what shipped and what was reverted. No new behavior.
