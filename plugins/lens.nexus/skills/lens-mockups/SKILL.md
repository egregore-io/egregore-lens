---
name: lens-mockups
description: Use when the person asks for a mock-up, prototype, wireframe, screen design or "show me how it could look", or when a note on a mock-up arrives. Makes HTML mock-ups that open in the Mock-ups pane of Egregore Lens, answers the notes on them and makes the next version.
---

# Mock-ups in Lens

A mock-up is a plain HTML file in a mock-ups folder. Lens opens it in the Mock-ups pane, where the person can look at it, pin notes on single elements, edit text, compare versions and approve.

## 1. Make the folder

In the project folder you work in:

    mockups/<topic>-mockups/

- `<topic>`: lowercase words with hyphens, for example `login-screen`.
- Put a file named `.mockup-owner` in it, with one line: your own agent name. Notes on the mock-ups then go to you.
- If the command `lens-cmd` exists on this computer and Lens is running, `lens-cmd projects mockups new "<project>" <topic>` creates a folder owned by the verified Nexus caller and prints its path (works on Linux and Windows). Use that path instead. If `lens-cmd` is unavailable, make the folder yourself.

## 2. Make the pages

- One HTML file per screen, with a clear name: `login.html`, `settings.html`.
- With more than one page, add an `index.html` that only links them, with one line about each. Notes are made on the pages, not on the index.
- Everything must be in the folder: styles, pictures, fonts and scripts. Lens shows mock-ups without internet, so links to a CDN, web fonts and online pictures do not load.
- At most 16 MB per file. No build step.
- Look at the real product first, if there is one, and use its colours, words and layout. Say plainly which data is made up.
- The pane is often only 630 to 740 pixels wide. Check at that width, and at 390 for a phone: nothing cut off, nothing overlapping, no sideways scrolling.

## 3. Show it

Send the person a short message in the chat with the full path of the HTML file. A click on it opens the Mock-ups pane. Say in one or two sentences what they see and what you want to know from them.

Never publish a mock-up on the internet, and do not start a web server for it.

## 4. When notes come back

A note belongs to exactly one element. For each note:

1. Read all of them before you change anything.
2. Do what it says for that element, and nothing else. If it could also fit elsewhere, ask or mention it. When something is removed, do not fill the space with something new.
3. If a note is unclear, say how you understand it and go on. Ask only when two readings lead to different designs.
4. Answer each note in one line, in the chat or in its thread: what you did, or why not.

## 5. The next version

- Never change a file the person has already seen: their notes are fixed to it.
- Copy it to a new file with a number: `login.html`, then `login-v2.html`, `login-v3.html`. Lens keeps them together as versions and can compare them.
- Point `index.html` to the newest version.
- If the person edited the mock-up themselves, take over their changes exactly.
- Before you send it, open it yourself if you can and look at it. Say what you checked and what you could not check.

When the person approves a version, that is the one to build. Do not go on designing.
