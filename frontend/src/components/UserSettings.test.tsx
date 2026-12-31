import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccessibleBudget } from '../api';
import { I18nProvider } from '../contexts/I18nContext';
import UserSettings from './UserSettings';

vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  changePassword: vi.fn(),
  updateUserSettings: vi.fn(),
}));

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({
    user: {
      id: 'owner-1',
      email: 'owner@example.com',
      name: 'Owner',
      language: localStorage.getItem('tallix_locale') || 'en',
      isAdmin: auth.isAdmin,
    },
    updateUser: vi.fn(),
  }),
}));

vi.mock('../utils/logger', () => ({
  logger: {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  },
}));

const auth = vi.hoisted(() => ({ isAdmin: false }));
const mountedRoots: Root[] = [];

const budgets: AccessibleBudget[] = [
  budget({ id: 1, year: 2026, years: [2025, 2026], description: 'Family plan', role: 'owner' }),
  budget({ id: 2, year: 2025, years: [2025], description: 'Taxes', role: 'owner' }),
  budget({ id: 3, year: 2027, years: [2027], description: 'Shared plan', ownerName: 'Morgan', role: 'write' }),
];

function budget(overrides: Partial<AccessibleBudget> & { id: number; year: number }): AccessibleBudget {
  return {
    description: null,
    ownerId: 'owner-1',
    ownerName: null,
    ownerEmail: 'owner@example.com',
    parentBudgetId: null,
    role: 'owner',
    years: [overrides.year],
    ...overrides,
  };
}

async function renderSettings(
  props: Partial<{
    budgets: AccessibleBudget[];
    activeBudgetId: number | null;
    onCreateBudget: (year: number, description: string, parentBudgetId: number | null) => Promise<void>;
    onCreateYear: (year: number) => Promise<void>;
    onDeleteBudget: (budgetId: number) => Promise<void>;
    onDeleteYear: (year: number, budgetId: number) => Promise<void>;
  }> = {}
) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const onUserDeleted = vi.fn();
  const onCreateBudget = props.onCreateBudget ?? vi.fn().mockResolvedValue(undefined);
  const onCreateYear = props.onCreateYear ?? vi.fn().mockResolvedValue(undefined);
  const onDeleteYear = props.onDeleteYear ?? vi.fn().mockResolvedValue(undefined);
  const onDeleteBudget = props.onDeleteBudget ?? vi.fn().mockResolvedValue(undefined);
  let root: Root;

  await act(async () => {
    root = createRoot(container);
    mountedRoots.push(root);
    root.render(
      <I18nProvider>
        <UserSettings
          budgets={props.budgets ?? budgets}
          activeBudgetId={props.activeBudgetId ?? 1}
          onCreateBudget={onCreateBudget}
          onCreateYear={onCreateYear}
          onDeleteBudget={onDeleteBudget}
          onUserDeleted={onUserDeleted}
          onDeleteYear={onDeleteYear}
        />
      </I18nProvider>
    );
  });

  return { container, onUserDeleted, onCreateBudget, onCreateYear, onDeleteBudget, onDeleteYear };
}

function buttonByName(container: HTMLElement, name: string) {
  const button = Array.from(container.querySelectorAll('button')).find(
    (element) => element.textContent?.trim() === name || element.getAttribute('aria-label')?.includes(name)
  );
  if (!button) throw new Error(`Missing button ${name}`);
  return button;
}

function click(element: Element) {
  act(() => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

function changeInput(element: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

function submit(form: HTMLFormElement) {
  act(() => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  auth.isAdmin = false;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  localStorage.clear();
  localStorage.setItem('tallix_locale', 'en');
});

afterEach(() => {
  for (const root of mountedRoots.splice(0)) {
    act(() => {
      root.unmount();
    });
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('admin user management', () => {
  const owner = { id: 'owner-1', email: 'owner@example.com', name: 'Owner', isAdmin: true };
  const member = { id: 'user-2', email: 'member@example.com', name: null, isAdmin: false };

  function asAdmin(users = [owner, member]) {
    auth.isAdmin = true;
    localStorage.setItem('tallix_token', 'admin-token');
    const request = vi.fn().mockResolvedValueOnce(Response.json({ users }));
    vi.stubGlobal('fetch', request);
    return request;
  }

  it('does not request or display users for a regular budget owner', async () => {
    const request = vi.fn();
    vi.stubGlobal('fetch', request);
    const { container } = await renderSettings();
    expect(container.textContent).not.toContain('Manage users');
    expect(request).not.toHaveBeenCalled();
  });

  it('adds a user without changing the administrator session', async () => {
    const request = asAdmin([owner, { ...owner, id: 'other-admin', email: 'other@example.com' }]).mockResolvedValueOnce(
      Response.json({ user: member })
    );
    const { container } = await renderSettings({ budgets: [] });
    expect(request).toHaveBeenCalledWith(
      '/api/admin/users',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer admin-token' }),
      })
    );
    expect(container.querySelector('.admin-users')?.textContent).not.toContain(owner.email);
    expect(container.querySelector('.admin-users')?.textContent).not.toContain('other@example.com');
    click(buttonByName(container, 'Add user'));
    changeInput(container.querySelector<HTMLInputElement>('#admin-email')!, member.email);
    changeInput(container.querySelector<HTMLInputElement>('#admin-password')!, 'password1');
    changeInput(container.querySelector<HTMLInputElement>('#admin-confirm')!, 'password1');
    submit(container.querySelector<HTMLFormElement>('.admin-users form')!);
    await flush();
    expect(request).toHaveBeenCalledWith(
      '/api/admin/users',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ email: member.email, password: 'password1' }),
      })
    );
    expect(container.querySelector('.admin-users li')?.textContent).toContain(member.email);
    expect(localStorage.getItem('tallix_token')).toBe('admin-token');
  });

  it('lets the admin retry a failed list request and explains duplicate emails in French', async () => {
    localStorage.setItem('tallix_locale', 'fr');
    asAdmin()
      .mockReset()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(Response.json({ users: [owner] }))
      .mockResolvedValueOnce(Response.json({ code: 'AUTH_EMAIL_EXISTS' }, { status: 409 }));
    const { container } = await renderSettings();
    click(container.querySelector('.admin-users button')!);
    await flush();
    click(buttonByName(container, 'Ajouter un utilisateur'));
    changeInput(container.querySelector<HTMLInputElement>('#admin-email')!, member.email);
    changeInput(container.querySelector<HTMLInputElement>('#admin-password')!, 'password1');
    changeInput(container.querySelector<HTMLInputElement>('#admin-confirm')!, 'password1');
    submit(container.querySelector<HTMLFormElement>('.admin-users form')!);
    await flush();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Un compte existe déjà');
  });

  it('requires matching passwords and resets only the selected user', async () => {
    const request = asAdmin().mockResolvedValueOnce(Response.json({ success: true }));
    const { container } = await renderSettings();
    click(buttonByName(container, 'Reset password for member@example.com'));
    const form = container.querySelector<HTMLFormElement>('.admin-users form')!;
    changeInput(form.querySelector<HTMLInputElement>('#admin-password')!, 'password1');
    changeInput(form.querySelector<HTMLInputElement>('#admin-confirm')!, 'password2');
    submit(form);
    expect(request).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Passwords do not match');
    changeInput(form.querySelector<HTMLInputElement>('#admin-confirm')!, 'password1');
    submit(form);
    await flush();
    expect(request).toHaveBeenCalledWith(
      '/api/admin/users/user-2/password',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ newPassword: 'password1' }),
      })
    );
    expect(container.querySelector('.admin-users form')).toBeNull();
  });

  it('warns about permanent data loss and waits for confirmation before deleting a user', async () => {
    const request = asAdmin().mockResolvedValueOnce(Response.json({ success: true }));
    const { container, onUserDeleted } = await renderSettings();
    click(buttonByName(container, 'Delete member@example.com'));
    const dialog = container.querySelector<HTMLElement>('[role="alertdialog"]')!;
    expect(dialog.textContent).toContain(member.email);
    expect(dialog.textContent).toContain('budgets');
    click(buttonByName(dialog, 'Cancel'));
    expect(request).toHaveBeenCalledTimes(1);
    click(buttonByName(container, 'Delete member@example.com'));
    click(buttonByName(container, 'Delete user'));
    await flush();
    expect(request).toHaveBeenCalledWith('/api/admin/users/user-2', expect.objectContaining({ method: 'DELETE' }));
    expect(onUserDeleted).toHaveBeenCalledWith(member.id);
    expect(container.querySelector('.admin-users li')).toBeNull();
  });
});

describe('budget deletion settings', () => {
  it('shows only budgets owned by the signed-in user', async () => {
    const { container } = await renderSettings();

    expect(container.textContent).toContain('Family plan — 2025, 2026');
    expect(container.textContent).toContain('Taxes — 2025');
    expect(container.textContent).not.toContain('Shared plan');
  });

  it('asks for confirmation with the selected budget name and year before deleting', async () => {
    const { container } = await renderSettings();

    click(buttonByName(container, 'Delete Taxes'));

    expect(container.querySelector('[role="alertdialog"]')?.textContent).toContain('Permanently delete');
    expect(container.querySelector('[role="alertdialog"]')?.textContent).toContain('Taxes — 2025');
    expect(container.querySelector('[role="alertdialog"]')?.textContent).toContain('all of its years');
  });

  it('does not delete the budget when the confirmation is cancelled', async () => {
    const { container, onDeleteBudget } = await renderSettings();

    click(buttonByName(container, 'Delete Taxes'));
    click(buttonByName(container, 'Cancel'));

    expect(onDeleteBudget).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it('disables every budget delete button while a deletion is pending', async () => {
    const pending = deferred<void>();
    const { container } = await renderSettings({ onDeleteBudget: vi.fn(() => pending.promise) });

    click(buttonByName(container, 'Delete Taxes'));
    click(buttonByName(container, 'Delete budget'));
    await flush();

    const deleteButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.user-settings-budget-list button')
    );
    expect(deleteButtons.every((button) => button.disabled)).toBe(true);

    pending.resolve();
    await flush();
  });

  it('shows a success message after deleting a budget', async () => {
    const { container } = await renderSettings();

    click(buttonByName(container, 'Delete Taxes'));
    click(buttonByName(container, 'Delete budget'));
    await flush();

    expect(container.querySelector('[role="status"]')?.textContent).toContain('Taxes');
    expect(container.querySelector('[role="status"]')?.textContent).toContain('was deleted.');
  });

  it('shows an error message when budget deletion fails', async () => {
    const { container } = await renderSettings({
      onDeleteBudget: vi.fn().mockRejectedValue(new Error('network down')),
    });

    click(buttonByName(container, 'Delete Taxes'));
    click(buttonByName(container, 'Delete budget'));
    await flush();

    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Something went wrong');
  });

  it('warns when deleting the last owned budget', async () => {
    const { container } = await renderSettings({ budgets: [budget({ id: 4, year: 2028, description: 'Solo' })] });

    click(buttonByName(container, 'Delete Solo'));

    expect(container.querySelector('[role="alertdialog"]')?.textContent).toContain(
      'This is your last budget. A new empty budget will be created.'
    );
  });

  it('uses French deletion copy when the account language is French', async () => {
    localStorage.setItem('tallix_locale', 'fr');
    const { container } = await renderSettings();

    click(buttonByName(container, 'Supprimer Taxes'));

    expect(container.querySelector('[role="alertdialog"]')?.textContent).toContain('Supprimer définitivement');
  });
});

describe('budget creation settings', () => {
  it('creates a named top budget from the user settings form', async () => {
    const onCreateBudget = vi.fn().mockResolvedValue(undefined);
    const { container } = await renderSettings({ onCreateBudget });

    changeInput(container.querySelector<HTMLInputElement>('#new-budget-year')!, '2028');
    changeInput(container.querySelector<HTMLInputElement>('#new-budget-description')!, 'Summer plan');
    submit(container.querySelector<HTMLFormElement>('.user-settings-create-form')!);
    await flush();

    expect(onCreateBudget).toHaveBeenCalledWith(2028, 'Summer plan', null);
  });

  it('does not render the legacy parent budget selector', async () => {
    const { container } = await renderSettings();

    expect(container.querySelector('#new-budget-parent')).toBeNull();
  });

  it('rejects invalid creation years before calling the create callback', async () => {
    const onCreateBudget = vi.fn().mockResolvedValue(undefined);
    const { container } = await renderSettings({ onCreateBudget });

    changeInput(container.querySelector<HTMLInputElement>('#new-budget-year')!, '1899');
    submit(container.querySelector<HTMLFormElement>('.user-settings-create-form')!);
    await flush();

    expect(onCreateBudget).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Enter a whole year between 1900 and 9999.');
  });

  it('disables creation controls while a budget is being created', async () => {
    const pending = deferred<void>();
    const { container } = await renderSettings({ onCreateBudget: vi.fn(() => pending.promise) });

    submit(container.querySelector<HTMLFormElement>('.user-settings-create-form')!);
    await flush();

    expect(container.querySelector<HTMLInputElement>('#new-budget-year')?.disabled).toBe(true);
    expect(container.querySelector<HTMLInputElement>('#new-budget-description')?.disabled).toBe(true);
    expect(
      container.querySelector<HTMLButtonElement>('.user-settings-create-form button[type="submit"]')?.disabled
    ).toBe(true);

    pending.resolve();
    await flush();
  });

  it('keeps the creation form values and shows an error when budget creation fails', async () => {
    const onCreateBudget = vi.fn().mockRejectedValue(new Error('network down'));
    const { container } = await renderSettings({ onCreateBudget });

    changeInput(container.querySelector<HTMLInputElement>('#new-budget-year')!, '2028');
    changeInput(container.querySelector<HTMLInputElement>('#new-budget-description')!, 'Summer plan');
    submit(container.querySelector<HTMLFormElement>('.user-settings-create-form')!);
    await flush();

    expect(onCreateBudget).toHaveBeenCalledWith(2028, 'Summer plan', null);
    expect(container.querySelector<HTMLInputElement>('#new-budget-year')?.value).toBe('2028');
    expect(container.querySelector<HTMLInputElement>('#new-budget-description')?.value).toBe('Summer plan');
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Something went wrong');
  });
});

describe('budget year creation settings', () => {
  it('adds a year to the selected owned budget', async () => {
    const onCreateYear = vi.fn().mockResolvedValue(undefined);
    const { container } = await renderSettings({ onCreateYear });

    expect(container.querySelector<HTMLInputElement>('#new-budget-year-only')?.value).toBe('2027');
    submit(container.querySelector<HTMLFormElement>('.user-settings-add-year-form')!);
    await flush();

    expect(onCreateYear).toHaveBeenCalledWith(2027);
  });

  it('adds a year to a selected budget with write access', async () => {
    const onCreateYear = vi.fn().mockResolvedValue(undefined);
    const { container } = await renderSettings({ activeBudgetId: 3, onCreateYear });

    changeInput(container.querySelector<HTMLInputElement>('#new-budget-year-only')!, '2028');
    submit(container.querySelector<HTMLFormElement>('.user-settings-add-year-form')!);
    await flush();

    expect(onCreateYear).toHaveBeenCalledWith(2028);
  });

  it('does not show the add year form for read-only selected budgets', async () => {
    const { container } = await renderSettings({
      activeBudgetId: 4,
      budgets: [...budgets, budget({ id: 4, year: 2028, years: [2028], description: 'Read only', role: 'read' })],
    });

    expect(container.querySelector('.user-settings-add-year-form')).toBeNull();
  });

  it('rejects duplicate years in the selected budget before calling the add year callback', async () => {
    const onCreateYear = vi.fn().mockResolvedValue(undefined);
    const { container } = await renderSettings({ onCreateYear });

    changeInput(container.querySelector<HTMLInputElement>('#new-budget-year-only')!, '2026');
    submit(container.querySelector<HTMLFormElement>('.user-settings-add-year-form')!);
    await flush();

    expect(onCreateYear).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('2026 already exists in this budget.');
  });

  it('rejects invalid years before calling the add year callback', async () => {
    const onCreateYear = vi.fn().mockResolvedValue(undefined);
    const { container } = await renderSettings({ onCreateYear });

    changeInput(container.querySelector<HTMLInputElement>('#new-budget-year-only')!, '10000');
    submit(container.querySelector<HTMLFormElement>('.user-settings-add-year-form')!);
    await flush();

    expect(onCreateYear).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Enter a whole year between 1900 and 9999.');
  });

  it('disables the add year controls while a year is being created', async () => {
    const pending = deferred<void>();
    const { container } = await renderSettings({ onCreateYear: vi.fn(() => pending.promise) });

    submit(container.querySelector<HTMLFormElement>('.user-settings-add-year-form')!);
    await flush();

    expect(container.querySelector<HTMLInputElement>('#new-budget-year-only')?.disabled).toBe(true);
    expect(
      container.querySelector<HTMLButtonElement>('.user-settings-add-year-form button[type="submit"]')?.disabled
    ).toBe(true);

    pending.resolve();
    await flush();
  });
});

describe('single year deletion settings', () => {
  it('confirms the year, budget and data loss before deleting', async () => {
    const { container, onDeleteYear } = await renderSettings();
    click(buttonByName(container, 'Delete year 2026 from Family plan'));
    const dialog = container.querySelector('[role="alertdialog"]');
    expect(dialog?.textContent).toContain('Permanently delete 2026 from “Family plan”');
    expect(dialog?.textContent).toContain('transactions, transfers');
    expect(dialog?.textContent).toContain('later years may change');
    expect(onDeleteYear).not.toHaveBeenCalled();
    click(buttonByName(dialog as HTMLElement, 'Delete year'));
    await flush();
    expect(onDeleteYear).toHaveBeenCalledWith(2026, 1);
    expect(container.querySelector('[role="status"]')?.textContent).toContain('2026 was deleted');
  });

  it('leaves the year untouched when confirmation is cancelled', async () => {
    const { container, onDeleteYear } = await renderSettings();
    click(buttonByName(container, 'Delete year 2026 from Family plan'));
    click(buttonByName(container, 'Cancel'));
    expect(onDeleteYear).not.toHaveBeenCalled();
  });

  it('disables deletion of the last year and explains why', async () => {
    const { container } = await renderSettings({ activeBudgetId: 2 });
    expect((buttonByName(container, 'Delete year 2025 from Taxes') as HTMLButtonElement).disabled).toBe(true);
    expect(container.textContent).toContain('Keep at least one year');
  });

  it.each(['read', 'write'] as const)('hides year deletion for %s collaborators', async (role) => {
    const { container } = await renderSettings({
      activeBudgetId: 3,
      budgets: [budget({ id: 3, year: 2027, years: [2026, 2027], role })],
    });
    expect(container.querySelector('.user-settings-years')).toBeNull();
  });

  it('disables year controls during deletion and reports errors', async () => {
    const pending = deferred<void>();
    const { container } = await renderSettings({ onDeleteYear: vi.fn(() => pending.promise) });
    click(buttonByName(container, 'Delete year 2026 from Family plan'));
    click(buttonByName(container.querySelector('[role="alertdialog"]') as HTMLElement, 'Delete year'));
    await flush();
    expect(
      Array.from(container.querySelectorAll<HTMLButtonElement>('.user-settings-years button')).every(
        (button) => button.disabled
      )
    ).toBe(true);
    pending.reject(new Error('network down'));
    await flush();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Something went wrong');
  });
});
