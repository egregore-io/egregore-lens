import { FollowMessage } from "./FollowMessage";
import { AgentWays } from "./AgentWays";
import { Architecture } from "./Architecture";
import { TOGETHER } from "./lensArchitecture";
import { ChatsToday } from "./ChatsToday";
import { CodeBlock } from "./LiveExample";
import { MessageDrawing } from "./MessageDrawing";
import { Table } from "./TokenTables";
import type { GuidePage } from "./themePages";

/** How Lens works inside, for somebody who wants to change it. */
export const DEVELOPER_PAGES: readonly GuidePage[] = [
  { id: "overview", name: "Overview", whole: true, lead: null, parts: [
    { id: "drawing", title: null, body: <MessageDrawing /> },
    { id: "says", title: null, body: <div className="kb-columns">
      <div><h3>Lens runs on Nexus</h3><p>A window can be closed, reloaded or updated at any time, while an agent may work for hours. The interface and the agents therefore run in separate programs. Nexus starts the agents, delivers every message and stores the conversations. Lens is named after the part of a camera you look through: it shows you what the agents in Nexus are doing and lets you steer them.</p><p>Because the agents live inside Nexus, they keep working when you close Lens. When you open it again, it reconnects and catches up on everything that happened in the meantime.</p></div>
      <div><h3>What happens above</h3><p>A window in Lens cannot open sockets or hold signing keys, so every message you write passes to the main process, which signs it to prove that it came from you. The Lens bridge, a plugin that runs beside the Nexus daemon, places it in the queue of that agent and forwards it unchanged. The daemon checks the signature, saves the message in its database before confirming it, and wakes the agent.</p><p>While the agent writes, each piece travels back through the same parts. The bridge saves it to a file on disk before it reaches your screen.</p><ChatsToday /></div>
      <div><h3>Any agent, one way</h3><p>Claude Code, Codex, Antigravity, OpenCode, Hermes and Pi each speak a different protocol or run in a different way. Nexus hides those differences behind one contract and runs them either without a terminal or inside a terminal that it manages.</p><p>In Lens, every conversation therefore behaves the same, whichever program runs behind it. Pick any agent above or send it a message. The next page explains how Nexus talks to each of them.</p></div>
    </div> },
  ] },
  { id: "agents", name: "The agents underneath", wide: true, lead: "Claude Code, Codex, Antigravity, OpenCode, Hermes and Pi were built independently and do not share one way of being controlled. Nexus gives all of them the same interface by running them either without a terminal or inside a terminal that it manages.", parts: [
    { id: "ways", title: null, body: <AgentWays /> },
    { id: "headless", title: "Headless", body: <><p>When you do not need the agent’s own terminal, Nexus starts the program in the background and talks to it over standard input and output in <b>ACP, the Agent Client Protocol</b>. One request starts a turn, updates carry the output as it arrives, and a stop reason marks the end.</p>
      <p>Antigravity, OpenCode and Hermes speak ACP themselves. Claude Code and Codex do not, so Nexus starts a small adapter in front of each (<code>claude-agent-acp</code> and <code>codex-acp</code>). The rest of Nexus then sees the same protocol for every headless agent.</p></> },
    { id: "headed", title: "With a terminal", body: <><p>Sometimes you want to watch the agent’s own terminal or type into it. Nexus then starts the program inside a separate process, <code>nexus mux-host</code>, which holds the terminal. The session stays alive when Lens closes or the daemon restarts.</p>
      <p>Terminal output mixes text with colours and redrawn lines. Nexus therefore reads a structured source wherever the program offers one: its hooks and transcript, the events of a plugin, or its own server. Only Pi offers none of these, so Nexus reads its screen.</p></> },
    { id: "which", title: "Which one when", body: <Table head={["", "Headless", "With a terminal"]} rows={[["What you see", "The chat in Lens", "The chat in Lens, and the program’s own terminal"], ["Suited for", "Many agents at once, work in the background, remote access", "Working alongside the program, or using what only its terminal shows"], ["Permission prompts", "Appear as a question in Lens", "Appear in Lens where the program reports them, otherwise in its terminal"],
      ["Launch command", <code>nexus launch --headless claude</code>, <code>nexus launch --tui claude</code>]]} /> },
    { id: "one-more", title: "Add one more", body: <><p>A program that already speaks ACP can be added without changing Nexus. Create a file for it in the folder <code>harnesses</code> of your Nexus home and restart Nexus:</p><CodeBlock name="~/.nexus/harnesses/goose.toml">{'[command]\nprogram = "goose"\nargs = ["acp"]'}</CodeBlock><p>Nexus can now launch it headless. Running it in a managed terminal, using its hooks or resuming its sessions needs a harness written in Rust, under <code>core/crates/harness</code>.</p></> },
  ] },
  { id: "architecture", name: "Architecture", wide: true, lead: "The overview shows what the parts of Lens and Nexus do. This page explains why they are divided this way, which rules follow from it, and where each part is in the code.", parts: [
    { id: "why-two", title: "Why two programs", body: <>
      <p>An agent may work for hours, while windows are closed, reloaded and updated often. If the agents ran inside Lens, each of those would end their work. Because they run inside Nexus, Lens can close and open again without interrupting them.</p>
      <p>The division also leaves one place to ask about each fact. Nexus alone decides who an agent is, whether a message arrived and what was recorded. If Lens talked to an agent without Nexus, both would keep their own version, and the two would eventually disagree.</p>
      <p>In the same way, projects, boards and tickets belong to Lens alone. Nexus stores and routes messages and does not need to know what a ticket is.</p>
    </> },
    { id: "three-ways", title: "Three ways to Nexus, and why not one", body: <>
      <Table head={["Path", "Used for", "Why it is separate"]} rows={[
        ["Lens bridge", "Chats: the list of agents, history, sending messages and live answers", "A live answer has to survive closing and reopening Lens. The bridge writes each piece to a file until Nexus has recorded the finished turn, so this buffer does not have to be part of Nexus itself."],
        ["Direct daemon socket", "Delivering comments, and registering the key that signs your commands", "The proof that a command comes from you must not depend on a program in between, so Lens registers its public key with the daemon itself. Comments also go there directly, because Lens needs to know at once whether they were accepted."],
        ["Gateway", "Phones and linked computers", "It is the only part that can be reached from the network, so checking and encrypting remote connections happens in one place. A device reaches it directly or through a relay, which passes the encrypted data on and cannot read it."],
      ]} />
      <p>The first two paths never leave this computer. Without the Gateway and the relay there is no remote access, but local work continues.</p>
    </> },
    { id: "keep", title: "What has to stay true", body: <ul className="kb-checks">
      <li><b>A window asks, and the main process acts.</b> Windows show content written by agents and other sources. Without direct access to files and sockets, such content cannot act with your permissions.</li>
      <li><b>The signing key stays in the main process.</b> Any program that has the key can send commands as you.</li>
      <li><b>The bridge makes no product decisions.</b> It orders commands, stores records for Lens and buffers live output. Rules added there would split the logic of Lens across two places.</li>
      <li><b>Each piece of data has one owner.</b> Screens show it and send requests to change it, but do not keep a version of their own.</li>
      <li><b>Changes are pushed.</b> The part that makes a change informs the others, so that no screen has to ask every few seconds.</li>
      <li><b>No new local calls go through the Gateway.</b> They would work while the Gateway is on and fail for everyone who has switched it off.</li>
    </ul> },
    { id: "unfinished", title: "What is not finished", body: <>
      <p>Lens began with a backend in Python (<code>src-tauri/src-python/lens</code>). It still owns the kinds of data that have not been moved yet, and some of its code still calls the Gateway for local work.</p>
      <p>The TypeScript host takes over one kind of data at a time, each behind a switch in <code>electron/coreFeatureSwitches.cjs</code>. Add new backend features on the TypeScript side.</p>
    </> },
    { id: "code", title: "Where it is in the code", body: <Table head={["Part", "Start reading at"]} rows={[
      ["What a window may ask for", <code>electron/preload.cjs</code>],
      ["Main process", <code>electron/main.cjs</code>],
      ["TypeScript host", <code>src/host/main.ts</code>],
      ["Python host", <code>src-tauri/src-python/lens</code>],
      ["Bridge client and signing", <><code>src/host/bridgeLive.ts</code> <small>Allowed commands: <code>electron/bridgeLiveHost.cjs</code></small></>],
      ["Direct daemon socket", <><code>src/host/nexusSocket.ts</code> <small>Used for comments by <code>src/host/nexusMessages.ts</code></small></>],
      ["Lens bridge", <><code>plugins/nexus-lens</code> <small>Rust. Live stream: <code>src/live_stream.rs</code>, turn log: <code>src/live_wal.rs</code>, <code>lens.db</code>: <code>src/database.rs</code></small></>],
      ["Finding or starting Nexus", <code>electron/nexusSupervisor.cjs</code>],
      ["Lens on the phone", <code>electron/mobileServer.cjs</code>],
      ["Relays", <><code>gateway/src/server/peer/relay.ts</code> <small>In Nexus, for linked computers. For phones: <code>gateway/src/server/remote/tunnelRelay.ts</code></small></>],
    ]} /> },
  ] },
  { id: "together", name: "What Nexus makes possible", wide: true, lead: "Lens provides the screens and the workflows, and Nexus carries the messages between people and agents. A comment, a ticket and a question from one agent to another mean different things in Lens, but Nexus delivers each of them as a message with a sender, an address and a receipt.", parts: [
    { id: "drawing", title: null, body: <Architecture drawing={TOGETHER} /> },
    { id: "share", title: "Who does what", body: <Table head={["", "Lens", "Nexus"]} rows={[["Chat", "Shows the conversation and the message box", "Delivers the messages and records finished turns"], ["Comment", "Stores which line, file or page it belongs to", "Delivers it to the agent and confirms receipt"], ["Ticket", "Defines its fields, states and permissions", "Does not know about tickets"], ["Agent", "Shows its name, status and output", "Starts the program, keeps its address and wakes it"], ["New plugin", "Provides its own screens and rules", "Carries its messages without code for that plugin"]]} /> },
    { id: "so", title: "What follows from it", body: <><p>Most new features in Lens need no change in Nexus. If a feature can express what it wants as a message to an agent, Nexus can already deliver and record it.</p><p>Other programs can reach the same agents, because the agents live inside Nexus and not inside Lens. A build script or your phone uses the same system, and Nexus records every delivered turn in PACT, whoever sent it.</p></> },
  ] },
  { id: "follow-a-message", name: "Follow a message", wide: true, lead: "This page follows one message from the Enter key to the agent and back to your screen. Every stop is a real function in Lens or Nexus.", parts: [
    { id: "way", title: null, body: <><ChatsToday /><FollowMessage /></> },
    { id: "outcomes", title: "Five ways sending can end", body: <><Table head={["What Lens reports", "What it means", "What to do"]} rows={[
      [<code>done</code>, "Nexus saved the message in its database. The agent may still be busy with an earlier turn.", "Wait for the answer."],
      [<code>checking</code>, "Nexus received the command and has not settled it yet.", <>Ask again with the same <code>callId</code>.</>],
      [<code>rejected</code>, "Nexus checked the command and refused it.", "Read the reason. Sending the same request again will not help."],
      [<code>not_sent</code>, "There was no connection, so the command never left Lens.", "Send it again. That is safe."],
      [<code>unknown</code>, "The command left Lens, but the connection closed before Nexus answered.", <>Do not send a new message. Ask <code>live.command.status</code> with the same <code>callId</code>.</>],
    ]} /><p>In <code>bridgeCommands.ts</code> you will also find <code>already_settled</code> and <code>detached</code>. They occur when you answer a question or permission prompt of an agent, and not when you send a message.</p></> },
    { id: "keep", title: "If you change something here", body: <ul className="kb-checks">
      <li><b>Add a new command to both lists.</b> They are <code>ALLOWED_LIVE_COMMANDS</code> in <code>electron/bridgeLiveHost.cjs</code> and <code>ALLOWED_LIVE_COMMAND_METHODS</code> in <code>daemon_ipc/live_command.rs</code> of Nexus.</li>
      <li><b>Give it a lane.</b> A command without an entry in <code>extract_command_lane</code> goes into the lane <code>_global</code> and waits behind every other command there.</li>
      <li><b>Use the same callId when you try again.</b> Nexus treats a new one as a new message and may run it twice.</li>
      <li><b>Keep the canonical JSON identical on both sides.</b> <code>canonicalJson</code> in Lens and <code>canonical_json</code> in Nexus have to produce the same bytes. Otherwise Nexus rejects valid signatures.</li>
      <li><b>Write to disk before you inform Lens.</b> A piece that is shown before the bridge has written it is lost when Lens restarts.</li>
    </ul> },
  ] },
];
