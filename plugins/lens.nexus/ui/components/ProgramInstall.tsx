import { BrowserSignIn } from "@/ui/design/patterns/signIn";
import { VendorView } from "./VendorView";
import { type ReactNode, useId, useLayoutEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { ProgramPicker, programQuestion } from "./ProgramPicker";
import type { LaunchableHarness } from "../model";
import type { InstallController, InstallJob } from "../programInstall";
import { HarnessMark, formatHarnessLabel } from "./HarnessMark";
import "./programInstall.css";

const label = (kind: LaunchableHarness) => formatHarnessLabel(kind) ?? kind;

function fraction(job: InstallJob) {
  if (job.percent != null && Number.isFinite(job.percent)) return Math.max(0, Math.min(1, job.percent / 100));
  return job.totalBytes && job.totalBytes > 0
    ? Math.min(1, Math.max(0, job.doneBytes / job.totalBytes)) : undefined;
}

const stages = {
  preparing: "Downloading", downloading: "Downloading", checking: "Checking the download",
  installing: "Installing", finding: "Finding it on your computer",
};

// The mark fills in stages. The bar uses measured bytes or the installer’s percentage.
export function installProgress(job: InstallJob | null) {
  if (job?.state === "downloading" || job?.state === "checking") {
    switch (job.phase ?? job.state) {
      case "preparing": return .14;
      case "downloading": return .14 + .52 * (fraction(job) ?? 0);
      case "checking": return .7;
      case "installing": return .76;
      case "finding": return .82;
    }
  }
  switch (job?.state) {
    case "signing_in": return .86;
    case "failed": return .3;
    case "ready": return 1;
    default: return .14;
  }
}

export interface EarlyPrograms {
  programs: LaunchableHarness[];
  presence: Record<string, boolean | null>;
  selected?: LaunchableHarness;
  select(kind: LaunchableHarness): void;
}

function Chooser({ install, early, onCheckAgain }: { install: InstallController; early?: EarlyPrograms; onCheckAgain?: () => void }) {
  const choices = early?.programs ?? install.harnesses.map(h => h.kind);
  const checkAgain = () => {
    if (install.recheck) install.recheck();
    else install.refresh();
    onCheckAgain?.();
  };
  if (install.available === undefined && !choices.length && !install.error) return <p role="status">Getting ready...</p>;
  if (!choices.length) {
    return <>
      {!install.error && <p role="status">No program is available on this computer yet. Lens works with Antigravity, Claude Code, Codex, and OpenCode. Install one from its maker’s site, then check again.</p>}
      <button type="button" onClick={checkAgain}>Try again</button>
    </>;
  }
  return <>
    <div className="nx-program-choose">
      <ProgramPicker programs={choices} disabled={install.busy} presence={early?.presence}
        selected={early?.selected} onChoose={early?.select ?? install.start} />
    </div>
    {install.error && <button type="button" onClick={checkAgain}>Try again</button>}
  </>;
}

function Download({ job }: { job: InstallJob }) {
  const phase = job.state === "ready" && job.phase ? "finding" : job.phase;
  const downloading = phase ? phase === "downloading" : job.state === "downloading";
  const stage = phase ? stages[phase] : downloading ? "Downloading" : "Checking that it works";
  const ratio = downloading ? fraction(job) : undefined;
  const mb = (bytes: number) => (bytes / 1_000_000).toLocaleString(undefined, { maximumFractionDigits: 1 });
  let text = stage;
  if (downloading && (job.doneBytes > 0 || job.totalBytes)) {
    const total = job.totalBytes ? ` of ${mb(job.totalBytes)}` : "";
    text += `, ${mb(job.doneBytes)}${total} MB`;
  }
  const value = ratio === undefined ? undefined : Math.floor(100 * ratio + 1e-8);
  if (job.percent != null && value !== undefined) text = `${stage}, ${value}%`;
  return <>
    <div className="nx-program-bar" role="progressbar" aria-label={label(job.kind)}
      aria-valuenow={value} aria-valuetext={text}>
      {ratio === undefined ? <i className="nx-program-wait" /> : <i style={{ transform: `scaleX(${ratio})` }} />}
    </div>
    <p>{text}</p>
  </>;
}

function SignIn({ install }: { install: InstallController }) {
  const [code, setCode] = useState<string | null>(null);
  return <>
    <BrowserSignIn link={install.signInLink?.()} code={install.job?.signInCode} opened={install.opened ?? null}
      disabled={install.busy} onOpen={install.reopen}>
      <button type="button" disabled={install.busy} onClick={install.cancel}>Choose another</button>
      {code === null && <button type="button" disabled={install.busy} onClick={() => setCode("")}>The page gave me a code</button>}
    </BrowserSignIn>
    {code !== null && <form className="nx-program-code" onSubmit={event => {
      event.preventDefault();
      if (!install.busy && code.trim()) install.submitCode(code.trim());
    }}>
      <input autoFocus aria-label="Code from the page" placeholder="Paste the code here" autoComplete="off"
        spellCheck={false} value={code} onChange={e => setCode(e.target.value)} />
      <button className="nx-program-key" disabled={install.busy || !code.trim()}>Done</button>
    </form>}
  </>;
}

function MakerLink({ install }: { install: InstallController }) {
  if (navigator.onLine === false || /internet|network|could not reach/i.test(install.job?.reason ?? "")) return null;
  return <>
    <div className="nx-program-links">
      <button type="button" disabled={install.busy} onClick={install.visitMaker}>Get it from the maker’s site</button>
    </div>
    {install.watching && <p role="status">When it is installed, I find it by myself.</p>}
  </>;
}

function Actions({ install, job }: { install: InstallController; job: InstallJob }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const output = useRef<HTMLPreElement>(null);
  const follow = useRef(true);
  useLayoutEffect(() => {
    const log = output.current;
    if (open && log && follow.current) log.scrollTop = log.scrollHeight;
  }, [open, job.output]);
  return <>
    {job.state === "failed" && <button type="button" className="nx-program-key"
      disabled={install.busy} onClick={install.retry}>Try again</button>}
    <div className="nx-program-links">
      {(job.state === "downloading" || job.state === "checking") &&
        <button type="button" disabled={install.busy} onClick={install.cancel}>Cancel</button>}
      {job.state === "failed" && <button type="button" disabled={install.busy} onClick={install.chooseAnother}>Choose another</button>}
      {job.output && <button type="button" aria-controls={id} aria-expanded={open}
        onClick={() => { follow.current = true; setOpen(!open); }}>
        <ChevronDown size={13} aria-hidden />{open ? "Hide" : "Show"} what is happening
      </button>}
    </div>
    {job.state === "failed" && install.retried && <MakerLink install={install} />}
    {job.output && <pre className="nx-program-output" id={id} hidden={!open} ref={output}
      tabIndex={0} role="log" aria-live="off" aria-label="What the installer writes"
      onScroll={({ currentTarget: el }) => {
        follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 2;
      }}>{job.output}</pre>}
  </>;
}

export function ProgramInstall({ name, install, early, onCheckAgain }: {
  name: ReactNode;
  install: InstallController;
  early?: EarlyPrograms;
  onCheckAgain?: () => void;
}) {
  const job = install.job;
  const url = install.pageUrl?.();
  const browser = url && install.watching && !install.remote &&
    <VendorView kind={install.watching} url={url} onClose={() => install.hidePage?.()} />;
  if (install.unsupported && !install.remote) return <div className="nx-program">
    {browser}
    <div className="nx-first-greeting" role="status">Lens cannot set up {label(install.unsupported)} on this computer.</div>
    <button type="button" className="nx-program-key" onClick={install.chooseAnother}>Choose another</button>
    <MakerLink install={install} />
  </div>;
  const brand = job && <b><HarnessMark harness={job.kind} decorative />{label(job.kind)}</b>;
  const hello = <>Hi, I’m {name}.</>;
  return <div className="nx-program">
    {browser}
    <div className="nx-first-greeting" role="status">
      {!job || job.state === "cancelled" ? <>{hello}<br />{programQuestion}</>
        : job.state === "failed" ? <>That did not work.<br />{brand} isn’t ready.</>
        : job.state === "signing_in" ? <>Signing in to {brand}</>
        : job.state === "ready" && install.retryAvailability ? <>{hello}<br />Lens could not find {brand} yet.</>
        : <>{hello}<br />Getting {brand} ready</>}
    </div>
    {job?.state === "failed" && job.reason && <p role="alert">{job.reason}</p>}
    {install.retryAvailability ? <button type="button" className="nx-program-key" onClick={install.retryAvailability}>Try again</button>
      : job && (job.state === "ready" || job.state === "downloading" || job.state === "checking") && <Download job={job} />}
    {install.remote ? <p>Finish this on your computer.</p>
      : !job || job.state === "cancelled" ? <Chooser install={install} early={early} onCheckAgain={onCheckAgain} />
      : job.state === "signing_in" ? <SignIn key={job.jobId} install={install} />
      : (job.state !== "ready" || job.phase === "finding") && <Actions key={job.kind + job.jobId} job={job} install={install} />}
    {install.error && install.error !== job?.reason && <p role="alert">{install.error}</p>}
  </div>;
}
