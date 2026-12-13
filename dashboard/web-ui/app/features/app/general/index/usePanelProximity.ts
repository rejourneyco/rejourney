import { useEffect, useState } from 'react';

export function observePanel(node: HTMLElement, activate: () => void) {
    if (typeof IntersectionObserver === 'undefined') {
        activate();
        return;
    }
    let active = true;
    const disconnect = () => {
        active = false;
        observer.disconnect();
    };
    const observer = new IntersectionObserver(entries => {
        if (!active || !entries.some(entry => entry.isIntersecting)) return;
        disconnect();
        activate();
    }, { rootMargin: '600px 0px' });
    observer.observe(node);
    return disconnect;
}

// A callback ref also handles panels mounted after the initial dashboard loader.
// Once visited, keep the panel participating in filter changes and refreshes.
export function usePanelProximity(projectId?: string) {
    const [node, setNode] = useState<HTMLElement | null>(null);
    const [visited, setVisited] = useState<string>();
    const ready = !!projectId && visited === projectId;
    useEffect(() => {
        if (!node || !projectId || ready) return;
        return observePanel(node, () => setVisited(projectId));
    }, [node, projectId, ready]);
    return [setNode, ready] as const;
}
