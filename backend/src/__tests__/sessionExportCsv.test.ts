import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { describe, expect, it, vi } from 'vitest';
import * as nativeArtifacts from '../services/nativeArtifactProcessing.js';
import {
    buildSessionExportCsvRow,
    createSessionExportDateTimeFormatters,
    encodeCsvRow,
    SESSION_EXPORT_CSV_HEADERS,
    streamSessionExportCsv,
} from '../services/sessionExportCsv.js';

function column(name: typeof SESSION_EXPORT_CSV_HEADERS[number]): number {
    return SESSION_EXPORT_CSV_HEADERS.indexOf(name);
}

describe('session export CSV', () => {
    it('keeps visible replay columns aligned with expanded metadata', () => {
        const row = buildSessionExportCsvRow({
            session: {
                id: 'session-1',
                userDisplayId: 'user-123',
                anonymousHash: 'anon-456',
                deviceModel: 'iPhone 15 Pro',
                appVersion: '2.1.1',
                osVersion: '26.3.1',
                status: 'ready',
                startedAt: new Date('2026-05-03T04:23:00.000Z'),
                geoCity: 'Chicago',
                geoCountry: 'United States',
                geoCountryCode: 'US',
            },
            metrics: {
                screensVisited: ['Index', 'Home', 'Community'],
                networkType: 'wifi',
                apiSuccessCount: 99,
                apiErrorCount: 1,
                apiTotalCount: 100,
                apiAvgResponseMs: 418.2,
                rageTapCount: 0,
                deadTapCount: 0,
                crashCount: 0,
                anrCount: 0,
                errorCount: 0,
                interactionScore: 49,
                appStartupTimeMs: 0,
            },
            presentation: {
                effectiveStatus: 'ready',
                isLiveIngest: false,
                isBackgroundProcessing: false,
                canOpenReplay: true,
            },
            durationSeconds: 16,
            successfulRecording: true,
            isFirstSession: false,
            visitorSessionNumber: 108,
            visitorFinalSessionNumber: 1,
            formatters: createSessionExportDateTimeFormatters('en-US', 'America/Chicago'),
        });

        expect(row).toHaveLength(SESSION_EXPORT_CSV_HEADERS.length);
        expect(row[column('Date')]).toBe('5/2/2026');
        expect(row[column('Time')]).toBe('11:23 PM');
        expect(row[column('Duration')]).toBe('0:16');
        expect(row[column('Screens')]).toBe('3');
        expect(row[column('API Avg (ms)')]).toBe('418');
        expect(row[column('API Errors')]).toBe('1');
        expect(row[column('Replay')]).toBe('Open Replay');
        expect(row[column('Loyalty')]).toBe('Top 1%');
        expect(row[column('Session Number')]).toBe('108');
        expect(row[column('Engagement')]).toBe('49/100');
        expect(row[column('Page Journey')]).toBe('Index > Home > Community');
    });

    it('quotes all cells and escapes quotes', () => {
        expect(encodeCsvRow(['a "quoted" value', 'b,c', 'line\nbreak'])).toBe('"a ""quoted"" value","b,c","line\nbreak"');
    });

    it('streams identical CSV bytes across the native batch, NUL fallback, and short tail', async () => {
        const native = vi.spyOn(nativeArtifacts, 'encodeNativeSessionCsv');
        vi.stubEnv('RJ_NATIVE_SESSION_CSV', 'true');
        try {
            const rows = Array.from({ length: 513 }, (_, index) =>
                SESSION_EXPORT_CSV_HEADERS.map((_, columnIndex) => columnIndex === 1 ? `test "${index}",\n🌈` : ''),
            );
            rows[262][1] = 'kept\0in existing export';
            const expected = Buffer.from([SESSION_EXPORT_CSV_HEADERS, ...rows].map(encodeCsvRow).join('\n') + '\n');
            const output: Buffer[] = [];
            await pipeline(streamSessionExportCsv(rows), new Writable({
                highWaterMark: 1,
                write(chunk, _encoding, done) {
                    output.push(Buffer.from(chunk));
                    queueMicrotask(done);
                },
            }));
            expect(output).toHaveLength(4);
            expect(Buffer.concat(output).equals(expected)).toBe(true);
            expect(native).toHaveBeenCalledTimes(2);
            if (native.mock.results[0]?.value) {
                await expect(native.mock.results[0].value).resolves.toBeInstanceOf(Buffer);
                await expect(native.mock.results[1].value).resolves.toBeNull();
            }
        } finally {
            native.mockRestore();
            vi.unstubAllEnvs();
        }
    });

    it('stops reading rows after the response stream closes early', async () => {
        let visited = 0;
        function* rows() {
            for (let index = 0; index < 1_000; index++) {
                visited += 1;
                yield SESSION_EXPORT_CSV_HEADERS.map(() => 'synthetic');
            }
        }
        const destination = new Writable({
            highWaterMark: 1,
            write(_chunk, _encoding, done) {
                this.destroy();
                done();
            },
        });
        await expect(pipeline(streamSessionExportCsv(rows()), destination)).rejects.toMatchObject({
            code: 'ERR_STREAM_PREMATURE_CLOSE',
        });
        expect(visited).toBeLessThan(1_000);
    });
});
