import { useId, useLayoutEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Minus, Plus } from "lucide-react";
import { useUsage } from "@/ports/usage/UsagePort";
import { Button } from "@/ui/design/primitives";
import {
  orderedUsageAccounts,
  resolvedUsageStripKeys,
  saveUsageStripPreference,
  usageStripAccountKey,
  usageStripAccountLabel,
  useUsageStripPreference,
  type UsageStripAccountKey,
} from "./usageStripPreferences";
import "./UsageStripEditor.css";

export function UsageStripEditor() {
  const { accounts, loading } = useUsage();
  const preference = useUsageStripPreference();
  const [error, setError] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const rows = useRef(new Map<UsageStripAccountKey, HTMLLIElement>());
  const moved = useRef<{ key: UsageStripAccountKey; step: -1 | 1 } | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const id = useId();
  const keys = resolvedUsageStripKeys(preference, accounts);
  const known = new Set(accounts.map(usageStripAccountKey));
  const available = orderedUsageAccounts(accounts)
    .filter((account) => account.enabled || account.connected || account.auth_state === "ok")
    .map(usageStripAccountKey)
    .filter((key) => !keys.includes(key));

  useLayoutEffect(() => {
    const move = moved.current;
    if (!move) return;
    moved.current = null;
    const row = rows.current.get(move.key);
    const next = row?.querySelector<HTMLButtonElement>(`button[data-move="${move.step}"]:enabled`)
      ?? row?.querySelector<HTMLButtonElement>("button[data-move]:enabled");
    (next ?? heading.current)?.focus();
  }, [preference]);

  function save(next: UsageStripAccountKey[], movedFocus = false): boolean {
    const saved = saveUsageStripPreference(next);
    setError(!saved);
    if (saved && movedFocus) heading.current?.focus();
    return saved;
  }

  function move(index: number, step: -1 | 1) {
    const target = index + step;
    if (target < 0 || target >= keys.length) return;
    const next = [...keys];
    [next[index], next[target]] = [next[target], next[index]];
    moved.current = { key: keys[index], step };
    if (save(next)) setAnnouncement(`${usageStripAccountLabel(keys[index])} moved to position ${target + 1}.`);
    else moved.current = null;
  }

  return (
    <section className="lens-usage-strip-editor" aria-labelledby={id}>
      <h3 id={id} ref={heading} tabIndex={-1}>On the strip</h3>
      <p>Choose which accounts appear in the rail and in what order. Changes are saved for this Lens profile.</p>
      <p>The wider bar shows 1 week. The thin bar shows 5 hours.</p>
      <span className="lens-rl-usage-description" role="status">{announcement}</span>
      {error && <p role="alert">Couldn’t save the strip. Your previous selection is unchanged.</p>}
      {keys.length ? (
        <ol aria-label="Shown on the strip">
          {keys.map((key, index) => {
            const label = usageStripAccountLabel(key, accounts);
            return (
              <li key={key} ref={(element) => {
                if (element) rows.current.set(key, element);
                else rows.current.delete(key);
              }}>
                <span>{label}{!known.has(key) && <small> · Not currently available</small>}</span>
                <div className="lens-usage-strip-editor-actions">
                  <Button type="button" size="xs" variant="ghost" aria-label={`Move ${label} up`}
                    title="Move up" data-move={-1} disabled={index === 0} onClick={() => move(index, -1)}>
                    <ArrowUp size={14} aria-hidden="true" />
                  </Button>
                  <Button type="button" size="xs" variant="ghost" aria-label={`Move ${label} down`}
                    title="Move down" data-move={1} disabled={index === keys.length - 1} onClick={() => move(index, 1)}>
                    <ArrowDown size={14} aria-hidden="true" />
                  </Button>
                  <Button type="button" size="xs" variant="ghost" aria-label={`Remove ${label} from strip`}
                    title="Remove from strip" onClick={() => save(keys.filter((item) => item !== key), true)}>
                    <Minus size={14} aria-hidden="true" />
                  </Button>
                </div>
              </li>
            );
          })}
        </ol>
      ) : <p>No accounts on the strip.</p>}
      <h4>Available accounts</h4>
      {available.length ? (
        <ul aria-label="Available accounts">
          {available.map((key) => {
            const label = usageStripAccountLabel(key, accounts);
            return (
              <li key={key}>
                <span>{label}</span>
                <Button type="button" size="xs" variant="outline" aria-label={`Add ${label} to strip`}
                  onClick={() => save([...keys, key], true)}>
                  <Plus size={14} aria-hidden="true" /> Add
                </Button>
              </li>
            );
          })}
        </ul>
      ) : <p>{loading ? "Checking accounts…" : "No more accounts to add."}</p>}
    </section>
  );
}
