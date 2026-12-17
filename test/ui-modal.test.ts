import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { createModalStack, focusAfterLoss } from '../ui/src/modal.js';

// ---- open dialogs are a stack: only the top one is live

const el = (name: string, inert = false) => ({ name, inert });

it('makes everything but the top dialog inert, and gives back only what it changed', () => {
  const stack = createModalStack<{ name: string; inert: boolean }>();
  const app = el('app');
  const already = el('already', true);
  const replay = el('replay');
  const body = [app, already, replay];
  const pop = stack.push(replay, body);
  expect(body.map((e) => e.inert)).toEqual([true, true, false]);
  expect(stack.isTop(replay)).toBe(true);
  pop();
  // what was inert before the dialog stays inert after it
  expect(body.map((e) => e.inert)).toEqual([false, true, false]);
  expect(stack.isTop(replay)).toBe(false);
});

it('keeps the app inert until the last of two stacked dialogs closes, whichever closes first', () => {
  const stack = createModalStack<{ name: string; inert: boolean }>();
  const app = el('app');
  const replay = el('replay');
  const goTo = el('goto');
  const body = [app, replay, goTo];
  const popReplay = stack.push(replay, body);
  const popGoTo = stack.push(goTo, body);
  // the lower dialog is inert under the top one, and only the top one hears Escape
  expect(body.map((e) => e.inert)).toEqual([true, true, false]);
  expect([stack.isTop(replay), stack.isTop(goTo)]).toEqual([false, true]);
  // the lower one goes first (Back to another address): the app stays inert under "Go to"
  popReplay();
  expect(app.inert).toBe(true);
  expect(goTo.inert).toBe(false);
  expect(stack.isTop(goTo)).toBe(true);
  popGoTo();
  expect(app.inert).toBe(false);

  // the usual order: the top one closes, and the one under it is live again
  const popA = stack.push(replay, body);
  const popB = stack.push(goTo, body);
  popB();
  expect([app.inert, replay.inert]).toEqual([true, false]);
  expect(stack.isTop(replay)).toBe(true);
  popA();
  expect(body.map((e) => e.inert)).toEqual([false, false, false]);
});

// ---- focus that falls out of the dialog comes back to a control in it, never to Cancel

it('puts the focus on the control now where the lost one was, or the last one before it', () => {
  const controls = ['model', 'remove', 'add', 'select'];
  // "Remove" was at 1 and is gone: the control now at 1 takes the focus
  expect(focusAfterLoss(controls, 1)).toBe('remove');
  // the last control was disabled and left the list: the new last one
  expect(focusAfterLoss(controls.slice(0, 3), 3)).toBe('add');
  expect(focusAfterLoss(controls, -1)).toBe('model');
  expect(focusAfterLoss([], 2)).toBeNull();
});

it('never puts the focus on a control marked to be avoided, such as Cancel', () => {
  const avoid = (c: string) => c === 'cancel';
  // Estimate (the last control) was replaced by Run: Run, not Cancel before it
  expect(focusAfterLoss(['model', 'cancel', 'run'], 2, avoid)).toBe('run');
  // "Raise the cap" went away and Cancel moved into its place: the next control
  expect(focusAfterLoss(['model', 'cancel', 'run'], 1, avoid)).toBe('run');
  // nothing after it: the one before
  expect(focusAfterLoss(['model', 'select', 'cancel'], 2, avoid)).toBe('select');
  // only Cancel left: no control, and the dialog itself takes the focus
  expect(focusAfterLoss(['cancel'], 0, avoid)).toBeNull();
});

// ---- the "more" menu floats free of the top bar, which scrolls sideways on a narrow screen

it('places the menu from its button, outside any scroller, inside the window, and closes it on scroll and resize', async () => {
  const css = await readFile('ui/src/styles/components.css', 'utf8');
  const pop = css.match(/\.menu-pop\s*\{([^}]*)\}/)?.[1] ?? '';
  // fixed, so no scrolling ancestor clips it; placed from the button's box by the browser,
  // since the code may set no style; and moved to fit when the window is too small
  expect(pop).toMatch(/position:\s*fixed/);
  expect(pop).toMatch(/position-anchor:\s*--more/);
  expect(pop).toMatch(/position-try-fallbacks:/);
  expect(css).toMatch(/\.menu > button\s*\{[^}]*anchor-name:\s*--more/);
  const src = await readFile('ui/src/components/Menu.tsx', 'utf8');
  expect(src).toMatch(/addEventListener\('scroll',[^)]*true\)/);
  expect(src).toMatch(/addEventListener\('resize'/);
});

it('keeps the menu whole in a browser without anchor positioning, where the top bar scrolls on a narrow screen', async () => {
  const css = await readFile('ui/src/styles/components.css', 'utf8');
  const fallback = css.slice(css.indexOf('@supports not (anchor-name: --more)'));
  expect(fallback.length).toBeGreaterThan(0);
  // at 900 px and below the top bar scrolls sideways and would clip a menu placed inside it,
  // so there the menu is fixed to the window: across the bottom, above the status bar
  const narrow = fallback.match(/@media \(max-width: 900px\)\s*\{\s*\.menu-pop\s*\{([^}]*)\}/)?.[1] ?? '';
  expect(narrow).toMatch(/position:\s*fixed/);
  expect(narrow).toMatch(/left:\s*8px/);
  expect(narrow).toMatch(/right:\s*8px/);
  expect(narrow).toMatch(/bottom:\s*32px/);
  expect(narrow).toMatch(/top:\s*auto/);
});

it('gives the focus back to the More button before running a menu item, so a dialog it opens returns there', async () => {
  const src = await readFile('ui/src/components/Menu.tsx', 'utf8');
  const click = src.match(/onClick=\{\(\) => \{([^}]*)\}\}/)?.[1] ?? '';
  expect(click.indexOf('button.current?.focus()')).toBeGreaterThanOrEqual(0);
  expect(click.indexOf('button.current?.focus()')).toBeLessThan(click.indexOf('item.onSelect()'));
});

// ---- the wiring, which needs a browser to run, is checked where it is written

it('wires the dialog so that focus cannot leave it and Escape closes only the top one', async () => {
  const src = await readFile('ui/src/components/Dialog.tsx', 'utf8');
  // drawn at the end of the body, so the app beside it can be made inert
  expect(src).toMatch(/createPortal\(/);
  expect(src).toMatch(/modals\.push\([^,]+,\s*document\.body\.children/);
  // Escape is heard wherever the focus is, and closes the top dialog only
  expect(src).toMatch(/document\.addEventListener\('keydown'/);
  expect(src).toMatch(/event\.key !== 'Escape'[^\n]*!modals\.isTop\(/);
  // focus that lands outside, or on a control that went away or was disabled, is brought back, never to Cancel
  expect(src).toMatch(/document\.addEventListener\('focusin'/);
  expect(src).toMatch(/focusAfterLoss\(.*data-avoid-focus/);
  // and on closing, the focus goes back to what opened it
  expect(src).toMatch(/before\?\.focus\(\)/);
});
