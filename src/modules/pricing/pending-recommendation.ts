import { Prisma } from '@prisma/client';
import { DECISION_ENGINE_VERSION } from '../decision-engine/engine-config.service';

/**
 * The canonical predicate for a recommendation that is actionable now.
 * Keep this as a Prisma where input so every read path applies the same rule.
 */
export function validPendingRecommendationWhere(
  storeId: number,
  now: Date = new Date()
): Prisma.PricingRecommendationWhereInput {
  return {
    storeId,
    status: 'PENDING',
    engineVersion: DECISION_ENGINE_VERSION,
    stockItem: {
      is: {
        isActive: true,
        product: {
          is: { isActive: true },
        },
      },
    },
    OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
  };
}
