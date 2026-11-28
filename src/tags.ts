import type { DB } from './db.js';
import { chunk } from './util.js';

export const TAG_FIELDS = ['product_name', 'modificator_name', 'category_name', 'any'] as const;

/**
 * Materialise tag_rules into line_tags. Each line gets, per dimension, the value of the first
 * matching rule (priority ASC, then rule_id). Scope: given checks, one dimension, or everything.
 */
export function applyTags(db: DB, scope: { transactionIds?: number[]; dimension?: string } = {}): number {
  const dims = (db.prepare('SELECT DISTINCT dimension FROM tag_rules').all() as Array<{ dimension: string }>)
    .map((d) => d.dimension)
    .filter((d) => !scope.dimension || d === scope.dimension);

  const run = (where: string, params: unknown[]): number => {
    let changed = 0;
    db.transaction(() => {
      if (scope.dimension) {
        db.prepare(`DELETE FROM line_tags WHERE dimension = ? AND line_id IN (SELECT line_id FROM transaction_products l ${where})`)
          .run(scope.dimension, ...params);
      } else {
        db.prepare(`DELETE FROM line_tags WHERE line_id IN (SELECT line_id FROM transaction_products l ${where})`).run(...params);
      }
      for (const dim of dims) {
        const res = db.prepare(`
          INSERT OR REPLACE INTO line_tags (line_id, dimension, value)
          SELECT line_id, ?, value FROM (
            SELECT l.line_id, (
              SELECT r.value FROM tag_rules r
              WHERE r.dimension = ? AND rx(r.pattern, CASE r.field
                WHEN 'product_name' THEN l.product_name
                WHEN 'modificator_name' THEN l.modificator_name
                WHEN 'category_name' THEN c.name
                ELSE COALESCE(l.product_name, '') || ' | ' || COALESCE(l.modificator_name, '') || ' | ' || COALESCE(c.name, '')
              END)
              ORDER BY r.priority, r.rule_id LIMIT 1
            ) AS value
            FROM transaction_products l
            LEFT JOIN products p ON p.product_id = l.product_id
            LEFT JOIN categories c ON c.category_id = COALESCE(l.category_id, p.category_id)
            ${where}
          ) WHERE value IS NOT NULL`).run(dim, dim, ...params);
        changed += res.changes;
      }
    })();
    return changed;
  };

  if (scope.transactionIds) {
    if (!dims.length) return 0;
    let total = 0;
    for (const ids of chunk(scope.transactionIds, 500)) {
      total += run(`WHERE l.transaction_id IN (${ids.map(() => '?').join(',')})`, ids);
    }
    return total;
  }
  return run('', []);
}

export function listDimensions(db: DB): string[] {
  return (db.prepare('SELECT DISTINCT dimension FROM tag_rules ORDER BY 1').all() as Array<{ dimension: string }>).map((d) => d.dimension);
}
