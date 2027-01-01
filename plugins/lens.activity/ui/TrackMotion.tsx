import { Component, type RefObject } from "react";
import { canMove, GOES } from "@/ui/design/motion/movement";

const RUNS = 240;
/** The line is on its way when the tick begins. */
const TICKS = 150;
/** The next stage is marked when the line has nearly reached it. */
const ARRIVES = 190;

type Props = {
  within: RefObject<HTMLElement | null>;
  /** The stage it is at now. */
  at: number;
  /** Which change it is: another one simply stands there. */
  of: string;
};

/** A change gets a step further: the line runs on, then the tick of the stage that is done is drawn, and the next one is marked. */
export class TrackMotion extends Component<Props> {
  componentDidUpdate(was: Props) {
    const { within, at, of } = this.props;
    const track = within.current;
    if (was.of !== of || at <= was.at || !canMove(track)) return;
    const stages = [...track.children] as HTMLElement[];
    for (let index = was.at; index < at; index += 1) {
      const [stage, delay] = [stages[index], (index - was.at) * ARRIVES];
      if (!stage) continue;
      stage.querySelector("svg")?.animate([{ clipPath: "inset(-1px 100% -1px 0)" }, { clipPath: "inset(-1px)" }], { duration: 260, delay: delay + TICKS, easing: GOES, fill: "backwards" });
      if (index === stages.length - 1) continue;
      // Until the line is there, the next mark is as faint as it was.
      stages[index + 1]?.querySelector("i")?.animate([{ opacity: 0.35 }, { opacity: 1 }], { duration: 160, delay: delay + ARRIVES, easing: GOES, fill: "backwards" });
      const line = document.createElement("b");
      line.className = "chg-track-run";
      stage.dataset.runs = "";
      // Below the round marks at both its ends.
      stage.prepend(line);
      const move = line.animate([{ scale: "0 1" }, { scale: "1 1" }], { duration: RUNS, delay, easing: GOES, fill: "both" });
      move.onfinish = move.oncancel = () => {
        line.remove();
        delete stage.dataset.runs;
      };
    }
  }

  render() {
    return null;
  }
}
