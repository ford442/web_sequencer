/**
 * Strict fetch guard for unit tests — throws on any unmocked HTTP request.
 * Integration tests use vitest.setup.integration.ts instead.
 */

import './vitest.setup.ts';
import { afterEach, beforeEach, vi, type Mock } from 'vitest';

type FetchMatcher = string | RegExp;

const suiteMatchers: FetchMatcher[] = [/\.wasm\?init$/];
let originalFetch: typeof globalThis.fetch | undefined;

function resolveFetchUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function isAllowed(url: string): boolean {
  if (url.endsWith('.wasm?init') || url.includes('.wasm')) return true;

  return suiteMatchers.some((matcher) =>
    typeof matcher === 'string' ? url.includes(matcher) : matcher.test(url),
  );
}

/** Opt-in allowlist for a suite that must perform real fetch (rare in unit tier). */
export function allowFetch(...matchers: FetchMatcher[]): void {
  suiteMatchers.push(...matchers);
}

async function guardedFetchImpl(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const url = resolveFetchUrl(input);
  if (!isAllowed(url)) {
    throw new Error(
      `[test:unit] Unmocked fetch blocked: ${url}\n` +
        'Mock fetch in the test (vi.mocked(global.fetch).mockImplementation) or use allowFetch().',
    );
  }
  if (!originalFetch) {
    throw new Error(`[test:unit] fetch allowed for ${url} but no underlying fetch implementation`);
  }
  // A page-relative .wasm URL resolves against happy-dom's http://localhost:3000,
  // where nothing listens. Fail it here as the refused connection would, without
  // opening a socket: the unit tier makes no network attempts (#1811).
  if (/^https?:/i.test(new URL(url, globalThis.location?.href ?? 'http://localhost/').href)) {
    throw new TypeError(`[test:unit] no server in the unit tier: ${url}`);
  }
  return originalFetch(input, init);
}

function ensureFetchMock(): Mock<typeof guardedFetchImpl> {
  if (originalFetch === undefined && typeof globalThis.fetch === 'function') {
    originalFetch = globalThis.fetch.bind(globalThis);
  }
  if (!vi.isMockFunction(globalThis.fetch)) {
    vi.stubGlobal('fetch', vi.fn(guardedFetchImpl));
  }
  return globalThis.fetch as unknown as Mock<typeof guardedFetchImpl>;
}

beforeEach(() => {
  suiteMatchers.length = 0;
  suiteMatchers.push(/\.wasm\?init$/);
  const fetchMock = ensureFetchMock();
  fetchMock.mockReset();
  fetchMock.mockImplementation(guardedFetchImpl);
});

afterEach(() => {
  suiteMatchers.length = 0;
});

ensureFetchMock();
