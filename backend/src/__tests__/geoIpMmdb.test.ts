import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    lookup: vi.fn(),
    command: vi.fn(async (_binary: string, args: string[]) => ({
        stdout: args.at(-1) === 'iso_code' && args.at(-2) === 'country' ? '"US" <utf8_string>' : '',
    })),
}));

vi.mock('node:fs/promises', () => ({
    default: { stat: vi.fn(async () => ({ isFile: () => true, size: 1024 })) },
}));

vi.mock('node:child_process', () => ({
    execFile: Object.assign(() => undefined, { [Symbol.for('nodejs.util.promisify.custom')]: mocks.command }),
}));

vi.mock('../services/nativeArtifactProcessing.js', () => ({ lookupNativeGeoIp: mocks.lookup }));

import { lookupGeoIpFromMmdb } from '../services/geoIpMmdb.js';

const ip = '8.8.8.8';
const cliLookups = () => mocks.command.mock.calls.filter(([, args]) => args.includes('--ip'));

describe('GeoIP MMDB native lookup', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('fills missing values with null without forking the CLI', async () => {
        mocks.lookup.mockResolvedValueOnce({ city: 'Example city', countryCode: 'US', latitude: 0 });
        await expect(lookupGeoIpFromMmdb(ip)).resolves.toEqual({
            city: 'Example city', countryCode: 'US', latitude: 0, region: null, longitude: null, timezone: null,
        });
        expect(cliLookups()).toHaveLength(0);
    });

    it('keeps a native database miss as a miss', async () => {
        mocks.lookup.mockResolvedValueOnce(null);
        await expect(lookupGeoIpFromMmdb(ip)).resolves.toBeNull();
        expect(cliLookups()).toHaveLength(0);
    });

    it('uses the installed CLI after a native error', async () => {
        mocks.lookup.mockRejectedValueOnce(new Error('could not load MMDB'));
        await expect(lookupGeoIpFromMmdb(ip)).resolves.toEqual({
            city: null, countryCode: 'US', region: null, latitude: null, longitude: null, timezone: null,
        });
        expect(cliLookups()).toHaveLength(6);
    });
});
