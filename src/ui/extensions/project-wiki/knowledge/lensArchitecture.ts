import type { ArchitectureDrawing } from "./Architecture";

/** What Lens can do because Nexus carries it. */
export const TOGETHER: ArchitectureDrawing = {
  of: "Lens", height: 400,
  zones: [{ name: "You, in Lens", x: 0, y: 0, w: 29, h: 400 }, { name: "Nexus", x: 37, y: 0, w: 26, h: 400 }, { name: "Agents", x: 71, y: 0, w: 29, h: 400 }],
  parts: {
    chat: { name: "Chat", note: "you write", sign: "window", x: 4, y: 50, w: 21, h: 58, says: "You write to one agent and read its reply while it is being written. Lens shows the conversation, and Nexus delivers and records it." },
    comment: { name: "Comment", note: "on a line, a drawing, a page", sign: "record", x: 4, y: 134, w: 21, h: 58, says: "An agent can only act on feedback when it knows what it refers to. Lens keeps the line, file or page of your comment, and Nexus delivers the message and brings the reply back." },
    ticket: { name: "Ticket", note: "given to an agent", sign: "store", x: 4, y: 218, w: 21, h: 58, says: "Work needs an owner and a state, and only Lens keeps those. Nexus just tells the agent who was given the ticket." },
    build: { name: "Build or script", note: "tells when it is done", sign: "program", x: 4, y: 302, w: 21, h: 58, says: "Asking again and again whether a build has finished wastes time. Any program that can run a command can send the agent a message through Nexus when it is done." },
    nexus: { name: "Daemon", sign: "nexus", tone: "nexus", x: 40, y: 122, w: 20, h: 96, holds: ["who", "to whom", "arrived?"], says: "Without it, every feature of Lens would need its own way to deliver things. Nexus treats chats, comments, tickets and build results alike: as messages with a sender, an address and a receipt." },
    record: { name: "PACT files", note: "what was said", sign: "record", tone: "kept", x: 41, y: 302, w: 18, h: 58, says: "Conversations have to outlast closed windows and be readable on other devices. PACT files store every finished turn, so Lens, your phone and other agents read the same record." },
    ada: { name: "Ada", note: "Claude Code", sign: "agent", tone: "agent", x: 75, y: 84, w: 21, h: 58, says: "Messages have to find an agent even after a restart. Nexus keeps the name and address of Ada when Claude Code is started again." },
    ben: { name: "Ben", note: "Codex", sign: "agent", tone: "agent", x: 75, y: 226, w: 21, h: 58, says: "Teams use programs from different makers. Ben runs Codex and Ada runs Claude Code, and both are reached in the same way." },
  },
  lines: [{ from: "chat", to: "nexus", sides: "rl", in: -28, bend: 34 }, { from: "comment", to: "nexus", sides: "rl", in: -10, bend: 32 }, { from: "ticket", to: "nexus", sides: "rl", in: 10, bend: 32 }, { from: "build", to: "nexus", sides: "rl", in: 28, bend: 34 },
    { from: "nexus", to: "ada", sides: "rl", out: -16 }, { from: "nexus", to: "ben", sides: "rl", out: 16 }, { from: "nexus", to: "record", sides: "bt" }],
  ways: [
    { name: "You comment on a line", steps: [["comment", "stays attached to the exact line or page where you wrote it in Lens.", ""], ["nexus", "delivers the comment as a message to the agent responsible for that line.", "comment"], ["ada", "receives it like any other message and writes an answer.", "comment"], ["nexus", "carries the reply back to the comment it belongs to.", "answer"], ["comment", "displays the answer right next to the original line.", "answer"]] },
    { name: "You give somebody a ticket", steps: [["ticket", "records the assignee inside Lens, where ticket rules and states live.", ""], ["nexus", "notifies the assigned agent that a ticket is waiting for it.", "yours"], ["ben", "receives the notice and starts working on the ticket.", "yours"], ["nexus", "carries Ben's completion message back once the work is done.", "done"], ["ticket", "updates its state inside Lens based on that reply.", "done"]] },
    { name: "One agent asks another", steps: [["ada", "needs a second opinion and sends a message to another agent.", ""], ["nexus", "routes the message to Ben even though both run different CLI programs.", "look at this?"], ["ben", "inspects the question and sends an answer back through Nexus.", "look at this?"], ["nexus", "delivers Ben's reply to Ada and records the exchange.", "looks fine"], ["ada", "continues its task while you can read the whole exchange in Lens.", "looks fine"]] },
    { name: "A build is finished", steps: [["build", "finishes running and sends one status message through Nexus.", ""], ["nexus", "delivers it and wakes the agent that is waiting for the build.", "green"], ["ada", "continues right away using the reported result.", "green"]] },
  ],
};
