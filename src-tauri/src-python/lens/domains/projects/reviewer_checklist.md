# Reviewer Checklist

Check the code and the builder's change document against each point below.
For every point answer: **yes**, **no** (with place and reason), or **not checked** (with reason).
End with one word — **pass** or **hold** — and on a hold list what has to happen, most important first.

1. [right_way] **Right way?** Is it needed, is there something for it already, does it belong in this place?
2. [as_planned] **As planned?** What departs from the plan, and is that in the document?
3. [does_it_hold] **Does it hold?** Restart, two at once, an old database, no connection, Windows, phone.
4. [proof] **Proof?** A test that fails without the change; tried in the running program.
5. [side_effects] **Side effects?** Who else uses it, what gets slower, what must be told to people.
6. [architecture_claim] **Architecture change true?** Does the builder's "Changes the architecture" answer (yes or no, and what changes) match the code?
