import { useMemo, useRef, useState } from "react";
import { fontName, fontsFor, fontValue, type FontKind } from "@/lib/theme/fonts";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/design/primitives/overlays";
import { RowButton, TextField } from "@/ui/design/patterns/settingRows";
import type { ThemeLoader } from "./look";
import { stepThroughRadios } from "./RadioSet";

/** One font out of a list with search. Each name is written in its own font. */
export function FontPicker({ kind, label, value, loader, onChange }: { kind: FontKind; label: string; value: string; loader: ThemeLoader; onChange: (value: string) => void }) {
  const [open, setOpen] = useState(false), [find, setFind] = useState(""), [wrong, setWrong] = useState("");
  const file = useRef<HTMLInputElement>(null);
  const mine = loader.fonts;
  const now = fontName(kind, value);
  const groups = useMemo(() => (open ? fontsFor(kind, mine ?? [], find) : []), [open, kind, mine, find]);
  const all = groups.flatMap(({ fonts }) => fonts), reached = all.find(({ name }) => name === now) ?? all[0];
  const add = async (picked: File | undefined) => {
    if (!picked) return;
    setWrong("");
    try {
      const { name } = await loader.addFont(picked);
      setFind("");
      onChange(fontValue(kind, name));
    } catch { setWrong("This file is not a font Lens can read. Nothing was changed."); }
  };
  return (
    <Popover open={open} onOpenChange={(next) => { setOpen(next); setFind(""); setWrong(""); }}>
      <PopoverTrigger asChild><RowButton aria-label={`${label}: ${now}`}><span>{now}</span></RowButton></PopoverTrigger>
      <PopoverContent align="end" sideOffset={12} collisionPadding={12} className="lens-set lens-look-fonts" aria-label={label}>
        <h3>{label}</h3>
        <TextField autoFocus placeholder="Find a font" aria-label="Find a font" value={find} onChange={(event) => setFind(event.target.value)} />
        {wrong ? <p role="alert">{wrong}</p> : null}
        <div className="lens-look-font-list" role="radiogroup" aria-label={label} onKeyDown={stepThroughRadios}>
          {groups.map(({ from, fonts }) => (
            <div key={from} role="group" aria-label={from}>
              <small aria-hidden="true">{from}</small>
              {fonts.map((font) => (
                <button key={font.name} type="button" role="radio" aria-checked={font.name === now} tabIndex={font === reached ? 0 : -1} style={{ fontFamily: font.value }} onClick={() => onChange(font.value)}>{font.name}</button>
              ))}
            </div>
          ))}
          {all.length ? null : <p>No font with this name here.</p>}
        </div>
        <RowButton onClick={() => file.current?.click()}>Add a font file</RowButton>
        <input ref={file} hidden type="file" accept=".ttf,.otf,.woff,.woff2" aria-label="Font file" onChange={(event) => { const picked = event.target.files?.[0]; event.target.value = ""; void add(picked); }} />
      </PopoverContent>
    </Popover>
  );
}
