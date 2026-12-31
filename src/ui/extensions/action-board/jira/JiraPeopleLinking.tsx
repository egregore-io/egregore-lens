import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Search } from "lucide-react";
import { ConfirmDialog } from "@/ui/design/patterns";
import { RowButton, RowGroup, SettingLine, useSettingsLook } from "@/ui/design/patterns/settingRows";
import { Input, Identicon, OperatorFace } from "@/ui/design/primitives";
import { useOperatorProfile } from "@/ui/extensions/host";
import type { JiraAssignableUser, ProjectPersonEntry } from "@/runtime/types/projects";
import {
  jiraCall,
  pickJiraUsers,
  useProjectPeople,
  type JiraBoardDoor,
} from "./jiraBoard";

const INITIAL_PEOPLE_SHOWN = 3;
const ADD_PERSON_PICKER_ID = "__add_person__";
const PEOPLE_IN_JIRA_SUMMARY =
  "Who owns a ticket here owns it in Jira too, and the other way round. Agents only appear there as a label.";

type PersonRow = {
  personId: string;
  displayName: string;
  isYou: boolean;
  jiraLinked: boolean;
  jiraAccountId: string;
  jiraDisplayName: string;
  jiraAvatarUrl: string;
};

function JiraAvatar({ name, avatarUrl }: { name: string; avatarUrl?: string }) {
  if (avatarUrl) {
    return <img className="lens-jira-person-avatar" src={avatarUrl} alt="" referrerPolicy="no-referrer" />;
  }
  return <Identicon seed={name || "Jira user"} className="lens-jira-person-avatar" />;
}

function JiraUserPicker({
  projectId,
  door,
  personLabel,
  currentAccountId,
  excludeAccountIds,
  busy,
  onPick,
  onUnlink,
  onCancel,
}: {
  projectId: string;
  door: JiraBoardDoor | undefined;
  personLabel: string;
  currentAccountId: string;
  excludeAccountIds?: ReadonlySet<string>;
  busy: boolean;
  onPick: (user: JiraAssignableUser) => void;
  onUnlink?: () => void;
  onCancel: () => void;
}) {
  const [query, setQuery] = useState("");
  const [users, setUsers] = useState<JiraAssignableUser[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    searchRef.current?.focus();
  }, []);

  useEffect(() => {
    let live = true;
    const handle = window.setTimeout(() => {
      setLoadError(null);
      void jiraCall(
        door?.jiraListUsers && (() => door.jiraListUsers!({ projectId, query: query.trim() })),
        raw => pickJiraUsers(raw.users),
        "Jira can't be reached right now.",
      ).then(answer => {
        if (!live) return;
        if (answer.ok) {
          setUsers(answer.value);
          setLoadError(null);
        } else {
          setUsers([]);
          setLoadError("Jira can't be reached right now.");
        }
      });
    }, query.trim() ? 180 : 0);
    return () => {
      live = false;
      window.clearTimeout(handle);
    };
  }, [door, projectId, query, attempt]);

  const filtered = useMemo(() => {
    const list = (users ?? []).filter(u => !excludeAccountIds?.has(u.accountId));
    const needle = query.trim().toLowerCase();
    if (!needle) return list;
    return list.filter(u => u.displayName.toLowerCase().includes(needle));
  }, [users, query, excludeAccountIds]);

  return (
    <div className="lens-jira-user-picker" role="region" aria-label={`Choose Jira user for ${personLabel}`}>
      <div className="lens-jira-user-picker-search">
        <Search aria-hidden="true" className="lens-jira-user-picker-icon" />
        <Input bare
          ref={searchRef}
          type="search"
          className="lens-jira-input"
          aria-label={`Search Jira users for ${personLabel}`}
          placeholder="Search Jira users…"
          value={query}
          disabled={busy}
          onChange={e => setQuery(e.target.value)}
          onKeyDown={e => {
            if (e.key === "Escape") {
              e.preventDefault();
              onCancel();
            }
          }}
        />
        <button type="button" className="lens-jira-btn" data-variant="quiet" data-size="sm" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
      {loadError ? (
        <div className="lens-jira-user-picker-error" role="alert">
          <span>{loadError}</span>
          <button
            type="button"
            className="lens-jira-btn"
            data-size="sm"
            disabled={busy}
            onClick={() => {
              setUsers(null);
              setAttempt(n => n + 1);
            }}
          >
            Try again
          </button>
        </div>
      ) : users === null ? (
        <p className="lens-jira-user-picker-empty" role="status">Loading Jira users…</p>
      ) : filtered.length === 0 ? (
        <p className="lens-jira-user-picker-empty">No matching Jira users.</p>
      ) : (
        <ul className="lens-jira-user-picker-list" role="listbox" aria-label={`Jira users for ${personLabel}`}>
          {filtered.map(user => {
            const selected = Boolean(currentAccountId && user.accountId === currentAccountId);
            return (
              <li key={user.accountId}>
                <button
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className="lens-jira-user-picker-item"
                  data-selected={selected || undefined}
                  disabled={busy}
                  onClick={() => onPick(user)}
                >
                  <JiraAvatar name={user.displayName} avatarUrl={user.avatarUrl} />
                  <span>{user.displayName}</span>
                  {selected && <small>Current</small>}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {onUnlink && (
        <div className="lens-jira-user-picker-foot">
          <button
            type="button"
            className="lens-jira-user-picker-unlink"
            disabled={busy}
            onClick={onUnlink}
          >
            Unlink
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * "People in Jira" section inside Project Jira routing, above Stages.
 * Links project people (stored with the project, starting with "You") to their Jira accounts.
 * Unlinked people always stand first; at most 3 rows show before "Show all".
 */
export function JiraPeopleLinking({
  projectId,
  door,
}: {
  projectId: string;
  door: JiraBoardDoor | undefined;
}) {
  const look = useSettingsLook();
  const { snapshot: profileSnap } = useOperatorProfile();
  const operatorProfile = profileSnap.connected ? profileSnap.profile : null;
  const peopleState = useProjectPeople(projectId, door);
  const [expanded, setExpanded] = useState(false);
  const [pickingId, setPickingId] = useState<string | null>(null);
  const [unlinking, setUnlinking] = useState<PersonRow | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const rows = useMemo<PersonRow[]>(() => {
    const youName = operatorProfile?.name?.trim() || "You";
    const youRow: PersonRow = {
      personId: "you",
      displayName: youName,
      isYou: true,
      jiraLinked: peopleState.you.jiraLinked,
      jiraAccountId: peopleState.you.jiraAccountId,
      jiraDisplayName: peopleState.you.jiraDisplayName,
      jiraAvatarUrl: peopleState.you.jiraAvatarUrl,
    };
    const otherRows: PersonRow[] = peopleState.people.map((p: ProjectPersonEntry) => ({
      personId: p.personId,
      displayName: p.name,
      isYou: false,
      jiraLinked: p.jiraLinked,
      jiraAccountId: p.jiraAccountId,
      jiraDisplayName: p.jiraDisplayName,
      jiraAvatarUrl: p.jiraAvatarUrl,
    }));
    const all = [youRow, ...otherRows];
    // Anybody not linked stands first; within each group "You" stands first, then alphabetical.
    all.sort((a, b) => {
      if (a.jiraLinked !== b.jiraLinked) return a.jiraLinked ? 1 : -1;
      if (a.isYou !== b.isYou) return a.isYou ? -1 : 1;
      return a.displayName.localeCompare(b.displayName, undefined, { sensitivity: "base" });
    });
    return all;
  }, [operatorProfile?.name, peopleState.people, peopleState.you]);

  const hiddenCount = Math.max(0, rows.length - INITIAL_PEOPLE_SHOWN);
  const shownRows = expanded ? rows : rows.slice(0, INITIAL_PEOPLE_SHOWN);

  const linkPerson = useCallback(
    async (row: PersonRow, user: JiraAssignableUser) => {
      if (!door?.jiraLinkPerson || busyId) return;
      setBusyId(row.personId);
      setActionError(null);
      const answer = await jiraCall(
        () =>
          door.jiraLinkPerson!({
            projectId,
            personId: row.personId,
            jiraAccountId: user.accountId,
            jiraDisplayName: user.displayName,
            ...(user.avatarUrl ? { jiraAvatarUrl: user.avatarUrl } : {}),
          }),
        () => true,
        "Jira can't be reached right now.",
      );
      setBusyId(null);
      if (!answer.ok) {
        setActionError(
          /already linked/i.test(answer.error) ? answer.error : "Jira can't be reached right now.",
        );
        return;
      }
      setPickingId(null);
      void peopleState.reload();
    },
    [busyId, door, peopleState, projectId],
  );

  const confirmUnlink = useCallback(async () => {
    if (!unlinking || !door?.jiraLinkPerson || busyId) return;
    setBusyId(unlinking.personId);
    setActionError(null);
    const answer = await jiraCall(
      () =>
        door.jiraLinkPerson!({
          projectId,
          personId: unlinking.personId,
          jiraAccountId: "",
        }),
      () => true,
      "Jira can't be reached right now.",
    );
    setBusyId(null);
    if (!answer.ok) {
      setActionError("Jira can't be reached right now.");
      return;
    }
    setUnlinking(null);
    void peopleState.reload();
  }, [busyId, door, peopleState, projectId, unlinking]);

  const renderPersonFace = (row: PersonRow) => (
    <span className="lens-jira-person-who">
      {row.isYou ? (
        operatorProfile ? (
          <OperatorFace
            avatar={operatorProfile.avatar}
            identityId={operatorProfile.id}
            name={row.displayName}
            size={20}
            className="lens-jira-person-avatar"
          />
        ) : (
          <Identicon seed={row.displayName} className="lens-jira-person-avatar" />
        )
      ) : (
        <Identicon seed={row.displayName} className="lens-jira-person-avatar" />
      )}
      <span className="lens-jira-person-name">{row.displayName}</span>
    </span>
  );

  const linkedAccountIds = useMemo(
    () => new Set(rows.filter(r => r.jiraLinked && r.jiraAccountId).map(r => r.jiraAccountId)),
    [rows],
  );

  const addPersonFromJira = useCallback(
    async (user: JiraAssignableUser) => {
      if (!door?.jiraLinkPerson || busyId) return;
      setBusyId(ADD_PERSON_PICKER_ID);
      setActionError(null);
      const answer = await jiraCall(
        () =>
          door.jiraLinkPerson!({
            projectId,
            personName: user.displayName,
            jiraAccountId: user.accountId,
            jiraDisplayName: user.displayName,
            ...(user.avatarUrl ? { jiraAvatarUrl: user.avatarUrl } : {}),
          }),
        () => true,
        "Jira can't be reached right now.",
      );
      setBusyId(null);
      if (!answer.ok) {
        setActionError(
          /already linked/i.test(answer.error) ? answer.error : "Jira can't be reached right now.",
        );
        return;
      }
      setPickingId(null);
      void peopleState.reload();
    },
    [busyId, door, peopleState, projectId],
  );

  const renderRightControl = (row: PersonRow) => {
    const busy = busyId === row.personId;
    if (row.jiraLinked) {
      const jiraName = row.jiraDisplayName || "Linked in Jira";
      const label = `Change Jira user for ${row.displayName}: ${jiraName}`;
      return (
        <span className="lens-jira-person-controls">
          {look ? (
            <RowButton
              disabled={busy}
              aria-label={label}
              onClick={() => { setActionError(null); setPickingId(pickingId === row.personId ? null : row.personId); }}
            >
              <JiraAvatar name={jiraName} avatarUrl={row.jiraAvatarUrl} />
              <span className="lens-jira-person-jira-name">{jiraName}</span>
            </RowButton>
          ) : (
            <button
              type="button"
              className="lens-jira-btn"
              data-size="sm"
              disabled={busy}
              aria-label={label}
              onClick={() => { setActionError(null); setPickingId(pickingId === row.personId ? null : row.personId); }}
            >
              <JiraAvatar name={jiraName} avatarUrl={row.jiraAvatarUrl} />
              <span className="lens-jira-person-jira-name">{jiraName}</span>
            </button>
          )}
        </span>
      );
    }
    return (
      <span className="lens-jira-person-controls">
        <span className="lens-jira-person-unlinked">Not linked</span>
        {look ? (
          <RowButton disabled={busy} onClick={() => { setActionError(null); setPickingId(pickingId === row.personId ? null : row.personId); }}>
            Choose
          </RowButton>
        ) : (
          <button type="button" className="lens-jira-btn" data-size="sm" disabled={busy}
            onClick={() => { setActionError(null); setPickingId(pickingId === row.personId ? null : row.personId); }}>
            Choose
          </button>
        )}
      </span>
    );
  };

  const unlinkDialog = (
    <ConfirmDialog
      open={unlinking !== null}
      title={unlinking ? `Unlink ${unlinking.displayName} from Jira?` : "Unlink from Jira?"}
      description="Tickets keep their owner here; Jira no longer follows."
      confirmLabel="Unlink"
      busy={busyId !== null}
      error={null}
      onCancel={() => setUnlinking(null)}
      onConfirm={() => void confirmUnlink()}
    />
  );

  if (look) {
    return (
      <>
        <RowGroup
          title="People in Jira"
          say={PEOPLE_IN_JIRA_SUMMARY}
          aria-busy={peopleState.loading || undefined}
        >
          {peopleState.error && (
            <div className="lens-jira-people-banner" role="alert">
              <span>Jira can&apos;t be reached right now.</span>
              <RowButton onClick={() => void peopleState.reload()}>Try again</RowButton>
            </div>
          )}
          {actionError && (
            <div className="lens-jira-people-banner" role="alert">
              <span>{actionError}</span>
              <RowButton onClick={() => setActionError(null)}>Dismiss</RowButton>
            </div>
          )}
          {shownRows.map(row => (
            <div key={row.personId} className="lens-jira-person-block">
              <SettingLine
                label={renderPersonFace(row)}
                hint={row.isYou ? "You" : undefined}
              >
                {renderRightControl(row)}
              </SettingLine>
              {pickingId === row.personId && (
                <JiraUserPicker
                  projectId={projectId}
                  door={door}
                  personLabel={row.displayName}
                  currentAccountId={row.jiraAccountId}
                  busy={busyId !== null}
                  onPick={user => void linkPerson(row, user)}
                  onUnlink={row.jiraLinked ? () => { setPickingId(null); setUnlinking(row); } : undefined}
                  onCancel={() => setPickingId(null)}
                />
              )}
            </div>
          ))}
          <div className="lens-jira-people-more">
            {hiddenCount > 0 && (
              <RowButton onClick={() => setExpanded(prev => !prev)}>
                {expanded ? "Show fewer" : `Show all (${rows.length})`}
              </RowButton>
            )}
            <RowButton
              kind="quiet"
              disabled={busyId !== null}
              onClick={() => { setActionError(null); setPickingId(pickingId === ADD_PERSON_PICKER_ID ? null : ADD_PERSON_PICKER_ID); }}
            >
              Add a person
            </RowButton>
          </div>
          {pickingId === ADD_PERSON_PICKER_ID && (
            <JiraUserPicker
              projectId={projectId}
              door={door}
              personLabel="a new person"
              currentAccountId=""
              excludeAccountIds={linkedAccountIds}
              busy={busyId !== null}
              onPick={user => void addPersonFromJira(user)}
              onCancel={() => setPickingId(null)}
            />
          )}
        </RowGroup>
        {unlinkDialog}
      </>
    );
  }

  return (
    <>
      <div className="lens-jira-top">
        <h2>People in Jira</h2>
        <span className="lens-jira-count">Both ways</span>
      </div>
      <section className="lens-jira lens-jira-box lens-jira-people" aria-busy={peopleState.loading || undefined}>
        <p className="lens-jira-say" style={{ marginTop: 0 }}>
          {PEOPLE_IN_JIRA_SUMMARY}
        </p>
        {peopleState.error && (
          <div className="lens-jira-alert" data-tone="bad" role="alert">
            <span className="lens-jira-dot" data-tone="bad" aria-hidden="true" />
            <span>Jira can&apos;t be reached right now.</span>
            <button type="button" className="lens-jira-btn" data-size="sm" onClick={() => void peopleState.reload()}>
              Try again
            </button>
          </div>
        )}
        {actionError && (
          <div className="lens-jira-alert" data-tone="bad" role="alert">
            <span className="lens-jira-dot" data-tone="bad" aria-hidden="true" />
            <span>{actionError}</span>
          </div>
        )}
        <div className="lens-jira-people-list">
          {shownRows.map(row => (
            <div key={row.personId} className="lens-jira-person-row-wrap">
              <div className="lens-jira-person-row">
                {renderPersonFace(row)}
                {renderRightControl(row)}
              </div>
              {pickingId === row.personId && (
                <JiraUserPicker
                  projectId={projectId}
                  door={door}
                  personLabel={row.displayName}
                  currentAccountId={row.jiraAccountId}
                  busy={busyId !== null}
                  onPick={user => void linkPerson(row, user)}
                  onUnlink={row.jiraLinked ? () => { setPickingId(null); setUnlinking(row); } : undefined}
                  onCancel={() => setPickingId(null)}
                />
              )}
            </div>
          ))}
        </div>
        <div className="lens-jira-people-more">
          {hiddenCount > 0 && (
            <button type="button" className="lens-jira-btn" data-variant="quiet" data-size="sm" onClick={() => setExpanded(prev => !prev)}>
              {expanded ? "Show fewer" : `Show all (${rows.length})`}
            </button>
          )}
          <button
            type="button"
            className="lens-jira-btn"
            data-variant="quiet"
            data-size="sm"
            disabled={busyId !== null}
            onClick={() => { setActionError(null); setPickingId(pickingId === ADD_PERSON_PICKER_ID ? null : ADD_PERSON_PICKER_ID); }}
          >
            Add a person
          </button>
        </div>
        {pickingId === ADD_PERSON_PICKER_ID && (
          <JiraUserPicker
            projectId={projectId}
            door={door}
            personLabel="a new person"
            currentAccountId=""
            excludeAccountIds={linkedAccountIds}
            busy={busyId !== null}
            onPick={user => void addPersonFromJira(user)}
            onCancel={() => setPickingId(null)}
          />
        )}
      </section>
      {unlinkDialog}
    </>
  );
}
