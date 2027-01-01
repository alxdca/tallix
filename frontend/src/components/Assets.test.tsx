import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as api from '../api';
import { I18nProvider } from '../contexts/I18nContext';
import { SettingsProvider } from '../contexts/SettingsContext';
import Assets from './Assets';

vi.mock('../api', () => ({
  fetchAssets: vi.fn(),
  fetchAccounts: vi.fn(),
  fetchPaymentMethods: vi.fn(),
  setAccountBalance: vi.fn(),
  updateAssetValue: vi.fn(),
}));

const year = new Date().getFullYear();
const years = [year - 1, year, year + 1];
let root: Root;

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.clearAllMocks();
  const savings = {
    id: 1,
    name: 'Savings',
    isSystem: true,
    isDebt: false,
    sortOrder: 0,
    savingsType: null,
    parentAssetId: null,
    yearlyValues: {},
  };
  vi.mocked(api.fetchAssets).mockResolvedValue({
    years,
    assets: [
      savings,
      { ...savings, id: 2, name: 'Cash', isSystem: false, parentAssetId: 1 },
      { ...savings, id: 3, name: 'Mortgage', isSystem: false, isDebt: true },
    ],
  });
  vi.mocked(api.fetchPaymentMethods).mockResolvedValue([]);
  vi.mocked(api.fetchAccounts).mockResolvedValue({
    lastActiveMonth: 12,
    accounts: [
      {
        id: 42,
        name: 'Savings account',
        sortOrder: 0,
        institution: null,
        isSavingsAccount: true,
        initialBalance: 100,
        monthlyBalances: Array(12).fill(125),
      },
    ],
  });

  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => {
    root.render(
      <I18nProvider>
        <SettingsProvider>
          <Assets onDataChanged={vi.fn()} />
        </SettingsProvider>
      </I18nProvider>
    );
  });
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

function rowAmounts(name: string) {
  const row = Array.from(document.querySelectorAll('tbody tr')).find(
    (tr) => tr.querySelector('.asset-name-inner span')?.textContent === name
  );
  return Array.from(row!.querySelectorAll<HTMLElement>('.balance-value'));
}

describe('Wealth amounts', () => {
  it('shows linked balances without an editor for past, current and future years', () => {
    const amounts = rowAmounts('Savings account');
    expect(amounts).toHaveLength(years.length);
    for (const amount of amounts) {
      expect(amount.textContent).toContain('125');
      act(() => amount.click());
      expect(document.querySelector('input[type="number"]')).toBeNull();
      expect(amount.classList.contains('editable')).toBe(false);
    }
    expect(api.setAccountBalance).not.toHaveBeenCalled();
    expect(api.updateAssetValue).not.toHaveBeenCalled();
  });

  it.each([
    ['Cash', 2],
    ['Mortgage', 3],
  ] as const)('still saves a manual valuation for %s', async (name, id) => {
    const amount = rowAmounts(name)[1];
    act(() => amount.click());
    const input = document.querySelector<HTMLInputElement>('input[type="number"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '350');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => document.querySelector<HTMLButtonElement>('.btn-icon.save')!.click());
    expect(api.updateAssetValue).toHaveBeenCalledWith(id, year, 350);
    expect(api.setAccountBalance).not.toHaveBeenCalled();
  });
});
