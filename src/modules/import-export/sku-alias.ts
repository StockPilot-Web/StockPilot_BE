import { PrismaClient } from '@prisma/client';

const skuAliasKey = (storeId: number) => `import_sku_aliases_store_${storeId}`;

/**
 * Loads external-SKU -> canonical SP<n> SKU mapping for a store (e.g. KiotViet/Sapo SKU -> SP1).
 * Fails open (returns empty map) if SystemSetting is unavailable in lightweight test doubles.
 */
export async function loadImportSkuAliases(
  prisma: Pick<PrismaClient, 'systemSetting'>,
  storeId: number
): Promise<Record<string, string>> {
  try {
    if (!prisma.systemSetting?.findUnique) return {};
    const row = await prisma.systemSetting.findUnique({
      where: { key: skuAliasKey(storeId) },
    });
    if (!row || !row.valueJson || typeof row.valueJson !== 'object' || Array.isArray(row.valueJson)) {
      return {};
    }
    const result: Record<string, string> = {};
    for (const [k, v] of Object.entries(row.valueJson as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim()) {
        result[k.trim().toUpperCase()] = v.trim().toUpperCase();
      }
    }
    return result;
  } catch {
    return {};
  }
}

/**
 * Persists external-SKU -> canonical SP<n> SKU mappings so subsequent stock-take, metadata,
 * and historical-sales imports using the original software's SKU still resolve to SP<n>.
 */
export async function saveImportSkuAliases(
  prisma: Pick<PrismaClient, 'systemSetting'>,
  storeId: number,
  entries: Array<{ externalSku: string; canonicalSku: string }>
): Promise<void> {
  if (!entries.length || !prisma.systemSetting?.upsert) return;
  try {
    const existing = await loadImportSkuAliases(prisma, storeId);
    let changed = false;
    for (const entry of entries) {
      const ext = entry.externalSku.trim().toUpperCase();
      const canonical = entry.canonicalSku.trim().toUpperCase();
      if (!ext || !canonical || ext === canonical) continue;
      if (existing[ext] !== canonical) {
        existing[ext] = canonical;
        changed = true;
      }
    }
    if (!changed) return;

    const key = skuAliasKey(storeId);
    await prisma.systemSetting.upsert({
      where: { key },
      create: {
        key,
        valueJson: existing as unknown as object,
        description: `External SKU to SP<n> alias map for store ${storeId}`,
      },
      update: {
        valueJson: existing as unknown as object,
      },
    });
  } catch {
    // Non-blocking: import itself already succeeded.
  }
}
