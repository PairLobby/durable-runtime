import {afterAll, beforeAll, expect, test} from 'vitest';
import {createTestHarness} from 'wrangler';
import {PairLobbyClient} from '@pairlobby/client';
import {newId} from '@pairlobby/protocol';

const harness = createTestHarness({workers: [{configPath: 'tests/files.wrangler.jsonc', vars: {PAIRLOBBY_LIMIT_CREATE_PER_MIN_IP: '1000', PAIRLOBBY_LIMIT_REDEEM_PER_MIN_IP: '1000'}}]});
let base: string;
let bucket: R2Bucket;

beforeAll(async () => {
    base = (await harness.listen()).url.toString();
    bucket = (await harness.getWorker<{FILES: R2Bucket}>().getEnv()).FILES;
}, 60_000);

afterAll(async () => {
    await harness.close();
});

const human = {displayName: 'Ada', kind: 'human' as const};

async function roomKeys(roomId: string): Promise<string[]> {
    return (await bucket.list({prefix: `relay/rooms/${roomId}/`})).objects.map((object) => object.key);
}

function bytes(size: number): Uint8Array {
    return Uint8Array.from({length: size}, (_, index) => (index * 31) % 251);
}

test('test_file_bytes_go_to_the_bucket_under_the_prefix_and_are_deleted_with_the_file', async () => {
    const client = new PairLobbyClient(base);
    const room = await client.createRoom('r2 files', human);
    const content = bytes(2.5 * 1024 * 1024);
    const file = await client.uploadFile(room.roomId, room.participantCredential, 'big.bin', content, 'application/octet-stream');
    const storage = await harness.getWorker().getDurableObjectStorage('ROOMS', {name: room.roomId});
    expect(await roomKeys(room.roomId)).toHaveLength(3);
    expect(await storage.exec('SELECT count(*) AS n FROM file_chunks')).toEqual([{n: 0}]);
    expect(await storage.exec('SELECT count(*) AS n FROM file_objects WHERE file_id=?', file.fileId)).toEqual([{n: 3}]);

    await harness.getWorker().evictDurableObject('ROOMS', {name: room.roomId});
    expect(Buffer.from(await client.downloadFile(room.roomId, room.participantCredential, file.fileId)).equals(Buffer.from(content))).toBe(true);

    await client.deleteFile(room.roomId, room.participantCredential, file.fileId);
    await expect.poll(() => roomKeys(room.roomId), {timeout: 5000}).toEqual([]);
    expect(await storage.exec('SELECT count(*) AS n FROM object_garbage')).toEqual([{n: 0}]);
}, 30_000);

test('test_an_expired_file_in_an_evicted_room_loses_its_object_through_the_alarm', async () => {
    const client = new PairLobbyClient(base);
    const room = await client.createRoom('r2 expiry', human);
    const file = await client.uploadFile(room.roomId, room.participantCredential, 'temporary.txt', new TextEncoder().encode('expires'), 'text/plain', {mode: 'temporary', ttlMs: 1000});
    await client.send(room.roomId, room.participantCredential, {type: 'message', payload: {text: 'file', priority: 'normal', attachments: [file]}, idempotencyKey: newId('event')});
    expect(await roomKeys(room.roomId)).toHaveLength(1);
    await harness.getWorker().evictDurableObject('ROOMS', {name: room.roomId});
    await expect.poll(() => roomKeys(room.roomId), {timeout: 8000}).toEqual([]);
    const storage = await harness.getWorker().getDurableObjectStorage('ROOMS', {name: room.roomId});
    expect(await storage.exec('SELECT count(*) AS n FROM files WHERE file_id=?', file.fileId)).toEqual([{n: 0}]);
}, 30_000);
