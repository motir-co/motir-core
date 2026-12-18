// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, screen } from '@testing-library/react';
import { fireEvent } from '@testing-library/dom';
import { renderWithIntl as render } from '../helpers/renderWithIntl';
import { PlanningCanvas, type CanvasNode } from '@/components/planning/PlanningCanvas';

// MOTIR-12970 — the canvas refits the whole level as cards land (opt-in `autoFit`),
// and stops for good the moment the person takes the view.

const viewport = { width: 1000, height: 600 };
let reduced = false;

beforeEach(() => {
  reduced = false;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    () => ({ ...viewport, x: 0, y: 0, top: 0, left: 0, right: 1000, bottom: 600 }) as DOMRect,
  );
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private cb: (entries: unknown[]) => void) {}
      observe() {
        this.cb([]);
      }
      disconnect() {}
      unobserve() {}
    },
  );
  vi.stubGlobal('matchMedia', (q: string) => ({
    matches: reduced && q.includes('reduce'),
    media: q,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  }));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const near: CanvasNode[] = [
  { id: 'a', x: 0, y: 0 },
  { id: 'b', x: 400, y: 0 },
];
const far: CanvasNode[] = [...near, { id: 'c', x: 4000, y: 3000 }];
const renderNode = (n: CanvasNode) => <div>Node {n.id}</div>;
const scaleOf = () =>
  Number(/scale\(([\d.]+)\)/.exec(screen.getByTestId('canvas-world').style.transform)?.[1]);
const txOf = () =>
  Number(/translate\((-?[\d.]+)px/.exec(screen.getByTestId('canvas-world').style.transform)?.[1]);

function mount(props: { autoFit?: boolean; onViewTaken?: () => void; nodes?: CanvasNode[] }) {
  const { nodes = near, ...rest } = props;
  const view = render(
    <PlanningCanvas nodes={nodes} edges={[]} renderNode={renderNode} {...rest} />,
  );
  return {
    more: (next: CanvasNode[], over: Partial<Parameters<typeof mount>[0]> = {}) =>
      view.rerender(
        <PlanningCanvas nodes={next} edges={[]} renderNode={renderNode} {...rest} {...over} />,
      ),
  };
}

describe('PlanningCanvas autoFit', () => {
  it('refits to the whole level when a card lands outside the view', () => {
    const c = mount({ autoFit: true });
    const before = scaleOf();
    c.more(far);
    expect(scaleOf()).toBeLessThan(before);
  });

  it('also refits when a card MOVES', () => {
    const c = mount({ autoFit: true, nodes: far });
    const before = scaleOf();
    c.more([...near, { id: 'c', x: 800, y: 100 }]);
    expect(scaleOf()).toBeGreaterThan(before);
  });

  it('does nothing without autoFit: today’s once-only fit', () => {
    const c = mount({});
    const before = scaleOf();
    c.more(far);
    expect(scaleOf()).toBe(before);
  });

  it('leaves the arrival centring alone until a card lands after it', () => {
    const c = mount({ autoFit: true, nodes: far });
    // First draw is the plain fit; re-rendering the SAME cells refits nothing.
    const before = scaleOf();
    const tx = txOf();
    c.more([...far]);
    expect(scaleOf()).toBe(before);
    expect(txOf()).toBe(tx);
  });

  it.each([
    ['the + button', () => fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))],
    ['the − button', () => fireEvent.click(screen.getByRole('button', { name: 'Zoom out' }))],
    ['fit to view', () => fireEvent.click(screen.getByRole('button', { name: /fit/i }))],
    ['the + key', () => fireEvent.keyDown(screen.getByRole('application'), { key: '+' })],
    [
      'an arrow key',
      () => fireEvent.keyDown(screen.getByRole('application'), { key: 'ArrowLeft' }),
    ],
    ['the wheel', () => fireEvent.wheel(screen.getByRole('application'), { deltaY: -100 })],
  ])('%s is the person taking the view: reported once, and no refit after', (_n, act) => {
    const onViewTaken = vi.fn();
    const c = mount({ autoFit: true, onViewTaken });
    act();
    expect(onViewTaken).toHaveBeenCalled();
    // The host turns autoFit off; the canvas also must not refit on its own state.
    c.more(far, { autoFit: false });
    const after = scaleOf();
    c.more([...far, { id: 'd', x: 9000, y: 9000 }], { autoFit: false });
    expect(scaleOf()).toBe(after);
  });

  it('a pan reports the view as taken, once, when it moves past the slop', () => {
    const onViewTaken = vi.fn();
    mount({ autoFit: true, onViewTaken });
    const vp = screen.getByRole('application');
    vp.setPointerCapture = () => {};
    vp.releasePointerCapture = () => {};
    fireEvent.pointerDown(vp, { clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerMove(vp, { clientX: 12, clientY: 10, pointerId: 1 });
    expect(onViewTaken).not.toHaveBeenCalled();
    fireEvent.pointerMove(vp, { clientX: 60, clientY: 40, pointerId: 1 });
    fireEvent.pointerMove(vp, { clientX: 90, clientY: 60, pointerId: 1 });
    fireEvent.pointerUp(vp, { clientX: 90, clientY: 60, pointerId: 1 });
    expect(onViewTaken).toHaveBeenCalledTimes(1);
  });

  it('a click that selects a card is not the person taking the view', () => {
    const onViewTaken = vi.fn();
    const onNodeActivate = vi.fn();
    render(
      <PlanningCanvas
        nodes={near}
        edges={[]}
        renderNode={renderNode}
        autoFit
        onViewTaken={onViewTaken}
        onNodeActivate={onNodeActivate}
      />,
    );
    const node = document.querySelector('[data-node-id="a"]') as HTMLElement;
    const vp = screen.getByRole('application');
    vp.setPointerCapture = () => {};
    vp.releasePointerCapture = () => {};
    fireEvent.pointerDown(node, { clientX: 5, clientY: 5, pointerId: 1 });
    fireEvent.pointerUp(node, { clientX: 5, clientY: 5, pointerId: 1 });
    expect(onNodeActivate).toHaveBeenCalledWith('a');
    expect(onViewTaken).not.toHaveBeenCalled();
  });

  it('the refit glides, and changes the view at once under reduced motion', () => {
    const c = mount({ autoFit: true });
    c.more(far);
    expect(screen.getByTestId('canvas-world').style.transition).toContain('transform');
    cleanup();
    reduced = true;
    const r = mount({ autoFit: true });
    r.more(far);
    expect(screen.getByTestId('canvas-world').style.transition).toBe('');
  });
});
