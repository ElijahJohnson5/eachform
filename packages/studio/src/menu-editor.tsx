'use client';

// The menu editor (ADR-0041): the app's main menu as a list, top to bottom as it reads left to
// right. Drag a link, or pick it up with Space or Enter and move it with the arrow keys (into a
// group it meets, out at the group's edge); rename a link or a group where it is; put a link in a
// group of its own, which the menu opens like More; hide a link and show it again. Entries the
// app keeps in place are locked, with why. The menu behind Studio previews the arrangement as it
// changes, only to this admin; Save menu makes it the draft (one `arrangeMenu` batch).

import { useMenuBasis } from '@eachform/react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { DragEvent, KeyboardEvent, ReactNode } from 'react';

import { InlineName } from './edit-inline.tsx';
import type { Batch } from './edit-ops.ts';
import { EditRefusal, useEditRefusal } from './edit-refusal.tsx';
import type { EditRefusalText } from './edit-refusal.tsx';
import {
  MENU_LIMITS,
  arrangementOf,
  arrangementProblems,
  dropGroup,
  dropLink,
  findLink,
  freshGroupName,
  groupLink,
  hideLink,
  menuParts,
  moveGroup,
  moveLink,
  profileOf,
  usualProfile,
  renameGroup,
  renameLink,
  sameArrangement,
  showLink,
  ungroup,
  usualArrangement,
} from './menu-arrange.ts';
import type { MenuArrangement, MenuDrop, MenuLinkItem } from './menu-arrange.ts';
import { useMenuInPlace } from './menu-in-place.ts';
import { Handle, LinkRow, LockedRow, MenuDropLine } from './menu-rows.tsx';
import type { DropZone } from './menu-rows.tsx';
import { profileToSave } from './menu-save.ts';
import { useStudioSession } from './session.tsx';
import { drawerStore, useDrawerState } from './store.ts';
import type { AuthoringView, MenuOutline } from './types.ts';
import { Icon } from './ui.tsx';

export interface MenuEditorProps {
  readonly menu: MenuOutline;
  readonly view: AuthoringView;
  readonly busy: boolean;
  /** Saves a batch as the draft (resolves `true` once saved). */
  readonly onSave: (batch: Batch) => Promise<boolean> | void;
  /** The conversation's last refused edit: shown here when it was this editor's save. */
  readonly refusal?: EditRefusalText | null;
  /** Loads the latest draft (offered when the draft changed in another window). */
  readonly onReload?: () => void;
}

const lowerFirst = (text: string): string =>
  /^[A-Z][a-z]/.test(text) ? `${text.charAt(0).toLowerCase()}${text.slice(1)}` : text;

const groupKey = (id: string): string => `group:${id}`;

/** Where a link or group is in `next`, said plainly. */
function whereIs(next: MenuArrangement, key: string): string {
  const total = next.rows.length;
  if (key.startsWith('group:')) {
    const index = next.rows.findIndex((r) => r.kind === 'group' && groupKey(r.id) === key);
    return `${index + 1} of ${total} in the menu`;
  }
  const at = findLink(next, key);
  if (!at) return 'hidden';
  const row = next.rows[at.row];
  if (row?.kind === 'group' && at.member !== null) {
    return `in “${row.name}”, ${at.member + 1} of ${row.links.length}`;
  }
  return `${at.row + 1} of ${total} in the menu`;
}

export function MenuEditor({
  menu,
  view,
  busy,
  onSave,
  refusal = null,
  onReload,
}: MenuEditorProps): ReactNode {
  const session = useStudioSession();
  const drawer = useDrawerState();
  const basis = useMenuBasis(menu.name);
  // A refused save shows here, beside the menu (the chat may be a tab away).
  const own = useEditRefusal(refusal, view.draft?.version ?? null);
  const uid = useId();
  const pagesKey = JSON.stringify(basis?.pages ?? null);
  const parts = useMemo(() => menuParts(menu, basis?.pages ?? null), [menu, pagesKey]);
  const saved = useMemo(() => arrangementOf(parts, menu.profile), [parts, menu.profile]);
  const [arrangement, setArrangement] = useState<MenuArrangement>(saved);
  const [lifted, setLifted] = useState<{ key: string; before: MenuArrangement } | null>(null);
  const [dragged, setDragged] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const savedKey = JSON.stringify(saved);
  const lastSaved = useRef(savedKey);
  const nextGroup = useRef(0);
  // A new draft (saved here, from the chat or by Undo) replaces the menu on screen.
  useEffect(() => {
    if (lastSaved.current === savedKey) return;
    lastSaved.current = savedKey;
    setArrangement(saved);
  }, [savedKey, saved]);

  const menuName = lowerFirst(menu.label);
  const choiceOf = (key: string) =>
    parts.customizable.find((choice) => choice.key === key) ?? {
      key,
      label: key.slice(key.indexOf(':') + 1),
      reserved: false,
    };
  const labelOf = (link: MenuLinkItem): string => link.label ?? choiceOf(link.key).label;
  const nameOf = (key: string): string => {
    if (key.startsWith('group:')) {
      const group = arrangement.rows.find((r) => r.kind === 'group' && groupKey(r.id) === key);
      return group?.kind === 'group' ? `the group “${group.name}”` : key;
    }
    const at = findLink(arrangement, key);
    const row = at ? arrangement.rows[at.row] : undefined;
    const link: MenuLinkItem | undefined =
      row?.kind === 'group' ? row.links[at?.member ?? -1] : row;
    return link ? labelOf(link) : choiceOf(key).label;
  };
  const dirty = !sameArrangement(arrangement, saved);
  const usual = sameArrangement(arrangement, usualArrangement(parts));
  const problems = arrangementProblems(arrangement);
  const profile = useMemo(
    () => (problems.length > 0 ? menu.profile : profileOf(parts, arrangement)),
    [parts, arrangement, problems.length, menu.profile],
  );
  const groups = arrangement.rows.filter((row) => row.kind === 'group').length;

  /** Where a link or group is now, said plainly. */
  const apply = (next: MenuArrangement, said: string) => {
    if (next === arrangement) return;
    setArrangement(next);
    setMessage(said);
  };

  // In place: the menu behind Studio shows this arrangement (drawer only).
  useMenuInPlace(
    session.placement === 'drawer' && drawer.open
      ? {
          conversation: view.conversation.id,
          feature: view.conversation.feature,
          menu: menu.name,
          profile,
          mode: session.bootstrap.preview,
          label: dirty
            ? 'Not saved yet'
            : view.draft
              ? `Draft ${view.draft.version}`
              : 'Usual menu',
        }
      : null,
  );

  const focusHandle = (key: string) =>
    requestAnimationFrame(() => document.getElementById(`${uid}-${key}`)?.focus());

  const onHandleKey = (event: KeyboardEvent<HTMLButtonElement>, key: string) => {
    if (event.key === ' ' || event.key === 'Enter') {
      event.preventDefault();
      if (lifted?.key === key) {
        setLifted(null);
        setMessage(`${nameOf(key)} dropped: ${whereIs(arrangement, key)}.`);
      } else {
        setLifted({ key, before: arrangement });
        setMessage(
          `${nameOf(key)} picked up, ${whereIs(arrangement, key)}. Use the up and down arrow keys to move it, Space to drop it, Escape to put it back.`,
        );
      }
      return;
    }
    if (lifted?.key !== key) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      setArrangement(lifted.before);
      setLifted(null);
      setMessage(`${nameOf(key)} put back.`);
      return;
    }
    const step = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : null;
    if (step === null) return;
    event.preventDefault();
    const next = key.startsWith('group:')
      ? moveGroup(arrangement, key.slice('group:'.length), step)
      : moveLink(arrangement, key, step);
    if (next === arrangement) return;
    apply(next, `${nameOf(key)}: ${whereIs(next, key)}.`);
    focusHandle(key);
  };

  // Dragging: onto a link or group puts it just before; onto a group's links, last in the group.
  const startDrag = (event: DragEvent<HTMLElement>, key: string) => {
    event.stopPropagation();
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', nameOf(key));
    setDragged(key);
  };
  const endDrag = () => {
    setDragged(null);
    setOver(null);
  };
  const dropOn = (drop: MenuDrop) => {
    if (dragged === null) return;
    const key = dragged;
    const next = key.startsWith('group:')
      ? dropGroup(arrangement, key.slice('group:'.length), drop)
      : dropLink(arrangement, key, drop);
    endDrag();
    apply(next, `${nameOf(key)}: ${whereIs(next, key)}.`);
  };
  const zone = (id: string, drop: MenuDrop): DropZone =>
    dragged === null || dragged === id
      ? {}
      : {
          onDragOver: (event) => {
            event.preventDefault();
            event.stopPropagation();
            event.dataTransfer.dropEffect = 'move';
            if (over !== id) setOver(id);
          },
          onDragLeave: () => {
            if (over === id) setOver(null);
          },
          onDrop: (event) => {
            event.preventDefault();
            event.stopPropagation();
            dropOn(drop);
          },
        };

  const linkRow = (link: MenuLinkItem, inGroup: boolean): ReactNode => {
    const label = labelOf(link);
    return (
      <LinkRow
        key={link.key}
        id={`${uid}-${link.key}`}
        choice={choiceOf(link.key)}
        label={label}
        where={whereIs(arrangement, link.key)}
        hint={`${uid}-hint`}
        lifted={lifted?.key === link.key}
        dragging={dragged === link.key}
        target={over === link.key}
        busy={busy}
        canGroup={groups < MENU_LIMITS.groups}
        inGroup={inGroup}
        zone={zone(link.key, { before: link.key })}
        onKey={(event) => onHandleKey(event, link.key)}
        onBlur={() => {
          if (lifted?.key === link.key) setLifted(null);
        }}
        onDragStart={(event) => startDrag(event, link.key)}
        onDragEnd={endDrag}
        onRename={(name) =>
          apply(
            renameLink(arrangement, link.key, name, choiceOf(link.key).label),
            `${choiceOf(link.key).label} shows as “${name}”.`,
          )
        }
        onGroup={() => {
          const name = freshGroupName(arrangement);
          nextGroup.current += 1;
          const next = groupLink(arrangement, link.key, name, `new${nextGroup.current}`);
          if (next !== null) {
            apply(next, `${label} is in a new group, “${name}”. Rename the group with its name.`);
          }
        }}
        onHide={() => apply(hideLink(arrangement, link.key), `${label} hidden from the menu.`)}
      />
    );
  };

  const save = async () => {
    const result = await own.run(() =>
      onSave({
        opsVersion: 1,
        ops: [
          {
            op: 'arrangeMenu',
            menu: menu.name,
            profile: profileToSave(
              view,
              menu.name,
              profileOf(parts, arrangement),
              usualProfile(parts),
            ),
          },
        ],
      }),
    );
    if (result) setMessage(`Saved. ${menu.label} has this order in the draft.`);
  };

  return (
    <section className="ef-pane ef-menu" aria-labelledby={`${uid}-title`} data-testid="menu-editor">
      <div className="ef-pane__head">
        <h3 id={`${uid}-title`} className="ef-pane__title" data-screen-heading tabIndex={-1}>
          Arrange {menuName}
        </h3>
        <p className="ef-pane__note">
          Top to bottom here is left to right in the menu. Drag a link, or pick it up with Space and
          move it with the arrow keys. A group opens like More.
        </p>
      </div>

      {session.placement === 'drawer' && basis !== null ? (
        <div className="ef-inplace" data-testid="menu-in-place">
          <p className="ef-inplace__text">
            The menu behind Studio shows this order as you change it, only to you.
          </p>
          <button type="button" className="ef-button" onClick={drawerStore.peek}>
            <Icon name="eye" />
            See it in the menu
          </button>
        </div>
      ) : null}

      <p id={`${uid}-hint`} className="ef-visually-hidden">
        Press Space or Enter on a handle to pick a link or group up, then the up and down arrow keys
        to move it. Moving a link onto a group puts it in the group.
      </p>
      <ul className="ef-menu__list" aria-label={`Order of ${menuName}`}>
        {parts.leading.map((choice) => (
          <LockedRow key={choice.key} choice={choice} provider={session.words.provider} />
        ))}
        {arrangement.rows.map((row) =>
          row.kind === 'link' ? (
            linkRow(row, false)
          ) : (
            <li
              key={groupKey(row.id)}
              className={`ef-menu__groupbox${lifted?.key === groupKey(row.id) ? ' ef-menu__row--lifted' : ''}${over === groupKey(row.id) ? ' ef-menu__row--target' : ''}`}
              data-testid="menu-group"
              draggable={!busy}
              onDragStart={(event) => startDrag(event, groupKey(row.id))}
              onDragEnd={endDrag}
              {...zone(groupKey(row.id), { before: groupKey(row.id) })}
            >
              <div className="ef-menu__grouphead">
                <Handle
                  id={`${uid}-${groupKey(row.id)}`}
                  label={`Move the group “${row.name}”, ${whereIs(arrangement, groupKey(row.id))}`}
                  hint={`${uid}-hint`}
                  lifted={lifted?.key === groupKey(row.id)}
                  onKey={(event) => onHandleKey(event, groupKey(row.id))}
                  onBlur={() => {
                    if (lifted?.key === groupKey(row.id)) setLifted(null);
                  }}
                />
                <span className="ef-menu__text">
                  <InlineName
                    value={row.name}
                    what={`the group “${row.name}”`}
                    disabled={busy}
                    maxLength={MENU_LIMITS.label}
                    className="ef-menu__rename"
                    onRename={(name) =>
                      apply(renameGroup(arrangement, row.id, name), `The group is now “${name}”.`)
                    }
                  />
                  <span className="ef-menu__note">
                    A menu of {row.links.length} {row.links.length === 1 ? 'link' : 'links'}
                  </span>
                </span>
                <button
                  type="button"
                  className="ef-button ef-button--quiet ef-menu__group"
                  disabled={busy}
                  onClick={() =>
                    apply(
                      ungroup(arrangement, row.id),
                      `“${row.name}” taken apart: its links are back in the menu.`,
                    )
                  }
                >
                  Ungroup
                </button>
              </div>
              <ul
                className={`ef-menu__members${over === `into:${row.id}` ? ' ef-menu__members--target' : ''}`}
                aria-label={`In “${row.name}”`}
                {...zone(`into:${row.id}`, { into: row.id })}
              >
                {row.links.map((link) => linkRow(link, true))}
              </ul>
            </li>
          ),
        )}
        <MenuDropLine
          active={over === 'end'}
          visible={dragged !== null}
          label="Put it last"
          {...zone('end', { end: true })}
        />
        {parts.trailing.map((choice) => (
          <LockedRow key={choice.key} choice={choice} provider={session.words.provider} />
        ))}
      </ul>

      {arrangement.hidden.length > 0 ? (
        <div className="ef-region__tray" data-testid="menu-hidden">
          <h4 className="ef-region__tray-title">Hidden from the menu</h4>
          <p className="ef-region__tray-note">
            Hiding a link only changes the menu. Its page still opens for everyone the app allows.
          </p>
          <ul className="ef-region__chips">
            {arrangement.hidden.map((key) => (
              <li key={key} className="ef-region__chip">
                <span>{choiceOf(key).label}</span>
                <button
                  type="button"
                  className="ef-button ef-button--quiet"
                  aria-label={`Show ${choiceOf(key).label} in the menu`}
                  disabled={busy}
                  onClick={() =>
                    apply(showLink(arrangement, key), `${choiceOf(key).label} shown, last.`)
                  }
                >
                  <Icon name="eye" />
                  Show
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <EditRefusal refusal={dirty ? own.refusal : null} testId="menu-refused" onReload={onReload} />

      {problems.length > 0 ? (
        <div className="ef-notice ef-notice--danger" role="alert" data-testid="menu-problems">
          {problems.map((problem) => (
            <p key={problem}>{problem}</p>
          ))}
        </div>
      ) : null}

      <div className="ef-region__footer">
        <button
          type="button"
          className="ef-button ef-button--primary"
          disabled={busy || !dirty || problems.length > 0}
          data-testid="menu-save"
          onClick={() => void save()}
        >
          {busy ? 'Saving…' : 'Save menu'}
        </button>
        {dirty ? (
          <button
            type="button"
            className="ef-button ef-button--quiet"
            disabled={busy}
            onClick={() => apply(saved, 'Back to the saved menu.')}
          >
            Discard changes
          </button>
        ) : null}
        {!usual ? (
          <button
            type="button"
            className="ef-button ef-button--quiet"
            disabled={busy}
            onClick={() =>
              apply(usualArrangement(parts), `Back to the usual order of ${menuName}.`)
            }
          >
            Usual order
          </button>
        ) : null}
        <p className="ef-region__state" data-testid="menu-state">
          {dirty
            ? 'Not saved yet'
            : view.draft
              ? `Saved in draft ${view.draft.version}`
              : 'The usual order'}
        </p>
      </div>
      <p className="ef-visually-hidden" aria-live="polite" data-testid="menu-announce">
        {message}
      </p>
    </section>
  );
}
