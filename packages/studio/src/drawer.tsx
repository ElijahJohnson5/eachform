'use client';

// Drawer mode: Studio slides in from the right over the host app, opened by a launcher anywhere
// on the page. It is a modal dialog: focus moves in and stays in, Escape closes it, focus goes
// back to what opened it. Its width is the person's to set and is remembered. Studio stays
// mounted (hidden) after the first open, so closing and reopening keeps the conversation.

import { useEffect, useId, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, PointerEvent, ReactNode } from 'react';

import { StudioApp } from './app.tsx';
import { StudioConfigContext } from './config.tsx';
import { rememberWidth, rememberedWidth } from './storage.ts';
import { drawerStore, useDrawerState } from './store.ts';
import type { StudioEntry } from './store.ts';
import { DEFAULT_ENDPOINT, useStudioFrame } from './studio.tsx';
import type { StudioOptions } from './studio.tsx';
import { trapTab } from './ui.tsx';

export const MIN_WIDTH = 360;
const MAX_WIDTH = 960;
const DEFAULT_WIDTH = 560;
const STEP = 16;
const BIG_STEP = 64;

/** The widest the drawer may be in this window. */
function maxWidth(): number {
  return typeof window === 'undefined'
    ? MAX_WIDTH
    : Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.floor(window.innerWidth * 0.92)));
}

export function clampWidth(width: number): number {
  return Math.round(Math.min(maxWidth(), Math.max(MIN_WIDTH, width)));
}

function widthStyle(width: number): CSSProperties {
  const style: CSSProperties & { readonly '--ef-drawer-width': string } = {
    '--ef-drawer-width': `${width}px`,
  };
  return style;
}

export type EachformStudioDrawerProps = StudioOptions;

/** Studio in a drawer over the host app; open it with `<StudioLauncher>` or `useStudio()`. */
export function EachformStudioDrawer(props: EachformStudioDrawerProps): ReactNode {
  const titleId = useId();
  const { config, theme, title } = useStudioFrame(props);
  const { open, entry, openings, peeking } = useDrawerState();
  const back = useRef<HTMLButtonElement>(null);
  const [shown, setShown] = useState(false);
  const [width, setWidth] = useState(DEFAULT_WIDTH);
  const panel = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const [opened, setOpened] = useState<StudioEntry>({});

  useEffect(() => drawerStore.mount(), []);
  useEffect(() => {
    const remembered = rememberedWidth();
    if (remembered !== null) setWidth(clampWidth(remembered));
  }, []);

  useEffect(() => {
    if (!open) return;
    setShown(true);
    setOpened(entry);
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }, [open, openings]);

  // Focus moves to the title once the panel is rendered (the first opening mounts it). A new
  // `open()` while open re-focuses and takes the new entry.
  // Stepping aside moves focus to "Back to Studio"; coming back, to the title again.
  useEffect(() => {
    if (!open || !shown) return undefined;
    const frame = requestAnimationFrame(() => {
      if (peeking) back.current?.focus();
      else (document.getElementById(titleId) ?? panel.current)?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [open, shown, openings, peeking]);

  // Escape closes the drawer wherever focus is on the page. A dialog inside Studio handles its
  // own Escape first and stops it there.
  useEffect(() => {
    if (!open) return undefined;
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      if (drawerStore.get().peeking) drawerStore.unpeek();
      else drawerStore.close();
    };
    document.addEventListener('keydown', onEscape);
    return () => document.removeEventListener('keydown', onEscape);
  }, [open]);

  useEffect(() => {
    if (open || !shown) return;
    const target = opener.current;
    opener.current = null;
    if (target?.isConnected) target.focus();
  }, [open, shown]);

  const resize = (next: number) => {
    const clamped = clampWidth(next);
    setWidth(clamped);
    rememberWidth(clamped);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (panel.current) trapTab(event, panel.current);
  };

  const onHandleKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? BIG_STEP : STEP;
    // The handle is on the drawer's left edge: left widens, right narrows.
    if (event.key === 'ArrowLeft') resize(width + step);
    else if (event.key === 'ArrowRight') resize(width - step);
    else if (event.key === 'Home') resize(MIN_WIDTH);
    else if (event.key === 'End') resize(maxWidth());
    else return;
    event.preventDefault();
  };

  const dragTo = (moved: globalThis.PointerEvent) => {
    setWidth(clampWidth(window.innerWidth - moved.clientX));
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    const move = dragTo;
    const up = (ended: globalThis.PointerEvent) => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('pointercancel', up);
      resize(window.innerWidth - ended.clientX);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
  };

  if (!shown) return null;
  return (
    <StudioConfigContext value={config}>
      {open && peeking ? (
        <div className="ef-root ef-peek" data-theme={theme} role="region" aria-label="Studio">
          <p className="ef-peek__text">
            <strong>Previewing your draft on this page.</strong> Nothing you do here is saved.
          </p>
          <button
            ref={back}
            type="button"
            className="ef-button ef-button--primary"
            onClick={drawerStore.unpeek}
          >
            Back to Studio
          </button>
        </div>
      ) : null}
      <div
        className="ef-root ef-drawer"
        data-theme={theme}
        data-open={open}
        hidden={!open || peeking}
      >
        <div className="ef-drawer__scrim" aria-hidden="true" onClick={drawerStore.close} />
        <div
          ref={panel}
          className="ef-drawer__panel"
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          data-testid="studio-drawer"
          tabIndex={-1}
          style={widthStyle(width)}
          onKeyDown={onKeyDown}
        >
          <div
            className="ef-drawer__handle"
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize Studio"
            aria-valuemin={MIN_WIDTH}
            aria-valuemax={maxWidth()}
            aria-valuenow={width}
            tabIndex={0}
            onKeyDown={onHandleKey}
            onPointerDown={onPointerDown}
          />
          <StudioApp
            endpoint={props.endpoint ?? DEFAULT_ENDPOINT}
            instance={props.instance}
            authoring={props.authoringFeatures}
            placement="drawer"
            entry={opened}
            title={title}
            titleId={titleId}
            onClose={drawerStore.close}
          />
        </div>
      </div>
    </StudioConfigContext>
  );
}

export interface StudioLauncherProps {
  /** The button's text. Default: "Customize". */
  readonly children?: ReactNode;
  /** The host surface the launcher sits on, passed to Studio as a hint. */
  readonly surface?: string;
  readonly context?: StudioEntry['context'];
  /** What the host calls the page, as it reads after "this" (`job page`). */
  readonly page?: string;
  /** A replaceable region on the page (E6), for "Rearrange this page". */
  readonly region?: string;
  /** A host menu (ADR-0041): Studio opens on arranging it. */
  readonly menu?: string;
  /** The feature whose page this is (a feature page), listed first under "On this page". */
  readonly feature?: string;
  /** The host's own class for the button, so it matches the host's buttons. */
  readonly className?: string;
}

/** A button that opens the Studio drawer; renders nothing where no drawer is mounted. */
export function StudioLauncher({
  children = 'Customize',
  surface,
  context,
  page,
  region,
  menu,
  feature,
  className,
}: StudioLauncherProps): ReactNode {
  const { mounted, open } = useDrawerState();
  if (!mounted) return null;
  return (
    <button
      type="button"
      className={className ?? 'ef-launcher'}
      aria-haspopup="dialog"
      aria-expanded={open}
      data-testid="studio-launcher"
      onClick={() =>
        drawerStore.open({
          ...(surface === undefined ? {} : { surface }),
          ...(context === undefined ? {} : { context }),
          ...(page === undefined ? {} : { page }),
          ...(region === undefined ? {} : { region }),
          ...(menu === undefined ? {} : { menu }),
          ...(feature === undefined ? {} : { feature }),
        })
      }
    >
      {children}
    </button>
  );
}
