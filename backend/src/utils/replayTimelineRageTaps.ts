import { getNativeTimelineRageTapInference } from '../services/nativeArtifactProcessing.js';
import { isGameplayTelemetryEvent } from './gameplayIntervals.js';
import {
    getFirstTouchPointFromTelemetryEvent,
    getFrustrationTapKind,
    isKeyboardAreaTelemetryEvent,
    MOBILE_RAGE_TAP_RADIUS_PX,
    MOBILE_RAGE_TAP_THRESHOLD,
    MOBILE_RAGE_TAP_WINDOW_MS,
    registerTapForMobileRageInference,
    type MobileTapPoint,
} from './mobileFrustration.js';

const NATIVE_MIN_COMMANDS = 1024;
const COMMAND_FIELDS = 5;

type RageTapCommand =
    | { kind: 'reset' }
    | { kind: 'tap' | 'explicit'; eventIndex: number; point: MobileTapPoint };

export interface NormalizedTimelineEvent {
    [key: string]: any;
    id: string;
    type: string;
    /** Epoch milliseconds. */
    timestamp: number;
    payload: any;
    properties: any | null;
    gestureType: string | null;
    targetLabel: string | null;
    touches: any[] | null;
    frustrationKind: string | null;
    screen: string | null;
}

function isTapLikeTimelineEvent(event: any): boolean {
    const type = (event?.type || '').toString().toLowerCase();
    const gestureType = (event?.gestureType || event?.properties?.gestureType || event?.payload?.gestureType || '').toString().toLowerCase();

    return (type === 'touch' || type === 'tap' || type === 'click' || type === 'gesture') &&
        (gestureType === 'tap' || gestureType === 'single_tap' || gestureType === 'double_tap');
}


function collectCommands(events: NormalizedTimelineEvent[]): RageTapCommand[] {
    const commands: RageTapCommand[] = [];
    for (const [eventIndex, event] of events.entries()) {
        const frustrationKind = getFrustrationTapKind(event);
        if (frustrationKind) {
            const point = frustrationKind === 'rage_tap' ? getFirstTouchPointFromTelemetryEvent(event) : null;
            commands.push(point ? { kind: 'explicit', eventIndex, point } : { kind: 'reset' });
            continue;
        }
        if (!isTapLikeTimelineEvent(event)) continue;
        if (event?.rageEligible === false || event?.properties?.rageEligible === false
            || event?.payload?.rageEligible === false || isGameplayTelemetryEvent(event)
            || isKeyboardAreaTelemetryEvent(event)) {
            commands.push({ kind: 'reset' });
            continue;
        }
        const point = getFirstTouchPointFromTelemetryEvent(event);
        if (point) commands.push({ kind: 'tap', eventIndex, point });
    }
    return commands;
}

function hasExplicitMarker(explicit: MobileTapPoint[], tap: MobileTapPoint): boolean {
    // A touch may override its enclosing event's timestamp.
    let start = 0;
    let end = explicit.length;
    while (start < end) {
        const middle = Math.floor((start + end) / 2);
        if (tap.timestamp - explicit[middle].timestamp > MOBILE_RAGE_TAP_WINDOW_MS) {
            start = middle + 1;
        } else {
            end = middle;
        }
    }
    for (let index = start; index < explicit.length; index++) {
        const point = explicit[index];
        if (point.timestamp - tap.timestamp > MOBILE_RAGE_TAP_WINDOW_MS) break;
        if (Math.hypot(point.x - tap.x, point.y - tap.y) <= MOBILE_RAGE_TAP_RADIUS_PX) return true;
    }
    return false;
}

function inferWithJavaScript(commands: RageTapCommand[]): number[] {
    const explicit = commands
        .flatMap((command) => command.kind === 'explicit' ? [command.point] : [])
        .sort((left, right) => left.timestamp - right.timestamp);
    const recent: MobileTapPoint[] = [];
    const inferred: number[] = [];
    for (const command of commands) {
        if (command.kind !== 'tap') {
            recent.length = 0;
            continue;
        }
        const tap = command.point;
        if (!registerTapForMobileRageInference(recent, tap)) continue;
        if (!hasExplicitMarker(explicit, tap)) inferred.push(command.eventIndex);
    }
    return inferred;
}

function inferWithRust(commands: RageTapCommand[]): Uint32Array | null | undefined {
    if (commands.length < NATIVE_MIN_COMMANDS || process.env.RJ_NATIVE_TIMELINE_RAGE === 'false') return undefined;
    const infer = getNativeTimelineRageTapInference();
    if (!infer) return undefined;

    const packed = new Float64Array(commands.length * COMMAND_FIELDS);
    for (const [index, command] of commands.entries()) {
        if (command.kind === 'reset') continue;
        const offset = index * COMMAND_FIELDS;
        packed[offset] = command.kind === 'tap' ? 1 : 2;
        packed[offset + 1] = command.eventIndex;
        packed[offset + 2] = command.point.timestamp;
        packed[offset + 3] = command.point.x;
        packed[offset + 4] = command.point.y;
    }
    try {
        return infer(
            packed,
            MOBILE_RAGE_TAP_WINDOW_MS,
            MOBILE_RAGE_TAP_RADIUS_PX,
            MOBILE_RAGE_TAP_THRESHOLD,
            (dx, dy) => Math.hypot(dx, dy) <= MOBILE_RAGE_TAP_RADIUS_PX,
        );
    } catch {
        return undefined;
    }
}

/** Infer legacy tap clusters unless the artifact already contains a matching SDK marker. */
export function synthesizeTimelineRageTaps(events: NormalizedTimelineEvent[]): NormalizedTimelineEvent[] {
    const commands = collectCommands(events);
    const indices = inferWithRust(commands) ?? inferWithJavaScript(commands);
    const synthetic: NormalizedTimelineEvent[] = [];
    for (const index of indices) {
        const event = events[index];
        const tap = getFirstTouchPointFromTelemetryEvent(event);
        if (!tap) continue;
        synthetic.push({
            ...event,
            id: `inferred_rage_${event.id || synthetic.length}_${tap.timestamp}`,
            type: 'rage_tap',
            name: event.name || 'Rage Tap',
            gestureType: 'rage_tap',
            frustrationKind: 'rage_tap',
            x: tap.x,
            y: tap.y,
            count: MOBILE_RAGE_TAP_THRESHOLD,
            touches: [{ x: tap.x, y: tap.y, timestamp: tap.timestamp }],
            timestamp: tap.timestamp,
            properties: {
                ...(event.properties || {}),
                inferred: true,
                compatibility: 'mobile_tap_cluster',
                gestureType: 'rage_tap',
                frustrationKind: 'rage_tap',
                count: MOBILE_RAGE_TAP_THRESHOLD,
            },
        });
    }
    return synthetic;
}
