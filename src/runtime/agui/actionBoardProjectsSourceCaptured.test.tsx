// @vitest-environment jsdom
// Owner review witness (copied verbatim): the projects source reads the runtime
// it captured (two simultaneous providers; a later global installation), and
// keeps the replacement and unmount fences.
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { LensRuntimeProvider, installLensRuntime } from '../LensRuntimeProvider';
import { createTestRuntime } from '../implementations/testRuntime';
import { useActionBoardProjects } from '@/ui/extensions/action-board/actionBoardProjectsSource';
import { LENS_PROJECTS_REFRESH_EVENT } from '@/lib/protocol';

afterEach(cleanup);
function Probe({ id = 'projects' }: { id?: string }) {
  const result = useActionBoardProjects();
  return <div data-testid={id}>{result.projects.map(p => p.name).join(',')} / {result.status.state}</div>;
}
function runtimeFor(name: string) {
  const list = vi.fn(async () => ({ projects: [{ id: name, name }] }));
  return { runtime: createTestRuntime({ projects: { list } as any }), list };
}

it('reads the captured source in two simultaneous providers', async () => {
  const a = runtimeFor('A');
  const b = runtimeFor('B');
  render(<>
    <LensRuntimeProvider runtime={a.runtime}><Probe id="a" /></LensRuntimeProvider>
    <LensRuntimeProvider runtime={b.runtime}><Probe id="b" /></LensRuntimeProvider>
  </>);
  await act(async () => {});
  expect(screen.getByTestId('a').textContent).toBe('A / current');
  expect(screen.getByTestId('b').textContent).toBe('B / current');
  expect(a.list).toHaveBeenCalledTimes(1);
  expect(b.list).toHaveBeenCalledTimes(1);
});

it('keeps the captured provider on refresh after global installation changes', async () => {
  const a = runtimeFor('A');
  const b = runtimeFor('B');
  render(<LensRuntimeProvider runtime={a.runtime}><Probe /></LensRuntimeProvider>);
  await act(async () => {});
  expect(screen.getByTestId('projects').textContent).toBe('A / current');
  installLensRuntime(b.runtime);
  await act(async () => { window.dispatchEvent(new Event(LENS_PROJECTS_REFRESH_EVENT)); });
  expect(screen.getByTestId('projects').textContent).toBe('A / current');
  expect(a.list).toHaveBeenCalledTimes(2);
  expect(b.list).not.toHaveBeenCalled();
});

it('drops a replaced source read and loads the replacement', async () => {
  let finish!: (v: any) => void;
  const list = vi.fn(() => new Promise<any>(resolve => { finish = resolve; }));
  const a = createTestRuntime({ projects: { list } as any });
  const b = runtimeFor('B');
  const view = render(<LensRuntimeProvider runtime={a}><Probe /></LensRuntimeProvider>);
  view.rerender(<LensRuntimeProvider runtime={b.runtime}><Probe /></LensRuntimeProvider>);
  await act(async () => { finish({ projects: [{ id: 'a', name: 'A' }] }); });
  expect(screen.getByTestId('projects').textContent).toBe('B / current');
  expect(b.list).toHaveBeenCalledTimes(1);
});

it('drops a held read and its queued trailing read after unmount', async () => {
  let finish!: (v: any) => void;
  const list = vi.fn(() => new Promise<any>(resolve => { finish = resolve; }));
  const runtime = createTestRuntime({ projects: { list } as any });
  const view = render(<LensRuntimeProvider runtime={runtime}><Probe /></LensRuntimeProvider>);
  act(() => { window.dispatchEvent(new Event(LENS_PROJECTS_REFRESH_EVENT)); });
  view.unmount();
  await act(async () => { finish({ projects: [{ id: 'a', name: 'Retired' }] }); });
  act(() => { window.dispatchEvent(new Event(LENS_PROJECTS_REFRESH_EVENT)); });
  expect(list).toHaveBeenCalledTimes(1);
});
