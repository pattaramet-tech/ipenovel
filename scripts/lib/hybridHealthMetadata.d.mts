import type { Connection } from "mysql2/promise";
export function installHybridHealthMetadata(connection: Connection): Promise<void>;
export function backfillHybridHealthBatch(connection: Connection, batchSize?: number): Promise<{count:number;cursor:number;complete:boolean}>;
