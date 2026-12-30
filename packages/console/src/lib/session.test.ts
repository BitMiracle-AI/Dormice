import { describe, expect, it } from 'vitest';
import { inAppPath, loginSearchOf } from './session';

describe('where a sign-in may send the browser', () => {
  const origin = 'https://console.example';

  it('a path on this origin, as the 401 interceptor writes it', () => {
    for (const path of [
      '/console/',
      '/console/sandboxes/alice?tab=files#preview',
      '/console/sandboxes/a%2Fb',
    ]) {
      expect(inAppPath(path, origin)).toBe(path);
    }
  });

  it('nowhere, for an address the browser would take to another site — however it begins', () => {
    for (const elsewhere of [
      '//evil.example/console/login',
      // The URL parser reads a backslash as a slash, and drops tabs and
      // newlines: each of these begins with a single slash.
      '/\\evil.example/console/login',
      '/\t/evil.example/console/login',
      '/\n/evil.example',
      '/\\\\evil.example',
      'https://evil.example/',
      'javascript:alert(1)',
      'sandboxes',
      '',
      undefined,
      42,
    ]) {
      expect(inAppPath(elsewhere, origin), String(elsewhere)).toBeUndefined();
    }
  });
});

describe('loginSearchOf', () => {
  it('answers a refused redirect as undefined, by name — a key left out would keep what the link said', () => {
    for (const refused of [
      'https://evil.example/',
      '//evil.example/x',
      '/\\evil.example/x',
      "javascript:fetch('/createApiKey')",
    ]) {
      const kept = loginSearchOf({ redirect: refused }, 'https://console.test');
      expect(kept).toStrictEqual({ redirect: undefined });
      expect('redirect' in kept).toBe(true);
    }
    expect(
      loginSearchOf({ redirect: '/console/nodes' }, 'https://console.test'),
    ).toStrictEqual({ redirect: '/console/nodes' });
  });
});
