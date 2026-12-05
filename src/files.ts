//! File bytes in an R2 bucket instead of the room's SQLite storage. The room keeps each
//! file's record, its quota and the keys of its objects; the bucket only holds bytes.

import {prefixedObjects} from '@pairlobby/server-core';
import type {ObjectStore} from '@pairlobby/server-core';

/** An R2 bucket as the shared store's object port. */
export function r2Objects(bucket: R2Bucket, prefix = ''): ObjectStore {
    const objects: ObjectStore = {
        async putObject(key, body) {
            await bucket.put(key, body);
        },
        async getObject(key) {
            const object = await bucket.get(key);
            return object ? new Uint8Array(await object.arrayBuffer()) : null;
        },
        async deleteObject(key) {
            await bucket.delete(key);
        }
    };
    const trimmed = prefix.replace(/^\/+|\/+$/g, '');
    return trimmed ? prefixedObjects(objects, `${trimmed}/`) : objects;
}
