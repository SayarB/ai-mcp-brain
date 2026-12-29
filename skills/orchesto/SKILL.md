---
name: orchesto
description: Use when the user says "orchesto", wants a feature taken through plan, build and review, or asks to brainstorm an idea first. Not for small edits or a lone PR review.
---

Take this feature from plan to reviewed code, one role at a time. Keep everything in `.plans/<feature>/`.

1. **brainstormer**, only if I ask to brainstorm. Keeps `brainstorm.md`.
2. Ask me if this needs a PRD. If yes, **cpo** writes `prd.md` and I approve it.
3. **architect** writes `plan.md` and `validations.md`, and I approve them. If we agree to split a big feature, it's `phases.md` plus a folder per phase (`01-<name>/`) with its own plan and validations.
4. **implementor** builds what I approved, one phase at a time.
5. **reviewer** checks it and writes `review-report.md` next to the plan. Allow up to three rounds of fixes per phase, each reviewed again, then bring me what's left.
6. Tell me what shipped and what's still open. Don't start the next phase until I approve its plan.

For each role, read only its persona, from the first place that has it: `projects/<repo>/workflows/persona-<role>.md` in the Hem Vault, `workflows/global/persona-<role>.md` in the vault, then `references/persona-<role>.md` here. No vault is fine.

If the plan turns out wrong while building, the architect updates it and I approve it again.

In every role, never settle a critical decision for me: how the product works for users, stack, data model, scope, cost, security, or anything hard to undo. Ask, with your recommendation. Small details, like error wording, are yours. List them when you ask for approval.
