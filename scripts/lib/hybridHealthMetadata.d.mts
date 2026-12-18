import type { Connection } from "mysql2/promise";
export function installHybridHealthMetadata(connection: Connection): Promise<void>;
export function backfillHybridHealthBatch(connection: Connection, batchSize?: number): Promise<{count:number;cursor:number;complete:boolean}>;
export function normalizeTriggerSql(value: unknown): string;
// triggerCount counts the shadow model's own triggers only; sourceTriggers
// names the accepted migration triggers found on `episodes` (IPE-PLUGIN-002E-R5).
export function inspectHybridHealthSchema(connection: Connection, requireInstalled?: boolean): Promise<{installed:boolean;complete:boolean;cursor:number;triggerCount:number;sourceTriggers:string[]}>;
