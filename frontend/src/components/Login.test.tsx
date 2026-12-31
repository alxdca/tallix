import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { AuthProvider } from '../contexts/AuthContext';
import { I18nProvider } from '../contexts/I18nContext';
import Login from './Login';

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

it.each([
  { needsSetup: true, demoMode: false },
  { needsSetup: false, demoMode: false },
  { needsSetup: false, demoMode: true },
])('only offers sign-in, even with a legacy setup response %o', async (status) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  localStorage.setItem('tallix_locale', 'en');
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json(status))
    .mockResolvedValueOnce(Response.json({ user: { email: 'user@example.com' }, token: 'login-token' }));
  vi.stubGlobal('fetch', request);
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <I18nProvider>
          <AuthProvider>
            <Login />
          </AuthProvider>
        </I18nProvider>
      );
    });
    expect(container.querySelectorAll('button')).toHaveLength(1);
    expect(container.querySelector('button')?.textContent).toBe('Sign in');
    expect(container.querySelectorAll('input')).toHaveLength(2);
    expect(container.querySelector<HTMLInputElement>('#email')?.readOnly).toBe(status.demoMode);
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(request).toHaveBeenLastCalledWith(
      expect.stringMatching(/\/api\/auth\/login$/),
      expect.objectContaining({ method: 'POST' })
    );
    expect(localStorage.getItem('tallix_token')).toBe('login-token');
  } finally {
    act(() => root.unmount());
  }
});
