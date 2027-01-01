import { describe, expect, it, vi } from 'vitest';
import type { DbClient } from '../src/db/index.js';
import { updateAssetValue } from '../src/services/assets.js';

const year = new Date().getFullYear();

describe('Wealth amounts', () => {
  it.each([year - 1, year, year + 1])('rejects system asset overrides for %i before writing', async (targetYear) => {
    const tx = {
      query: { assets: { findFirst: vi.fn().mockResolvedValue({ isSystem: true }) } },
      insert: vi.fn(),
    };
    await expect(updateAssetValue(tx as unknown as DbClient, 1, targetYear, 100, 2)).rejects.toMatchObject({
      statusCode: 400,
    });
    expect(tx.insert).not.toHaveBeenCalled();
  });
});
