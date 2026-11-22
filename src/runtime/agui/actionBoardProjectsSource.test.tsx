// @vitest-environment jsdom
// Owner review witness (copied verbatim): the Projects view's project source
// follows the runtime it was bound to; a replaced source's late answer is
// never published and the replacement reads at once.
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { LensRuntimeProvider } from '../LensRuntimeProvider';
import { createTestRuntime } from '../implementations/testRuntime';
import { useActionBoardProjects } from '@/ui/extensions/action-board/actionBoardProjectsSource';
import { LENS_PROJECTS_REFRESH_EVENT } from '@/lib/protocol';

afterEach(cleanup);

function Probe() {
  const result = useActionBoardProjects();
  return <div data-testid="projects">{result.projects.map(p => p.name).join(',')} / {result.status.state}</div>;
}

it('does not publish a replaced runtime project read', async () => {
  let finishA!: (v: any) => void;
  const listA = vi.fn(() => new Promise<any>(resolve => { finishA = resolve; }));
  const listB = vi.fn(async () => ({ projects: [{ id: 'b', name: 'Source B' }] }));
  const runtimeA = createTestRuntime({ projects: { list: listA } as any });
  const runtimeB = createTestRuntime({ projects: { list: listB } as any });
  const view = render(<LensRuntimeProvider runtime={runtimeA}><Probe /></LensRuntimeProvider>);
  expect(listA).toHaveBeenCalledTimes(1);
  view.rerender(<LensRuntimeProvider runtime={runtimeB}><Probe /></LensRuntimeProvider>);
  await act(async () => { finishA({ projects: [{ id: 'a', name: 'Source A' }] }); });
  expect(screen.getByTestId('projects').textContent).not.toContain('Source A');
  expect(listB).toHaveBeenCalled();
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

it('coalesces a fixed-source event burst into one trailing read', async () => {
  let finish!: (v: any) => void;
  const list = vi.fn()
    .mockImplementationOnce(() => new Promise<any>(resolve => { finish = resolve; }))
    .mockResolvedValue({ projects: [{ id: 'a', name: 'Newest' }] });
  const runtime = createTestRuntime({ projects: { list } as any });
  render(<LensRuntimeProvider runtime={runtime}><Probe /></LensRuntimeProvider>);
  act(() => { for (let i = 0; i < 4; i++) window.dispatchEvent(new Event(LENS_PROJECTS_REFRESH_EVENT)); });
  expect(list).toHaveBeenCalledTimes(1);
  await act(async () => { finish({ projects: [{ id: 'a', name: 'Older' }] }); });
  expect(list).toHaveBeenCalledTimes(2);
  expect(screen.getByTestId('projects').textContent).toBe('Newest / current');
});
