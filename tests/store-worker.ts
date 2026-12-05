// Test-only RPC bridge: runs the shared adapter contract against real DO SQLite.
import {DurableObject} from 'cloudflare:workers';
import {r2Objects} from '../src/files.js';
import {DurableRoomStore} from '../src/store.js';
import {ProtocolError} from '@pairlobby/protocol';
import type {FileRetentionStore, FileStore} from '@pairlobby/server-core';

export type StoreCallResult = {ok: true; value: string} | {ok: false; error: {code: string; message: string}};
export type FileCallResult = {ok: true; value: unknown} | {ok: false; error: {code: string; message: string}};
export class StoreFixture extends DurableObject {
    protected readonly store = new DurableRoomStore(this.ctx.storage);
    async storageProbe() {
        const sql = this.ctx.storage.sql;
        const before = sql.databaseSize;
        sql.exec('CREATE TABLE probe(value BLOB)');
        sql.exec('INSERT INTO probe VALUES(zeroblob(1000000))');
        const filled = sql.databaseSize;
        sql.exec('DROP TABLE probe');
        return {before, filled, after: sql.databaseSize};
    }
    /** File operations carry bytes, so their values cross RPC as they are rather than as JSON. */
    async callFiles(method: Exclude<keyof FileStore, 'retention'>, args: unknown[]): Promise<FileCallResult> {
        try {
            const operation = this.store.files[method];
            if (!operation) {
                throw new Error(`unsupported file operation: ${method}`);
            }
            return {ok: true, value: await Reflect.apply(operation, this.store.files, args)};
        } catch (error) {
            return {ok: false, error: {code: error instanceof ProtocolError ? error.code : 'server_unavailable', message: error instanceof Error ? error.message : 'Store operation failed'}};
        }
    }
    async callFileRetention(method: keyof FileRetentionStore, args: unknown[]): Promise<FileCallResult> {
        try {
            const retention = this.store.files.retention!;
            const operation = retention[method];
            if (!operation) {
                throw new Error(`unsupported file retention operation: ${method}`);
            }
            return {ok: true, value: await Reflect.apply(operation, retention, args)};
        } catch (error) {
            return {ok: false, error: {code: error instanceof ProtocolError ? error.code : 'server_unavailable', message: error instanceof Error ? error.message : 'File retention operation failed'}};
        }
    }
    async call(method: Exclude<keyof DurableRoomStore, 'files' | 'directory'>, args: unknown[]): Promise<StoreCallResult> {
        try {
            return {ok: true, value: JSON.stringify(await Reflect.apply(this.store[method], this.store, args) ?? null)};
        } catch (error) {
            return {ok: false, error: {code: error instanceof ProtocolError ? error.code : 'server_unavailable', message: error instanceof Error ? error.message : 'Store operation failed'}};
        }
    }
}
/** The same store with file bytes in an R2 bucket. */
export class ObjectStoreFixture extends StoreFixture {
    protected override readonly store = new DurableRoomStore(this.ctx.storage, undefined, undefined, undefined, r2Objects((this.env as {FILES: R2Bucket}).FILES, 'contract'));
}

export default {
    fetch() {
        return new Response('test fixture');
    }
};
