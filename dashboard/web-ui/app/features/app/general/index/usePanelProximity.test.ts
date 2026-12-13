import { afterEach, expect, it, vi } from 'vitest';
import { observePanel } from './usePanelProximity';

afterEach(() => vi.unstubAllGlobals());

it('waits for proximity and ignores repeated or cancelled notifications', () => {
    const callbacks: ((entries: { isIntersecting: boolean }[]) => void)[] = [];
    const observe = vi.fn();
    const disconnect = vi.fn();
    vi.stubGlobal('IntersectionObserver', class {
        observe = observe;
        disconnect = disconnect;
        constructor(callback: typeof callbacks[number]) { callbacks.push(callback); }
    });
    const activate = vi.fn();
    const node = {} as HTMLElement;
    const cancel = observePanel(node, activate);
    expect(observe).toHaveBeenCalledWith(node);
    callbacks[0]([{ isIntersecting: false }]);
    expect(activate).not.toHaveBeenCalled();
    cancel?.();
    callbacks[0]([{ isIntersecting: true }]);
    expect(activate).not.toHaveBeenCalled();
    observePanel(node, activate);
    callbacks[1]([{ isIntersecting: true }]);
    callbacks[1]([{ isIntersecting: true }]);
    expect(activate).toHaveBeenCalledTimes(1);
    expect(disconnect).toHaveBeenCalledTimes(2);
});

it('loads without scrolling when intersection observation is unsupported', () => {
    vi.stubGlobal('IntersectionObserver', undefined);
    const activate = vi.fn();
    observePanel({} as HTMLElement, activate);
    expect(activate).toHaveBeenCalledOnce();
});
