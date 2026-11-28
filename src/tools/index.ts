import type { Config } from '../config.js';
import type { ToolDef } from './core.js';
import { eventDelete, eventList, eventSave, tagRuleDelete, tagRuleSave, tagRules } from './local.js';
import { posterDocs, posterMethods, posterOpStatus, posterPropose, posterRead, posterRevert, writeLog } from './poster.js';
import { abcAnalysis, basketPairs, checks, customers, eventReport, financeReport, productMargin, stock, unsoldProducts } from './reports.js';
import { comparePeriods, sales } from './sales.js';
import { find, query, schema, syncNow, syncStatus } from './system.js';

/** Tools exposed by this server. Write tools exist only when the owner enabled writes. */
export function buildTools(cfg: Config): ToolDef<any>[] {
  const tools: ToolDef<any>[] = [
    // analysis
    sales, comparePeriods, productMargin, stock, eventReport,
    abcAnalysis, customers, financeReport, checks, basketPairs, unsoldProducts,
    query, schema, find,
    // freshness
    syncNow, syncStatus,
    // local data
    eventList, eventSave, eventDelete, tagRules, tagRuleSave, tagRuleDelete,
    // live Poster API
    posterMethods, posterDocs, posterRead,
  ];
  if (cfg.writeEnabled) tools.push(posterPropose, posterOpStatus, posterRevert, writeLog);
  return tools;
}
