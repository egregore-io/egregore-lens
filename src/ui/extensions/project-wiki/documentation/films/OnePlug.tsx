import { RingFigure } from "./RingFigure";
import "./films.css";

/** Which programs have the plug themselves, and which need a small one in between. */
const PROGRAMS = [["OpenCode", 5, true], ["Hermes", 7, true], ["agy", 3, true], ["Claude", 8, false], ["Codex", 6, false], ["Yours", 4, true]] as const;
const THROUGH_IT = ["\"Here is a folder. Let us start.\"", "\"This is a message for you.\"", "\"This is what I am doing.\"", "\"May I do this?\"", "\"I am finished.\""];

/** All agent programs plug into the same socket. A drawing, nothing to press. */
export default function OnePlug() {
  return <div className="docs-film">
    <div className="docs-film-box docs-film-plugs">
      <ul className="docs-film-programs">{PROGRAMS.map(([name, sides, own]) => <li key={name}>
        <RingFigure sides={sides} /><b>{name}</b><span>{own ? <i /> : <em>adapter</em>}</span>
        <svg viewBox="0 0 60 44" aria-hidden="true"><path d="M8 1h44v17H8zM18 18v26M42 18v26" /></svg>
      </li>)}</ul>
      <div className="docs-film-socket"><b>ACP</b><span>One language that all of them speak</span></div>
      <div className="docs-film-below"><RingFigure sides={6} /><p className="docs-film-line"><b>Nexus</b> knows only the socket. It does not know what is plugged in.</p></div>
    </div>
    <div className="docs-film-three">
      <div><b>Built in</b><p className="docs-film-line">OpenCode, Hermes and agy have the plug themselves. So does yours, if it speaks ACP. <b>Then one file is enough.</b></p></div>
      <div><b>With an adapter</b><p className="docs-film-line">Claude and Codex speak a language of their own. A small program in between translates. Somebody has to write it once.</p></div>
      <div><b>In a terminal</b><p className="docs-film-line">There is no socket there. Nexus types into the window, and reads in the program's own record what became of it.</p></div>
    </div>
    <h4 className="docs-film-heading">What goes through the plug</h4>
    <ol className="docs-film-through">{THROUGH_IT.map(words => <li key={words}>{words}</li>)}</ol>
    <p className="docs-film-line docs-film-last">The last one matters most: without it, Nexus could never tell whether an agent is still thinking or done.</p>
  </div>;
}
