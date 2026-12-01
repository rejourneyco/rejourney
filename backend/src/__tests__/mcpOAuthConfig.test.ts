import { describe, expect, it } from 'vitest';
import { CLAUDE_CODE_CLIENT_ID, CLAUDE_DESKTOP_CLIENT_ID, CODEX_CLIENT_ID, readMcpApiConfig } from '../services/mcpOAuth.js';

const base = {
    MCP_ENABLED: 'true',
    MCP_AUTHORIZATION_SERVER_ISSUER: 'https://api.example.test/oauth',
    MCP_PUBLIC_URL: 'https://mcp.example.test/mcp',
    PUBLIC_DASHBOARD_URL: 'https://app.example.test',
    MCP_OAUTH_COOKIE_KEYS: 'k'.repeat(32),
    NODE_ENV: 'development',
} as NodeJS.ProcessEnv;

describe('readMcpApiConfig', () => {
    it('lets any MCP client register itself by default', () => {
        const config = readMcpApiConfig(base);
        expect(config?.dynamicRegistration).toBe(true);
        expect(config?.allowedClientIds).toEqual([CLAUDE_CODE_CLIENT_ID, CLAUDE_DESKTOP_CLIENT_ID, CODEX_CLIENT_ID]);
        expect(readMcpApiConfig({ ...base, MCP_ALLOWED_CLIENT_IDS: CLAUDE_CODE_CLIENT_ID })?.allowedClientIds).toEqual([CLAUDE_CODE_CLIENT_ID]);
    });

    it('turns self-registration off only for an explicit "false"', () => {
        expect(readMcpApiConfig({ ...base, MCP_DYNAMIC_REGISTRATION: 'false' })?.dynamicRegistration).toBe(false);
        expect(readMcpApiConfig({ ...base, MCP_DYNAMIC_REGISTRATION: 'true' })?.dynamicRegistration).toBe(true);
    });

    it('stays off when MCP is off', () => {
        expect(readMcpApiConfig({ ...base, MCP_ENABLED: 'false' })).toBeNull();
    });
});
