import type { ReactNode } from 'react';
import * as React from 'react';
import { StrictMode } from 'react';
import type { Root } from 'react-dom/client';
import { createRoot } from 'react-dom/client';

/*
 * The little that these tests need from a testing library. A library would bring its own React,
 * and the tests run with several versions.
 */
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

type Act = typeof React.act;
const before = async () => (await import('react-dom/test-utils')) as unknown as { act: Act };

/** It has moved in React 18.3. */
export const act: Act = (React as { act?: Act }).act ?? (await before()).act;

const mounted = new Set<() => void>();

/** Removes everything that a test has left on the page. */
export function cleanup(): void {
  for (const unmount of mounted) unmount();
}

export function render(element: ReactNode, { strict = false } = {}) {
  const container = document.body.appendChild(document.createElement('div'));
  let root: Root;
  const show = (next: ReactNode) =>
    act(() => root.render(strict ? <StrictMode>{next}</StrictMode> : next));
  act(() => {
    root = createRoot(container);
  });
  show(element);
  const unmount = () => {
    if (!mounted.delete(unmount)) return;
    act(() => root.unmount());
    container.remove();
  };
  mounted.add(unmount);
  return { container, rerender: show, unmount };
}

/** Runs a hook inside of a component. `result.current` is what it returned last. */
export function renderHook<T, P = undefined>(hook: (props: P) => T, props?: P, strict = false) {
  const result = {} as { current: T };
  function Probe({ value }: { value: P }) {
    result.current = hook(value);
    return null;
  }
  const { rerender, unmount } = render(<Probe value={props as P} />, { strict });
  return { result, rerender: (next: P) => rerender(<Probe value={next} />), unmount };
}
