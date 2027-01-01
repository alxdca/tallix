import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, updateBudgetReleases } from '../api';
import { I18nProvider } from '../contexts/I18nContext';
import { SettingsProvider } from '../contexts/SettingsContext';
import { getMonthNames } from '../i18n';
import type { BudgetGroup, BudgetItem } from '../types';
import BudgetPlanning from './BudgetPlanning';

vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  updateBudgetReleases: vi.fn(),
}));

const update = vi.mocked(updateBudgetReleases);
const refresh = vi.fn();
let root: Root;

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('tallix_locale', 'en');
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // jsdom does not implement the native dialog lifecycle.
  HTMLDialogElement.prototype.showModal = vi.fn();
  HTMLDialogElement.prototype.close = vi.fn();
  update.mockReset().mockResolvedValue(undefined);
  refresh.mockReset();
  root = createRoot(document.body.appendChild(document.createElement('div')));
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
  vi.unstubAllGlobals();
});

function item(id: number, name: string, actual: number, releasedAmount = 0, yearlyBudget = 100): BudgetItem {
  return {
    id,
    name,
    slug: name,
    yearlyBudget,
    releasedAmount,
    months: Array.from({ length: 12 }, (_, i) => ({ budget: 0, actual: i === 0 ? actual : 0 })),
  };
}

function render(...items: BudgetItem[]) {
  const groups: BudgetGroup[] = [
    { id: 1, name: 'Leisure', type: 'expense', slug: 'leisure', sortOrder: 1, items },
    { id: 2, name: 'Income', type: 'income', slug: 'income', sortOrder: 2, items: [item(20, 'Salary', 200)] },
    { id: 3, name: 'Savings', type: 'savings', slug: 'savings', sortOrder: 3, items: [item(30, 'Pension', 5)] },
  ];
  act(() =>
    root.render(
      <I18nProvider>
        <SettingsProvider>
          <BudgetPlanning
            year={2026}
            months={getMonthNames('en')}
            groups={groups}
            remainingBalance={500}
            onDataChanged={refresh}
          />
        </SettingsProvider>
      </I18nProvider>
    )
  );
}

async function click(selector: string) {
  await act(async () => document.querySelector<HTMLElement>(selector)!.click());
}

describe('variable expense release controls', () => {
  it('previews only eligible expenses and submits the selected remainder', async () => {
    render(item(1, 'Travel', 30.11), item(2, 'Sports', 65, 20), item(3, 'Monthly only', 230, 0, 0));
    await click('.release-actions .btn-primary');
    expect(document.querySelectorAll('dialog tbody tr')).toHaveLength(2);
    expect(document.querySelector('.release-preview')?.textContent).toContain('500.00 → 584.89');
    await click('dialog thead input');
    expect(document.querySelector('dialog .btn-primary:disabled')).toBeTruthy();
    await click('dialog thead input');
    await click('dialog tbody input');
    expect(document.querySelector('.release-preview')?.textContent).toContain('500.00 → 515.00');
    await click('dialog .btn-primary');
    expect(update).toHaveBeenCalledWith(2026, 'release', [{ id: 2, amount: 15 }]);
    expect(refresh).toHaveBeenCalledOnce();
    expect(document.querySelector('dialog')).toBeNull();
  });

  it('blocks the entire release and names every overrun even when other categories have funds', async () => {
    render(item(1, 'Travel', 1), item(2, 'Sports', 100.01), item(3, 'Gifts', 103));
    await click('.release-actions .btn-primary');
    expect(document.querySelector('dialog [role=alert]')?.textContent).toContain('Resolve all');
    const rows = document.querySelector('dialog tbody')?.textContent;
    expect(rows).toContain('Sports');
    expect(rows).toContain('0.01');
    expect(rows).toContain('Gifts');
    expect(rows).not.toContain('Travel');
    expect(document.querySelector('dialog input, dialog .btn-primary')).toBeNull();
    await click('dialog .btn-secondary');
    expect(update).not.toHaveBeenCalled();
  });

  it('can restore during overspend and previews only the effective amount after late expenses', async () => {
    render(item(1, 'Travel', 85, 60), item(2, 'Sports', 105), item(3, 'Old plan', 0, 20, 0));
    const travel = Array.from(document.querySelectorAll('.item-row')).find((row) =>
      row.textContent?.includes('Travel')
    );
    expect(travel?.querySelector('.released-amount')?.textContent).toBe('15.00');
    expect(travel?.querySelector('.remaining-amount')?.textContent).toBe('0.00');
    await click('.btn-restore');
    expect(document.querySelector('.release-preview')?.textContent).toContain('500.00 → 485.00');
    await click('dialog .btn-primary');
    expect(update).toHaveBeenCalledWith(2026, 'restore', [
      { id: 1, amount: 60 },
      { id: 3, amount: 20 },
    ]);
  });

  it('refreshes on a conflict and requires a new selection', async () => {
    update.mockRejectedValueOnce(new ApiError('Budget changed', 'BUDGET_RELEASE_STALE', undefined, 409));
    render(item(1, 'Travel', 20));
    await click('.release-actions .btn-primary');
    await click('dialog .btn-primary');
    expect(refresh).toHaveBeenCalledOnce();
    expect(document.querySelector('dialog [role=alert]')?.textContent).toContain('budget changed');
    expect(document.querySelector('dialog .btn-primary:disabled')).toBeTruthy();
  });
});
