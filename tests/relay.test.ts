import {afterAll, beforeAll, describe, expect, test} from 'vitest';
import {createTestHarness} from 'wrangler';
import {PairLobbyClient} from '@pairlobby/client';
import {ProtocolError, ServerFrame, newId} from '@pairlobby/protocol';

const harness = createTestHarness({workers: [{configPath: 'wrangler.jsonc', vars: {PAIRLOBBY_LIMIT_CREATE_PER_MIN_IP: '1000', PAIRLOBBY_LIMIT_REDEEM_PER_MIN_IP: '1000'}}]});
let base: string;

beforeAll(async () => {
    base = (await harness.listen()).url.toString();
}, 60_000);

afterAll(async () => {
    await harness.close();
});

const human = {displayName: 'Ada', kind: 'human' as const};
const agent = {displayName: 'claude-backend', kind: 'agent' as const};

test('file confirmations survive eviction and delete the chunks only after every recipient', async () => {
    const client = new PairLobbyClient(base);
    const room = await client.createRoom('file receipts', human);
    const first = await client.redeemInvite(room.invite.code, agent);
    const second = await client.redeemInvite((await client.mintInvite(room.roomId, room.controllerCredential)).code, {displayName: 'second', kind: 'human'});
    const file = await client.uploadFile(room.roomId, room.participantCredential, 'received.txt', new TextEncoder().encode('complete file'), 'text/plain', {mode: 'until-received'});
    await client.send(room.roomId, room.participantCredential, {type: 'message', payload: {text: 'file', priority: 'normal', attachments: [file]}, idempotencyKey: newId('event')});
    expect(await client.confirmFileReceipt(room.roomId, first.participantCredential, file.fileId, file)).toMatchObject({remaining: 1});
    await harness.getWorker().evictDurableObject('ROOMS', {name: room.roomId});
    expect(await client.confirmFileReceipt(room.roomId, second.participantCredential, file.fileId, file)).toMatchObject({available: false, remaining: 0});
    const storage = await harness.getWorker().getDurableObjectStorage('ROOMS', {name: room.roomId});
    expect(await storage.exec('SELECT count(*) AS n FROM file_chunks WHERE file_id=?', file.fileId)).toEqual([{n: 0}]);
    expect((await client.fileList(room.roomId, room.participantCredential)).usage?.usedBytes).toBe(0);
});

test('a file expiry alarm deletes bytes from an idle evicted room without a room read', async () => {
    const client = new PairLobbyClient(base);
    const room = await client.createRoom('file expiry', human);
    const file = await client.uploadFile(room.roomId, room.participantCredential, 'temporary.txt', new TextEncoder().encode('expires'), 'text/plain', {mode: 'temporary', ttlMs: 1000});
    await client.send(room.roomId, room.participantCredential, {type: 'message', payload: {text: 'file', priority: 'normal', attachments: [file]}, idempotencyKey: newId('event')});
    await harness.getWorker().evictDurableObject('ROOMS', {name: room.roomId});
    const storage = await harness.getWorker().getDurableObjectStorage('ROOMS', {name: room.roomId});
    await expect.poll(async () => storage.exec('SELECT count(*) AS n FROM files WHERE file_id=?', file.fileId), {timeout: 5000}).toEqual([{n: 0}]);
    expect(await storage.exec('SELECT count(*) AS n FROM file_chunks WHERE file_id=?', file.fileId)).toEqual([{n: 0}]);
});

type HarnessWorker = ReturnType<typeof harness.getWorker>;
type HarnessSocket = NonNullable<Awaited<ReturnType<HarnessWorker['fetch']>>['webSocket']>;
type SocketMessage = {data: unknown};

function nextFrame(socket: HarnessSocket, accepts: (frame: ServerFrame) => boolean): Promise<ServerFrame> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { socket.removeEventListener('message', message); reject(new Error('socket frame timed out')); }, 3000);
        const message = (event: SocketMessage) => {
            const frame = ServerFrame.parse(JSON.parse(String(event.data)));
            if (accepts(frame)) {
                clearTimeout(timer);
                socket.removeEventListener('message', message);
                resolve(frame);
            }
        };
        socket.addEventListener('message', message);
    });
}

test('legacy connections coexist while negotiated state hints survive hibernation and receipt-only commits', async () => {
    const worker = harness.getWorker();
    const owner = new PairLobbyClient(base);
    const room = await owner.createRoom('sockets', human);
    const joined = await owner.redeemInvite(room.invite.code, agent);
    const sockets: HarnessSocket[] = [];
    try {
        for (const sync of [false, false, true]) {
            const response = await worker.fetch(`https://relay.test/v1/rooms/${room.roomId}/connect-ticket`, {method: 'POST', headers: {authorization: `Bearer ${joined.participantCredential}`, 'content-type': 'application/json'}, body: JSON.stringify(sync ? {sync, connectionId: newId('session')} : {})});
            expect(response.status).toBe(200);
            const {ticket} = await response.json() as {ticket: string};
            const path = `https://relay.test/v1/rooms/${room.roomId}/connect?ticket=${ticket}`;
            const connected = await worker.fetch(path, {headers: {upgrade: 'websocket'}});
            expect(connected.status).toBe(101);
            const socket = connected.webSocket!;
            socket.accept();
            sockets.push(socket);
            expect((await nextFrame(socket, (frame) => frame.type === 'hello')).type).toBe('hello');
            expect((await worker.fetch(path, {headers: {upgrade: 'websocket'}})).status).toBe(401);
        }
        const legacy = sockets.slice(0, 2).map((socket) => nextFrame(socket, (frame) => frame.type === 'event'));
        const changed = nextFrame(sockets[2]!, (frame) => frame.type === 'state');
        const sent = await owner.send(room.roomId, room.participantCredential, {type: 'message', recipientId: joined.participantId, payload: {text: 'receive this', priority: 'normal'}, idempotencyKey: newId('event')});
        for (const received of await Promise.all(legacy)) {
            expect(received).toMatchObject({type: 'event', event: {eventId: sent.event.eventId}});
        }
        const before = await changed;
        expect(before).toMatchObject({type: 'state', latestSeq: sent.event.seq});
        await worker.evictDurableObject('ROOMS', {name: room.roomId, webSockets: 'hibernate'});
        const receipt = nextFrame(sockets[2]!, (frame) => frame.type === 'state' && before.type === 'state' && frame.stateRevision > before.stateRevision);
        await owner.postReceipt(room.roomId, joined.participantCredential, sent.event.seq);
        expect(await receipt).toMatchObject({type: 'state', latestSeq: sent.event.seq});
        expect(sockets.every((socket) => socket.readyState === WebSocket.OPEN)).toBe(true);
        const probe = nextFrame(sockets[2]!, (frame) => frame.type === 'state');
        sockets[2]!.send(JSON.stringify({type: 'state'}));
        expect(await probe).toMatchObject({type: 'state', latestSeq: sent.event.seq});
    } finally {
        sockets.forEach((socket) => socket.close());
        owner.closeLive();
    }
}, 20_000);

describe('standalone durable relay', () => {
    test('test_health_answers', async () => {
        const response = await fetch(new URL('/health', base));
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({service: 'pairlobby-relay', ready: true});
    });

    test('test_ready_answers_and_every_response_carries_a_request_id', async () => {
        const ready = await fetch(new URL('/ready', base));
        expect(ready.status).toBe(200);
        expect(await ready.json()).toEqual({service: 'pairlobby-relay', ready: true});
        const fresh = await fetch(new URL('/v1/server', base));
        expect(fresh.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
        expect((await fetch(new URL('/v1/server', base), {headers: {'x-request-id': 'trace-42'}})).headers.get('x-request-id')).toBe('trace-42');
        expect((await fetch(new URL('/v1/server', base), {headers: {'x-request-id': 'bad id with spaces'}})).headers.get('x-request-id')).not.toBe('bad id with spaces');
        const unknown = await fetch(new URL('/v1/rooms/not-a-room/events', base));
        expect(unknown.status).toBe(404);
        expect(unknown.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
    });

    test('test_the_relay_describes_hibernating_sockets_and_its_shared_kernel_features', async () => {
        const response = await fetch(new URL('/v1/server', base));
        expect(response.status).toBe(200);
        const described = (await response.json()) as {protocol: number; features: string[]; transport: {live: string}; limits: {maxParticipants: number; maxFileBytes: number}};
        expect(described).toMatchObject({protocol: 1, transport: {live: 'websocket'}, limits: {maxParticipants: 32, maxFileBytes: 95 * 1024 * 1024}});
        expect(described.features).toEqual(['message-stages', 'files', 'stream-files', 'file-retention', 'file-cleanup', 'receipt-watermark', 'room-types', 'room-sync', 'stream-export']);
    });

    test('test_without_an_access_gate_rooms_are_not_listed_or_joined_by_name', async () => {
        const owner = new PairLobbyClient(base);
        const room = await owner.createRoom('open', human, undefined, undefined, 'public');
        expect(await owner.localRooms()).toBeNull();
        await expect(new PairLobbyClient(base).joinOnLocalNetwork(room.roomId, agent)).rejects.toMatchObject({code: 'unauthorized'});
    });

    test('test_another_protocol_version_is_refused_before_anything_else', async () => {
        const response = await fetch(new URL('/v1/rooms', base), {method: 'POST', headers: {'pairlobby-protocol': '999', 'content-type': 'application/json'}, body: '{}'});
        expect(response.status).toBe(400);
        expect(((await response.json()) as {error: {code: string}}).error.code).toBe('protocol_version_unsupported');
    });

    test('test_create_redeem_send_and_read_across_room_objects', async () => {
        const owner = new PairLobbyClient(base);
        const guest = new PairLobbyClient(base);
        const room = await owner.createRoom('relay', human);
        const joined = await guest.redeemInvite(room.invite.code, agent);
        expect(joined.roomId).toBe(room.roomId);
        const sent = await owner.send(room.roomId, room.participantCredential, {type: 'message', recipientId: joined.participantId, payload: {text: 'Please review', priority: 'normal'}, idempotencyKey: newId('event')});
        const page = await guest.readEvents(joined.roomId, joined.participantCredential, 0);
        expect(page.events.some((event) => event.eventId === sent.event.eventId)).toBe(true);
        const pending = await guest.pendingRequests(joined.roomId, joined.participantCredential, joined.participantId);
        expect(pending.map((request) => request.eventId)).toContain(sent.event.eventId);
    });

    test('test_a_file_larger_than_one_chunk_travels_through_the_relay_and_its_room_object', async () => {
        const owner = new PairLobbyClient(base);
        const guest = new PairLobbyClient(base);
        const room = await owner.createRoom('files', human);
        const joined = await guest.redeemInvite(room.invite.code, agent);
        expect((await guest.snapshot(joined.roomId, joined.participantCredential)).filesSupported).toBe(true);
        const bytes = new Uint8Array(2.5 * 1024 * 1024).map((_, index) => (index * 31) & 0xff);
        const file = await owner.uploadFile(room.roomId, room.participantCredential, 'clip.mp4', bytes, 'video/mp4');
        await owner.send(room.roomId, room.participantCredential, {type: 'message', recipientId: joined.participantId, payload: {text: 'The clip', priority: 'normal', attachments: [file]}, idempotencyKey: newId('event')});
        const listed = await guest.fileList(joined.roomId, joined.participantCredential);
        expect(listed.files.map((entry) => entry.name)).toEqual(['clip.mp4']);
        expect(listed.usage?.usedBytes).toBe(bytes.byteLength);
        const downloaded = await guest.downloadFile(joined.roomId, joined.participantCredential, file.fileId);
        expect(downloaded.byteLength).toBe(bytes.byteLength);
        // A deep toEqual over 2.5 MB takes seconds on a slow runner; the first differing byte says the same.
        expect(downloaded.findIndex((byte, index) => byte !== bytes[index])).toBe(-1);
    });

    test('test_rooms_are_isolated_from_each_other', async () => {
        const client = new PairLobbyClient(base);
        const first = await client.createRoom('first', human);
        const second = await client.createRoom('second', human);
        expect(first.roomId).not.toBe(second.roomId);
        await expect(client.snapshot(second.roomId, first.participantCredential)).rejects.toBeInstanceOf(ProtocolError);
    });

    test('test_reusable_invite_minted_later_is_redeemable', async () => {
        const owner = new PairLobbyClient(base);
        const room = await owner.createRoom('minted', human);
        const minted = await owner.mintInvite(room.roomId, room.controllerCredential, 'member', true);
        const joined = await new PairLobbyClient(base).redeemInvite(minted.code, agent);
        expect(joined.roomId).toBe(room.roomId);
        expect(joined.role).toBe('member');
    });

    test('test_unknown_and_malformed_invites_are_refused', async () => {
        const client = new PairLobbyClient(base);
        await expect(client.redeemInvite('ZZZZ-ZZZZ', agent)).rejects.toMatchObject({code: 'invite_unknown'});
        await expect(client.redeemInvite('not a code', agent)).rejects.toMatchObject({code: 'invite_unknown'});
    });

    test('test_browser_origins_are_refused', async () => {
        const response = await fetch(new URL('/v1/rooms', base), {method: 'POST', headers: {origin: 'https://example.com', 'content-type': 'application/json'}, body: '{}'});
        expect(response.status).toBe(401);
    });

    test('test_caller_cannot_pick_the_room_id', async () => {
        const client = new PairLobbyClient(base);
        const room = await client.createRoom('owned', human);
        const response = await fetch(new URL('/v1/rooms', base), {method: 'POST', headers: {'content-type': 'application/json', 'x-pairlobby-room-id': room.roomId}, body: JSON.stringify({name: 'hijack', controllerCredential: 'c'.repeat(32), participantCredential: 'p'.repeat(32), ...human})});
        if (response.ok) {
            const body = await response.json() as {room: {roomId: string}};
            expect(body.room.roomId).not.toBe(room.roomId);
        }
        expect((await client.snapshot(room.roomId, room.participantCredential)).name).toBe('owned');
    });

    test('test_a_forged_room_header_cannot_send_a_request_to_another_room', async () => {
        const client = new PairLobbyClient(base);
        const mine = await client.createRoom('mine', human);
        const theirs = await client.createRoom('theirs', human);
        const response = await fetch(new URL(`/v1/rooms/${mine.roomId}`, base), {headers: {authorization: `Bearer ${mine.participantCredential}`, 'x-pairlobby-room-id': theirs.roomId}});
        expect(response.status).toBe(200);
        expect(((await response.json()) as {roomId: string; name: string})).toMatchObject({roomId: mine.roomId, name: 'mine'});
    });

    test('test_malformed_room_ids_and_unknown_paths_are_refused', async () => {
        expect((await fetch(new URL('/v1/rooms/not-a-room/snapshot', base))).status).toBe(404);
        expect((await fetch(new URL('/elsewhere', base))).status).toBe(404);
    });

    test('test_closed_room_stays_closed', async () => {
        const client = new PairLobbyClient(base);
        const room = await client.createRoom('closing', human);
        await client.close(room.roomId, room.controllerCredential);
        const snapshot = await client.snapshot(room.roomId, room.participantCredential);
        expect(snapshot.closedAt).not.toBeNull();
        await expect(client.redeemInvite(room.invite.code, agent)).rejects.toBeInstanceOf(ProtocolError);
    });

    test('test_receipt_pause_interrupt_export_and_delete', async () => {
        const owner = new PairLobbyClient(base);
        const guest = new PairLobbyClient(base);
        const room = await owner.createRoom('lifecycle', human);
        const joined = await guest.redeemInvite(room.invite.code, agent);
        const sent = await owner.send(room.roomId, room.participantCredential, {type: 'message', recipientId: joined.participantId, payload: {text: 'Please review', priority: 'normal'}, idempotencyKey: newId('event')});

        await guest.reportMessageStatus(joined.roomId, joined.participantCredential, sent.event.eventId, 'read');
        expect((await owner.request(room.roomId, room.participantCredential, sent.event.eventId)).readAt).toBeTypeOf('number');

        const paused = await owner.control(room.roomId, room.controllerCredential, joined.participantId, true);
        expect((await owner.snapshot(room.roomId, room.participantCredential)).participants.find((participant) => participant.participantId === joined.participantId)?.paused).toBe(true);
        await owner.control(room.roomId, room.controllerCredential, joined.participantId, false);
        const interrupted = await owner.interrupt(room.roomId, room.controllerCredential, joined.participantId);
        expect(interrupted.revision).toBeGreaterThan(paused.revision);

        const exported = await owner.export(room.roomId, room.controllerCredential);
        expect(exported.room.roomId).toBe(room.roomId);
        expect(exported.events.some((event) => event.eventId === sent.event.eventId)).toBe(true);

        await owner.delete(room.roomId, room.controllerCredential);
        await expect(guest.snapshot(joined.roomId, joined.participantCredential)).rejects.toBeInstanceOf(ProtocolError);
    });
});
