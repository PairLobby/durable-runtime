import {SqliteStore} from '@pairlobby/sqlite';
import type {SqlDatabase, SqlValue} from '@pairlobby/sqlite';
import type {Mutation} from '@pairlobby/room-core';
import type {CommittedChange, ObjectStore} from '@pairlobby/server-core';
import type {FileRecord} from '@pairlobby/protocol';

export {VISIBLE_EVENT_SQL, VISIBLE_FILE_SQL, REQUEST_MESSAGE_SEQ_SQL} from '@pairlobby/sqlite';

function bind(value: SqlValue): SqlStorageValue {
    if (value instanceof Uint8Array) {
        return value.slice().buffer;
    }
    return typeof value === 'bigint' ? Number(value) : value;
}

function driver(sql: SqlStorage): SqlDatabase {
    return {
        exec: (query) => { sql.exec(query); },
        prepare(query) {
            return {
                run: (...values) => ({changes: sql.exec(query, ...values.map(bind)).rowsWritten}),
                get: (...values) => sql.exec(query, ...values.map(bind)).toArray()[0],
                all: (...values) => sql.exec(query, ...values.map(bind)).toArray(),
                iterate: (...values) => sql.exec(query, ...values.map(bind))
            };
        }
    };
}

/** Only the platform's SQL driver and synchronous transaction boundary differ from Node. */
export class DurableRoomStore extends SqliteStore {
    private readonly sql: SqlStorage;

    /** With `objects`, new files' bytes go there instead of SQLite; files stored before stay readable. */
    constructor(storage: DurableObjectStorage, beforeApply: (mutation: Mutation) => void = () => {}, afterCommit?: (change: CommittedChange) => void, beforeFileReservation?: (file: FileRecord) => void, objects?: ObjectStore) {
        super(driver(storage.sql), (action) => storage.transactionSync(action), {beforeApply, ...(afterCommit ? {afterCommit} : {}), ...(beforeFileReservation ? {beforeFileReservation} : {}), ...(objects ? {objects} : {})});
        this.sql = storage.sql;
    }

    /** When `sweepObjects` next has something to delete: at once for removed files, after a grace period for unconfirmed uploads. */
    nextObjectSweepAt(): number | null {
        const [row] = this.sql.exec<{at: number | null}>('SELECT min(after) AS at FROM object_garbage').toArray();
        return row?.at ?? null;
    }
}
