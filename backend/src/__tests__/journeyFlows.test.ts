import { describe, expect, it, vi } from 'vitest';
import { buildJourneyFlows } from '../services/journeyFlows.js';
import * as nativeArtifacts from '../services/nativeArtifactProcessing.js';

const session = (id: string, screensVisited: string[], replayAvailable = false) => ({
    id, screensVisited, replayAvailable,
    crashCount: 0, anrCount: 0, rageTapCount: 0, apiErrorCount: 0, apiTotalCount: 0, apiAvgResponseMs: 0,
});

describe('journey flow aggregation', () => {
    it('preserves metrics, tied rankings and preferred replay samples with native fallback', async () => {
        const sessions = Array.from({ length: 55 }, (_, flow) => Array.from({ length: 40 }, (_, index) => ({
            ...session(`r${flow}-${index % 8}`, ['Home', `Details ${flow}`], index >= 3),
            crashCount: flow === 4 && index === 0 ? 1 : 0,
            apiErrorCount: 1,
            apiTotalCount: 20,
            apiAvgResponseMs: 25.5,
        }))).flat();
        const binding = nativeArtifacts.getNativeJourneyFlowAggregation();
        const getter = vi.spyOn(nativeArtifacts, 'getNativeJourneyFlowAggregation').mockReturnValue(undefined);
        try {
            const expected = await buildJourneyFlows(sessions);
            expect(expected.map((flow) => flow.to)).toEqual(Array.from({ length: 50 }, (_, index) => `Details ${index}`));
            expect(expected[0]).toMatchObject({
                from: 'Home',
                count: 40,
                apiErrors: 40,
                apiErrorRate: 5,
                avgApiLatencyMs: 26,
                health: 'healthy',
                replayCount: 37,
                sampleSessionIds: ['r0-3', 'r0-4', 'r0-5', 'r0-6', 'r0-7', 'r0-0'],
            });
            expect(expected[4]).toMatchObject({ crashCount: 1, health: 'problematic' });

            if (binding) {
                const wrapped = vi.fn(binding);
                getter.mockReturnValue(wrapped);
                expect(await buildJourneyFlows(sessions)).toEqual(expected);
                expect(wrapped).toHaveBeenCalledOnce();
                expect(await wrapped.mock.results[0].value).toHaveLength(50);
            }

            getter.mockReturnValue(() => Promise.reject(new Error('native test failure')));
            expect(await buildJourneyFlows(sessions)).toEqual(expected);
        } finally {
            getter.mockRestore();
        }
    });

    it('retains the legacy grouping for screen names containing arrows', async () => {
        const sessions = Array.from({ length: 2_048 }, (_, index) => (
            session(String(index), index % 2 ? ['A→B', 'C'] : ['A', 'B→C'], index % 2 === 1)
        ));
        const aggregate = vi.fn();
        const getter = vi.spyOn(nativeArtifacts, 'getNativeJourneyFlowAggregation').mockReturnValue(aggregate);
        try {
            const result = await buildJourneyFlows(sessions);
            expect(aggregate).not.toHaveBeenCalled();
            expect(result).toHaveLength(1);
            expect(result[0]).toMatchObject({
                from: 'A', to: 'B', count: 2_048, replayCount: 1_024, sampleSessionIds: ['1', '3', '5', '7', '9', '11'],
            });
        } finally {
            getter.mockRestore();
        }
    });
});
